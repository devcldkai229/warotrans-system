using System.Text.Json;
using Microsoft.EntityFrameworkCore;
using WaroTrans.BuildingBlocks.Abstractions;
using WaroTrans.BuildingBlocks.Exceptions;
using WaroTrans.BuildingBlocks.Mqtt;
using WaroTrans.BuildingBlocks.Mqtt.Messages;
using WaroTrans.Fleet.Contracts;
using WaroTrans.Fleet.Entities;
using WaroTrans.Fleet.Enums;
using WaroTrans.BuildingBlocks.IntegrationEvents;
using WaroTrans.Fleet.IntegrationEvents;
using WaroTrans.Fleet.Persistence;
using WaroTrans.Fleet.Services;
using WaroTrans.Navigation.Contracts;
using WaroTrans.Navigation.Enums;

namespace WaroTrans.Fleet.Features.IssueNavigateCommand;

public sealed class IssueNavigateCommandHandler(
    FleetDbContext db,
    IMqttRobotCommandPublisher publisher,
    IIntegrationEventPublisher events,
    INavigationModule? navigation = null,
    IRobotWorkQuery? work = null,
    Microsoft.Extensions.Options.IOptions<WaroTrans.Fleet.Features.RobotOperatingLimits.RobotSpeedOptions>? speeds = null)
{
    /// <summary>A goal this close to an endpoint is that endpoint (its type decides whether the heading counts).</summary>
    private const double EndpointMatchMeters = 0.05;

    private static readonly JsonSerializerOptions JsonOptions = new()
    {
        PropertyNamingPolicy = JsonNamingPolicy.CamelCase
    };

    private const int MaxSaveAttempts = 3;

    public async Task<IssueNavigateCommandResponse> HandleAsync(
        Guid robotId,
        IssueNavigateCommandRequest request,
        CancellationToken cancellationToken)
    {
        for (var attempt = 1; ; attempt++)
        {
            try
            {
                return await IssueAsync(robotId, request, cancellationToken);
            }
            catch (DbUpdateConcurrencyException) when (attempt < MaxSaveAttempts)
            {
                // Telemetry (several per second) updated the robot row between read and save. Nothing was
                // published yet: drop the stale entities and issue again from a fresh read.
                db.ChangeTracker.Clear();
            }
        }
    }

    /// <summary>
    /// 2026-11-29 (operator): parking, charger and queue points have a heading the robot must stand on; shelves,
    /// INBOUND, OUTBOUND and inspection only need the position. A goal that is no endpoint (a spot on free floor) has
    /// no heading either. Null when the map cannot be read: the robot's own setting decides.
    /// </summary>
    private async Task<bool?> HeadingRequiredAsync(Guid mapVersionId, double x, double y, CancellationToken cancellationToken)
    {
        if (navigation is null || mapVersionId == Guid.Empty)
        {
            return null;
        }

        try
        {
            var endpoints = await navigation.GetEndpointsOnMapAsync(mapVersionId, cancellationToken);
            var match = endpoints
                .Select(e => (e, d: Math.Sqrt(Math.Pow(e.X - x, 2) + Math.Pow(e.Y - y, 2))))
                .Where(p => p.d <= EndpointMatchMeters)
                .OrderBy(p => p.d)
                .Select(p => p.e)
                .FirstOrDefault();
            return match is not null && EndpointHasHeading(match.EndpointType);
        }
        catch (Exception) when (!cancellationToken.IsCancellationRequested)
        {
            return null;
        }
    }

    /// <summary>Endpoint types the robot must arrive on with the endpoint's heading.</summary>
    public static bool EndpointHasHeading(EndpointType type) =>
        type is EndpointType.PARK or EndpointType.CHARGER or EndpointType.QUEUE;

    private async Task<IssueNavigateCommandResponse> IssueAsync(
        Guid robotId,
        IssueNavigateCommandRequest request,
        CancellationToken cancellationToken)
    {
        var robot = await db.Robots.FirstOrDefaultAsync(r => r.Id == robotId, cancellationToken)
            ?? throw new NotFoundException($"Robot '{robotId}' was not found.", "robot_not_found");

        if (!robot.IsEnabled)
        {
            throw new DomainValidationException("Robot is disabled.", "robot_disabled");
        }

        if (!robot.IsOnline)
        {
            throw new DomainValidationException("Robot is offline.", "robot_offline");
        }

        // Traffic-channel messages (EXTEND / RENEW / REVOKE_AUTHORITY) never make the robot busy: they are sent
        // every second while it drives and are acknowledged on their own.
        var hasInFlight = await db.RobotCommands.AnyAsync(
            c => c.RobotId == robotId
                 && c.Type != RobotCommandType.EXTEND_AUTHORITY
                 && c.Type != RobotCommandType.RENEW_AUTHORITY
                 && c.Type != RobotCommandType.REVOKE_AUTHORITY
                 // A RESUME just sent (job resume) must not make the robot look busy for the MOVE that follows it.
                 && c.Type != RobotCommandType.RESUME
                 && (c.Status == RobotCommandStatus.SENT
                     || c.Status == RobotCommandStatus.ACKED
                     || c.Status == RobotCommandStatus.RUNNING),
            cancellationToken);

        if (hasInFlight || robot.CurrentCommandId is not null)
        {
            throw new DomainValidationException("Robot already has an in-flight command.", "robot_busy");
        }

        // RB-03 / RB-04 / RB-08: a held, hand-driven or maintained robot takes no navigation goal.
        if (robot.MotionHeld)
        {
            throw new ConflictException($"Robot {robot.Code} holds motion after a STOP; resume it first.", "robot_motion_held");
        }

        if (robot.HasActiveManualLease(DateTimeOffset.UtcNow))
        {
            throw new ConflictException($"Robot {robot.Code} is being driven by hand ({robot.ManualLeaseHolderName}).", "robot_in_manual_mode");
        }

        if (robot.Status == RobotStatus.MAINTENANCE)
        {
            throw new ConflictException($"Robot {robot.Code} is in maintenance.", "robot_in_maintenance");
        }

        var utcNow = DateTimeOffset.UtcNow;
        var commandId = Guid.NewGuid();
        var frameId = string.IsNullOrWhiteSpace(request.FrameId) ? "map" : request.FrameId.Trim();
        var posePayload = new NavigateToPosePayload
        {
            FrameId = frameId,
            X = request.X,
            Y = request.Y,
            Yaw = request.Yaw,
            Route = request.Route is { } route && !string.IsNullOrWhiteSpace(route.GraphHash)
                ? new RouteGrantPayload
                {
                    GraphHash = route.GraphHash.Trim(),
                    EdgeIds = route.EdgeIds?.ToList() ?? []
                }
                : null,
            Authority = request.Authority,
            TimeoutSeconds = request.TimeoutSeconds is > 0 ? request.TimeoutSeconds : null,
            PositionTolerance = request.PositionTolerance is > 0 ? request.PositionTolerance : null,
            // Cut to the robot's ceiling: a stored speed may predate a lower ceiling (RBT-002 0.30 m/s).
            MaxSpeedMps = (speeds?.Value ?? new WaroTrans.Fleet.Features.RobotOperatingLimits.RobotSpeedOptions())
                .Effective(robot.Code, robot.MaxSpeedMps),
            HeadingRequired = request.HeadingRequired ?? await HeadingRequiredAsync(robot.CurrentMapVersionId, request.X, request.Y, cancellationToken)
        };
        var payloadJson = JsonSerializer.Serialize(posePayload, JsonOptions);

        JobAssignment? assignment = null;
        if (request.JobAssignmentId is { } assignmentId)
        {
            assignment = await db.JobAssignments.FirstOrDefaultAsync(a => a.Id == assignmentId, cancellationToken)
                ?? throw new NotFoundException($"JobAssignment '{assignmentId}' was not found.", "job_assignment_not_found");
            if (assignment.RobotId != robot.Id)
            {
                throw new DomainValidationException(
                    "JobAssignment does not belong to this robot.",
                    "job_assignment_robot_mismatch");
            }

            assignment.EnsureNotEnded();
        }
        else if (request.JobId is { } jobId)
        {
            // An assignment with nothing in flight any more is over: another robot's for this Job (the Job moved on to this
            // robot: the second robot of a payload recovery), or this robot's for another Job (that Job ended without its
            // NAVIGATE closing it). Lab V030 2026-11-30: the failed robot's assignment stayed ACTIVE after its NAVIGATE was
            // cleared by an E-stop; the rescue robot hit the one-active-per-Job index, and after the Job was cancelled every
            // new Job of the failed robot hit the one-active-per-robot index (navigate_rejected).
            var previous = await db.JobAssignments
                .Where(a => (a.JobId == jobId || a.RobotId == robot.Id) && a.Status != JobAssignmentStatus.ENDED)
                .ToListAsync(cancellationToken);
            foreach (var stale in previous)
            {
                // The Job moved from another robot whose move was already told to stop (pause, then reassign): its result
                // may not be back yet, and waiting for it made the new robot hit the one-active-per-Job index.
                var movedAway = stale.JobId == jobId && stale.RobotId != robot.Id;
                var inFlight = await db.RobotCommands.AnyAsync(c => c.JobAssignmentId == stale.Id
                    && (c.Status == RobotCommandStatus.SENT || c.Status == RobotCommandStatus.ACKED || c.Status == RobotCommandStatus.RUNNING)
                    && !(movedAway && db.RobotCommands.Any(stop => stop.Type == RobotCommandType.CANCEL && stop.TargetCommandId == c.Id)),
                    cancellationToken);
                if (!inFlight) stale.TryEnd(AssignmentEndReason.REASSIGNED, utcNow);
            }

            // Ended first, on its own: the unique index must never see both active in one statement batch.
            if (db.ChangeTracker.HasChanges()) await db.SaveChangesAsync(cancellationToken);
            assignment = JobAssignment.CreatePending(jobId, robot.Id, utcNow);
            db.JobAssignments.Add(assignment);
        }

        var command = RobotCommand.CreateNavigate(
            robot.Id,
            commandId,
            payloadJson,
            utcNow,
            assignment?.Id,
            request.JobStepId);

        db.RobotCommands.Add(command);
        robot.ReserveForCommand(commandId, utcNow);

        await db.SaveChangesAsync(cancellationToken);

        var mqttMessage = new RobotCommandMessage
        {
            SchemaVersion = 1,
            MessageId = Guid.NewGuid(),
            CommandId = commandId,
            RobotCode = robot.Code,
            Type = RobotCommandTypes.NavigateToPose,
            IssuedAt = utcNow,
            ExpiresAt = utcNow + RobotCommandMessage.NavigateLifetime,
            JobAssignmentId = assignment?.Id,
            JobStepId = request.JobStepId,
            Payload = JsonSerializer.SerializeToElement(posePayload, JsonOptions)
        };

        // PublishedAt starts the ACK timeout; a broker that cannot be reached fails the command and frees the robot.
        var hasAssignedJob = request.JobId is not null
            || (work is not null && await work.HasAssignedJobAsync(robot.Id, cancellationToken));
        await db.PublishAndStampAsync(publisher, mqttMessage, robot.Id, releasesRobot: true, cancellationToken, keepExecutingOnFailure: hasAssignedJob);

        await events.PublishAsync(
            new RobotCommandLifecycleChanged(
                command.Id,
                robot.Id,
                robot.Code,
                command.Type.ToString(),
                command.Status.ToString(),
                command.JobAssignmentId,
                command.JobStepId,
                null,
                null,
                RobotCommandLifecycleChanged.Phases.Issued),
            cancellationToken);

        return new IssueNavigateCommandResponse(
            command.Id,
            robot.Id,
            robot.Code,
            command.Status,
            command.JobAssignmentId,
            command.JobStepId);
    }
}
