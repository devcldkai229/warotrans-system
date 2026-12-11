using System.Text.Json;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.Logging;
using WaroTrans.BuildingBlocks.Abstractions;
using WaroTrans.BuildingBlocks.IntegrationEvents;
using WaroTrans.BuildingBlocks.Mqtt.Messages;
using WaroTrans.WorkflowExecution.Contracts;
using WaroTrans.WorkflowExecution.Enums;
using WaroTrans.WorkflowExecution.Execution;
using WaroTrans.WorkflowExecution.Persistence;

namespace WaroTrans.WorkflowExecution.IntegrationEventHandlers;

/// <summary>
/// Robot command lifecycle (Fleet) → status of the MOVE JobStep that issued it.
/// When the step finishes (RESULT / rejection / timeout / offline) the Job engine advances to the next step.
/// </summary>
public sealed class RobotCommandLifecycleJobStepHandler(
    WorkflowExecutionDbContext db,
    JobExecutionEngine engine,
    IIntegrationEventPublisher events,
    ILogger<RobotCommandLifecycleJobStepHandler> logger)
    : IIntegrationEventHandler<RobotCommandLifecycleChanged>
{
    public async Task HandleAsync(
        RobotCommandLifecycleChanged integrationEvent,
        CancellationToken cancellationToken = default)
    {
        if (integrationEvent.JobStepId is not { } stepId)
        {
            return;
        }

        // Active Mode authority control (EXTEND/RENEW/REVOKE) never decides the MOVE outcome: the robot reports
        // failure via traffic_progress FAULT and the NAVIGATE command_result.
        if (integrationEvent.Type is RobotCommandTypes.ExtendAuthority
            or RobotCommandTypes.RenewAuthority
            or RobotCommandTypes.RevokeAuthority)
        {
            return;
        }

        // Only the NAVIGATE decides a MOVE. A CANCEL sent for a robot that still drove an old goal carries the same
        // JobStep; its SUCCEEDED once completed a reopened MOVE that had not even been sent (2026-11-17 harness:
        // the trip skipped its pickup after the robot came back).
        if (!string.Equals(integrationEvent.Type, RobotCommandTypes.NavigateToPose, StringComparison.OrdinalIgnoreCase))
        {
            return;
        }

        var step = await db.JobSteps
            .Include(s => s.JobTask)
            .FirstOrDefaultAsync(s => s.Id == stepId, cancellationToken);
        if (step is null)
        {
            logger.LogDebug(
                "JobStep {JobStepId} not found for command {CommandId}; skipping",
                stepId,
                integrationEvent.CommandId);
            return;
        }

        if (step.Status is JobStepStatus.COMPLETED or JobStepStatus.FAILED or JobStepStatus.CANCELLED)
        {
            return; // late / duplicate lifecycle event
        }

        // A MOVE waiting for its area, or reopened and not sent again, has no command of its own: nothing is for it.
        var noCommand = !step.OutputValues.ContainsKey("robotCommandId");
        if (noCommand && step.Status is JobStepStatus.PENDING or JobStepStatus.WAITING or JobStepStatus.READY)
        {
            // The ACK can be handled before the engine has saved the command it just published on the step (sim U2
            // 2026-11-30: published, ACK handled, then "MOVE issued" saved). Note which command the robot accepted, nothing
            // else: the stop's hand-over matches it against the step's command once that is saved; a stale one never matches.
            // Without it the hand-over at the stop was never offered and the Job stood still for good.
            if (integrationEvent.Phase == RobotCommandLifecycleChanged.Phases.AckAccepted
                && step.AcceptedMoveCommandId != integrationEvent.CommandId)
            {
                step.AcceptedMoveCommandId = integrationEvent.CommandId;
                step.MoveAcceptedAt = DateTimeOffset.UtcNow;
                await db.SaveChangesAsync(cancellationToken);
            }

            logger.LogInformation(
                "Ignoring {Phase} of command {CommandId}: JobStep {JobStepId} has no command out", integrationEvent.Phase,
                integrationEvent.CommandId, stepId);
            return;
        }

        if (!JobExecutionEngine.IsCurrentCommand(step, integrationEvent.CommandId))
        {
            // A command of an earlier attempt (the Job was resumed): e.g. the robot only lost the network,
            // finished the old goal and reports late. It must not complete or fail the new attempt.
            logger.LogInformation(
                "Ignoring {Phase} of superseded command {CommandId} for JobStep {JobStepId}",
                integrationEvent.Phase,
                integrationEvent.CommandId,
                stepId);
            return;
        }

        var utcNow = DateTimeOffset.UtcNow;
        var finished = false;
        var atRecoveryPoint = false;
        switch (integrationEvent.Phase)
        {
            case RobotCommandLifecycleChanged.Phases.AckAccepted:
                if (step.AcceptedMoveCommandId != integrationEvent.CommandId)
                {
                    step.AcceptedMoveCommandId = integrationEvent.CommandId;
                    step.MoveAcceptedAt = utcNow;
                }
                if (step.Status is JobStepStatus.PENDING or JobStepStatus.READY or JobStepStatus.WAITING)
                {
                    step.Status = JobStepStatus.EXECUTING;
                    step.StartedAt ??= utcNow;
                }
                break;

            case RobotCommandLifecycleChanged.Phases.AckRejected:
            case RobotCommandLifecycleChanged.Phases.AckTimeout:
            case RobotCommandLifecycleChanged.Phases.OfflineAbort:
                step.Status = JobStepStatus.FAILED;
                step.CompletedAt = utcNow;
                step.ErrorCode = integrationEvent.ErrorCode ?? integrationEvent.Phase;
                step.ErrorMessage = $"Robot command {integrationEvent.Phase}";
                step.OutputValues = MoveOutputs(step, "FAILED", utcNow, step.ErrorCode);
                finished = true;
                break;

            case RobotCommandLifecycleChanged.Phases.Result
                when integrationEvent.Outcome == RobotCommandOutcomes.Succeeded
                     && step.OutputValues.ContainsKey(JobExecutionEngine.CancelRecoveryToKey):
                // TRN-03: the cancelled cargo reached its recovery point. The MOVE is not done (its own target is
                // still ahead): the Job is held there for the unload by scan.
                step.OutputValues = new Dictionary<string, JsonElement>(step.OutputValues)
                {
                    [JobExecutionEngine.CancelRecoveryArrivedKey] = JsonSerializer.SerializeToElement(utcNow)
                };
                step.Status = JobStepStatus.WAITING;
                atRecoveryPoint = true;
                finished = true;
                break;
            case RobotCommandLifecycleChanged.Phases.Result
                when integrationEvent.Outcome == RobotCommandOutcomes.Succeeded
                     && step.OutputValues.ContainsKey(JobExecutionEngine.AreaQueueLegKey):
                // At the area's queue point: the MOVE is not done, it waits there for the area (woken every second).
                // At a deadlock retreat point it is looked at again at once (the engine holds it if it must).
                step.OutputValues = JobExecutionEngine.RetreatArrivalOutputs(JobExecutionEngine.AreaWaitOutputs(
                    step.OutputValues,
                    step.OutputValues[JobExecutionEngine.AreaWaitSinceKey].GetDateTimeOffset(),
                    step.OutputValues[JobExecutionEngine.AreaQueueZoneKey].GetString() ?? "",
                    "at the queue point",
                    utcNow), utcNow);
                step.Status = JobStepStatus.WAITING;
                finished = true;
                break;
            case RobotCommandLifecycleChanged.Phases.Result:
                step.Status = integrationEvent.Outcome switch
                {
                    RobotCommandOutcomes.Succeeded => JobStepStatus.COMPLETED,
                    RobotCommandOutcomes.Canceled => JobStepStatus.CANCELLED,
                    _ => JobStepStatus.FAILED
                };
                step.CompletedAt = utcNow;
                step.ErrorCode = integrationEvent.ErrorCode;
                if (step.Status != JobStepStatus.COMPLETED)
                {
                    step.ErrorMessage = $"Navigation {integrationEvent.Outcome}";
                }

                step.OutputValues = MoveOutputs(
                    step,
                    integrationEvent.Outcome == RobotCommandOutcomes.Canceled ? "CANCELED"
                        : integrationEvent.Outcome == RobotCommandOutcomes.Succeeded ? "SUCCEEDED" : "FAILED",
                    utcNow,
                    integrationEvent.ErrorCode);
                finished = true;
                break;
        }

        await db.SaveChangesAsync(cancellationToken);

        if (!finished)
        {
            return;
        }

        var stepKey = await db.WorkflowSteps.AsNoTracking()
            .Where(w => w.Id == step.WorkflowStepId)
            .Select(w => w.StepKey)
            .FirstAsync(cancellationToken);
        await events.PublishAsync(
            new JobStepStatusChanged(step.JobTask.JobId, step.JobTaskId, step.Id, stepKey, step.Status.ToString(), step.ErrorCode),
            cancellationToken);

        if (atRecoveryPoint)
        {
            await engine.HoldAtRecoveryAsync(step.JobTask.JobId, step.Id, cancellationToken);
            return;
        }

        await engine.AdvanceAsync(step.JobTask.JobId, cancellationToken);
    }

    private static Dictionary<string, JsonElement> MoveOutputs(
        Entities.JobStep step,
        string navigationResult,
        DateTimeOffset completedAt,
        string? failureReason)
    {
        var outputs = new Dictionary<string, JsonElement>(step.OutputValues)
        {
            ["navigationResult"] = JsonSerializer.SerializeToElement(navigationResult),
            ["completedAt"] = JsonSerializer.SerializeToElement(completedAt)
        };
        if (navigationResult == "SUCCEEDED" && step.TargetEndpointId is { } arrived)
        {
            outputs["arrivedEndpointId"] = JsonSerializer.SerializeToElement(arrived);
        }

        if (failureReason is not null)
        {
            outputs["failureReason"] = JsonSerializer.SerializeToElement(failureReason);
        }

        return outputs;
    }
}
