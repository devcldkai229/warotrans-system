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

    /// <summary>
    /// When the idle robot was last sent to its place (robot → (place, at)). Sent again only after
    /// <see cref="IdleRerouteResendSeconds"/>: every breaker round (0.5 s) cancelled and re-sent the same drive, so the
    /// robot never moved and the robot with work waited 75 s (lab V030 2026-12-01 H3).
    /// </summary>
    private static readonly ConcurrentDictionary<Guid, (Guid Place, DateTimeOffset At)> IdleRerouteSent = new();

    private const double IdleRerouteResendSeconds = 20;

    /// <summary>An idle robot sent to give way that has not moved this long since is not going there (its way is refused).</summary>
    public const double IdleRerouteGiveUpSeconds = 8;

    /// <summary>How long a give-way place the idle robot could not drive to is left out for it.</summary>
    private const double IdleRerouteFailedForSeconds = 60;

    /// <summary>
    /// A give-way place keeps this far (centre to the working robot's path) from the way the working robot is about to
    /// drive: both bodies (~0.21 m each) and a margin.
    /// </summary>
    public const double IdleRerouteClearOfPathMeters = 0.45;

    /// <summary>Give-way places an idle robot could not drive to ((robot, place) → until).</summary>
    private static readonly ConcurrentDictionary<(Guid Robot, Guid Place), DateTimeOffset> IdleRerouteFailed = new();

    private static bool PlaceFailed(Guid robotId, Guid placeId, DateTimeOffset now) =>
        IdleRerouteFailed.TryGetValue((robotId, placeId), out var until) && until > now;

    /// <summary>The part of a path from the point nearest (x, y) on.</summary>
    public static IReadOnlyList<(double X, double Y)> PathAhead(IReadOnlyList<(double X, double Y)> path, double x, double y)
    {
        if (path.Count == 0)
        {
            return [];
        }

        var nearest = 0;
        var best = double.MaxValue;
        for (var i = 0; i < path.Count; i++)
        {
            var d = (path[i].X - x) * (path[i].X - x) + (path[i].Y - y) * (path[i].Y - y);
            if (d < best)
            {
                best = d;
                nearest = i;
            }
        }

        return path.Skip(nearest).ToList();
    }

    /// <summary>(x, y) keeps <see cref="IdleRerouteClearOfPathMeters"/> from every segment of the path ahead (none: clear).</summary>
    public static bool IdleRerouteClearOfPath(IReadOnlyList<(double X, double Y)> ahead, double x, double y)
    {
        if (ahead.Count == 0)
        {
            return true;
        }

        if (ahead.Count == 1)
        {
            return Math.Sqrt(Math.Pow(ahead[0].X - x, 2) + Math.Pow(ahead[0].Y - y, 2)) >= IdleRerouteClearOfPathMeters;
        }

        for (var i = 1; i < ahead.Count; i++)
        {
            var (ax, ay) = ahead[i - 1];
            var (bx, by) = ahead[i];
            var vx = bx - ax;
            var vy = by - ay;
            var len = vx * vx + vy * vy;
            var t = len <= 0 ? 0 : Math.Clamp(((x - ax) * vx + (y - ay) * vy) / len, 0, 1);
            if (Math.Sqrt(Math.Pow(ax + t * vx - x, 2) + Math.Pow(ay + t * vy - y, 2)) < IdleRerouteClearOfPathMeters)
            {
                return false;
            }
        }

        return true;
    }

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

    /// <summary>An idle robot seen to move or turn within this time is on its way.</summary>
    public const double IdleOnItsWaySeconds = 2.0;

    /// <summary>
    /// An idle robot driving on its own with its way granted, waiting for nothing: the drive itself takes it out of the way.
    /// Prod 2026-12-21 17:41: RBT-001 was cancelled 0.2 m before EP-PARKING-A to "give way" to a robot 2.5 m away, stopped
    /// askew half in EAST-N, was refused every other place and stood in the way for 80 s until a manual rescue. Once it
    /// stands, or waits for a zone itself, it is moved as before.
    /// </summary>
    public static bool IdleOnItsWay(WaroTrans.Fleet.Traffic.RobotTrafficView? idle, double stillSeconds, double headingStillSeconds) =>
        idle is { Phase: WaroTrans.Fleet.Traffic.TrafficRobotPhase.Authorized, WaitingReason: WaroTrans.Fleet.Traffic.TrafficWaitingReason.None }
        && Math.Min(stillSeconds, headingStillSeconds) < IdleOnItsWaySeconds;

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
        // A robot reporting a fault (broken drive) refuses every drive: the working robot finds another way instead.
        if (idle is null || idle.ErrorCode is not null)
        {
            return false;
        }

        var now = DateTimeOffset.UtcNow;
        var snapshot = await segmentedTraffic.GetTrafficSnapshotAsync(cancellationToken);
        if (IdleOnItsWay(snapshot.Robots.FirstOrDefault(r => r.RobotId == idleId), StillForSeconds(idleId, now), HeadingStillFor(idleId, now)))
        {
            return true;
        }

        // Sent there and not moved since: the way there is refused (lab V032 2026-12-04: RBT-002 sent to EP-QUEUE-B, the
        // very zone RBT-001 waited for, was refused DEADLOCK_RISK and stood 65 s while the breaker kept "sending" it).
        // That place is dropped for a while and the caller falls back (another place, or the working robot backs off).
        if (IdleRerouteSent.TryGetValue(idleId, out var tried)
            && (now - tried.At).TotalSeconds >= IdleRerouteGiveUpSeconds
            && StillForSeconds(idleId, now) >= (now - tried.At).TotalSeconds - 1)
        {
            IdleRerouteFailed[(idleId, tried.Place)] = now.AddSeconds(IdleRerouteFailedForSeconds);
            IdleRerouteSent.TryRemove(idleId, out _);
            IdleRerouted.TryRemove(idleId, out _);
            logger.LogWarning("Deadlock: idle robot {Robot} did not move to its give-way place in {Seconds:F0} s: another way out",
                idle.Code, (now - tried.At).TotalSeconds);
        }

        var reachable = await RetreatReachableAsync(idle, working.RobotId, cancellationToken);
        var waited = await InTheWaitedZoneAsync(idle, working.RobotId, cancellationToken);
        var taken = await fleet.GetPositioningTargetsAsync(idle.CurrentMapVersionId, cancellationToken);
        var own = await fleet.GetRecentPositioningTargetAsync(idleId, TimeSpan.FromSeconds(IdleRerouteHoldSeconds), cancellationToken);
        // Never into the fence of a charger another robot takes (ChargerGuard, lab 2026-12-14: RBT-001 sent to EP-PARKING-A
        // next to the charger RBT-002 was heading for; both then held ZONE-CHARGE against each other).
        var endpoints = Services.ChargerGuard.Usable(
            await navigation.GetEndpointsOnMapAsync(idle.CurrentMapVersionId, cancellationToken),
            await Services.ChargerGuard.OccupiedAsync(db, fleet, navigation, idle.CurrentMapVersionId, cancellationToken), idleId);
        var worker = await fleet.GetRobotAsync(working.RobotId, cancellationToken);
        var ahead = worker is null ? [] : PathAhead(await ProposedPathAsync(working.RobotId, cancellationToken), worker.PoseX, worker.PoseY);
        // Keep the place chosen a moment ago while its old way home is still being cancelled.
        var kept = IdleRerouted.TryGetValue(idleId, out var earlier) && earlier.Until > now && !PlaceFailed(idleId, earlier.Place, now)
            ? endpoints.FirstOrDefault(e => e.Id == earlier.Place)
            : null;
        var place = kept ?? endpoints
            .Where(e => e.IsEnabled && e.EndpointType is EndpointType.PARK or EndpointType.QUEUE)
            // Its own parking place (the one it was driving to) stays a choice: it is "taken" by this robot itself.
            .Where(e => !taken.Contains(e.Id) || e.Id == own)
            .Where(e => e.Id != working.Target)
            .Where(e => !PlaceFailed(idleId, e.Id, now))
            .Where(e => !snapshot.Robots.Any(r => r.RobotId != idleId && r.X is double rx && r.Y is double ry
                                                  && Dist(rx, ry, e.X, e.Y) <= IdleRerouteOccupiedMeters))
            .Where(e => e.Id == own || Dist(idle.PoseX, idle.PoseY, e.X, e.Y) > IdleRerouteOccupiedMeters)
            // Out of the working robot's way: not touching a zone it waits for, not on the way it is about to drive.
            .Where(e => !waited(e.X, e.Y) && IdleRerouteClearOfPath(ahead, e.X, e.Y))
            // The place it was going to first (a few centimetres more, lab V032 2026-12-04: 0.33 m from PARKING-B), then
            // the nearest.
            .OrderBy(e => e.Id == own ? 0 : 1)
            .ThenBy(e => Dist(idle.PoseX, idle.PoseY, e.X, e.Y))
            .FirstOrDefault(e => reachable(e.X, e.Y));
        if (place is null)
        {
            return false;
        }

        // Still driving to that very place on its own and moving: let it finish (cancelling it to send it there again only
        // stops it in the way).
        if (place.Id == own && taken.Contains(place.Id) && StillForSeconds(idleId, now) < IdleRerouteGiveUpSeconds / 2
            && (await fleet.GetPositioningRobotIdsAsync(cancellationToken)).Contains(idleId))
        {
            return true;
        }

        IdleRerouted[idleId] = (place.Id, now.AddSeconds(IdleRerouteHoldSeconds));
        if (IdleRerouteSent.TryGetValue(idleId, out var sent) && sent.Place == place.Id
            && (now - sent.At).TotalSeconds < IdleRerouteResendSeconds)
        {
            return true; // already on its way there
        }

        var yielded = await fleet.YieldPositioningAsync(idleId, working.JobId, cancellationToken);
        if (!yielded.IsReady)
        {
            return true; // its old way home is being cancelled: next round sends it to the new place
        }

        try
        {
            await fleet.StartReturnToParkAsync(idleId, place.Id, place.X, place.Y, place.Yaw ?? 0, cancellationToken);
            IdleRerouteSent[idleId] = (place.Id, now);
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
