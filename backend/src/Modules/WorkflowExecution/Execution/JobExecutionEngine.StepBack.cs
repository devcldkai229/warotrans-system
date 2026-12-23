using System.Text.Json;
using Microsoft.Extensions.Logging;
using WaroTrans.WorkflowExecution.Entities;
using WaroTrans.WorkflowExecution.Enums;

namespace WaroTrans.WorkflowExecution.Execution;

/// <summary>
/// STEP_BACK ("Zones" traffic, lab 2026-11-28): two robots with work that wait for each other while standing too close
/// to drive past or turn away (RBT-001 / RBT-002 3 cm apart at QUEUE-B, 2026-11-26) cannot be parted by a retreat
/// NAVIGATE: Nav2 sees the other robot in its footprint and backs and turns into it. Instead one of them backs straight
/// off (<see cref="StepBackMeters"/>), the one whose reverse line takes it away from the other; traffic grants that line
/// like any plan and the robot checks the floor behind it. It then waits like a robot that backed off (until the other
/// robot's MOVE is over) and drives on.
/// </summary>
public sealed partial class JobExecutionEngine
{
    /// <summary>Set on a MOVE whose robot is to step back (distance, m) once its cancelled NAVIGATE has ended.</summary>
    public const string StepBackKey = "stepBackMeters";

    /// <summary>The STEP_BACK command sent for that MOVE, and when.</summary>
    public const string StepBackCommandKey = "stepBackCommandId";
    public const string StepBackSinceKey = "stepBackSince";

    /// <summary>How far a robot steps back.</summary>
    public const double StepBackMeters = 0.30;

    /// <summary>Set on that MOVE: the turn (rad, + = left) after backing off, away from the other robot.</summary>
    public const string StepBackTurnKey = "stepBackTurnRad";

    /// <summary>Set on that MOVE: how far it backs on after the turn (m), sideways out of the other robot's way.</summary>
    public const string StepBackThenKey = "stepBackThenMeters";

    /// <summary>How far a robot turns away after stepping back (about 35 degrees).</summary>
    public const double StepBackTurnRadians = 0.6;

    /// <summary>
    /// The turn after a step back (+ = left): away from the other robot, so the next plan leaves the line the two met on
    /// (lab 2026-11-29: RBT-001 backed straight off, again and again, and drove straight back at RBT-002). The other robot
    /// on the left: turn right; on the right or straight ahead: turn left.
    /// </summary>
    public static double StepBackTurn(double x, double y, double yaw, double otherX, double otherY)
    {
        var cross = Math.Cos(yaw) * (otherY - y) - Math.Sin(yaw) * (otherX - x);
        var distance = Math.Sqrt(Math.Pow(otherX - x, 2) + Math.Pow(otherY - y, 2));
        // Nearly head-on (within ~6 degrees of the heading): left, the side people keep to in the lab.
        return distance > 1e-6 && cross / distance > 0.1 ? -StepBackTurnRadians : StepBackTurnRadians;
    }

    /// <summary>Centre to centre: closer than this, a deadlocked pair is parted by a step back first.</summary>
    public const double StepBackTriggerMeters = 0.80;

    /// <summary>Centre to centre: from this far a step back that gets a robot out of the zone the other one waits for still helps.</summary>
    public const double StepBackFreesZoneMeters = 1.2;

    /// <summary>A STEP_BACK with no result after this long is given up (the MOVE goes on as a plain retreat hold).</summary>
    public const double StepBackTimeoutSeconds = 25;

    /// <summary>
    /// Of a deadlocked (or physically blocked) pair standing closer than <see cref="StepBackTriggerMeters"/>: which robot
    /// backs off, how far and to which side it turns (<see cref="Services.EscapeManeuverPlanner"/>, lab 2026-11-30: a fixed
    /// "back straight, then left" turned robots into the wall or back into the other robot's way). Each robot's ways out
    /// are tried on the map (walls, keep-out), against the other robot's body, the way it is about to drive and the zones it
    /// holds. The <paramref name="preferred"/> robot (the loser) backs off unless only the other one has a way out, or the
    /// other one's is clearly better. Null: neither may move safely (the caller falls back to a retreat).
    /// </summary>
    /// <param name="freeWaitedZone">First a way for the <paramref name="preferred"/> robot that ends outside the zones the other
    /// one waits for (also from a little farther away, <see cref="StepBackFreesZoneMeters"/>): that alone lets the other one go.</param>
    private async Task<(OpenMove Backer, Services.EscapeManeuver Maneuver)?> EscapeChoiceAsync(
        OpenMove preferred, OpenMove other, CancellationToken cancellationToken, bool freeWaitedZone = false)
    {
        var a = await fleet.GetRobotAsync(preferred.RobotId, cancellationToken);
        var b = await fleet.GetRobotAsync(other.RobotId, cancellationToken);
        if (a is null || b is null || a.MotionHeld || b.MotionHeld || !a.IsOnline || !b.IsOnline)
        {
            return null;
        }

        var apart = Math.Sqrt(Math.Pow(a.PoseX - b.PoseX, 2) + Math.Pow(a.PoseY - b.PoseY, 2));
        if (apart > (freeWaitedZone ? StepBackFreesZoneMeters : StepBackTriggerMeters))
        {
            return null;
        }

        var dir = trafficOptions?.Value.SemanticMapDirectory?.Trim();
        var bundle = !string.IsNullOrEmpty(dir) && Directory.Exists(dir) ? dir : null;
        var grid = bundle is null ? null : Services.RouteCostEvaluator.FromBundle(bundle);
        var keepout = Services.EscapeManeuverPlanner.KeepoutOf(bundle);
        var policy = bundle is null ? null : WaroTrans.Fleet.Traffic.SemanticReservation.TryLoadFromDirectory(bundle, a.CurrentMapVersionId, "");
        var snapshot = segmentedTraffic is null ? null : await segmentedTraffic.GetTrafficSnapshotAsync(cancellationToken);

        Services.EscapeBody Body(WaroTrans.Fleet.Contracts.RobotSnapshot r)
        {
            var (hl, hw, off) = trafficOptions?.Value.FootprintOf(r.Code) ?? (0.16, 0.135, 0.0);
            return new Services.EscapeBody(r.PoseX, r.PoseY, r.PoseYaw, hl, hw, off);
        }

        Services.EscapeManeuver? Plan(WaroTrans.Fleet.Contracts.RobotSnapshot me, WaroTrans.Fleet.Contracts.RobotSnapshot them,
            IReadOnlyList<(double X, double Y)> theirPath, bool outOfWaited = false)
        {
            Func<double, double, double, bool>? allowed = null;
            Func<double, double, double, bool>? endAllowed = null;
            if (policy is not null && !policy.TrafficZones.IsDefaultOrEmpty && snapshot is not null)
            {
                var theirs = snapshot.Resources
                    .Where(r => r.ResourceId.StartsWith("zone:", StringComparison.Ordinal) && r.Holders.Contains(them.Id) && !r.Holders.Contains(me.Id))
                    .Select(r => r.ResourceId["zone:".Length..])
                    .ToHashSet(StringComparer.Ordinal);
                var (hl, hw, off) = trafficOptions!.Value.FootprintOf(me.Code);
                var mine = policy with { FootprintHalfLength = hl, FootprintHalfWidth = hw, FootprintCenterOffset = off };
                var waited = snapshot.Waits
                    .Where(w => w.RobotId == them.Id && w.ResourceId.StartsWith("zone:", StringComparison.Ordinal))
                    .Select(w => w.ResourceId["zone:".Length..])
                    .ToHashSet(StringComparer.Ordinal);
                if (outOfWaited)
                {
                    endAllowed = (x, y, yaw) => waited.Count > 0
                                                && !WaroTrans.Fleet.Traffic.SemanticReservation.ObbZoneCodes(
                                                    mine, x, y, yaw, WaroTrans.Fleet.Traffic.SemanticReservation.StandingZoneMarginMeters).Overlaps(waited);
                }

                // The body (+2 cm, as traffic takes zones standing) may not touch a zone the other robot holds.
                allowed = (x, y, yaw) => theirs.Count == 0
                                         || !WaroTrans.Fleet.Traffic.SemanticReservation.ObbZoneCodes(
                                             mine, x, y, yaw, WaroTrans.Fleet.Traffic.SemanticReservation.StandingZoneMarginMeters).Overlaps(theirs);
            }

            return outOfWaited && endAllowed is null
                ? null
                : Services.EscapeManeuverPlanner.Best(grid, Body(me), Body(them), AheadOf(them, theirPath), keepout, allowed,
                    maxTurn: StepBackMaxTurnRadians, endAllowed: endAllowed);
        }

        var pathOfB = await ProposedPathAsync(b.Id, cancellationToken);
        var pathOfA = await ProposedPathAsync(a.Id, cancellationToken);
        if (freeWaitedZone)
        {
            if (Plan(a, b, pathOfB, outOfWaited: true) is { } frees)
            {
                logger.LogInformation("Escape choice: {A} backs out of the zone {B} waits for ({Way})", a.Code, b.Code, frees.Why);
                return (preferred, frees);
            }

            if (apart > StepBackTriggerMeters)
            {
                return null;
            }
        }

        var mineBest = Plan(a, b, pathOfB);
        var theirsBest = Plan(b, a, pathOfA);
        logger.LogInformation("Escape choice: {A} {AWay} | {B} {BWay}", a.Code, mineBest?.Why ?? "none", b.Code, theirsBest?.Why ?? "none");
        (OpenMove, Services.EscapeManeuver)? chosen =
            mineBest is not null && (theirsBest is null || mineBest.Score >= theirsBest.Score - EscapeSwapMargin) ? (preferred, mineBest)
            : theirsBest is not null ? (other, theirsBest) : null;
        if (chosen is not { } c)
        {
            return null;
        }

        // No way out gets it off the other robot's way (a corridor-wide yard): a step back only makes room when they
        // stand too close to turn or drive off; otherwise a retreat to a place clear of the other robot does the job.
        var gap = Services.EscapeManeuverPlanner.BodyGap(Body(a), Body(b));
        if (c.Item2.PathClearanceMeters < EscapeMinPathClearMeters && gap >= EscapeRoomGapMeters)
        {
            logger.LogInformation("Escape choice: no way out clears the other robot's way (gap {Gap:F2} m): a retreat instead", gap);
            return null;
        }

        return c;
    }

    /// <summary>A way out that ends at least this far off the other robot's way counts as letting it pass.</summary>
    private const double EscapeMinPathClearMeters = 0.05;

    /// <summary>Bodies closer than this: a step back first, only to make room to turn or drive off.</summary>
    private const double EscapeRoomGapMeters = 0.15;

    /// <summary>The other robot backs off instead when its way out scores this much better than the loser's.</summary>
    private const double EscapeSwapMargin = 0.8;

    /// <summary>The largest turn sent with a STEP_BACK (the robot accepts 1.2 rad).</summary>
    private const double StepBackMaxTurnRadians = 1.2;

    /// <summary>The part of a robot's proposed path ahead of where it stands (from the nearest point on).</summary>
    private static IReadOnlyList<(double X, double Y)> AheadOf(WaroTrans.Fleet.Contracts.RobotSnapshot robot, IReadOnlyList<(double X, double Y)> path)
    {
        if (path.Count < 2)
        {
            return [];
        }

        var nearest = 0;
        var best = double.MaxValue;
        for (var i = 0; i < path.Count; i++)
        {
            var d = Math.Pow(path[i].X - robot.PoseX, 2) + Math.Pow(path[i].Y - robot.PoseY, 2);
            if (d < best)
            {
                best = d;
                nearest = i;
            }
        }

        return path.Skip(nearest).ToList();
    }

    /// <summary>
    /// "Zones" traffic: whether the robot standing at (x, y), at any heading, would still touch a zone the other robot
    /// waits for. Such a place frees nothing (lab 2026-12-01 H2: RBT-001 "backed off to EP-QUEUE-A" three times while it
    /// stood there 7 cm off the point, its body over the edge of LANE-DOWN, the only way out of ROOM-B for the other robot).
    /// Other traffic models, or no bundle: never.
    /// </summary>
    private async Task<Func<double, double, bool>> InTheWaitedZoneAsync(
        WaroTrans.Fleet.Contracts.RobotSnapshot robot, Guid winnerId, CancellationToken cancellationToken)
    {
        var dir = trafficOptions?.Value.SemanticMapDirectory?.Trim();
        if (trafficOptions?.Value.ZonesOnlyRequested != true || segmentedTraffic is null
            || string.IsNullOrEmpty(dir) || !Directory.Exists(dir))
        {
            return (_, _) => false;
        }

        var policy = WaroTrans.Fleet.Traffic.SemanticReservation.TryLoadFromDirectory(dir, robot.CurrentMapVersionId, "");
        if (policy is null || policy.TrafficZones.IsDefaultOrEmpty)
        {
            return (_, _) => false;
        }

        var snapshot = await segmentedTraffic.GetTrafficSnapshotAsync(cancellationToken);
        var waited = snapshot.Waits
            .Where(w => w.RobotId == winnerId && w.ResourceId.StartsWith("zone:", StringComparison.Ordinal))
            .Select(w => w.ResourceId["zone:".Length..])
            .ToHashSet(StringComparer.Ordinal);
        if (waited.Count == 0)
        {
            return (_, _) => false;
        }

        var (halfLength, halfWidth, offset) = trafficOptions.Value.FootprintOf(robot.Code);
        var radius = Math.Sqrt(Math.Pow(halfLength + Math.Abs(offset), 2) + halfWidth * halfWidth)
                     + WaroTrans.Fleet.Traffic.SemanticReservation.StandingZoneMarginMeters;
        return (x, y) => WaroTrans.Fleet.Traffic.SemanticReservation.BodyZoneCodes(policy, x, y, radius).Overlaps(waited);
    }

    /// <summary>
    /// "Zones" traffic: whether a robot backing off can get to (x, y) without driving through a zone the other robot
    /// holds, on the bundle's static costmap (A*). Other traffic models, or no bundle: always true.
    /// </summary>
    /// <param name="winnerStandingOnly">Given: only the zones the other robot's body stands in count (what it was granted
    /// ahead is freed right after the retreat is chosen, see RetreatAsync).</param>
    private async Task<Func<double, double, bool>> RetreatReachableAsync(
        WaroTrans.Fleet.Contracts.RobotSnapshot robot, Guid winnerId, CancellationToken cancellationToken,
        WaroTrans.Fleet.Contracts.RobotSnapshot? winnerStandingOnly = null)
    {
        var dir = trafficOptions?.Value.SemanticMapDirectory?.Trim();
        if (trafficOptions?.Value.ZonesOnlyRequested != true || segmentedTraffic is null
            || string.IsNullOrEmpty(dir) || !Directory.Exists(dir))
        {
            return (_, _) => true;
        }

        var grid = Services.RouteCostEvaluator.FromBundle(dir);
        var policy = WaroTrans.Fleet.Traffic.SemanticReservation.TryLoadFromDirectory(dir, robot.CurrentMapVersionId, "");
        if (grid is null || policy is null || policy.TrafficZones.IsDefaultOrEmpty)
        {
            return (_, _) => true;
        }

        var snapshot = await segmentedTraffic.GetTrafficSnapshotAsync(cancellationToken);
        var theirs = snapshot.Resources
            .Where(r => r.ResourceId.StartsWith("zone:", StringComparison.Ordinal)
                        && r.Holders.Contains(winnerId) && !r.Holders.Contains(robot.Id))
            .Select(r => r.ResourceId["zone:".Length..])
            .ToHashSet(StringComparer.Ordinal);
        if (winnerStandingOnly is { } w)
        {
            var (wl, ww, wo) = trafficOptions.Value.FootprintOf(w.Code);
            var bodyRadius = Math.Sqrt(Math.Pow(wl + Math.Abs(wo), 2) + ww * ww) + WaroTrans.Fleet.Traffic.SemanticReservation.StandingZoneMarginMeters;
            theirs.IntersectWith(WaroTrans.Fleet.Traffic.SemanticReservation.BodyZoneCodes(policy, w.PoseX, w.PoseY, bodyRadius));
        }

        if (theirs.Count == 0)
        {
            return (_, _) => true;
        }

        // The body beside the line, not only its centre: backing off from NORTH to QUEUE-A the body brushed ROOM-B at the
        // turn, which the other robot held (sim V029 2026-11-29: "reachable" by the centre line, refused by traffic).
        var (_, halfWidth, _) = trafficOptions.Value.FootprintOf(robot.Code);
        var reach = halfWidth + Math.Max(0, trafficOptions.Value.LocalizationMarginMeters);
        return (x, y) =>
        {
            var route = Services.RouteCostEvaluator.Plan(grid, robot.PoseX, robot.PoseY, x, y);
            if (!route.Found)
            {
                return false;
            }

            foreach (var (c, r) in route.Cells)
            {
                var (cx, cy) = grid.Center(c, r);
                if (WaroTrans.Fleet.Traffic.SemanticReservation.BodyZoneCodes(policy, cx, cy, reach).Overlaps(theirs))
                {
                    return false;
                }
            }

            return true;
        };
    }

    /// <summary>
    /// Cancels the robot's NAVIGATE and marks its MOVE to step back first (sent from <see cref="StartMoveAsync"/> once
    /// that NAVIGATE has ended), then to wait like a robot that backed off.
    /// </summary>
    private async Task<bool> StepBackAsync(OpenMove move, Guid winnerId, Guid winnerStepId, CancellationToken cancellationToken,
        Services.EscapeManeuver? maneuver = null)
    {
        var robot = await fleet.GetRobotAsync(move.RobotId, cancellationToken);
        var winner = await fleet.GetRobotAsync(winnerId, cancellationToken);
        if (robot is null || winner is null)
        {
            return false;
        }

        await AreaGate.WaitAsync(cancellationToken);
        try
        {
            var job = await LoadJobAsync(move.JobId, cancellationToken);
            var (task, step) = OrderedSteps(job).First(x => x.Step.Id == move.StepId);
            if (job.Status != JobStatus.RUNNING || step.Status != JobStepStatus.EXECUTING
                || !step.OutputValues.TryGetValue(RobotCommandIdKey, out var oldEl) || oldEl.ValueKind != JsonValueKind.String)
            {
                return false;
            }

            var old = oldEl.GetGuid();
            var superseded = SupersededCommandIds(step.OutputValues);
            superseded.Add(old);
            var now = DateTimeOffset.UtcNow;
            step.OutputValues = new Dictionary<string, JsonElement>
            {
                [SupersededCommandIdsKey] = JsonSerializer.SerializeToElement(superseded),
                [AreaWaitSinceKey] = JsonSerializer.SerializeToElement(now),
                [AreaQueueZoneKey] = JsonSerializer.SerializeToElement(DeadlockRetreatZone),
                [RetreatFromStepKey] = JsonSerializer.SerializeToElement(winnerStepId),
                [RetreatFromRobotKey] = JsonSerializer.SerializeToElement(winnerId),
                [StepBackKey] = JsonSerializer.SerializeToElement(maneuver?.BackMeters ?? StepBackMeters),
                [StepBackTurnKey] = JsonSerializer.SerializeToElement(
                    maneuver?.TurnRadians ?? StepBackTurn(robot.PoseX, robot.PoseY, robot.PoseYaw, winner.PoseX, winner.PoseY)),
                [StepBackThenKey] = JsonSerializer.SerializeToElement(maneuver?.ThenBackMeters ?? 0.0),
                [WaitUntilKey] = JsonSerializer.SerializeToElement(now.AddSeconds(WaitRecheckSeconds)),
                ["waitingFor"] = JsonSerializer.SerializeToElement($"area_queue:{DeadlockRetreatZone} (stepping back from {winner.Code})")
            };
            SetStepStatus(job, task, step, Key(step), JobStepStatus.WAITING, now);
            await SaveAndPublishAsync(cancellationToken);
            await fleet.CancelNavigationAsync(move.RobotId, old, cancellationToken);
            logger.LogWarning(
                "Deadlock: robot {Robot} (job {JobNo}) and robot {Winner} stand too close to pass; {Robot} steps back {Meters} m and turns {Side} ({Why})",
                robot.Code, job.JobNo, winner.Code, robot.Code, maneuver?.BackMeters ?? StepBackMeters, maneuver?.Side ?? "by rule",
                maneuver?.Why ?? "no map");
            await RecordTrafficDecisionAsync(move.RobotId, "deadlock-step-back",
                FormattableString.Invariant($"job={job.JobNo}:from={winner.Code}:m={maneuver?.BackMeters ?? StepBackMeters:F2}:{maneuver?.Why ?? "rule"}"),
                cancellationToken);
            return true;
        }
        finally
        {
            AreaGate.Release();
        }
    }

    /// <summary>
    /// A MOVE marked to step back: sends the STEP_BACK once the robot has no NAVIGATE in flight, then waits for its result.
    /// False: the MOVE waits (looks again in a second). Null: the step back is over (or could not be sent); the MOVE goes on
    /// (as a robot that backed off, it first waits for the other robot's MOVE).
    /// </summary>
    private async Task<bool?> StepBackPhaseAsync(
        Job job, JobTask task, JobStep step, string stepKey, Guid robotId, DateTimeOffset now, CancellationToken cancellationToken)
    {
        var outputs = new Dictionary<string, JsonElement>(step.OutputValues);
        bool Wait(string why)
        {
            outputs[WaitUntilKey] = JsonSerializer.SerializeToElement(now.AddSeconds(WaitRecheckSeconds));
            outputs["waitingFor"] = JsonSerializer.SerializeToElement($"area_queue:{DeadlockRetreatZone} ({why})");
            step.OutputValues = outputs;
            SetStepStatus(job, task, step, stepKey, JobStepStatus.WAITING, now);
            return false;
        }

        bool? Done()
        {
            outputs.Remove(StepBackKey);
            outputs.Remove(StepBackTurnKey);
            outputs.Remove(StepBackThenKey);
            outputs.Remove(StepBackCommandKey);
            outputs.Remove(StepBackSinceKey);
            step.OutputValues = outputs;
            return null;
        }

        if (outputs.TryGetValue(StepBackCommandKey, out var cmdEl) && cmdEl.ValueKind == JsonValueKind.String)
        {
            var since = outputs.TryGetValue(StepBackSinceKey, out var s) ? s.GetDateTimeOffset() : now;
            var state = await fleet.GetCommandStatusAsync(cmdEl.GetGuid(), cancellationToken);
            if (state is { Status: "SENT" or "ACKED" or "RUNNING" } && (now - since).TotalSeconds < StepBackTimeoutSeconds)
            {
                return Wait("stepping back");
            }

            logger.LogInformation("Job {JobNo} {StepKey}: STEP_BACK {Command} ended {Status} {Outcome}",
                job.JobNo, stepKey, cmdEl.GetGuid(), state?.Status ?? "?", state?.Outcome ?? "-");
            return Done();
        }

        // The cancelled NAVIGATE has to end first (the robot runs one motion command at a time).
        if (await fleet.GetLatestCommandAsync(robotId, cancellationToken) is { Type: "NAVIGATE_TO_POSE", Status: "SENT" or "ACKED" or "RUNNING" })
        {
            return Wait("its cancelled goal to end before stepping back");
        }

        var meters = outputs.TryGetValue(StepBackKey, out var m) && m.ValueKind == JsonValueKind.Number ? m.GetDouble() : StepBackMeters;
        var turn = outputs.TryGetValue(StepBackTurnKey, out var t) && t.ValueKind == JsonValueKind.Number ? t.GetDouble() : 0.0;
        var then = outputs.TryGetValue(StepBackThenKey, out var th) && th.ValueKind == JsonValueKind.Number ? th.GetDouble() : 0.0;
        var id = await fleet.StepBackAndTurnAsync(robotId, meters, turn, "deadlock", cancellationToken, then);
        if (id is not { } sent)
        {
            logger.LogWarning("Job {JobNo} {StepKey}: STEP_BACK could not be sent; the robot waits where it is", job.JobNo, stepKey);
            return Done();
        }

        outputs[StepBackCommandKey] = JsonSerializer.SerializeToElement(sent);
        outputs[StepBackSinceKey] = JsonSerializer.SerializeToElement(now);
        return Wait("stepping back");
    }
}
