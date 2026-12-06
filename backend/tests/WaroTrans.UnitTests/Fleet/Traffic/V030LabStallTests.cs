using System.Collections.Immutable;
using WaroTrans.Fleet.Traffic;

namespace WaroTrans.UnitTests.Fleet.Traffic;

/// <summary>
/// Stalls seen on the two real robots on MAP-ONE-V030 (lab 2026-12-01), replayed with the bundle's zone partition, the
/// robots' own footprints and the poses / plans the Host had at the time.
/// </summary>
public class V030LabStallTests
{
    private static ImmutableArray<(double X, double Y)> Rect(double x0, double x1, double y0, double y1) =>
        ImmutableArray.Create((x0, y0), (x1, y0), (x1, y1), (x0, y1));

    // map_one_v030/traffic_zones.json
    private static readonly ImmutableArray<TrafficZone> Zones =
    [
        new("ZONE-INBOUND", TrafficZoneKind.Bay, Rect(0.9, 2.4, 1.47, 3.05), ["EP-QUEUE-A"], ["EP-INBOUND"]),
        new("ZONE-QUEUE-A", TrafficZoneKind.Slot, Rect(1.45, 2.4, 1.47, 1.98), [], ["EP-QUEUE-A"]),
        new("ZONE-NORTH", TrafficZoneKind.Transit, Rect(2.4, 3.82, 1.85, 3.05), [], []),
        new("ZONE-OUTBOUND", TrafficZoneKind.Bay, Rect(3.82, 4.75, 1.83, 3.05), ["EP-QUEUE-B"], ["EP-OUTBOUND"]),
        new("ZONE-LANE-DOWN", TrafficZoneKind.Transit, Rect(2.4, 3.17, 0.07, 1.85), [], []),
        new("ZONE-LANE-UP", TrafficZoneKind.Transit, Rect(3.17, 3.89, 0.77, 1.85), [], []),
        new("ZONE-QI", TrafficZoneKind.Bay, Rect(3.89, 4.75, 0.77, 1.83), ["EP-QUEUE-B"], ["EP-QUALITY-INSPECTION"]),
        new("ZONE-ROOM-B", TrafficZoneKind.Bay, Rect(0.9, 2.4, 0.07, 1.47), [], ["EP-SHELF-B-1", "EP-SHELF-B-2"]),
        new("ZONE-ROOM-A", TrafficZoneKind.Bay, Rect(0.9, 2.4, -1.6, 0.07), [], ["EP-SHELF-A-1", "EP-SHELF-A-2"]),
        new("ZONE-SOUTH", TrafficZoneKind.Transit, Rect(2.4, 3.17, -1.6, 0.07), [], []),
        new("ZONE-EAST-N", TrafficZoneKind.Yard, Rect(3.17, 3.85, 0.02, 0.77), [], []),
        new("ZONE-EAST-S", TrafficZoneKind.Yard, Rect(3.17, 3.85, -1.6, -0.65), [], []),
        new("ZONE-PARKING-A", TrafficZoneKind.Slot, Rect(3.85, 4.75, 0.02, 0.77), [], ["EP-PARKING-A"]),
        new("ZONE-CHARGE", TrafficZoneKind.Slot, Rect(3.85, 4.75, -0.55, 0.02), [], ["EP-CHARGE"]),
        new("ZONE-PARKING-B", TrafficZoneKind.Slot, Rect(3.85, 4.75, -1.6, -0.55), [], ["EP-PARKING-B"]),
        new("ZONE-QUEUE-B", TrafficZoneKind.Slot, Rect(3.17, 3.85, -0.65, 0.02), [], ["EP-QUEUE-B"])
    ];

    // map_one_v030/single_occupancy.json, zone 5 (the one beside LANE-UP).
    private static readonly ImmutableArray<SemanticZonePoly> SingleOccupancy =
    [
        new("ZONE-SINGLE-OCCUPANCY---5", ImmutableArray.Create((2.712, 1.248), (3.581, 1.241), (3.581, 0.226), (2.712, 0.223)))
    ];

    private readonly FakeTimeProvider _clock = new();
    private readonly SemanticTrafficPolicy _policy = new(
        "fp-v030", Guid.NewGuid(), "MAP-ONE-V030", CellSizeMeters: 0.10, HorizonMeters: 20.0,
        FootprintHalfLength: 0.16, FootprintHalfWidth: 0.135, SingleOccupancy, [], PathToleranceMeters: 0.15,
        LaneHalfWidthMeters: 0.14, ZoneMarginMeters: 0.05, TrafficZones: Zones, ZoneChain: true, ZonesOnly: true,
        ZoneLookahead: 4, ZoneRequestMeters: 0.6, BodyMarginMeters: 0.05);

    // RBT-001 and RBT-002 as the RealRobot profile declares them.
    private readonly Guid _rbt1 = new("69c17186-85e5-479b-bc93-c79c041e6ea7");
    private readonly Guid _rbt2 = new("838c01b5-b5bb-4379-840d-04566f2f3f56");

    private TrafficState NewState()
    {
        var state = new TrafficState(
            new TrafficOptions
            {
                Mode = TrafficCoordinatorMode.Semantic,
                EventLogCapacity = 512,
                AuthorityTtlSec = 30,
                LocalizationMarginMeters = 0.05,
                SemanticPrefixGrant = true,
                SemanticResourceModel = "Zones",
                SemanticZoneRequestMeters = 0.6
            },
            _clock);
        state.BeginEpoch(100);
        Assert.True(state.BindSemanticPolicy(_policy).Ok);
        state.CompleteReconciliation([]);
        state.SetRobotFootprint(_rbt1, 0.16, 0.13, 0.05);
        state.SetRobotFootprint(_rbt2, 0.135, 0.12, 0.0);
        return state;
    }

    private static ImmutableArray<SemanticPlanPose> Poses(params (double X, double Y, double Yaw)[] p) =>
        p.Select(q => new SemanticPlanPose(q.X, q.Y, q.Yaw)).ToImmutableArray();

    private SemanticPlanProposeRequest Plan(Guid robot, long revision, ImmutableArray<SemanticPlanPose> poses) =>
        new(Guid.NewGuid(), robot, robot.ToString("N")[..6], _policy.SemanticMapFingerprint, revision, poses,
            null, null, null, PlanHash: $"h{robot:N}{revision}", CommandId: Guid.NewGuid());

    // H3 2026-12-01 10:36: RBT-001 stood at the corner of EAST-N (3.22, 0.53) facing north-west, sent back to QUEUE-B;
    // RBT-002 stood in QI (4.06, 1.30) after inspection, bound for OUTBOUND by LANE-UP. Both bodies touched LANE-UP.
    private static readonly ImmutableArray<SemanticPlanPose> Rbt1ToQueueB = Poses(
        (3.27, 0.44, 2.2), (3.31, 0.36, -1.13), (3.35, 0.27, -1.13), (3.39, 0.19, -1.13), (3.43, 0.10, -1.13),
        (3.47, 0.02, -1.13), (3.47, -0.08, -1.51), (3.48, -0.18, -1.51), (3.49, -0.28, -1.51), (3.49, -0.38, -1.51),
        (3.50, -0.47, -1.51), (3.50, -0.57, -1.51), (3.51, -0.57, 1.57));

    private static readonly ImmutableArray<SemanticPlanPose> Rbt2ToOutbound = Poses(
        (4.06, 1.30, 0), (3.96, 1.31, 3.08), (3.86, 1.31, 3.08), (3.77, 1.32, 3.14), (3.72, 1.32, 3.14), (3.67, 1.32, 2.36),
        (3.62, 1.37, 2.36), (3.57, 1.42, 2.36), (3.52, 1.47, 1.57), (3.52, 1.57, 1.57), (3.52, 1.67, 1.57), (3.52, 1.77, 1.57),
        (3.52, 1.87, 1.57), (3.52, 1.97, 1.57), (3.52, 2.07, 1.57), (3.52, 2.17, 1.57), (3.52, 2.22, 0.28), (3.61, 2.25, 0.28),
        (3.79, 2.30, 0.28), (3.97, 2.35, 0.28), (4.11, 2.39, 1.53));

    [Fact]
    public void H3_a_robot_standing_in_QI_does_not_keep_the_corridor_beside_it_from_a_robot_driving_past()
    {
        // RBT-002 inspected at QI, its heading not known (the turning circle reaches 3 cm into LANE-UP): it holds LANE-UP.
        var s = NewState();
        s.MarkOnline(_rbt2, 4.056, 1.301, localizationOk: true);
        Assert.Contains(s.Snapshot().Resources, r => r.ResourceId == "zone:ZONE-LANE-UP" && r.Holders.Contains(_rbt2));
        s.MarkOnline(_rbt1, 3.50, 0.40, localizationOk: true, poseYaw: Math.PI / 2);

        // RBT-001 drives north up LANE-UP to OUTBOUND, its body >= 0.10 m from RBT-002's: it passes without taking LANE-UP.
        var past = s.AcquireSemanticPlan(Plan(_rbt1, 1, Line((3.50, 0.40), (3.50, 2.25), (4.20, 2.40))));
        Assert.True(past.Granted, $"{past.Reason} {past.WaitingReason} {past.BlockingOwner}");
        Assert.True(past.Authority!.ResourceIds.Contains(SemanticReservation.PassByResourceOf("ZONE-LANE-UP")),
            string.Join(" ", past.Authority.ResourceIds.Where(r => !r.StartsWith("cell:"))) + " | " + string.Join(" | ", s.Snapshot().RecentEvents.TakeLast(12)));
        Assert.DoesNotContain("zone:ZONE-LANE-UP", past.Authority.ResourceIds);
        // Its permit runs on up the corridor past RBT-002 (NORTH is asked for once it is 0.6 m away).
        Assert.Contains(SemanticReservation.CellId(35, 13), past.Authority.ResourceIds);

        // Meanwhile RBT-002 may not drive into the corridor it holds from QI.
        var out2 = s.AcquireSemanticPlan(Plan(_rbt2, 1, Rbt2ToOutbound));
        var ids = out2.Authority?.ResourceIds ?? [];
        Assert.DoesNotContain(SemanticReservation.CellId(36, 13), ids); // (3.65, 1.35): in LANE-UP, on its way out of QI
        Assert.DoesNotContain(SemanticReservation.CellId(35, 14), ids);
        Assert.DoesNotContain("zone:ZONE-NORTH", ids);
    }

    [Fact]
    public void H3_a_robot_driving_through_the_corridor_too_close_to_the_robot_in_QI_still_waits()
    {
        var s = NewState();
        s.MarkOnline(_rbt2, 4.056, 1.301, localizationOk: true);
        s.MarkOnline(_rbt1, 3.70, 0.40, localizationOk: true, poseYaw: Math.PI / 2);
        // Along x = 3.70 the turning disc (0.25 m) comes within 0.10 m of RBT-002's padded body.
        var near = s.AcquireSemanticPlan(Plan(_rbt1, 1, Line((3.70, 0.40), (3.70, 2.25))));
        var ids = near.Authority?.ResourceIds ?? [];
        Assert.True(!ids.Contains("zone:ZONE-NORTH"), string.Join(" ", ids.Where(r => !r.StartsWith("cell:"))) + " maxY " + ids.Where(r => r.StartsWith("cell:")).Select(r => int.Parse(r.Split(':')[2])).DefaultIfEmpty().Max());
    }

    [Fact]
    public void H3_the_robot_whose_plan_leaves_the_corridor_both_bodies_touch_goes_first()
    {
        // Both hold LANE-UP where they stand: RBT-002 in QI (turning circle), RBT-001 at the EAST-N corner, its plan from
        // Nav2 starting 0.1 m from the pose it was seeded at. RBT-001 backs off south to QUEUE-B, away from RBT-002.
        var s = NewState();
        s.MarkOnline(_rbt2, 4.056, 1.301, localizationOk: true);
        s.MarkOnline(_rbt1, 3.22, 0.527, localizationOk: true, poseYaw: 2.17);
        var lane = s.Snapshot().Resources.Single(r => r.ResourceId == "zone:ZONE-LANE-UP");
        Assert.Contains(_rbt1, lane.Holders);
        Assert.Contains(_rbt2, lane.Holders);

        var r2 = s.AcquireSemanticPlan(Plan(_rbt2, 1, Rbt2ToOutbound));
        var r1 = s.AcquireSemanticPlan(Plan(_rbt1, 1, Rbt1ToQueueB));

        Assert.True(r1.Granted, $"RBT-001: {r1.Reason} {r1.WaitingReason} {r1.BlockingOwner}");
        Assert.Contains("zone:ZONE-QUEUE-B", r1.Authority!.ResourceIds);
        // RBT-002 does not get the corridor while RBT-001 is still in it.
        Assert.DoesNotContain("zone:ZONE-NORTH", r2.Authority?.ResourceIds ?? []);
    }

    [Fact]
    public void A_robot_that_leaves_a_shared_corridor_but_drives_back_into_it_does_not_go_first()
    {
        var s = NewState();
        s.MarkOnline(_rbt2, 4.056, 1.301, localizationOk: true);
        s.MarkOnline(_rbt1, 3.22, 0.527, localizationOk: true, poseYaw: 2.17);
        // A little south (out of LANE-UP), then turning back north into it within the request distance.
        var back = s.AcquireSemanticPlan(Plan(_rbt1, 1, Line((3.27, 0.44), (3.35, 0.30), (3.40, 0.70))));
        Assert.False(back.Granted && back.Authority!.ResourceIds.Contains("zone:ZONE-NORTH"));
        Assert.True(s.Snapshot().RecentEvents.Any(e => e.Contains("zones-separate-refused")),
            $"{back.Granted} {back.Reason} {back.WaitingReason} " + string.Join(" ", (back.Authority?.ResourceIds ?? []).Where(r => !r.StartsWith("cell:"))) + " | " + string.Join(" | ", s.Snapshot().RecentEvents.TakeLast(8)));
    }

    [Fact]
    public void V032_H2_a_robot_sticking_into_QUEUE_B_from_EAST_N_is_not_passed_up_to_its_back()
    {
        // Lab V032 2026-12-04 H2: RBT-002's NAVIGATE failed at the end of the wall (3.36, 0.17), its centre in EAST-N, its
        // body 15 cm into QUEUE-B. RBT-001, bound for ROOM-B round the south of the wall, was let into QUEUE-B by pass-by,
        // stopped 0.14 m behind it, and neither could turn or back off any more (safety stop at 0.05 m).
        var s = NewState();
        s.MarkOnline(_rbt2, 3.36, 0.17, localizationOk: true, poseYaw: 1.67);
        Assert.Contains(s.Snapshot().Resources, r => r.ResourceId == "zone:ZONE-QUEUE-B" && r.Holders.Contains(_rbt2));
        s.MarkOnline(_rbt1, 3.36, -0.91, localizationOk: true, poseYaw: Math.PI / 2);

        var up = s.AcquireSemanticPlan(Plan(_rbt1, 1, Line((3.36, -0.91), (3.45, -0.33), (3.30, 0.30), (2.80, 0.60))));
        var ids = up.Authority?.ResourceIds ?? [];
        Assert.DoesNotContain(SemanticReservation.PassByResourceOf("ZONE-QUEUE-B"), ids);
        Assert.DoesNotContain("zone:ZONE-QUEUE-B", ids);
    }

    [Fact]
    public void A_robot_parked_inside_QUEUE_B_is_still_passed_clear_of_it()
    {
        // The slot rule pass-by is kept for a robot parked inside the slot (sim PR2 2026-12-01).
        var s = NewState();
        s.MarkOnline(_rbt2, 3.62, -0.35, localizationOk: true, poseYaw: Math.PI / 2);
        s.MarkOnline(_rbt1, 3.05, -1.00, localizationOk: true, poseYaw: Math.PI / 2);

        // RBT-001 drives up SOUTH; its padded body brushes the west edge of QUEUE-B, 0.3 m and more from RBT-002.
        var past = s.AcquireSemanticPlan(Plan(_rbt1, 1, Line((3.05, -1.00), (3.05, 0.00), (2.80, 0.60))));
        var ids = past.Authority?.ResourceIds ?? [];
        Assert.True(past.Granted, $"{past.Reason} {past.WaitingReason}");
        Assert.DoesNotContain("zone:ZONE-QUEUE-B", ids);
    }

    private static ImmutableArray<SemanticPlanPose> Line(params (double X, double Y)[] corners)
    {
        var poses = new List<SemanticPlanPose>();
        for (var i = 1; i < corners.Length; i++)
        {
            var (x0, y0) = corners[i - 1];
            var (x1, y1) = corners[i];
            var yaw = Math.Atan2(y1 - y0, x1 - x0);
            var n = Math.Max(2, (int)Math.Ceiling(Math.Sqrt(Math.Pow(x1 - x0, 2) + Math.Pow(y1 - y0, 2)) / 0.05));
            for (var k = i == 1 ? 0 : 1; k <= n; k++)
            {
                poses.Add(new SemanticPlanPose(x0 + (x1 - x0) * k / n, y0 + (y1 - y0) * k / n, yaw));
            }
        }

        return poses.ToImmutableArray();
    }
}
