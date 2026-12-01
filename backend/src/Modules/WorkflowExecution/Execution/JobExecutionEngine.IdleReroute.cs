using System.Collections.Concurrent;
using Microsoft.Extensions.Logging;
using WaroTrans.Navigation.Enums;

namespace WaroTrans.WorkflowExecution.Execution;

/// <summary>
/// "Zones" traffic (sim V030 2026-11-29, K6): a robot with no work, on its way to a parking / queue point on its own
/// (after its trip was cancelled, or idle), waits for a robot that has work, which waits for it. The robot with work
/// (often carrying cargo) must not be the one to give way: the idle robot is sent to another free parking / queue point
/// whose way (A* on the bundle, with its body width) crosses no zone the other robot holds.
/// </summary>
public sealed partial class JobExecutionEngine
{
    /// <summary>A robot this close to an endpoint stands on it.</summary>
    private const double IdleRerouteOccupiedMeters = 0.30;

    /// <summary>How long RobotCare leaves an idle robot alone once the deadlock breaker took it over.</summary>
    public const double IdleRerouteHoldSeconds = 45;

    /// <summary>
    /// Idle robots the deadlock breaker is sending elsewhere (robot → (place, until)). RobotCare does not send them home or
    /// make them make way meanwhile: both at once cancelled each other's NAVIGATE for good (sim V030 K6).
    /// </summary>
    public static readonly ConcurrentDictionary<Guid, (Guid Place, DateTimeOffset Until)> IdleRerouted = new();

    /// <summary>How long a rescue robot called back from a payload recovery stays where it is before going home.</summary>
    public const double RescuerCalledBackHoldSeconds = 120;

    /// <summary>Rescue robots called back from a payload recovery (robot → until): RobotCare does not send them home yet.</summary>
    public static readonly ConcurrentDictionary<Guid, DateTimeOffset> RescuersCalledBack = new();

    /// <summary>The robot was just called back from a rescue: it waits where it is to be sent again.</summary>
    public static bool IsRescuerCalledBack(Guid robotId, DateTimeOffset now) =>
        RescuersCalledBack.TryGetValue(robotId, out var until) && until > now;

    /// <summary>The deadlock breaker is moving this idle robot (RobotCare keeps its hands off).</summary>
    public static bool IsIdleRerouted(Guid robotId, DateTimeOffset now) =>
        IdleRerouted.TryGetValue(robotId, out var r) && r.Until > now;

    /// <summary>
    /// True when the idle robot is on its way to a new place, or giving up its old one (call again next round).
    /// False: no such place (the caller falls back to backing the working robot off).
    /// </summary>
    private async Task<bool> RerouteIdleRobotAsync(Guid idleId, OpenMove working, CancellationToken cancellationToken)
    {
        if (trafficOptions?.Value.ZonesOnlyRequested != true || segmentedTraffic is null)
        {
            return false;
        }

        var idle = await fleet.GetRobotAsync(idleId, cancellationToken);
        if (idle is null)
        {
            return false;
        }

        var now = DateTimeOffset.UtcNow;
        var reachable = await RetreatReachableAsync(idle, working.RobotId, cancellationToken);
        var taken = await fleet.GetPositioningTargetsAsync(idle.CurrentMapVersionId, cancellationToken);
        var snapshot = await segmentedTraffic.GetTrafficSnapshotAsync(cancellationToken);
        var endpoints = await navigation.GetEndpointsOnMapAsync(idle.CurrentMapVersionId, cancellationToken);
        // Keep the place chosen a moment ago while its old way home is still being cancelled.
        var kept = IdleRerouted.TryGetValue(idleId, out var earlier) && earlier.Until > now
            ? endpoints.FirstOrDefault(e => e.Id == earlier.Place)
            : null;
        var place = kept ?? endpoints
            .Where(e => e.IsEnabled && e.EndpointType is EndpointType.PARK or EndpointType.QUEUE)
            .Where(e => !taken.Contains(e.Id))
            .Where(e => e.Id != working.Target)
            .Where(e => !snapshot.Robots.Any(r => r.RobotId != idleId && r.X is double rx && r.Y is double ry
                                                  && Dist(rx, ry, e.X, e.Y) <= IdleRerouteOccupiedMeters))
            .Where(e => Dist(idle.PoseX, idle.PoseY, e.X, e.Y) > IdleRerouteOccupiedMeters)
            .OrderBy(e => Dist(idle.PoseX, idle.PoseY, e.X, e.Y))
            .FirstOrDefault(e => reachable(e.X, e.Y));
        if (place is null)
        {
            return false;
        }

        IdleRerouted[idleId] = (place.Id, now.AddSeconds(IdleRerouteHoldSeconds));
        var yielded = await fleet.YieldPositioningAsync(idleId, working.JobId, cancellationToken);
        if (!yielded.IsReady)
        {
            return true; // its old way home is being cancelled: next round sends it to the new place
        }

        try
        {
            await fleet.StartReturnToParkAsync(idleId, place.Id, place.X, place.Y, place.Yaw ?? 0, cancellationToken);
            logger.LogInformation(
                "Deadlock: idle robot {Robot} gives way to the robot with work: sent to {Place}, a way that crosses none of its zones",
                idle.Code, place.Code);
            return true;
        }
        catch (Exception refused) when (refused is not OperationCanceledException)
        {
            // A command still closing (its cancelled way home): try again next round, the robot with work keeps its place.
            logger.LogWarning("Deadlock: idle robot {Robot} could not be sent to {Place} yet: {Reason}", idle.Code, place.Code, refused.Message);
            return true;
        }
    }
}
