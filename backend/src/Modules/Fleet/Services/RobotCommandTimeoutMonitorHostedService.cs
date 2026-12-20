using System.Text.Json;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Hosting;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Options;
using WaroTrans.BuildingBlocks.Mqtt;
using WaroTrans.BuildingBlocks.Abstractions;
using WaroTrans.BuildingBlocks.Options;
using WaroTrans.Fleet.Contracts;
using WaroTrans.Fleet.Enums;
using WaroTrans.Fleet.Features.IssueCancelCommand;
using WaroTrans.BuildingBlocks.IntegrationEvents;
using WaroTrans.Fleet.IntegrationEvents;
using WaroTrans.Fleet.Persistence;
using WaroTrans.Fleet.Traffic;

namespace WaroTrans.Fleet.Services;

public sealed class RobotCommandTimeoutMonitorHostedService(
    IServiceScopeFactory scopeFactory,
    IOptions<MqttOptions> mqttOptions,
    RobotIngressGate ingressGate,
    MqttLinkHealth linkHealth,
    ILogger<RobotCommandTimeoutMonitorHostedService> logger) : BackgroundService
{
    /// <summary>Time for the robot to cancel its goal at timeoutSeconds and get the RESULT back.</summary>
    private const double ResultGraceSeconds = 30;

    /// <summary>
    /// Seconds each in-flight NAVIGATE spent waiting for traffic behind a healthy robot. That wait is not the robot's
    /// fault and does not count against its RESULT deadline (the gateway pauses its own timeoutSeconds the same way).
    /// </summary>
    private readonly Dictionary<Guid, double> _trafficWaitSeconds = [];

    private DateTimeOffset? _lastTick;

    /// <summary>When this Host process started: a RESULT sent before that may have gone nowhere.</summary>
    private static readonly DateTimeOffset HostStartedAt = DateTimeOffset.UtcNow;

    /// <summary>N10: the error code of a NAVIGATE whose RESULT was lost while the Host was down.</summary>
    public const string ResultLostCode = "COMMAND_RESULT_LOST";

    /// <summary>The broker had this long, link up, to hand over what it kept for the Host (persistent session).</summary>
    private const double ResultLostAfterStartSeconds = 30;

    /// <summary>The robot must say it is not navigating this long before its NAVIGATE is judged finished unseen.</summary>
    private const double ResultLostIdleSeconds = 10;

    private readonly Dictionary<Guid, DateTimeOffset> _idleSince = [];

    protected override async Task ExecuteAsync(CancellationToken stoppingToken)
    {
        while (!stoppingToken.IsCancellationRequested)
        {
            try
            {
                await TickAsync(stoppingToken).ConfigureAwait(false);
            }
            catch (OperationCanceledException) when (stoppingToken.IsCancellationRequested)
            {
                break;
            }
            catch (Exception ex)
            {
                logger.LogError(ex, "Robot command timeout monitor tick failed");
            }

            try
            {
                await Task.Delay(TimeSpan.FromSeconds(1), stoppingToken).ConfigureAwait(false);
            }
            catch (OperationCanceledException) when (stoppingToken.IsCancellationRequested)
            {
                break;
            }
        }
    }

    /// <summary>
    /// Adds this tick's time to every open NAVIGATE whose robot waits in traffic behind a healthy robot, or to every open
    /// NAVIGATE while the Host's own broker link is down (<paramref name="linkDown"/>): the RESULT may well have been sent.
    /// </summary>
    private async Task CountTrafficWaitsAsync(IServiceScope scope, DateTimeOffset utcNow, CancellationToken cancellationToken,
        bool linkDown = false)
    {
        var elapsed = _lastTick is { } last ? Math.Clamp((utcNow - last).TotalSeconds, 0, 10) : 0;
        _lastTick = utcNow;
        var db = scope.ServiceProvider.GetRequiredService<FleetDbContext>();
        var open = await db.RobotCommands.AsNoTracking()
            .Where(c => c.Type == RobotCommandType.NAVIGATE_TO_POSE
                        && (c.Status == RobotCommandStatus.ACKED || c.Status == RobotCommandStatus.RUNNING))
            .Select(c => new { c.Id, c.RobotId })
            .ToListAsync(cancellationToken);
        foreach (var gone in _trafficWaitSeconds.Keys.Except(open.Select(c => c.Id)).ToList())
        {
            _trafficWaitSeconds.Remove(gone);
        }

        if (elapsed <= 0 || open.Count == 0)
        {
            return;
        }

        HashSet<Guid> waiting;
        if (linkDown)
        {
            waiting = open.Select(c => c.RobotId).ToHashSet();
        }
        else if (scope.ServiceProvider.GetService<WaroTrans.Fleet.Traffic.ISegmentedTrafficCoordinator>() is { } traffic)
        {
            waiting = TrafficWaiters(await traffic.GetTrafficSnapshotAsync(cancellationToken));
        }
        else
        {
            return;
        }

        foreach (var command in open.Where(c => waiting.Contains(c.RobotId)))
        {
            _trafficWaitSeconds[command.Id] = _trafficWaitSeconds.GetValueOrDefault(command.Id) + elapsed;
        }
    }

    /// <summary>
    /// Robots waiting for another robot (queued, stopped at the end of what they hold, or refused for a wait-for cycle).
    /// No coordination wait runs down a command's timeout: a cycle is resolved by the Job engine (one robot gives way)
    /// and surfaced to operators, never by failing the Job of the robot that happened to ask second. The robot gateway
    /// pauses its own deadline for the same holds (semantic_traffic_client.waiting_behind_traffic).
    /// </summary>
    public static HashSet<Guid> TrafficWaiters(WaroTrans.Fleet.Traffic.TrafficSnapshot snapshot)
    {
        var none = WaroTrans.Fleet.Traffic.TrafficWaitingReason.None;
        var set = snapshot.Waits.Select(w => w.RobotId).ToHashSet();
        set.UnionWith(snapshot.Robots
            .Where(r => r.WaitingReason != none)
            .Select(r => r.RobotId));
        return set;
    }

    /// <summary>
    /// N10, Host restart mid-trip. A NAVIGATE the robot finished while the Host was down sent its RESULT to nobody when the
    /// broker keeps no session for the Host (local/lab broker: Mqtt:PersistentSession off), so the MOVE step stayed
    /// EXECUTING until the RESULT timeout (10 min) failed it. Here: a NAVIGATE acknowledged before this Host started,
    /// whose robot is online with fresh telemetry, not navigating, not held, not waiting in traffic, for
    /// <see cref="ResultLostIdleSeconds"/>, once the Host has been up and linked <see cref="ResultLostAfterStartSeconds"/>
    /// (a kept RESULT would have arrived): CANCEL is sent (in case the robot does still run it) and the command ends
    /// ABORTED with <see cref="ResultLostCode"/>. The Job pauses on it and WorkflowExecution resumes it on the same robot,
    /// which drives the MOVE again (already at the goal: it ends at once).
    /// </summary>
    private async Task EndResultsLostAcrossRestartAsync(IServiceScope scope, DateTimeOffset utcNow, CancellationToken cancellationToken)
    {
        if ((utcNow - HostStartedAt).TotalSeconds < ResultLostAfterStartSeconds)
        {
            return;
        }

        var db = scope.ServiceProvider.GetRequiredService<FleetDbContext>();
        var open = await db.RobotCommands
            .Where(c => c.Type == RobotCommandType.NAVIGATE_TO_POSE
                        && (c.Status == RobotCommandStatus.ACKED || c.Status == RobotCommandStatus.RUNNING)
                        && c.AckedAt != null && c.AckedAt < HostStartedAt)
            .ToListAsync(cancellationToken);
        foreach (var gone in _idleSince.Keys.Except(open.Select(c => c.Id)).ToList())
        {
            _idleSince.Remove(gone);
        }

        if (open.Count == 0)
        {
            return;
        }

        var waiters = scope.ServiceProvider.GetService<ISegmentedTrafficCoordinator>() is { } traffic
            ? TrafficWaiters(await traffic.GetTrafficSnapshotAsync(cancellationToken))
            : [];
        foreach (var command in open)
        {
            var robot = await db.Robots.FirstOrDefaultAsync(r => r.Id == command.RobotId, cancellationToken);
            var idle = robot is { IsOnline: true, MotionHeld: false }
                       && robot.LastTelemetryAt is { } seen && (utcNow - seen).TotalSeconds <= 5
                       && robot.NavigationStatus is not (NavigationStatus.NAVIGATING or NavigationStatus.PAUSED) and not null
                       && !waiters.Contains(robot.Id);
            if (!idle)
            {
                _idleSince.Remove(command.Id);
                continue;
            }

            var since = _idleSince.TryGetValue(command.Id, out var at) ? at : _idleSince[command.Id] = utcNow;
            if ((utcNow - since).TotalSeconds < ResultLostIdleSeconds)
            {
                continue;
            }

            try
            {
                await scope.ServiceProvider.GetRequiredService<IssueCancelCommandHandler>().HandleAsync(
                    command.RobotId, new IssueCancelCommandRequest(command.Id), cancellationToken);
            }
            catch (Exception ex) when (ex is not OperationCanceledException)
            {
                logger.LogInformation("CANCEL of command {CommandId} whose RESULT was lost not sent: {Reason}", command.Id, ex.Message);
            }

            var aborted = await scope.ServiceProvider.GetRequiredService<InFlightCommandAborter>()
                .AbortAsync(robot!, ResultLostCode, utcNow, cancellationToken, onlyCommandId: command.Id);
            await db.SaveChangesAsync(cancellationToken);
            _idleSince.Remove(command.Id);
            if (aborted > 0)
            {
                logger.LogWarning(
                    "Robot {RobotCode}: NAVIGATE {CommandId} acked before the Host restart, robot {NavStatus} for {Seconds:F0} s and no RESULT: "
                    + "ended as {Code}; the trip goes on on the same robot",
                    robot!.Code, command.Id, robot.NavigationStatus, (utcNow - since).TotalSeconds, ResultLostCode);
            }
        }
    }

    /// <summary>A command closed this long ago whose traffic grant is still there: nobody is going to give it back.</summary>
    public static readonly TimeSpan ClosedCommandGrantGrace = TimeSpan.FromSeconds(3);

    /// <summary>
    /// Last line of defence behind the result handler: a traffic grant (or a place in a queue) that belongs to a NAVIGATE /
    /// STEP_BACK this backend has closed is given back, whatever the reason it was left. Left there, every later move of
    /// that robot is refused AUTHORITY_ALREADY_HELD and the other robot waits behind it (prod 2026-12-20, three times in an
    /// afternoon; only a Host restart or a reboot of the robot ended it). Needs proof that the robot stands: online, fresh
    /// localized telemetry, not navigating. A robot that still drives the closed command is sent CANCEL elsewhere
    /// (<see cref="IssueCancelCommandHandler.CancelOrphanAsync"/>) and comes here once it stands.
    /// </summary>
    private async Task ReleaseGrantsOfClosedCommandsAsync(IServiceScope scope, DateTimeOffset utcNow, CancellationToken cancellationToken)
    {
        if (scope.ServiceProvider.GetService<ISegmentedTrafficCoordinator>() is not { } traffic)
        {
            return;
        }

        var holding = (await traffic.GetTrafficSnapshotAsync(cancellationToken)).Robots
            .Where(r => r.ActiveCommandId is not null && r.Phase != TrafficRobotPhase.Quarantined)
            .ToDictionary(r => r.ActiveCommandId!.Value, r => r.RobotId);
        if (holding.Count == 0)
        {
            return;
        }

        var db = scope.ServiceProvider.GetRequiredService<FleetDbContext>();
        var ids = holding.Keys.ToList();
        var closedBefore = utcNow - ClosedCommandGrantGrace;
        var closed = await db.RobotCommands.AsNoTracking()
            .Where(c => ids.Contains(c.Id)
                        && c.Status != RobotCommandStatus.SENT && c.Status != RobotCommandStatus.ACKED && c.Status != RobotCommandStatus.RUNNING
                        && c.CompletedAt != null && c.CompletedAt < closedBefore)
            .Select(c => new { c.Id, c.RobotId, c.Status, c.ErrorCode })
            .ToListAsync(cancellationToken);
        foreach (var command in closed)
        {
            var robot = await db.Robots.AsNoTracking().FirstOrDefaultAsync(r => r.Id == command.RobotId, cancellationToken);
            if (robot is null || holding[command.Id] != robot.Id || !StandsWhereItSays(robot, utcNow))
            {
                continue;
            }

            var released = await traffic.ReleaseClosedCommandAsync(robot.Id, command.Id, robot.PoseX, robot.PoseY, cancellationToken);
            if (released.Ok)
            {
                logger.LogWarning(
                    "Robot {RobotCode}: command {CommandId} is closed ({Status}/{ErrorCode}) but its traffic grant was still held: given back",
                    robot.Code, command.Id, command.Status, command.ErrorCode);
            }
        }
    }

    /// <summary>Online, localized, telemetry not older than 2 s, and not navigating: its pose is where its body stands.</summary>
    public static bool StandsWhereItSays(WaroTrans.Fleet.Entities.Robot robot, DateTimeOffset utcNow) =>
        robot.IsOnline
        && robot.LocalizationStatus == LocalizationStatus.LOCALIZED
        && robot.LastTelemetryAt is { } seen && utcNow - seen <= TimeSpan.FromSeconds(2)
        && robot.NavigationStatus != NavigationStatus.NAVIGATING;

    private async Task TickAsync(CancellationToken cancellationToken)
    {
        if (!ingressGate.IsActive)
        {
            return; // standby: ACKs are handled by the lease holder
        }

        var options = mqttOptions.Value;
        var timeout = TimeSpan.FromSeconds(Math.Max(1, options.CommandAckTimeoutSeconds));
        var cutoff = DateTimeOffset.UtcNow - timeout;
        // Never published (PublishedAt null): the issuing request is still connecting (bounded by the connect timeout)
        // or died before publishing (host crash). Only the latter is cleaned up, well after any connect could finish.
        var unpublishedCutoff = DateTimeOffset.UtcNow - timeout - TimeSpan.FromSeconds(Math.Max(1, options.ConnectTimeoutSeconds) * 3);

        await using var scope = scopeFactory.CreateAsyncScope();
        var db = scope.ServiceProvider.GetRequiredService<FleetDbContext>();
        var events = scope.ServiceProvider.GetRequiredService<IIntegrationEventPublisher>();
        var work = scope.ServiceProvider.GetService<IRobotWorkQuery>();

        if (!linkHealth.Steady(DateTimeOffset.UtcNow))
        {
            // The Host may not hear the broker: an ACK or RESULT sent meanwhile is kept by the broker (persistent session)
            // or lost, never the robot's fault. No timeout is judged, and the time does not count against RESULT deadlines.
            if (options.CommandResultTimeoutSeconds > 0)
            {
                await CountTrafficWaitsAsync(scope, DateTimeOffset.UtcNow, cancellationToken, linkDown: true);
            }

            return;
        }

        await EndResultsLostAcrossRestartAsync(scope, DateTimeOffset.UtcNow, cancellationToken);
        await ReleaseGrantsOfClosedCommandsAsync(scope, DateTimeOffset.UtcNow, cancellationToken);

        // The robot has `timeout` to ACK from when the broker took the command, not from when the row was saved.
        var stale = await db.RobotCommands
            .Where(c => c.Status == RobotCommandStatus.SENT
                        && ((c.PublishedAt != null && c.PublishedAt < cutoff)
                            || (c.PublishedAt == null && c.IssuedAt < unpublishedCutoff)))
            .ToListAsync(cancellationToken);

        var utcNow = DateTimeOffset.UtcNow;
        foreach (var command in stale)
        {
            if (!command.TryMarkAckTimeout(utcNow))
            {
                continue;
            }

            var robot = await db.Robots.FirstOrDefaultAsync(r => r.Id == command.RobotId, cancellationToken);
            if (command.Type == RobotCommandType.NAVIGATE_TO_POSE)
            {
                var hasAssignedJob = robot is not null && work is not null && await work.HasAssignedJobAsync(robot.Id, cancellationToken);
                robot?.MarkAvailable(utcNow, hasAssignedJob);
                if (command.JobAssignmentId is { } assignmentId)
                {
                    var assignment = await db.JobAssignments.FirstOrDefaultAsync(
                        a => a.Id == assignmentId,
                        cancellationToken);
                    assignment?.TryEnd(AssignmentEndReason.ACK_TIMEOUT, utcNow);
                }

                var traffic = scope.ServiceProvider.GetRequiredService<ITrafficCoordinator>();
                if (command.JobStepId is { } stepId)
                {
                    traffic.ReleaseByJobStep(stepId);
                }
                else
                {
                    traffic.ReleaseGrant(command.RobotId);
                }
            }

            logger.LogWarning(
                "Command {CommandId} ACK timeout for robot {RobotId}",
                command.Id,
                command.RobotId);

            await events.PublishAsync(
                new RobotCommandLifecycleChanged(
                    command.Id,
                    command.RobotId,
                    robot?.Code ?? string.Empty,
                    command.Type.ToString(),
                    command.Status.ToString(),
                    command.JobAssignmentId,
                    command.JobStepId,
                    null,
                    command.ErrorCode,
                    RobotCommandLifecycleChanged.Phases.AckTimeout),
                cancellationToken);
        }

        // ACK received but RESULT never arrived (NAVIGATE stuck / robot crashed mid-move).
        var resultTimeoutSec = options.CommandResultTimeoutSeconds;
        if (resultTimeoutSec > 0)
        {
            await CountTrafficWaitsAsync(scope, utcNow, cancellationToken);
            var resultCutoff = utcNow - TimeSpan.FromSeconds(Math.Max(30, resultTimeoutSec));
            var overdue = await db.RobotCommands
                .Where(c => c.Type == RobotCommandType.NAVIGATE_TO_POSE
                            && (c.Status == RobotCommandStatus.ACKED || c.Status == RobotCommandStatus.RUNNING)
                            && c.AckedAt != null && c.AckedAt < resultCutoff)
                .ToListAsync(cancellationToken);
            // The robot enforces a command's own timeoutSeconds: give it the time to do that and report.
            var missingResult = overdue.Where(c =>
                    utcNow - c.AckedAt!.Value >= TimeSpan.FromSeconds(
                        ResultDeadlineSeconds(c.PayloadJson, resultTimeoutSec) + _trafficWaitSeconds.GetValueOrDefault(c.Id)))
                .ToList();

            foreach (var command in missingResult)
            {
                var robot = await db.Robots.FirstOrDefaultAsync(r => r.Id == command.RobotId, cancellationToken);
                // Before the command closes (CANCEL needs an in-flight target): without it the robot keeps a goal the
                // backend has given up on. Its traffic grant is released below, so the gate stops it either way.
                if (robot is { IsOnline: true })
                {
                    try
                    {
                        await scope.ServiceProvider.GetRequiredService<IssueCancelCommandHandler>().HandleAsync(
                            command.RobotId, new IssueCancelCommandRequest(command.Id), cancellationToken);
                    }
                    catch (Exception ex) when (ex is not OperationCanceledException)
                    {
                        logger.LogWarning(ex, "CANCEL of command {CommandId} after RESULT timeout not sent", command.Id);
                    }
                }

                if (!command.TryMarkResultTimeout(utcNow))
                {
                    continue;
                }

                var hasAssignedJob = robot is not null && work is not null && await work.HasAssignedJobAsync(robot.Id, cancellationToken);
                robot?.MarkAvailable(utcNow, hasAssignedJob);
                if (command.JobAssignmentId is { } assignmentId)
                {
                    var assignment = await db.JobAssignments.FirstOrDefaultAsync(
                        a => a.Id == assignmentId,
                        cancellationToken);
                    assignment?.TryEnd(AssignmentEndReason.ACK_TIMEOUT, utcNow);
                }

                var traffic = scope.ServiceProvider.GetRequiredService<ITrafficCoordinator>();
                if (command.JobStepId is { } stepId)
                {
                    traffic.ReleaseByJobStep(stepId);
                }
                else
                {
                    traffic.ReleaseGrant(command.RobotId);
                }

                logger.LogWarning(
                    "Command {CommandId} RESULT timeout (acked but no result) for robot {RobotId}",
                    command.Id,
                    command.RobotId);

                await events.PublishAsync(
                    new RobotCommandLifecycleChanged(
                        command.Id,
                        command.RobotId,
                        robot?.Code ?? string.Empty,
                        command.Type.ToString(),
                        command.Status.ToString(),
                        command.JobAssignmentId,
                        command.JobStepId,
                        "FAILED",
                        command.ErrorCode,
                        RobotCommandLifecycleChanged.Phases.Result),
                    cancellationToken);
            }
        }

        await db.SaveChangesAsync(cancellationToken);
    }

    /// <summary>The configured RESULT timeout, or longer when the NAVIGATE carries a longer timeoutSeconds of its own.</summary>
    public static double ResultDeadlineSeconds(string payloadJson, int configuredSeconds)
    {
        var deadline = Math.Max(30, configuredSeconds);
        try
        {
            using var doc = JsonDocument.Parse(payloadJson);
            if (doc.RootElement.ValueKind == JsonValueKind.Object
                && doc.RootElement.TryGetProperty("timeoutSeconds", out var t)
                && t.ValueKind == JsonValueKind.Number
                && t.GetDouble() is var own)
            {
                return Math.Max(deadline, own + ResultGraceSeconds);
            }
        }
        catch (JsonException)
        {
            // Unreadable payload: the configured timeout still applies.
        }

        return deadline;
    }
}
