using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.Logging;
using WaroTrans.BuildingBlocks.Abstractions;
using WaroTrans.BuildingBlocks.Mqtt.Messages;
using WaroTrans.Fleet.Contracts;
using WaroTrans.Fleet.Entities;
using WaroTrans.Fleet.Enums;
using WaroTrans.BuildingBlocks.IntegrationEvents;
using WaroTrans.Fleet.IntegrationEvents;
using WaroTrans.Fleet.Persistence;

namespace WaroTrans.Fleet.Features.ProcessRobotCommandAck;

/// <summary>Applies a robot's command_ack (accepted / rejected with a reason code) to the backend command.</summary>
public sealed class ProcessRobotCommandAckHandler(
    FleetDbContext db,
    IIntegrationEventPublisher events,
    ILogger<ProcessRobotCommandAckHandler> logger,
    Services.InFlightCommandAborter? inFlightAborter = null,
    Traffic.ISegmentedTrafficCoordinator? traffic = null,
    IRobotWorkQuery? work = null)
{
    /// <summary>
    /// Grant refusals that waiting cannot cure: the robot's clock is off by more than the grant's lifetime, or it runs
    /// another map bundle. Before 2026-11-24 the backend ignored them and sent the same EXTEND again for ever while the
    /// robot stood still (audit B1); now the robot is quarantined with the reason and its Job pauses for an operator.
    /// </summary>
    public static readonly IReadOnlySet<string> PersistentAuthorityRefusals =
        new HashSet<string>(["EXPIRED_ON_ARRIVAL", "FINGERPRINT_MISMATCH"], StringComparer.Ordinal);

    /// <summary>CANCEL refused because the robot runs no such command (warotrans_fleet gateway reason code).</summary>
    public const string UnknownTarget = "UNKNOWN_TARGET";

    public async Task HandleAsync(RobotCommandAckMessage message, CancellationToken cancellationToken)
    {
        var command = await db.RobotCommands
            .FirstOrDefaultAsync(c => c.Id == message.CommandId, cancellationToken);

        if (command is null)
        {
            logger.LogWarning(
                "CommandAck for unknown commandId {CommandId} robot {RobotCode}",
                message.CommandId,
                message.RobotCode);
            return;
        }

        // The command is found by id alone: only the robot it was sent to may acknowledge it.
        var robot = await db.Robots.FirstOrDefaultAsync(r => r.Id == command.RobotId, cancellationToken);
        if (robot is not null && !string.Equals(robot.Code, message.RobotCode, StringComparison.Ordinal))
        {
            logger.LogWarning(
                "Dropped command_ack {CommandId} from robot {Sender}: the command belongs to {Owner}",
                message.CommandId,
                message.RobotCode,
                robot.Code);
            return;
        }

        var utcNow = DateTimeOffset.UtcNow;
        if (!command.TryApplyAck(message.Accepted, message.ReasonCode, utcNow))
        {
            logger.LogDebug(
                "Ignored duplicate/stale command_ack commandId {CommandId} status {Status}",
                command.Id,
                command.Status);
            return;
        }
        JobAssignment? assignment = null;
        if (command.JobAssignmentId is { } assignmentId)
        {
            assignment = await db.JobAssignments.FirstOrDefaultAsync(a => a.Id == assignmentId, cancellationToken);
        }

        string phase;
        if (message.Accepted)
        {
            phase = RobotCommandLifecycleChanged.Phases.AckAccepted;
            if (command.Type == RobotCommandType.NAVIGATE_TO_POSE)
            {
                robot?.MarkExecuting(command.Id, utcNow);
                assignment?.TryAcknowledge(utcNow);
                assignment?.TryActivate(utcNow);
            }
            // CANCEL ack: wait for navigate command_result CANCELED
        }
        else
        {
            phase = RobotCommandLifecycleChanged.Phases.AckRejected;
            if (command.Type == RobotCommandType.NAVIGATE_TO_POSE)
            {
                var hasAssignedJob = robot is not null && work is not null && await work.HasAssignedJobAsync(robot.Id, cancellationToken);
                robot?.MarkAvailable(utcNow, hasAssignedJob);
                assignment?.TryEnd(AssignmentEndReason.ROBOT_REJECTED, utcNow);
            }
            else if (command.Type == RobotCommandType.EXTEND_AUTHORITY && robot is not null && traffic is not null
                     && message.ReasonCode is { } refusal && PersistentAuthorityRefusals.Contains(refusal))
            {
                await traffic.MarkBlockedAsync(robot.Id, Traffic.TrafficState.AuthorityRefusedPrefix + refusal, cancellationToken);
                logger.LogWarning(
                    "Robot {RobotCode} refused its traffic grant ({Reason}): quarantined until an operator fixes it and reconciles the robot",
                    robot.Code, refusal);
            }
            else if (command.Type == RobotCommandType.CANCEL && command.TargetCommandId is { } target && robot is not null
                     && inFlightAborter is not null && string.Equals(message.ReasonCode, UnknownTarget, StringComparison.Ordinal))
            {
                // The robot says it is not running the target (its gateway restarted and forgot it): the backend must not
                // keep it RUNNING, or the robot stays EXECUTING and every LOCALIZE / dispatch answers robot_busy.
                var aborted = await inFlightAborter.AbortAsync(robot, Services.InFlightCommandAborter.RobotRestarted, utcNow,
                    cancellationToken, resetStaleExecuting: true, onlyCommandId: target);
                logger.LogWarning("Robot {RobotCode} does not know command {Target}: {Count} aborted", robot.Code, target, aborted);
            }
        }

        await db.SaveChangesAsync(cancellationToken);

        await events.PublishAsync(
            new RobotCommandLifecycleChanged(
                command.Id,
                command.RobotId,
                message.RobotCode,
                command.Type.ToString(),
                command.Status.ToString(),
                command.JobAssignmentId,
                command.JobStepId,
                null,
                command.RejectReasonCode ?? command.ErrorCode,
                phase),
            cancellationToken);
    }
}
