using System.Collections.Concurrent;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Routing;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Hosting;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Options;
using WaroTrans.BuildingBlocks.Abstractions;
using WaroTrans.BuildingBlocks.Authorization;
using WaroTrans.Fleet.Contracts;
using WaroTrans.Fleet.Entities;
using WaroTrans.Fleet.Enums;
using WaroTrans.Fleet.Features.RobotControl;
using WaroTrans.Fleet.IntegrationEvents;
using WaroTrans.Fleet.Persistence;
using WaroTrans.Fleet.Traffic;

namespace WaroTrans.Fleet.Features.Dispatch;

/// <summary>Fleet:LocalizationCheck. How the pose of a robot is confirmed before it is given work under semantic traffic.</summary>
public sealed class LocalizationCheckOptions
{
    public const string SectionName = "Fleet:LocalizationCheck";

    /// <summary>
    /// Off by default (2026-12-01): the check also asked robots that never restarted (only the Host did) to confirm their
    /// pose, and a scan match that failed (a mirrored place, a lane) kept a robot from work until a person localized it.
    /// A robot that restarts reports NOT_LOCALIZED until it is localized, so dispatch already waits for that.
    /// </summary>
    public bool Enabled { get; set; }

    public int PollSeconds { get; set; } = 3;

    /// <summary>After a check that found nothing sure, wait this long before the robot checks again by itself.</summary>
    public int RetryAfterFailureSeconds { get; set; } = 300;

    /// <summary>The robot's telemetry must be this fresh (its gateway, scan and map are up).</summary>
    public int MaxTelemetryAgeSeconds { get; set; } = 10;
}

/// <summary>Where one robot stands with its pose check, as shown to people.</summary>
/// <param name="Check"><see cref="LocalizationChecks"/>.</param>
/// <param name="Method">How it was confirmed: HOME, AUTO_LOCALIZE or LOCALIZE.</param>
/// <param name="LastFailure">Why the last automatic check found nothing sure (its error code), when it did not.</param>
public sealed record LocalizationCheckView(
    Guid RobotId,
    string Check,
    string? Method,
    DateTimeOffset? VerifiedAt,
    DateTimeOffset? LastAttemptAt,
    string? LastFailure,
    DateTimeOffset HostStartedAt);

/// <summary>
/// Semantic traffic hands out floor by the pose each robot reports, so a wrong pose lets two robots into one place. The
/// pose is most often wrong right after a start: the Host keeps traffic in memory only, and a robot that was moved while
/// off reports where it was put down last. So after the Host started, and after the robot itself restarted (a new boot
/// id), a robot is given new work only once its pose is confirmed: it stands at its home endpoint, its own scan matched
/// the map (AUTO_LOCALIZE, sent here without turning on the spot), or a person localized it. Kept in memory on purpose:
/// a Host restart asks again.
/// </summary>
public sealed class LocalizationVerificationStore(
    TimeProvider clock, IOptions<TrafficOptions>? traffic = null, IOptions<LocalizationCheckOptions>? check = null)
{
    private sealed record Entry(
        Guid? BootId,
        DateTimeOffset BootSeenAt,
        DateTimeOffset? VerifiedAt,
        string? Method,
        DateTimeOffset? LastAttemptAt,
        string? LastFailure,
        bool FailureReported);

    private readonly ConcurrentDictionary<Guid, Entry> _entries = new();

    public DateTimeOffset HostStartedAt { get; } = clock.GetUtcNow();

    /// <summary>
    /// Only semantic traffic trusts reported poses for its grants, and only with Fleet:LocalizationCheck:Enabled (a store
    /// built without options, as in tests, checks).
    /// </summary>
    public bool Required => (check?.Value.Enabled ?? true) && traffic?.Value.Mode == TrafficCoordinatorMode.Semantic;

    /// <summary>The entry of the robot's current boot (a new boot id starts over).</summary>
    private Entry Current(Robot robot)
    {
        var boot = robot.LastHeartbeatBootId ?? robot.LastTelemetryBootId;
        return _entries.AddOrUpdate(
            robot.Id,
            _ => new Entry(boot, HostStartedAt, null, null, null, null, false),
            (_, old) => old.BootId == boot || boot is null ? old : new Entry(boot, clock.GetUtcNow(), null, null, null, null, false));
    }

    /// <summary>Since when a confirmation counts for this robot (the Host start, or its last restart).</summary>
    public DateTimeOffset CountsSince(Robot robot) => Current(robot).BootSeenAt;

    public bool IsVerified(Robot robot) => !Required || Current(robot).VerifiedAt is not null;

    /// <returns>True when it was not verified before (a change worth telling).</returns>
    public bool MarkVerified(Robot robot, string method)
    {
        var entry = Current(robot);
        if (entry.VerifiedAt is not null) return false;
        _entries[robot.Id] = entry with { VerifiedAt = clock.GetUtcNow(), Method = method, LastFailure = null };
        return true;
    }

    public void MarkAttempt(Robot robot) =>
        _entries[robot.Id] = Current(robot) with { LastAttemptAt = clock.GetUtcNow() };

    /// <returns>True the first time this failure is recorded for the robot's boot (tell a person once).</returns>
    public bool MarkFailure(Robot robot, string failure)
    {
        var entry = Current(robot);
        var first = !entry.FailureReported;
        _entries[robot.Id] = entry with { LastFailure = failure, FailureReported = true };
        return first;
    }

    /// <summary>The check for dispatch: <paramref name="checking"/> = an AUTO_LOCALIZE is running for it.</summary>
    public string CheckOf(Robot robot, bool checking)
    {
        if (!Required) return LocalizationChecks.NotRequired;
        var entry = Current(robot);
        if (entry.VerifiedAt is not null) return LocalizationChecks.Verified;
        if (checking) return LocalizationChecks.Verifying;
        // Failed and not tried again yet: a person has to look. Not tried yet (busy, just seen): it will be, shortly.
        return entry.LastFailure is not null ? LocalizationChecks.Unverified : LocalizationChecks.Verifying;
    }

    public LocalizationCheckView View(Robot robot, bool checking)
    {
        var entry = Current(robot);
        return new LocalizationCheckView(robot.Id, CheckOf(robot, checking), entry.Method, entry.VerifiedAt,
            entry.LastAttemptAt, entry.LastFailure, HostStartedAt);
    }
}

/// <summary>Confirms robot poses (see <see cref="LocalizationVerificationStore"/>) a few seconds apart.</summary>
public sealed class LocalizationVerificationHostedService(
    IServiceScopeFactory scopes,
    LocalizationVerificationStore store,
    IOptionsMonitor<LocalizationCheckOptions> options,
    TimeProvider clock,
    ILogger<LocalizationVerificationHostedService> logger) : BackgroundService
{
    public const string Trigger = "DISPATCH_CHECK";

    protected override async Task ExecuteAsync(CancellationToken stoppingToken)
    {
        while (!stoppingToken.IsCancellationRequested)
        {
            var current = options.CurrentValue;
            try
            {
                if (store.Required)
                {
                    await TickAsync(current, stoppingToken);
                }
            }
            catch (Exception ex) when (ex is not OperationCanceledException)
            {
                logger.LogWarning(ex, "Localization check tick failed");
            }

            await Task.Delay(TimeSpan.FromSeconds(Math.Max(1, current.PollSeconds)), clock, stoppingToken);
        }
    }

    public async Task TickAsync(LocalizationCheckOptions settings, CancellationToken cancellationToken)
    {
        using var scope = scopes.CreateScope();
        var db = scope.ServiceProvider.GetRequiredService<FleetDbContext>();
        var control = scope.ServiceProvider.GetRequiredService<RobotControlService>();
        var events = scope.ServiceProvider.GetRequiredService<IIntegrationEventPublisher>();
        var navigation = scope.ServiceProvider.GetService<WaroTrans.Navigation.Contracts.INavigationModule>();
        var traffic = scope.ServiceProvider.GetService<IOptions<TrafficOptions>>()?.Value;
        var now = clock.GetUtcNow();
        var fresh = now - TimeSpan.FromSeconds(settings.MaxTelemetryAgeSeconds);
        var robots = await db.Robots.AsNoTracking()
            .Where(r => r.IsOnline && r.IsEnabled && r.LocalizationStatus == LocalizationStatus.LOCALIZED
                        && r.MapVersionCode != "MAPPING" && r.LastTelemetryAt != null && r.LastTelemetryAt > fresh)
            .ToListAsync(cancellationToken);

        foreach (var robot in robots)
        {
            if (store.IsVerified(robot)) continue;
            var since = store.CountsSince(robot);

            // 1. It stands at its home endpoint (where people put it and localized it).
            if (traffic?.RobotHomeEndpoints.TryGetValue(robot.Code, out var homeCode) == true && navigation is not null
                && await navigation.GetEndpointPoseByCodeAsync(robot.CurrentMapVersionId, homeCode, cancellationToken) is { } home
                && Math.Sqrt(Math.Pow(robot.PoseX - home.X, 2) + Math.Pow(robot.PoseY - home.Y, 2)) <= traffic.RobotHomeToleranceMeters)
            {
                await VerifiedAsync(robot, "HOME", events, cancellationToken);
                continue;
            }

            // 2. Since then it localized: its own scan matched (AUTO_LOCALIZE), or a person set its pose (LOCALIZE).
            var confirmed = await db.RobotCommands.AsNoTracking()
                .Where(c => c.RobotId == robot.Id && c.Status == RobotCommandStatus.COMPLETED
                            && (c.Type == RobotCommandType.AUTO_LOCALIZE || c.Type == RobotCommandType.LOCALIZE)
                            && c.CompletedAt != null && c.CompletedAt >= since)
                .OrderByDescending(c => c.CompletedAt)
                .Select(c => (RobotCommandType?)c.Type)
                .FirstOrDefaultAsync(cancellationToken);
            if (confirmed is { } type)
            {
                await VerifiedAsync(robot, type.ToString(), events, cancellationToken);
                continue;
            }

            // 3. A check of its own is running, or ended without a sure match (a person should look).
            var last = await db.RobotCommands.AsNoTracking()
                .Where(c => c.RobotId == robot.Id && c.Type == RobotCommandType.AUTO_LOCALIZE && c.IssuedAt >= since)
                .OrderByDescending(c => c.IssuedAt)
                .FirstOrDefaultAsync(cancellationToken);
            if (last is { IsInFlight: true } && now - last.IssuedAt < RobotControlService.AutoLocalizeStaleAfter) continue;
            if (last is not null && last.Status != RobotCommandStatus.COMPLETED)
            {
                var failure = last.ErrorCode ?? last.RejectReasonCode ?? last.Status.ToString();
                if (store.MarkFailure(robot, failure))
                {
                    logger.LogWarning("Robot {RobotCode}: its pose could not be confirmed ({Failure}); a person has to localize it", robot.Code, failure);
                    await events.PublishAsync(new RobotLocalizationUnverified(robot.Id, robot.Code, failure), cancellationToken);
                }

                if (now - last.IssuedAt < TimeSpan.FromSeconds(settings.RetryAfterFailureSeconds)) continue;
            }

            // 4. Ask it to check, without turning (it may stand in a lane), when it is free to.
            if (robot.CurrentCommandId is not null || robot.Status is RobotStatus.EXECUTING or RobotStatus.RESERVED
                || robot.HasActiveManualLease(now))
            {
                continue;
            }

            try
            {
                store.MarkAttempt(robot);
                var commandId = await control.AutoLocalizeAsync(robot.Id, allowSpin: false, Trigger, cancellationToken);
                logger.LogInformation("Robot {RobotCode}: pose check {CommandId} sent (AUTO_LOCALIZE, no spin)", robot.Code, commandId);
            }
            catch (Exception ex) when (ex is not OperationCanceledException)
            {
                logger.LogInformation("Robot {RobotCode}: pose check not sent: {Reason}", robot.Code, ex.Message);
            }
        }
    }

    private async Task VerifiedAsync(Robot robot, string method, IIntegrationEventPublisher events, CancellationToken cancellationToken)
    {
        if (!store.MarkVerified(robot, method)) return;
        logger.LogInformation("Robot {RobotCode}: pose confirmed ({Method})", robot.Code, method);
        await events.PublishAsync(new RobotLocalizationVerified(robot.Id, robot.Code, method), cancellationToken);
    }
}

public static class LocalizationCheckEndpoint
{
    public static void MapLocalizationCheck(RouteGroupBuilder group) =>
        group.MapGet("/robots/{id:guid}/localization-check", async (
                Guid id, FleetDbContext db, LocalizationVerificationStore store, CancellationToken ct) =>
            {
                var robot = await db.Robots.AsNoTracking().FirstOrDefaultAsync(r => r.Id == id, ct);
                if (robot is null) return Results.NotFound();
                var checking = await db.RobotCommands.AsNoTracking().AnyAsync(
                    c => c.RobotId == id && c.Type == RobotCommandType.AUTO_LOCALIZE
                         && (c.Status == RobotCommandStatus.SENT || c.Status == RobotCommandStatus.ACKED || c.Status == RobotCommandStatus.RUNNING),
                    ct);
                return Results.Ok(store.View(robot, checking));
            })
            .RequirePermission(Permissions.RobotRead)
            .RequireRobotScope()
            .WithName("GetRobotLocalizationCheck")
            .WithDescription("Whether the robot's pose is confirmed for new work under semantic traffic (after a Host or robot restart).");
}
