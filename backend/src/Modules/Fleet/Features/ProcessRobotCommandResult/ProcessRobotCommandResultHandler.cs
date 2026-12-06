using System.Text.Json;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Options;
using WaroTrans.BuildingBlocks.Abstractions;
using WaroTrans.BuildingBlocks.Mqtt.Messages;
using WaroTrans.Fleet.Contracts;
using WaroTrans.Fleet.Entities;
using WaroTrans.Fleet.Enums;
using WaroTrans.BuildingBlocks.IntegrationEvents;
using WaroTrans.Fleet.IntegrationEvents;
using WaroTrans.Fleet.Persistence;
using WaroTrans.Fleet.Traffic;

namespace WaroTrans.Fleet.Features.ProcessRobotCommandResult;

public sealed class ProcessRobotCommandResultHandler(
    FleetDbContext db,
    IIntegrationEventPublisher events,
    ITrafficCoordinator trafficCoordinator,
    ShadowSingleMoverGuard? shadowMoverGuard,
    ILogger<ProcessRobotCommandResultHandler> logger,
    IOptions<TrafficOptions>? trafficOptions = null,
    ISegmentedTrafficCoordinator? segmentedTraffic = null,
    IRobotWorkQuery? work = null)
{
    public async Task HandleAsync(RobotCommandResultMessage message, CancellationToken cancellationToken)
    {
        var command = await db.RobotCommands
            .FirstOrDefaultAsync(c => c.Id == message.CommandId, cancellationToken);

        if (command is null)
        {
            logger.LogWarning(
                "CommandResult for unknown commandId {CommandId} robot {RobotCode}",
                message.CommandId,
                message.RobotCode);
            return;
        }

        // The command is found by id alone: only the robot it was sent to may finish it.
        var robot = await db.Robots.FirstOrDefaultAsync(r => r.Id == command.RobotId, cancellationToken);
        if (robot is not null && !string.Equals(robot.Code, message.RobotCode, StringComparison.Ordinal))
        {
            logger.LogWarning(
                "Dropped command_result {CommandId} from robot {Sender}: the command belongs to {Owner}",
                message.CommandId,
                message.RobotCode,
                robot.Code);
            return;
        }

        // CANCEL command result is optional; primary correlation is on the navigate commandId.
        var utcNow = DateTimeOffset.UtcNow;
        if (!command.TryApplyResult(message.Outcome, message.ErrorCode, utcNow))
        {
            logger.LogDebug(
                "Ignored duplicate/stale command_result commandId {CommandId} status {Status}",
                command.Id,
                command.Status);
            // A late result that contradicts the one already applied (SUCCEEDED for a command already CANCELED or
            // FAILED …) is ignored, but it is evidence of a robot/link problem: record it. A plain repeat is not.
            // A late CANCELED is the robot answering the Host's own CANCEL (sent after a timeout): expected, not news.
            if (!string.IsNullOrEmpty(message.Outcome)
                && !string.Equals(message.Outcome, "CANCELED", StringComparison.OrdinalIgnoreCase)
                && !string.Equals(command.Outcome, message.Outcome, StringComparison.OrdinalIgnoreCase))
            {
                logger.LogWarning(
                    "Stale command_result {CommandId}: robot {RobotCode} says {Late}, the command already ended {Status}/{Outcome}",
                    command.Id, message.RobotCode, message.Outcome, command.Status, command.Outcome);
                await events.PublishAsync(
                    new RobotCommandLifecycleChanged(
                        command.Id,
                        command.RobotId,
                        message.RobotCode,
                        command.Type.ToString(),
                        command.Status.ToString(),
                        command.JobAssignmentId,
                        command.JobStepId,
                        message.Outcome,
                        message.ErrorCode,
                        RobotCommandLifecycleChanged.Phases.StaleResult),
                    cancellationToken);
            }

            return;
        }

        if (message.Result is { ValueKind: JsonValueKind.Object } detail)
        {
            command.ResultJson = detail.GetRawText();
        }

        JobAssignment? assignment = null;
        if (command.JobAssignmentId is { } assignmentId)
        {
            assignment = await db.JobAssignments.FirstOrDefaultAsync(a => a.Id == assignmentId, cancellationToken);
        }

        if (command.Type == RobotCommandType.NAVIGATE_TO_POSE)
        {
            logger.LogInformation(
                "NAVIGATE {CommandId} robot {RobotCode} outcome {Outcome} error {ErrorCode} detail {Detail}",
                command.Id, message.RobotCode, message.Outcome, message.ErrorCode, message.Result?.GetRawText());
            var hasAssignedJob = robot is not null && work is not null && await work.HasAssignedJobAsync(robot.Id, cancellationToken);
            robot?.MarkAvailable(utcNow, hasAssignedJob);

            var endReason = message.Outcome switch
            {
                RobotCommandOutcomes.Succeeded => AssignmentEndReason.COMPLETED,
                RobotCommandOutcomes.Canceled => AssignmentEndReason.CANCELLED,
                _ => AssignmentEndReason.FAILED
            };
            assignment?.TryEnd(endReason, utcNow);
        }
        else if (command.Type == RobotCommandType.CANCEL
                 && command.TargetCommandId is { } targetId)
        {
            // Ensure target navigate is closed if robot only reports cancel cmd result.
            var target = await db.RobotCommands.FirstOrDefaultAsync(c => c.Id == targetId, cancellationToken);
            if (target is not null && target.IsInFlight)
            {
                target.TryApplyResult(RobotCommandOutcomes.Canceled, message.ErrorCode, utcNow);
                if (robot?.CurrentCommandId == target.Id)
                {
                    var hasAssignedJob = work is not null && await work.HasAssignedJobAsync(robot.Id, cancellationToken);
                    robot.MarkAvailable(utcNow, hasAssignedJob);
                }

                if (target.JobAssignmentId is { } tid)
                {
                    var targetAssignment = assignment?.Id == tid
                        ? assignment
                        : await db.JobAssignments.FirstOrDefaultAsync(a => a.Id == tid, cancellationToken);
                    targetAssignment?.TryEnd(AssignmentEndReason.CANCELLED, utcNow);
                }
            }
        }

        await db.SaveChangesAsync(cancellationToken);

        if (command.Type is RobotCommandType.NAVIGATE_TO_POSE or RobotCommandType.STEP_BACK)
        {
            if (command.JobStepId is { } stepId)
            {
                trafficCoordinator.ReleaseByJobStep(stepId);
            }
            else
            {
                trafficCoordinator.ReleaseGrant(command.RobotId);
            }

            if (robot is not null)
            {
                shadowMoverGuard?.Exit(robot.CurrentMapVersionId, robot.Id);
            }

            if (trafficOptions?.Value.Mode is TrafficCoordinatorMode.Active or TrafficCoordinatorMode.Semantic
                && segmentedTraffic is not null)
            {
                // Route finished: clear authority (stops RENEW) or quarantine on failure (fail-closed). Semantic grants
                // are tied to this NAVIGATE; the pose is passed only when fresh and localized (else nothing is released).
                // A NAVIGATE that ends CANCELED with a fresh localized pose is a clean stop, not a fault: the robot stood
                // still where its pose says, so traffic keeps what its body covers instead of quarantining it. This holds
                // whoever cancelled (the backend, an operator, Nav2 preempting the goal): only the pose evidence counts.
                var maxAge = TimeSpan.FromSeconds(Math.Max(0.5, trafficOptions.Value.PoseMaxAgeSec));
                var poseFresh = robot is { LocalizationStatus: LocalizationStatus.LOCALIZED, LastTelemetryAt: { } at }
                                && utcNow - at <= maxAge;
                // A STEP_BACK is a short guarded move: whatever its outcome (it refuses to move without a grant or with
                // something behind it), a fresh localized pose says where the body is. Quarantined, it kept a grant it
                // never drove into (lab V032 2026-12-04: RBT-001's step back waited for ZONE-QUEUE-B, got it after it
                // gave up, and held it while RBT-002 stood waiting for it).
                var cleanStop = message.Outcome == RobotCommandOutcomes.Succeeded
                                || (message.Outcome == RobotCommandOutcomes.Canceled && poseFresh)
                                || (command.Type == RobotCommandType.STEP_BACK && poseFresh);
                await segmentedTraffic.CompleteRouteAsync(
                    command.RobotId,
                    cleanStop,
                    message.ErrorCode ?? message.Outcome,
                    NavigateAuthorityId(command.PayloadJson),
                    cancellationToken,
                    command.Id,
                    poseFresh ? robot!.PoseX : null,
                    poseFresh ? robot!.PoseY : null);
            }
        }
        else if (command.Type == RobotCommandType.CANCEL && command.TargetCommandId is { } targetCommandId)
        {
            var target = await db.RobotCommands.AsNoTracking()
                .FirstOrDefaultAsync(c => c.Id == targetCommandId, cancellationToken);
            if (target?.JobStepId is { } targetStepId)
            {
                trafficCoordinator.ReleaseByJobStep(targetStepId);
            }
            else if (target is not null)
            {
                trafficCoordinator.ReleaseGrant(target.RobotId);
            }
        }

        await events.PublishAsync(
            new RobotCommandLifecycleChanged(
                command.Id,
                command.RobotId,
                message.RobotCode,
                command.Type.ToString(),
                command.Status.ToString(),
                command.JobAssignmentId,
                command.JobStepId,
                command.Outcome,
                command.ErrorCode,
                RobotCommandLifecycleChanged.Phases.Result),
            cancellationToken);
    }

    /// <summary>Active NAVIGATE payload carries <c>authority.authorityId</c>; null for plain NAVIGATE.</summary>
    private static Guid? NavigateAuthorityId(string payloadJson)
    {
        try
        {
            using var doc = JsonDocument.Parse(payloadJson);
            return doc.RootElement.TryGetProperty("authority", out var authority)
                   && authority.ValueKind == JsonValueKind.Object
                   && authority.TryGetProperty("authorityId", out var id)
                   && id.TryGetGuid(out var guid)
                ? guid
                : null;
        }
        catch (JsonException)
        {
            return null;
        }
    }
}
