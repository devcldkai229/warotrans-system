using System.Text.Json;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.Logging;
using WaroTrans.WorkflowExecution.Services;
using WaroTrans.Fleet.Contracts;
using WaroTrans.Fleet.Enums;
using WaroTrans.Fleet.Traffic;
using WaroTrans.Navigation.Contracts;
using WaroTrans.WorkflowExecution.Entities;
using WaroTrans.WorkflowExecution.Enums;

namespace WaroTrans.WorkflowExecution.Execution;

/// <summary>
/// Zone-chain approach (Traffic:SemanticResourceModel = ZoneChain): a robot drives to an endpoint inside a BAY (shelf
/// bay, INBOUND, OUTBOUND) only while nobody else is in that bay, holds it, is on its way into it, or waited for it
/// first. Otherwise it waits at the bay's queue point (first free one of the zone's queueEndpointCodes), or where it
/// stands when that is a stop, and never on a corridor: the robot in the bay always has a way out, so two robots never
/// face each other in a dead end. The decision is taken again on every wake-up; the wait never runs down a timeout.
/// </summary>
public sealed partial class JobExecutionEngine
{
    /// <summary>MOVE output <c>areaQueueZone</c> of a robot waiting for a bay: <c>ZONE:ZONE-BAY-INBOUND</c>.</summary>
    public const string ZoneQueuePrefix = "ZONE:";

    /// <summary>A robot this close to a queue point stands on it.</summary>
    private const double QueueOccupiedRadiusMeters = 0.30;

    /// <summary>A waiting place closer than this to the bay robot's plan out is in its way (both bodies plus a margin).</summary>
    private const double OccupantWayClearanceMeters = 0.55;

    /// <summary>Arrival tolerance of a hold pose on a lane: well below its distance from the zone edge.</summary>
    private const double HoldPoseToleranceMeters = 0.10;

    private sealed record ZoneApproachDecision(
        /// <summary>Where to drive now: the goal itself, a queue point, a stop slot; null = stay and wait.</summary>
        EndpointPoseSnapshot? DriveTo,
        /// <summary>Set while waiting for the bay (on the way to its queue point, or standing there).</summary>
        string? QueueZone,
        DateTimeOffset? Since,
        string Reason,
        Guid? BlockedBy);

    /// <summary>
    /// Null when the goal is not in a bay of the partition (the usual goal rules apply). Otherwise where to drive now, or
    /// that the robot waits where it is.
    /// </summary>
    private async Task<ZoneApproachDecision?> ZoneApproachAsync(
        Job job, JobStep step, RobotSnapshot robot, EndpointPoseSnapshot goal, SemanticTrafficPolicy policy,
        DateTimeOffset now, CancellationToken cancellationToken)
    {
        if (!policy.UsesZoneChain || TrafficZones.ZoneAt(policy.TrafficZones, goal.X, goal.Y) is not { Kind: TrafficZoneKind.Bay } bay)
        {
            return null;
        }

        var zoneKey = ZoneQueuePrefix + bay.Code;
        DateTimeOffset? mySince = step.OutputValues.TryGetValue(AreaQueueZoneKey, out var mz) && mz.ValueKind == JsonValueKind.String
                                  && mz.GetString() == zoneKey
                                  && step.OutputValues.TryGetValue(AreaWaitSinceKey, out var ms)
            ? ms.GetDateTimeOffset()
            : null;

        // A robot already driving into the bay holds its place in the line from when its MOVE started: a robot that began
        // waiting after that (because of it) does not overtake it. Sim V030 2026-11-29 (P4): R2 was on its way into
        // INBOUND, R1 waited for it, then R2 was told R1 "waited first" and sent away; each waited for the other.
        var myClaim = mySince ?? step.StartedAt;
        var busy = await ZoneBusyByAsync(job, robot, bay, zoneKey, myClaim, cancellationToken);
        if (busy is null)
        {
            return new ZoneApproachDecision(goal, null, null, "free", null);
        }

        var since = mySince ?? now;
        var endpoints = await navigation.GetEndpointsOnMapAsync(job.MapVersionId, cancellationToken);
        var queues = bay.QueueEndpointCodes
            .Select(code => endpoints.FirstOrDefault(e => e.Code == code && e.IsEnabled))
            .Where(e => e is not null)
            .Select(e => e!)
            .ToList();
        // Waiting poses on the lane into the zone (no endpoint): a robot waiting for the right column stands on lane LTR
        // before its edge. Driven to as a spot (Id empty) and recognised by its code.
        if (!bay.HoldPoses.IsDefaultOrEmpty)
        {
            queues.AddRange(bay.HoldPoses.Select((h, i) => new EndpointPoseWithType(
                Guid.Empty, $"HOLD:{bay.Code}:{i + 1}", $"Hold {bay.Code} {i + 1}", Navigation.Enums.EndpointType.QUEUE,
                true, h.X, h.Y, HoldPoseToleranceMeters, h.Yaw)));
        }

        // The robot in the bay waits for THIS one (traffic: its way out runs through where this one stands): this spot
        // is in the way, whatever the map says. Sim V022 2026-11-24: R1 waited at EP-QUEUE-B for INBOUND, R2's way out
        // of INBOUND swept past EP-QUEUE-B, and each waited for the other. Then it moves on to another place.
        // Only a robot that is trying to leave counts: an idle one in the bay keeps a stale wait-for edge (sim V022
        // 2026-11-24: R1 was sent back and forth between EP-QUEUE-A and EP-INSPECTION 221 times for an idle R2).
        var occupantView = busy.Value.Robot is { } occupant && segmentedTraffic is not null
            ? (await segmentedTraffic.GetTrafficSnapshotAsync(cancellationToken)).Robots.FirstOrDefault(r => r.RobotId == occupant)
            : null;
        var occupantLeaving = occupantView is not null && occupantView.WaitingReason != TrafficWaitingReason.None
                              && occupantView.Phase is not (TrafficRobotPhase.Idle or TrafficRobotPhase.HoldingService or TrafficRobotPhase.Quarantined);
        // The robot in the bay wants out along this plan: a place this close to it is in its way (sim V022: R2 went back
        // and forth between EP-QUEUE-A and EP-INSPECTION, both on R1's way out of bay A, 142 times).
        var waitedFor = busy.Value.Robot is { } waitedId ? await fleet.GetRobotAsync(waitedId, cancellationToken) : null;
        // A robot still ON ITS WAY into the bay drives the rest of its plan too: a waiting place on that rest blocks it
        // (lab V032 2026-12-04 H2: RBT-002 was sent to EP-QUEUE-B, the single slot RBT-001 was driving through into
        // ROOM-B; both stood in that slot, each waited for the other until a person moved one by hand).
        var occupantHeadingIn = occupantView is not null && waitedFor is not null && !occupantLeaving
                                && busy.Value.Reason.Contains("is on its way into", StringComparison.Ordinal)
                                && !occupantView.ProposedPath.IsDefaultOrEmpty;
        IReadOnlyList<SemanticPlanPose> occupantPath = occupantLeaving && !occupantView!.ProposedPath.IsDefaultOrEmpty ? occupantView.ProposedPath
            : occupantHeadingIn ? RestOfPath(occupantView!.ProposedPath, waitedFor!.PoseX, waitedFor.PoseY)
            : [];
        // Nor a place whose straight way passes the robot it waits for: going there crossed that robot (lab V032
        // 2026-12-02 H7: RBT-002 at (3.4, -0.9) was sent to PARKING-A to wait, past RBT-001 at (3.6, -0.5), and the two
        // locked in the east yard). As for a back-off: not closer than 0.6 m, or than it stands now when nearer.
        var waitedGap = waitedFor is null ? double.MaxValue : Dist(waitedFor.PoseX, waitedFor.PoseY, robot.PoseX, robot.PoseY);
        bool PastIt(double x, double y) => waitedFor is not null
            && SegmentDistance(waitedFor.PoseX, waitedFor.PoseY, robot.PoseX, robot.PoseY, x, y) < Math.Min(0.6, waitedGap - 0.02);
        bool OnItsWay(double x, double y) => occupantPath.Any(p => Dist(p.X, p.Y, x, y) < OccupantWayClearanceMeters) || PastIt(x, y);
        bool StandsAt(EndpointPoseWithType e) =>
            Dist(robot.PoseX, robot.PoseY, e.X, e.Y) <= Math.Max(QueueOccupiedRadiusMeters, e.PositionTolerance);

        // Traffic itself says the robot the bay is busy with is stopped because of THIS one.
        var blockedByMe = occupantView is not null && occupantView.WaitingReason != TrafficWaitingReason.None
                          && occupantView.BlockingOwner == robot.Id;
        var standsParked = endpoints.Any(e => e.IsEnabled && IsParkOrQueue(e) && StandsAt(e));
        var inTheWay = CountsAsInTheWay(standsParked, blockedByMe,
            occupantLeaving && occupantView!.BlockingOwner == robot.Id, OnItsWay(robot.PoseX, robot.PoseY));

        // Swap: the robot in the bay this one wants waits (engine zone wait) for the zone THIS one stands in. Each stood
        // on the other's goal and both waited for good (sim V022 2026-11-24: R1 at INBOUND for bay A, R2 at bay A for
        // the INBOUND/OUTBOUND column). The one that started waiting later gives way, decided once.
        var standingZone = TrafficZones.ZoneAt(policy.TrafficZones, robot.PoseX, robot.PoseY);
        if (!inTheWay && busy.Value.Robot is { } other && standingZone is not null && standingZone.Code != bay.Code
            && await WaitsForZoneSinceAsync(job, other, ZoneQueuePrefix + standingZone.Code, cancellationToken) is { } theirSince
            && (since > theirSince || (since == theirSince && robot.Id.CompareTo(other) > 0)))
        {
            inTheWay = true;
            logger.LogInformation("Robot {Robot} and the robot in {Bay} each stand where the other must go: {Robot} gives way",
                robot.Code, bay.Code, robot.Code);
        }
        // Already standing at one of the bay's queue points, or at any stop slot it was sent to instead: wait there
        // (unless it is in the way out). Never drive back and forth between two waiting places.
        var slotCodesHere = policy.TrafficZones.Where(z => z.Kind == TrafficZoneKind.Slot).SelectMany(z => z.EndpointCodes)
            .ToHashSet(StringComparer.Ordinal);
        // Only places a robot may park or queue at (PARK / QUEUE type), never a work point such as INSPECTION or CHARGE.
        foreach (var q in queues.Concat(endpoints.Where(e => e.IsEnabled && slotCodesHere.Contains(e.Code) && IsParkOrQueue(e))))
        {
            if (StandsAt(q) && !inTheWay)
            {
                return new ZoneApproachDecision(null, zoneKey, since, busy.Value.Reason, busy.Value.Robot);
            }
        }

        // Standing at another stop (the bay it just worked at, a slot) out of the bay robot's way: wait right here. Driving
        // to a queue point then crossed the very robot it waited for (sim V022, relocations C-1 → A-2 and A-1 → B: 16
        // DEADLOCK_RISK and a back-off). Least motion first; a robot that needs this spot shows up as "in the way".
        var standingIn = TrafficZones.ZoneAt(policy.TrafficZones, robot.PoseX, robot.PoseY);
        if (standingIn is { IsStop: true } && standingIn.Code != bay.Code && !inTheWay)
        {
            return new ZoneApproachDecision(null, zoneKey, since, busy.Value.Reason, busy.Value.Robot);
        }

        // The first free queue point (on its way there already, or not yet): drive there.
        foreach (var q in queues.Where(q => !StandsAt(q) && !OnItsWay(q.X, q.Y)))
        {
            if (await QueuePointFreeAsync(job, robot, q, policy, cancellationToken))
            {
                return new ZoneApproachDecision(Pose(q, job.MapVersionId), zoneKey, since, busy.Value.Reason, busy.Value.Robot);
            }
        }

        // No queue point free: where it stands, when that is a stop (a slot, or a bay it works at) out of the way out;
        // else the nearest free slot (parking, charger, inspection, another queue point).
        var here = TrafficZones.ZoneAt(policy.TrafficZones, robot.PoseX, robot.PoseY);
        if (here is { IsStop: true } && here.Code != bay.Code && !inTheWay)
        {
            return new ZoneApproachDecision(null, zoneKey, since, busy.Value.Reason, busy.Value.Robot);
        }

        var slotCodes = policy.TrafficZones.Where(z => z.Kind == TrafficZoneKind.Slot).SelectMany(z => z.EndpointCodes).ToHashSet(StringComparer.Ordinal);
        foreach (var slot in endpoints.Where(e => e.IsEnabled && IsParkOrQueue(e) && !StandsAt(e) && !OnItsWay(e.X, e.Y))
                     .OrderBy(e => Dist(robot.PoseX, robot.PoseY, e.X, e.Y)))
        {
            if (await QueuePointFreeAsync(job, robot, slot, policy, cancellationToken))
            {
                if (inTheWay)
                {
                    logger.LogInformation("Robot {Robot} stands in the way out of {Bay}: it waits at {Slot} instead",
                        robot.Code, bay.Code, slot.Code);
                }

                return new ZoneApproachDecision(Pose(slot, job.MapVersionId), zoneKey, since, busy.Value.Reason, busy.Value.Robot);
            }
        }

        // Nowhere to stand aside, and the robot that claimed the bay is only ON ITS WAY there and waits for THIS one:
        // this one goes first. The other one waits where it stands (a stop: it has not entered yet). Sim V022 2026-11-24:
        // R1 at PARKING-A headed for bay A had to pass R2 at SHELF-C-1, R2 waited for bay A, every parking / queue place
        // lay on R1's way, and both stood still.
        // Only when that robot is really stopped by this one (traffic says so) or no traffic view exists. Lab V032
        // 2026-12-08: RBT-001 parked at PARKING-A "went first" while RBT-002 was still driving up from PARKING-B with a
        // grant; RBT-002 was never told, drove on and stopped at the INBOUND edge in the corridor, in RBT-001's way out.
        if (MayGoFirst(inTheWay, busy.Value.Reason.Contains("is on its way into", StringComparison.Ordinal),
                occupantView is null || blockedByMe))
        {
            logger.LogInformation("Robot {Robot} has nowhere to stand aside for the robot heading into {Bay} and blocks it: it goes first",
                robot.Code, bay.Code);
            return new ZoneApproachDecision(goal, null, null, "goes first", null);
        }

        return new ZoneApproachDecision(null, zoneKey, since, busy.Value.Reason, busy.Value.Robot);
    }

    /// <summary>
    /// CHECK ROUTE_CLEAR. Fails (the robot stays at its stop, the check is tried again) only when something that is not
    /// a robot shuts the way with no way around: that does not go away by waiting for traffic. A busy bay or another
    /// robot on the way passes: the MOVE then waits at the bay's queue point / for traffic, which is where waiting
    /// belongs. Outputs record the cost of the way and the decision, for the operator and for the evidence trail.
    /// </summary>
    private async Task<(bool Passed, string Reason)> EvaluateRouteClearAsync(
        Job job, IReadOnlyDictionary<string, JsonElement> inputs, Dictionary<string, JsonElement> outputs,
        CancellationToken cancellationToken)
    {
        void Out(string key, object? value) => outputs[key] = JsonSerializer.SerializeToElement(value);

        var goal = await navigation.GetEndpointPoseAsync(inputs["endpointId"].GetGuid(), cancellationToken);
        Guid? robotId = inputs.TryGetValue("robotId", out var rid) && rid.ValueKind == JsonValueKind.String ? rid.GetGuid()
            : job.ContextValues.TryGetValue(AssignedRobotKey, out var aid) && aid.ValueKind == JsonValueKind.String ? aid.GetGuid()
            : null;
        var robot = robotId is { } id ? await fleet.GetRobotAsync(id, cancellationToken) : null;
        if (goal is null || robot is null)
        {
            Out("decision", "NO_ROUTE");
            return (false, goal is null ? "endpoint_not_found" : "robot_not_found");
        }

        // The bay the endpoint is in: busy means wait at its queue point (the MOVE goes there), never a failure.
        var mapDir = trafficOptions?.Value.SemanticMapDirectory?.Trim() ?? "";
        var policy = Directory.Exists(mapDir) && SemanticReservation.TryLoadFromDirectory(mapDir, job.MapVersionId, "") is { } loaded
            ? trafficOptions!.Value.ApplySemanticOverrides(loaded)
            : null;
        string? bayBusy = null;
        if (policy is { UsesZoneChain: true } && TrafficZones.ZoneAt(policy.TrafficZones, goal.X, goal.Y) is { Kind: TrafficZoneKind.Bay } bay)
        {
            Out("zone", bay.Code);
            var busy = await ZoneBusyByAsync(job, robot, bay, ZoneQueuePrefix + bay.Code, null, cancellationToken);
            bayBusy = busy?.Reason;
            Out("zoneBusy", bayBusy is not null);
        }

        // Cost of the way and what is in it: the robot's own live costmap against the map.
        var staticGrid = Directory.Exists(mapDir) ? RouteCostEvaluator.FromBundle(mapDir) : null;
        if (staticGrid is null)
        {
            Out("decision", bayBusy is null ? "PASS" : "WAIT_AT_QUEUE");
            return (true, "no map bundle to judge the way: traffic decides");
        }

        var live = liveCostmaps?.Get(robot.Code, "global") is { } sample ? RouteCostEvaluator.FromLiveCostmap(sample.Body) : null;
        var others = new List<(Guid, double, double, double)>();
        if (segmentedTraffic is not null)
        {
            var snapshot = await segmentedTraffic.GetTrafficSnapshotAsync(cancellationToken);
            var radius = policy?.FootprintRadiusMeters ?? 0.24;
            others.AddRange(snapshot.Robots
                .Where(r => r.RobotId != robot.Id && r.X is not null && r.Y is not null)
                .Select(r => (r.RobotId, r.X!.Value, r.Y!.Value, radius)));
        }

        var analysis = RouteCostEvaluator.Analyze(staticGrid, live, robot.PoseX, robot.PoseY, goal.X, goal.Y, others);
        Out("pathLengthMeters", Math.Round(analysis.LengthMeters, 2));
        Out("estimatedSeconds", Math.Round(analysis.EstimatedSeconds, 1));
        Out("narrowCells", analysis.NarrowCells);
        Out("liveCostmap", analysis.LiveCostmap);
        if (analysis.BlockingRobot is { } blocking)
        {
            Out("blockingRobotId", blocking);
        }

        var (passed, decision) = analysis.Verdict switch
        {
            RouteCostEvaluator.Verdict.BlockedByObstacle => (false, "BLOCKED_OBSTACLE"),
            RouteCostEvaluator.Verdict.NoRoute => (false, "NO_ROUTE"),
            _ when bayBusy is not null => (true, "WAIT_AT_QUEUE"),
            RouteCostEvaluator.Verdict.BlockedByRobot => (true, "WAIT_FOR_ROBOT"),
            RouteCostEvaluator.Verdict.Reroute => (true, "REROUTE"),
            _ => (true, "PASS")
        };
        Out("decision", decision);
        var reason = bayBusy is not null ? $"{analysis.Reason}; {bayBusy}: waits at the queue point" : analysis.Reason;
        if (!passed)
        {
            logger.LogWarning("Job {JobNo} ROUTE_CLEAR to {Endpoint}: {Decision} ({Reason})", job.JobNo, goal.Code, decision, reason);
        }

        return (passed, reason);
    }

    /// <summary>When the given robot's open MOVE (another Job) started waiting for this zone; null when it does not.</summary>
    private async Task<DateTimeOffset?> WaitsForZoneSinceAsync(Job job, Guid robotId, string zoneKey, CancellationToken cancellationToken)
    {
        var waits = await db.JobSteps.AsNoTracking()
            .Where(s => s.StepType == StepType.MOVE
                        && (s.Status == JobStepStatus.WAITING || s.Status == JobStepStatus.EXECUTING)
                        && s.JobTask.JobId != job.Id
                        && s.JobTask.Job.Status == JobStatus.RUNNING)
            .Select(s => new { s.OutputValues, s.ResolvedInputs })
            .ToListAsync(cancellationToken);
        foreach (var w in waits)
        {
            if (w.ResolvedInputs.TryGetValue("robotId", out var r) && r.ValueKind == JsonValueKind.String && r.GetGuid() == robotId
                && w.OutputValues.TryGetValue(AreaQueueZoneKey, out var z) && z.ValueKind == JsonValueKind.String && z.GetString() == zoneKey
                && w.OutputValues.TryGetValue(AreaWaitSinceKey, out var since))
            {
                return since.GetDateTimeOffset();
            }
        }

        return null;
    }

    /// <summary>
    /// The held robot (backed off, holding) stands at a queue point of the bay its own goal is in, and that bay is free:
    /// driving on takes it into the bay, which is also out of the other robot's way. Holding there instead made the other
    /// robot back off, come again and back off for good (lab V032 2026-12-04 H1: RBT-002 held at EP-QUEUE-A of a free
    /// INBOUND, RBT-001's way to SHELF-A-1 ran past it, RBT-001 went back and forth to EP-QUEUE-B).
    /// </summary>
    private async Task<bool> HeldAtFreeBayQueueAsync(OpenMove held, CancellationToken cancellationToken)
    {
        var mapDir = trafficOptions?.Value.SemanticMapDirectory?.Trim() ?? "";
        if (held.Target is not { } goalId || !Directory.Exists(mapDir))
        {
            return false;
        }

        var job = await db.Jobs.AsNoTracking().FirstOrDefaultAsync(j => j.Id == held.JobId, cancellationToken);
        var loaded = job is null ? null : SemanticReservation.TryLoadFromDirectory(mapDir, job.MapVersionId, "");
        if (job is null || loaded is null)
        {
            return false;
        }

        var policy = trafficOptions!.Value.ApplySemanticOverrides(loaded);
        var goal = await navigation.GetEndpointPoseAsync(goalId, cancellationToken);
        var robot = await fleet.GetRobotAsync(held.RobotId, cancellationToken);
        if (!policy.UsesZoneChain || goal is null || robot is null
            || TrafficZones.ZoneAt(policy.TrafficZones, goal.X, goal.Y) is not { Kind: TrafficZoneKind.Bay } bay
            || bay.QueueEndpointCodes.IsDefaultOrEmpty)
        {
            return false;
        }

        // A retreat leg counts as arrived up to RetreatArrivalToleranceMeters (+0.02) from its point: the held robot may stand
        // that far off (lab V032 2026-12-07 H1: 0.31 m from EP-QUEUE-A, 0.30 m was asked, so it held 90 s by a free bay).
        var atItsQueue = (await navigation.GetEndpointsOnMapAsync(job.MapVersionId, cancellationToken))
            .Any(e => e.IsEnabled && bay.QueueEndpointCodes.Contains(e.Code)
                      && Dist(robot.PoseX, robot.PoseY, e.X, e.Y)
                      <= Math.Max(Math.Max(QueueOccupiedRadiusMeters, RetreatArrivalToleranceMeters + 0.02), e.PositionTolerance));
        return atItsQueue && await ZoneBusyByAsync(job, robot, bay, ZoneQueuePrefix + bay.Code, null, cancellationToken) is null;
    }

    /// <summary>
    /// Whether a robot waiting for a busy bay stands in the way of the robot that has it. A robot parked on a PARK / QUEUE
    /// place counts only when traffic says the other robot is stopped because of it: a lane may run right past a parking
    /// place (V032: the way from PARKING-B up to INBOUND passes PARKING-A) and traffic plans around a robot standing
    /// there. Elsewhere the geometric test (on the other robot's planned way) or a leaving robot it blocks still counts.
    /// </summary>
    public static bool CountsAsInTheWay(bool standsParked, bool trafficSaysBlockedByMe, bool leavingAndBlockedByMe, bool onItsWay) =>
        standsParked ? trafficSaysBlockedByMe : leavingAndBlockedByMe || onItsWay;

    /// <summary>
    /// "Goes first" over the robot that claimed the bay: only when this one is in its way, that robot is only on its way
    /// in, and it is actually stopped by this one. A claimant still driving keeps its turn; this robot waits where it is.
    /// </summary>
    public static bool MayGoFirst(bool inTheWay, bool claimantOnItsWayIn, bool claimantBlockedByMe) =>
        inTheWay && claimantOnItsWayIn && claimantBlockedByMe;

    /// <summary>The part of a plan still ahead of a robot standing at (x, y): from the plan point nearest to it on.</summary>
    public static IReadOnlyList<SemanticPlanPose> RestOfPath(IReadOnlyList<SemanticPlanPose> path, double x, double y)
    {
        if (path.Count == 0)
        {
            return [];
        }

        var nearest = 0;
        var best = double.MaxValue;
        for (var i = 0; i < path.Count; i++)
        {
            var d = Dist(path[i].X, path[i].Y, x, y);
            if (d < best)
            {
                best = d;
                nearest = i;
            }
        }

        return path.Skip(nearest).ToList();
    }

    /// <summary>A place a robot may wait at by its type: parking or queue (no code list, so a new map needs no setting).</summary>
    private static bool IsParkOrQueue(EndpointPoseWithType e) =>
        e.EndpointType is Navigation.Enums.EndpointType.PARK or Navigation.Enums.EndpointType.QUEUE;

    private static EndpointPoseSnapshot Pose(EndpointPoseWithType e, Guid mapVersionId) =>
        new(e.Id, mapVersionId, e.Code, e.X, e.Y, e.Yaw ?? 0, e.IsEnabled, e.PositionTolerance);

    /// <summary>
    /// Why the bay is not free for this robot: another robot holds it in traffic or stands in it, another Job's MOVE is
    /// on its way to an endpoint in it, or another robot waited for it first. Null: free.
    /// </summary>
    private async Task<(string Reason, Guid? Robot)?> ZoneBusyByAsync(
        Job job, RobotSnapshot robot, TrafficZone bay, string zoneKey, DateTimeOffset? mySince, CancellationToken cancellationToken)
    {
        if (segmentedTraffic is not null)
        {
            var snapshot = await segmentedTraffic.GetTrafficSnapshotAsync(cancellationToken);
            // The bay's own queue points may lie inside its ring (V032: EP-QUEUE-A in ZONE-INBOUND). A robot waiting on
            // one is outside the bay's work area, never "in" it. Home sim 2026-12-04: R2 waited at EP-QUEUE-A for ROOM-A,
            // R1 in ROOM-A waited for INBOUND "because R2 stands in it", and both waited for good.
            var bayQueues = bay.QueueEndpointCodes.IsDefaultOrEmpty
                ? []
                : (await navigation.GetEndpointsOnMapAsync(job.MapVersionId, cancellationToken))
                    .Where(e => e.IsEnabled && bay.QueueEndpointCodes.Contains(e.Code)).ToList();
            foreach (var other in snapshot.Robots.Where(r => r.RobotId != robot.Id))
            {
                if (other.OccupiedResourceIds.Contains(bay.ResourceId))
                {
                    return ($"{bay.Code} is held by another robot", other.RobotId);
                }

                if (other.X is double ox && other.Y is double oy && SemanticReservation.PointInRing(ox, oy, bay.Ring)
                    && !bayQueues.Any(q => Dist(ox, oy, q.X, q.Y) <= Math.Max(QueueOccupiedRadiusMeters, q.PositionTolerance)))
                {
                    return ($"another robot stands in {bay.Code}", other.RobotId);
                }
            }
        }

        // This robot already stands in the bay (it works its way through it: pickup A-1 then A-2): nobody else is in it
        // (checked above), so it keeps the bay for its next stop there. A robot outside that waited for the bay "first"
        // waits a little longer. Lab V029 2026-11-29 H2: RBT-002 picked up at A-1, was sent out of ROOM-A to EP-QUEUE-B
        // because RBT-001 had queued for ROOM-A, met RBT-001 on its way in, STEP_BACK twice, about 3 minutes lost.
        if (SemanticReservation.PointInRing(robot.PoseX, robot.PoseY, bay.Ring))
        {
            return null;
        }

        var endpoints = await navigation.GetEndpointsOnMapAsync(job.MapVersionId, cancellationToken);
        var inBay = endpoints.Where(e => SemanticReservation.PointInRing(e.X, e.Y, bay.Ring)).Select(e => e.Id).ToHashSet();
        var others = await db.JobSteps.AsNoTracking()
            .Where(s => s.StepType == StepType.MOVE
                        && (s.Status == JobStepStatus.EXECUTING || s.Status == JobStepStatus.WAITING)
                        && s.JobTask.JobId != job.Id
                        && s.JobTask.Job.Status == JobStatus.RUNNING)
            .Select(s => new { s.JobTask.Job.JobNo, s.Status, s.TargetEndpointId, s.OutputValues, s.ResolvedInputs, JobStartedAt = s.JobTask.Job.StartedAt })
            .ToListAsync(cancellationToken);
        foreach (var other in others)
        {
            Guid? theirRobot = other.ResolvedInputs.TryGetValue("robotId", out var r) && r.ValueKind == JsonValueKind.String ? r.GetGuid() : null;
            if (theirRobot == robot.Id)
            {
                continue;
            }

            var theirZone = other.OutputValues.TryGetValue(AreaQueueZoneKey, out var z) && z.ValueKind == JsonValueKind.String ? z.GetString() : null;
            if (theirZone == zoneKey)
            {
                // It waits because of THIS robot (it saw this one on its way in): this one does not wait for it.
                if (other.OutputValues.TryGetValue(GoalBlockerKey, out var waitsFor) && waitsFor.ValueKind == JsonValueKind.String
                    && waitsFor.GetGuid() == robot.Id)
                {
                    continue;
                }

                // First come, first served: the one that started waiting earlier goes first, decided once.
                if (other.OutputValues.TryGetValue(AreaWaitSinceKey, out var since)
                    && (mySince is null || since.GetDateTimeOffset() < mySince))
                {
                    return ($"{other.JobNo} waits for {bay.Code} first", theirRobot);
                }

                continue;
            }

            if (other.Status == JobStepStatus.EXECUTING && theirZone is null
                && other.TargetEndpointId is Guid target && inBay.Contains(target))
            {
                // Both on their way at the same time (sim V030 P4: two trips started together from PARKING-A / -B): only
                // the one that started later gives way, else each waited for the other.
                // A MOVE not sent yet has no start time: it counts as the later one; equal times go by robot id, so both
                // sides decide the same way and exactly one of them gives way.
                // The Jobs' start times: set once, the same whichever of the two decides first (the MOVE steps' own
                // times were still being written while the other one looked, and both gave way).
                // Only while neither is sent: once its NAVIGATE is out it is on its way in, whichever Job started first (sim
                // 2026-12-01 S2: Jobs queued by the dispatcher start before their MOVEs go out, so the older Job's MOVE went
                // second and drove into the bay the other robot was already entering).
                var mine = job.StartedAt ?? DateTimeOffset.MaxValue;
                var theirs = other.JobStartedAt ?? DateTimeOffset.MaxValue;
                var theirsSent = other.OutputValues.ContainsKey(RobotCommandIdKey);
                if (!theirsSent && (mine < theirs || (mine == theirs && robot.Id.CompareTo(theirRobot ?? Guid.Empty) < 0)))
                {
                    continue;
                }

                return ($"{other.JobNo} is on its way into {bay.Code}", theirRobot);
            }
        }

        return null;
    }

    /// <summary>
    /// Nobody else stands on it, drives to it (as a queue point or a goal), or holds its slot.
    /// </summary>
    private async Task<bool> QueuePointFreeAsync(
        Job job, RobotSnapshot robot, EndpointPoseWithType point, SemanticTrafficPolicy policy, CancellationToken cancellationToken)
    {
        var slot = TrafficZones.ZoneAt(policy.TrafficZones, point.X, point.Y);
        if (segmentedTraffic is not null)
        {
            var snapshot = await segmentedTraffic.GetTrafficSnapshotAsync(cancellationToken);
            foreach (var other in snapshot.Robots.Where(r => r.RobotId != robot.Id))
            {
                if (other.X is double ox && other.Y is double oy
                    && Dist(ox, oy, point.X, point.Y) <= Math.Max(QueueOccupiedRadiusMeters, point.PositionTolerance))
                {
                    return false;
                }

                if (slot is { Kind: TrafficZoneKind.Slot } && other.OccupiedResourceIds.Contains(slot.ResourceId))
                {
                    return false;
                }
            }
        }

        var others = await db.JobSteps.AsNoTracking()
            .Where(s => s.StepType == StepType.MOVE
                        && (s.Status == JobStepStatus.EXECUTING || s.Status == JobStepStatus.WAITING)
                        && s.JobTask.JobId != job.Id
                        && s.JobTask.Job.Status == JobStatus.RUNNING)
            .Select(s => new { s.TargetEndpointId, s.OutputValues })
            .ToListAsync(cancellationToken);
        return !others.Any(o =>
            (o.TargetEndpointId == point.Id && !o.OutputValues.ContainsKey(AreaQueueLegKey))
            || (o.OutputValues.TryGetValue(AreaQueueLegKey, out var leg) && leg.ValueKind == JsonValueKind.String && leg.GetString() == point.Code));
    }
}
