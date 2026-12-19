using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.Logging;
using WaroTrans.BuildingBlocks.Exceptions;
using WaroTrans.BuildingBlocks.Mqtt;
using WaroTrans.BuildingBlocks.Mqtt.Messages;
using WaroTrans.Fleet.Contracts;
using WaroTrans.Fleet.Entities;
using WaroTrans.Fleet.Features.DispatchRobot;
using WaroTrans.Fleet.Features.IssueCancelCommand;
using WaroTrans.Fleet.Features.IssueNavigateCommand;
using WaroTrans.Fleet.Persistence;

namespace WaroTrans.Fleet.Services;

public sealed class FleetModuleApi(
    FleetDbContext db,
    IssueNavigateCommandHandler issueNavigateCommandHandler,
    IssueCancelCommandHandler issueCancelCommandHandler,
    WaroTrans.Fleet.Features.RobotControl.RobotControlService robotControl,
    IMqttRobotInteractionPublisher interactionPublisher,
    WaroTrans.Fleet.Features.Dispatch.DispatchService dispatch,
    ILogger<FleetModuleApi> logger,
    WaroTrans.Fleet.Features.Positioning.RobotPositioningService positioning,
    WaroTrans.Fleet.Features.Charging.RobotChargingService? charging = null) : IFleetModule
{
    public async Task<DateTimeOffset?> GetLastStopIssuedAtAsync(Guid robotId, CancellationToken cancellationToken = default) =>
        await db.RobotCommands.AsNoTracking()
            .Where(c => c.RobotId == robotId && c.Type == WaroTrans.Fleet.Enums.RobotCommandType.STOP)
            .OrderByDescending(c => c.IssuedAt)
            .Select(c => (DateTimeOffset?)c.IssuedAt)
            .FirstOrDefaultAsync(cancellationToken);

    public async Task<bool> WasNavigationCancelSentAsync(Guid robotId, Guid navigateCommandId, CancellationToken cancellationToken = default) =>
        await db.RobotCommands.AsNoTracking()
            .AnyAsync(c => c.RobotId == robotId && c.Type == WaroTrans.Fleet.Enums.RobotCommandType.CANCEL
                           && c.TargetCommandId == navigateCommandId, cancellationToken);

    public async Task<RobotChargingSnapshot> StartChargingAsync(Guid robotId, Guid? jobId, CancellationToken cancellationToken = default) =>
        ToSnapshot(await Charging().StartAsync(robotId, jobId, cancellationToken));

    public async Task<RobotChargingSnapshot> EndChargingAsync(Guid robotId, bool force, CancellationToken cancellationToken = default) =>
        ToSnapshot(await Charging().EndAsync(robotId, force, cancellationToken));

    public async Task<RobotChargingSnapshot> GetChargingAsync(Guid robotId, CancellationToken cancellationToken = default) =>
        ToSnapshot(await Charging().GetAsync(robotId, cancellationToken));

    private WaroTrans.Fleet.Features.Charging.RobotChargingService Charging() =>
        charging ?? throw new InvalidOperationException("Robot charging is not registered.");

    private static RobotChargingSnapshot ToSnapshot(WaroTrans.Fleet.Features.Charging.RobotChargingResponse r) =>
        new(r.RobotId, r.RobotCode, r.Status, r.BatteryPercent, r.ChargingSince, r.ChargeFullAt, r.FullPercent);

    public Task<IReadOnlySet<Guid>> GetPositioningRobotIdsAsync(CancellationToken cancellationToken = default) =>
        positioning.LiveRobotIdsAsync(cancellationToken);

    public Task<IReadOnlySet<Guid>> GetPositioningTargetsAsync(Guid mapVersionId, CancellationToken cancellationToken = default) =>
        positioning.LiveTargetsAsync(mapVersionId, cancellationToken);

    public Task<Guid?> GetRecentPositioningTargetAsync(Guid robotId, TimeSpan within, CancellationToken cancellationToken = default) =>
        positioning.RecentTargetAsync(robotId, within, cancellationToken);

    public Task<Guid> StartReturnToParkAsync(Guid robotId, Guid endpointId, double x, double y, double yaw, CancellationToken cancellationToken = default) =>
        positioning.StartReturnToParkAsync(robotId, endpointId, x, y, yaw, cancellationToken);

    public Task<PositioningYield> YieldPositioningAsync(Guid robotId, Guid jobId, CancellationToken cancellationToken = default) =>
        positioning.YieldAsync(robotId, jobId, cancellationToken);

    public Task<int> SettlePositioningAsync(CancellationToken cancellationToken = default) =>
        positioning.SettleAsync(cancellationToken);

    public Task<IReadOnlyList<DispatchCandidate>> EvaluateDispatchAsync(DispatchQuery query, CancellationToken cancellationToken = default) =>
        dispatch.EvaluateAsync(query, cancellationToken);

    public Task RecordDispatchDecisionAsync(DispatchDecisionRecord record, CancellationToken cancellationToken = default) =>
        dispatch.RecordAsync(record, cancellationToken);

    public Task<IReadOnlyList<DispatchDecisionView>> GetDispatchDecisionsAsync(Guid jobId, CancellationToken cancellationToken = default) =>
        dispatch.ListAsync(jobId, cancellationToken);

    public async Task<RobotSnapshot?> GetRobotAsync(Guid robotId, CancellationToken cancellationToken = default)
    {
        var robot = await db.Robots.AsNoTracking().FirstOrDefaultAsync(r => r.Id == robotId, cancellationToken);
        return robot is null ? null : ToSnapshot(robot);
    }

    public async Task<IReadOnlyList<Guid>> GetRecentJobIdsAsync(Guid robotId, int take, CancellationToken cancellationToken = default) =>
        await db.JobAssignments
            .AsNoTracking()
            .Where(a => a.RobotId == robotId)
            .GroupBy(a => a.JobId)
            .Select(g => new { JobId = g.Key, LastAssignedAt = g.Max(a => a.AssignedAt) })
            .OrderByDescending(x => x.LastAssignedAt)
            .Take(take)
            .Select(x => x.JobId)
            .ToListAsync(cancellationToken);

    public async Task<FleetCapacity> GetCapacityAsync(Guid mapVersionId, CancellationToken cancellationToken = default)
    {
        var robots = await db.Robots.AsNoTracking()
            .Where(r => r.CurrentMapVersionId == mapVersionId && r.IsEnabled)
            .Select(r => new { r.MaxContainers, r.MaxPayloadKg })
            .ToListAsync(cancellationToken);
        return new FleetCapacity(
            robots.Count > 0 ? robots.Max(r => WaroTrans.BuildingBlocks.RobotLoad.EffectiveMaxContainers(r.MaxContainers)) : null,
            robots.Count > 0 && robots.All(r => r.MaxPayloadKg is not null) ? robots.Max(r => r.MaxPayloadKg) : null);
    }

    public async Task<RobotCommandSummary?> GetLatestCommandAsync(Guid robotId, CancellationToken cancellationToken = default) =>
        await db.RobotCommands
            .AsNoTracking()
            .Where(c => c.RobotId == robotId)
            .OrderByDescending(c => c.IssuedAt)
            .Select(c => new RobotCommandSummary(c.Id, c.Type.ToString(), c.Status.ToString(), c.IssuedAt, c.AckedAt, c.CompletedAt))
            .FirstOrDefaultAsync(cancellationToken);

    public async Task<RobotCommandSummary?> GetLatestHoldCommandAsync(Guid robotId, CancellationToken cancellationToken = default) =>
        await db.RobotCommands
            .AsNoTracking()
            .Where(c => c.RobotId == robotId && (c.Type == WaroTrans.Fleet.Enums.RobotCommandType.STOP || c.Type == WaroTrans.Fleet.Enums.RobotCommandType.RESUME))
            .OrderByDescending(c => c.IssuedAt)
            .Select(c => new RobotCommandSummary(c.Id, c.Type.ToString(), c.Status.ToString(), c.IssuedAt, c.AckedAt, c.CompletedAt))
            .FirstOrDefaultAsync(cancellationToken);

    /// <summary>A robot held this way cannot be driving the NAVIGATE it still reports: cancel that one after this grace.</summary>
    private static readonly TimeSpan HeldOrphanGrace = TimeSpan.FromSeconds(1);

    public async Task<bool> CancelClosedCommandOfHeldRobotAsync(Guid robotId, CancellationToken cancellationToken = default)
    {
        var robot = await db.Robots.AsNoTracking().FirstOrDefaultAsync(r => r.Id == robotId, cancellationToken);
        if (robot is not { IsOnline: true, CurrentCommandId: { } reported })
        {
            return false;
        }

        var held = robot.MotionHeld
                   || await GetLatestHoldCommandAsync(robotId, cancellationToken) is { Type: "STOP", Status: "COMPLETED" };
        return held && await issueCancelCommandHandler.CancelOrphanAsync(robotId, reported, cancellationToken, HeldOrphanGrace);
    }

    public async Task<IReadOnlyList<IdleRobot>> GetIdleRobotsAsync(CancellationToken cancellationToken = default)
    {
        var now = DateTimeOffset.UtcNow;
        var robots = (await db.Robots.AsNoTracking()
                .Where(r => r.IsEnabled && r.IsOnline && r.Status == WaroTrans.Fleet.Enums.RobotStatus.AVAILABLE && !r.MotionHeld)
                // A robot that reports a fault (a broken drive) is no idle robot to send home or out of the way: it refuses
                // every drive, and was sent again and again (Fault Injection Lab PR-01 on a real robot, 2026-12-04).
                .Where(r => r.ErrorCode == null || r.ErrorCode == "")
                .ToListAsync(cancellationToken))
            .Where(r => !r.HasActiveManualLease(now))
            .ToList();
        var ids = robots.Select(r => r.Id).ToList();
        var last = await db.RobotCommands.AsNoTracking()
            .Where(c => ids.Contains(c.RobotId))
            .GroupBy(c => c.RobotId)
            .Select(g => new { RobotId = g.Key, At = g.Max(c => c.IssuedAt) })
            .ToDictionaryAsync(x => x.RobotId, x => x.At, cancellationToken);
        return robots.Select(r => new IdleRobot(ToSnapshot(r), last.TryGetValue(r.Id, out var at) ? at : null)).ToList();
    }

    public async Task<IReadOnlyList<RobotSnapshot>> GetRobotsOnMapAsync(Guid mapVersionId, CancellationToken cancellationToken = default) =>
        (await db.Robots.AsNoTracking()
            .Where(r => r.IsOnline && r.CurrentMapVersionId == mapVersionId)
            .ToListAsync(cancellationToken))
        .Select(ToSnapshot)
        .ToList();

    public async Task<IReadOnlyList<RobotSnapshot>> GetEnabledRobotsAsync(CancellationToken cancellationToken = default) =>
        (await db.Robots.AsNoTracking().Where(r => r.IsEnabled).ToListAsync(cancellationToken))
        .Select(ToSnapshot)
        .ToList();

    public async Task<IReadOnlyList<RobotSnapshot>> GetDispatchCandidatesAsync(
        Guid mapVersionId,
        CancellationToken cancellationToken = default)
    {
        // FL-01: the same eligibility and score as EvaluateDispatchAsync, eligible robots only.
        var evaluated = await dispatch.EvaluateAsync(new DispatchQuery(mapVersionId, null, null, new HashSet<Guid>()), cancellationToken);
        var eligible = evaluated.Where(c => c.Eligible).Select(c => c.RobotId).ToList();
        var robots = await db.Robots.AsNoTracking().Where(r => eligible.Contains(r.Id)).ToDictionaryAsync(r => r.Id, cancellationToken);
        return eligible.Select(id => ToSnapshot(robots[id])).ToList();
    }

    public async Task<Guid> NavigateAsync(
        Guid robotId,
        double x,
        double y,
        double yaw,
        Guid jobId,
        Guid jobStepId,
        CancellationToken cancellationToken = default,
        RouteGrantSnapshot? route = null,
        double? timeoutSeconds = null,
        double? positionTolerance = null)
    {
        // JobId without JobAssignmentId: Fleet records one assignment per navigate command
        // (ended by its RESULT). The Job keeps its robot in WorkflowExecution (assignedRobotId).
        // The handler retries the telemetry/command race on the robot row itself.
        RouteGrantPayload? routePayload = route is null
            ? null
            : new RouteGrantPayload
            {
                GraphHash = route.GraphHash,
                EdgeIds = route.EdgeIds.ToList()
            };
        var response = await issueNavigateCommandHandler.HandleAsync(
            robotId,
            new IssueNavigateCommandRequest(x, y, yaw, "map", jobId, null, jobStepId, routePayload, TimeoutSeconds: timeoutSeconds,
                PositionTolerance: positionTolerance),
            cancellationToken);
        return response.CommandId;
    }

    public async Task<bool> CancelNavigationAsync(
        Guid robotId,
        Guid navigateCommandId,
        CancellationToken cancellationToken = default)
    {
        try
        {
            await issueCancelCommandHandler.HandleAsync(
                robotId, new IssueCancelCommandRequest(navigateCommandId), cancellationToken);
            return true;
        }
        catch (AppException ex)
        {
            logger.LogWarning(
                "CANCEL of navigate {CommandId} on robot {RobotId} not sent: {Code} {Message}",
                navigateCommandId, robotId, ex.Code, ex.Message);
            return false;
        }
    }

    public async Task RequestHumanInteractionAsync(
        Guid robotId,
        Guid jobId,
        Guid jobStepId,
        string interactionType,
        Guid containerId,
        Guid endpointId,
        CancellationToken cancellationToken = default)
    {
        var robot = await db.Robots.AsNoTracking().FirstOrDefaultAsync(r => r.Id == robotId, cancellationToken)
            ?? throw new NotFoundException($"Robot '{robotId}' was not found.", "robot_not_found");
        await PublishInteractionAsync(robot, jobId, jobStepId, interactionType, containerId, endpointId,
            Guid.NewGuid(), null, null, cancellationToken);
    }

    public async Task<bool> ArmHandoverStopButtonAsync(
        Guid robotId, Guid jobId, Guid jobStepId, string interactionType, Guid containerId, Guid endpointId,
        Guid requestId, RobotHandoverStop handoverStop, CancellationToken cancellationToken = default)
    {
        var robot = await db.Robots.AsNoTracking().FirstOrDefaultAsync(item => item.Id == robotId, cancellationToken);
        if (robot is not { IsEnabled: true, IsOnline: true }
            || robot.Capabilities?.Split(',').Contains(RobotHandoverStop.Capability, StringComparer.Ordinal) != true)
            return false;
        await PublishInteractionAsync(robot, jobId, jobStepId, interactionType, containerId, endpointId,
            requestId, handoverStop, null, cancellationToken);
        return true;
    }

    public async Task<bool> ArmRecoveryButtonAsync(
        Guid robotId, Guid jobId, Guid moveStepId, Guid containerId, Guid endpointId,
        Guid requestId, RobotRecoveryTransfer recoveryTransfer, CancellationToken cancellationToken = default)
    {
        var robot = await db.Robots.AsNoTracking().FirstOrDefaultAsync(item => item.Id == robotId, cancellationToken);
        if (robot is not { IsEnabled: true, IsOnline: true }
            || robot.Capabilities?.Split(',').Contains(RobotRecoveryTransfer.Capability, StringComparer.Ordinal) != true)
            return false;
        await PublishInteractionAsync(robot, jobId, moveStepId, RobotRecoveryTransfer.InteractionType, containerId, endpointId,
            requestId, null, recoveryTransfer, cancellationToken);
        return true;
    }

    private async Task PublishInteractionAsync(
        Robot robot, Guid jobId, Guid jobStepId, string interactionType, Guid containerId, Guid endpointId,
        Guid requestId, RobotHandoverStop? handoverStop, RobotRecoveryTransfer? recoveryTransfer, CancellationToken cancellationToken)
    {
        await interactionPublisher.PublishRequestAsync(
            new RobotInteractionRequestMessage
            {
                SchemaVersion = 1,
                MessageId = requestId,
                RobotCode = robot.Code,
                JobId = jobId,
                JobStepId = jobStepId,
                InteractionType = interactionType,
                ContainerId = containerId,
                EndpointId = endpointId,
                SentAt = DateTimeOffset.UtcNow,
                HandoverStop = handoverStop,
                RecoveryTransfer = recoveryTransfer
            },
            cancellationToken);

        logger.LogInformation(
            "Armed HUMAN_INTERACTION {InteractionType} on robot {RobotCode} for jobStepId={JobStepId}",
            interactionType,
            robot.Code,
            jobStepId);
    }

    public async Task<bool> PublishIndicatorAsync(
        Guid robotId, string? state, string? reason, int ttlSeconds, CancellationToken cancellationToken = default)
    {
        var robot = await db.Robots.AsNoTracking().FirstOrDefaultAsync(item => item.Id == robotId, cancellationToken);
        if (robot is not { IsEnabled: true, IsOnline: true })
            return false;
        await interactionPublisher.PublishIndicatorAsync(
            new RobotIndicatorMessage
            {
                RobotCode = robot.Code, State = state, Reason = reason, TtlSeconds = ttlSeconds, SentAt = DateTimeOffset.UtcNow
            },
            cancellationToken);
        return true;
    }

    public async Task PublishInteractionResultAsync(
        Guid robotId,
        Guid jobStepId,
        Guid confirmMessageId,
        bool accepted,
        string? reasonCode,
        CancellationToken cancellationToken = default)
    {
        var robot = await db.Robots.AsNoTracking().FirstOrDefaultAsync(r => r.Id == robotId, cancellationToken)
            ?? throw new NotFoundException($"Robot '{robotId}' was not found.", "robot_not_found");

        await interactionPublisher.PublishResultAsync(
            new RobotInteractionResultMessage
            {
                SchemaVersion = 1,
                MessageId = Guid.NewGuid(),
                RobotCode = robot.Code,
                JobStepId = jobStepId,
                ConfirmMessageId = confirmMessageId,
                Accepted = accepted,
                ReasonCode = reasonCode,
                ProcessedAt = DateTimeOffset.UtcNow
            },
            cancellationToken);
    }

    public async Task<Guid?> StopRobotAsync(Guid robotId, string mode, string? reason, CancellationToken cancellationToken = default)
    {
        try
        {
            return (await robotControl.StopAsync(robotId, mode, reason, cancellationToken)).CommandId;
        }
        catch (AppException ex)
        {
            logger.LogWarning("STOP for robot {RobotId} not sent: {Code} {Message}", robotId, ex.Code, ex.Message);
            return null;
        }
    }

    public async Task<Guid?> LocalizeRobotAtEndpointAsync(Guid robotId, Guid endpointId, CancellationToken cancellationToken = default)
    {
        try
        {
            return await robotControl.LocalizeAsync(robotId, endpointId, cancellationToken);
        }
        catch (AppException ex)
        {
            logger.LogWarning("LOCALIZE for robot {RobotId} not sent: {Code} {Message}", robotId, ex.Code, ex.Message);
            return null;
        }
    }

    public Task<int> ClearOpenCommandsAsync(Guid robotId, Guid? keep, string reason, CancellationToken cancellationToken = default) =>
        robotControl.ClearOpenCommandsAsync(robotId, keep, reason, cancellationToken);

    public async Task<Guid?> StepBackAndTurnAsync(
        Guid robotId, double distanceMeters, double turnRadians, string reason, CancellationToken cancellationToken = default,
        double thenBackMeters = 0)
    {
        try
        {
            return await robotControl.StepBackAsync(robotId, distanceMeters, reason, cancellationToken, allowWhileCommand: true, turnRadians,
                thenBackMeters);
        }
        catch (AppException ex)
        {
            logger.LogWarning("STEP_BACK for robot {RobotId} not sent: {Code} {Message}", robotId, ex.Code, ex.Message);
            return null;
        }
    }

    public async Task<Guid?> StepBackAsync(Guid robotId, double distanceMeters, string reason, CancellationToken cancellationToken = default)
    {
        try
        {
            return await robotControl.StepBackAsync(robotId, distanceMeters, reason, cancellationToken, allowWhileCommand: true);
        }
        catch (AppException ex)
        {
            logger.LogWarning("STEP_BACK for robot {RobotId} not sent: {Code} {Message}", robotId, ex.Code, ex.Message);
            return null;
        }
    }

    public async Task<Guid?> NotifyAsync(NotifyCommandRequest request, CancellationToken cancellationToken = default)
    {
        try
        {
            return await robotControl.NotifyAsync(request, cancellationToken);
        }
        catch (AppException ex)
        {
            logger.LogWarning("NOTIFY {Purpose} for robot {RobotId} not sent: {Code} {Message}", request.Purpose, request.RobotId, ex.Code, ex.Message);
            return null;
        }
    }

    public async Task<Guid?> SetManualRescueAsync(Guid robotId, bool active, string? reason, CancellationToken cancellationToken = default)
    {
        try
        {
            return await robotControl.ManualRescueAsync(robotId, active, reason, cancellationToken);
        }
        catch (AppException ex)
        {
            logger.LogWarning("MANUAL_RESCUE {Active} for robot {RobotId} not sent: {Code} {Message}", active, robotId, ex.Code, ex.Message);
            return null;
        }
    }

    public async Task<RobotCommandResultSummary?> GetCommandResultAsync(Guid commandId, CancellationToken cancellationToken = default)
    {
        var c = await db.RobotCommands.AsNoTracking()
            .Where(x => x.Id == commandId)
            .Select(x => new { x.Status, x.Outcome, x.ErrorCode, x.ResultJson })
            .FirstOrDefaultAsync(cancellationToken);
        return c is null ? null : new RobotCommandResultSummary(c.Status.ToString(), c.Outcome, c.ErrorCode, c.ResultJson);
    }

    public async Task<(string Status, string? Outcome)?> GetCommandStatusAsync(Guid commandId, CancellationToken cancellationToken = default)
    {
        var c = await db.RobotCommands.AsNoTracking()
            .Where(x => x.Id == commandId)
            .Select(x => new { x.Status, x.Outcome })
            .FirstOrDefaultAsync(cancellationToken);
        return c is null ? null : (c.Status.ToString(), c.Outcome);
    }

    public async Task StartRecoveryMaintenanceAsync(Guid robotId, string reason, CancellationToken cancellationToken = default)
    {
        try
        {
            await robotControl.StartMaintenanceAsync(robotId, reason, cancellationToken);
        }
        catch (WaroTrans.BuildingBlocks.Exceptions.ConflictException ex) when (ex.Code == "robot_in_maintenance")
        {
        }
    }

    public async Task<Guid?> ResumeRobotAsync(Guid robotId, CancellationToken cancellationToken = default)
    {
        try
        {
            return (await robotControl.ResumeAsync(robotId, cancellationToken, fromJobResume: true)).CommandId;
        }
        catch (AppException ex)
        {
            logger.LogWarning("RESUME for robot {RobotId} not sent: {Code} {Message}", robotId, ex.Code, ex.Message);
            return null;
        }
    }

    public async Task SyncRobotJobOccupancyAsync(Guid robotId, bool hasAssignedJob, CancellationToken cancellationToken = default)
    {
        const int maxAttempts = 5;
        for (var attempt = 1; ; attempt++)
        {
            try
            {
                var robot = await db.Robots.FirstOrDefaultAsync(r => r.Id == robotId, cancellationToken);
                if (robot is null)
                {
                    return;
                }

                var now = DateTimeOffset.UtcNow;
                if (!robot.SyncJobOccupancy(hasAssignedJob, now))
                {
                    return;
                }

                await db.SaveChangesAsync(cancellationToken);
                return;
            }
            catch (DbUpdateConcurrencyException) when (attempt < maxAttempts)
            {
                db.ChangeTracker.Clear();
            }
        }
    }

    private static RobotSnapshot ToSnapshot(Robot r) => new(
        r.Id,
        r.Code,
        r.WarehouseId,
        r.CurrentMapVersionId,
        r.Status,
        r.IsEnabled,
        r.IsOnline,
        r.LocalizationStatus,
        r.NavigationStatus,
        // HW-04: never measured = unknown, not 0 %.
        r.BatteryMeasuredAt is null ? null : r.BatteryPercent,
        r.LastTelemetryAt,
        r.PoseX,
        r.PoseY,
        r.PoseYaw,
        r.MotionHeld,
        r.HasActiveManualLease(DateTimeOffset.UtcNow),
        r.BatteryMeasuredAt,
        r.MaxContainers,
        r.Capabilities?.Split(',', StringSplitOptions.RemoveEmptyEntries),
        string.IsNullOrWhiteSpace(r.ErrorCode) ? null : r.ErrorCode,
        r.MinDispatchBatteryPercent);
}
