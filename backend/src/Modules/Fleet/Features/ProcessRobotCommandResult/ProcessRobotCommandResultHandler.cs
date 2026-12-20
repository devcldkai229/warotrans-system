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
    /// <summary>What the robot itself reports for a NAVIGATE ended by a CANCEL.</summary>
    public const string NavigationCanceledCode = "NAVIGATION_CANCELED";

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

            // The drive was closed without this result (its CANCEL's result came first, a timeout): whatever grant it still
            // holds goes back now, whichever message closed it (prod 2026-12-20: RBT-001 and RBT-002 could not drive again).
            if (command.Type is RobotCommandType.NAVIGATE_TO_POSE or RobotCommandType.STEP_BACK
                && robot is not null && segmentedTraffic is not null && TrafficOwnsDrives && PoseFresh(robot, utcNow))
            {
                var late = await segmentedTraffic.ReleaseClosedCommandAsync(
                    robot.Id, command.Id, robot.PoseX, robot.PoseY, cancellationToken);
                if (late.Ok)
                {
                    logger.LogWarning("Robot {RobotCode}: grant of closed command {CommandId} given back on its late result",
                        message.RobotCode, command.Id);
                }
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

        RobotCommand? closedTarget = null;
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
                 && command.TargetCommandId is { } targetId
                 // A CANCEL that failed stopped nothing (the robot finished the target first, or refuses): the target's
                 // own result says how it ended.
                 && message.Outcome == RobotCommandOutcomes.Succeeded)
        {
            // Ensure target navigate is closed if robot only reports cancel cmd result. The robot sends both results
            // within a millisecond and the broker may swap them: this one then ends the drive, traffic grant included.
            var target = await db.RobotCommands.FirstOrDefaultAsync(c => c.Id == targetId, cancellationToken);
            if (target is not null && target.IsInFlight)
            {
                target.TryApplyResult(RobotCommandOutcomes.Canceled, message.ErrorCode ?? NavigationCanceledCode, utcNow);
                closedTarget = target;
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
            await EndDriveInTrafficAsync(command, robot, message.Outcome, message.ErrorCode, utcNow, cancellationToken);
        }
        else if (closedTarget is { Type: RobotCommandType.NAVIGATE_TO_POSE or RobotCommandType.STEP_BACK })
        {
            logger.LogInformation(
                "{Type} {CommandId} robot {RobotCode} ended CANCELED by the result of its CANCEL {CancelId}",
                closedTarget.Type, closedTarget.Id, message.RobotCode, command.Id);
            await EndDriveInTrafficAsync(closedTarget, robot, RobotCommandOutcomes.Canceled, closedTarget.ErrorCode, utcNow, cancellationToken);
            // The drive's own result is a repeat from now on: whoever waits for it is told here.
            await events.PublishAsync(
                new RobotCommandLifecycleChanged(
                    closedTarget.Id,
                    closedTarget.RobotId,
                    message.RobotCode,
                    closedTarget.Type.ToString(),
                    closedTarget.Status.ToString(),
                    closedTarget.JobAssignmentId,
                    closedTarget.JobStepId,
                    closedTarget.Outcome,
                    closedTarget.ErrorCode,
                    RobotCommandLifecycleChanged.Phases.Result),
                cancellationToken);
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

    private bool TrafficOwnsDrives => trafficOptions?.Value.Mode is TrafficCoordinatorMode.Active or TrafficCoordinatorMode.Semantic;

    private bool PoseFresh(Robot robot, DateTimeOffset utcNow) =>
        robot is { LocalizationStatus: LocalizationStatus.LOCALIZED, LastTelemetryAt: { } at }
        && utcNow - at <= TimeSpan.FromSeconds(Math.Max(0.5, trafficOptions?.Value.PoseMaxAgeSec ?? 0.5));

    /// <summary>A NAVIGATE / STEP_BACK ended with <paramref name="outcome"/>: its traffic grant ends with it.</summary>
    private async Task EndDriveInTrafficAsync(
        RobotCommand command, Robot? robot, string outcome, string? errorCode, DateTimeOffset utcNow, CancellationToken cancellationToken)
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

        if (TrafficOwnsDrives && segmentedTraffic is not null)
        {
            // Route finished: clear authority (stops RENEW) or quarantine on failure (fail-closed). Semantic grants
            // are tied to this NAVIGATE; the pose is passed only when fresh and localized (else nothing is released).
            // A NAVIGATE that ends CANCELED with a fresh localized pose is a clean stop, not a fault: the robot stood
            // still where its pose says, so traffic keeps what its body covers instead of quarantining it. This holds
            // whoever cancelled (the backend, an operator, Nav2 preempting the goal): only the pose evidence counts.
            var poseFresh = robot is not null && PoseFresh(robot, utcNow);
            // A STEP_BACK is a short guarded move: whatever its outcome (it refuses to move without a grant or with
            // something behind it), a fresh localized pose says where the body is. Quarantined, it kept a grant it
            // never drove into (lab V032 2026-12-04: RBT-001's step back waited for ZONE-QUEUE-B, got it after it
            // gave up, and held it while RBT-002 stood waiting for it).
            var cleanStop = outcome == RobotCommandOutcomes.Succeeded
                            || (outcome == RobotCommandOutcomes.Canceled && poseFresh)
                            || (command.Type == RobotCommandType.STEP_BACK && poseFresh);
            await segmentedTraffic.CompleteRouteAsync(
                command.RobotId,
                cleanStop,
                errorCode ?? outcome,
                NavigateAuthorityId(command.PayloadJson),
                cancellationToken,
                command.Id,
                poseFresh ? robot!.PoseX : null,
                poseFresh ? robot!.PoseY : null);
        }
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
