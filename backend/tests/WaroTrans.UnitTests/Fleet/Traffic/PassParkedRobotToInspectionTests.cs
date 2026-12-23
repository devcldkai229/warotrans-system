using System.Collections.Immutable;
using WaroTrans.Fleet.Traffic;

namespace WaroTrans.UnitTests.Fleet.Traffic;

/// <summary>
/// Production 2026-12-21 and 2026-12-23, MAP-ONE-V039: every drive from EP-QUEUE-B up to EP-QUALITY-INSPECTION past a robot
/// parked at EP-PARKING-A stopped beside it and stayed there ("Capacity @ ZONE-PARKING-A") until somebody drove it by hand,
/// with 12-15 cm between the two bodies. Replayed with the map's zones, the robots' own bodies and the recorded poses.
/// </summary>
public class PassParkedRobotToInspectionTests
{
    private static ImmutableArray<(double X, double Y)> Rect(double x0, double x1, double y0, double y1) =>
        ImmutableArray.Create((x0, y0), (x1, y0), (x1, y1), (x0, y1));

    // map_one_v039/traffic_zones.json
    internal static ImmutableArray<TrafficZone> Zones(double parkingLeft = 3.85, double parkingTop = 0.77) =>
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
        new("ZONE-EAST-N", TrafficZoneKind.Yard, Rect(3.17, parkingLeft, 0.02, 0.77), [], []),
        new("ZONE-EAST-S", TrafficZoneKind.Yard, Rect(3.17, 3.85, -1.6, -0.65), [], []),
        new("ZONE-PARKING-A", TrafficZoneKind.Slot, Rect(parkingLeft, 4.75, 0.02, parkingTop), [], ["EP-PARKING-A"]),
        new("ZONE-CHARGE", TrafficZoneKind.Slot, Rect(3.85, 4.75, -0.45, 0.02), [], ["EP-CHARGE"]),
        new("ZONE-PARKING-B", TrafficZoneKind.Slot, Rect(3.85, 4.75, -1.6, -0.45), [], ["EP-PARKING-B"]),
        new("ZONE-QUEUE-B", TrafficZoneKind.Slot, Rect(3.17, 3.85, -0.65, 0.02), [], ["EP-QUEUE-B"])
    ];

    // The bodies production runs with (Traffic:RobotFootprints): half length, half width, centre offset.
    internal static readonly (double Hl, double Hw, double Off) Body1 = (0.16, 0.13, 0.05);
    internal static readonly (double Hl, double Hw, double Off) Body2 = (0.135, 0.12, 0.0);

    private readonly Guid _rbt1 = new("69c17186-85e5-479b-bc93-c79c041e6ea7");
    private readonly Guid _rbt2 = new("838c01b5-b5bb-4379-840d-04566f2f3f56");

    private TrafficState NewState(ImmutableArray<TrafficZone> zones)
    {
        var state = new TrafficState(
            new TrafficOptions
            {
                Mode = TrafficCoordinatorMode.Semantic,
                EventLogCapacity = 512,
                AuthorityTtlSec = 600,
                LocalizationMarginMeters = 0.05,
                SemanticPrefixGrant = true,
                SemanticResourceModel = "Zones",
                SemanticZoneRequestMeters = 0.6
            },
            new FakeTimeProvider());
        state.BeginEpoch(100);
        Assert.True(state.BindSemanticPolicy(new SemanticTrafficPolicy(
            "fp-v039", Guid.NewGuid(), "MAP-ONE-V039", CellSizeMeters: 0.10, HorizonMeters: 20.0,
            FootprintHalfLength: 0.16, FootprintHalfWidth: 0.135, [], [], PathToleranceMeters: 0.15,
            LaneHalfWidthMeters: 0.14, ZoneMarginMeters: 0.05, TrafficZones: zones, ZoneChain: true, ZonesOnly: true,
            ZoneLookahead: 4, ZoneRequestMeters: 0.6, BodyMarginMeters: 0.05)).Ok);
        state.CompleteReconciliation([]);
        state.SetRobotFootprint(_rbt1, Body1.Hl, Body1.Hw, Body1.Off);
        state.SetRobotFootprint(_rbt2, Body2.Hl, Body2.Hw, Body2.Off);
        return state;
    }

    /// <summary>
    /// The way Nav2 plans from <paramref name="start"/> to <paramref name="goal"/>: the shortest one that keeps the turning
    /// centre 0.26 m from the parked body it sees (drawn 0.02 m wider) and from the wall end between PARKING-A and QI.
    /// </summary>
    private static List<(double X, double Y)> NavWay(
        (double X, double Y) start, (double X, double Y) goal, (double X, double Y, double Yaw) parked, (double Hl, double Hw, double Off) body)
    {
        const double keep = 0.26;
        var around = new List<(double X, double Y)>();
        void Round(double x, double y)
        {
            for (var k = 0; k < 72; k++)
            {
                around.Add((x + keep * Math.Cos(k * Math.PI / 36), y + keep * Math.Sin(k * Math.PI / 36)));
            }
        }

        var (c, s) = (Math.Cos(parked.Yaw), Math.Sin(parked.Yaw));
        foreach (var (l, w) in new[] { (1, 1), (1, -1), (-1, 1), (-1, -1) })
        {
            var (a, b) = (body.Off + l * (body.Hl + 0.02), w * (body.Hw + 0.02));
            Round(parked.X + a * c - b * s, parked.Y + a * s + b * c);
        }

        Round(4.24, 0.745);
        Round(4.24, 0.795);

        // The obstacles lie right of the straight line: the left side of the convex hull is the shortest way round them.
        var len = Math.Sqrt(Math.Pow(goal.X - start.X, 2) + Math.Pow(goal.Y - start.Y, 2));
        var (ux, uy) = ((goal.X - start.X) / len, (goal.Y - start.Y) / len);
        var hull = new List<(double T, double Left, double X, double Y)>();
        foreach (var p in around.Append(start).Append(goal)
                     .Select(p => (T: (p.X - start.X) * ux + (p.Y - start.Y) * uy, Left: -(p.X - start.X) * uy + (p.Y - start.Y) * ux, p.X, p.Y))
                     .Where(p => p.T >= 0 && p.T <= len && p.Left >= -1e-9).OrderBy(p => p.T))
        {
            while (hull.Count >= 2
                   && (hull[^1].T - hull[^2].T) * (p.Left - hull[^2].Left) - (hull[^1].Left - hull[^2].Left) * (p.T - hull[^2].T) >= 0)
            {
                hull.RemoveAt(hull.Count - 1);
            }

            hull.Add(p);
        }

        return hull.Select(p => (p.X, p.Y)).ToList();
    }

    internal static List<SemanticPlanPose> Sample(IReadOnlyList<(double X, double Y)> way, double startYaw, double goalYaw)
    {
        var poses = new List<SemanticPlanPose> { new(way[0].X, way[0].Y, startYaw) };
        for (var i = 1; i < way.Count; i++)
        {
            var (dx, dy) = (way[i].X - way[i - 1].X, way[i].Y - way[i - 1].Y);
            var n = Math.Max(1, (int)Math.Ceiling(Math.Sqrt(dx * dx + dy * dy) / 0.03));
            for (var k = 1; k <= n; k++)
            {
                poses.Add(new SemanticPlanPose(way[i - 1].X + dx * k / n, way[i - 1].Y + dy * k / n, Math.Atan2(dy, dx)));
            }
        }

        poses.Add(poses[^1] with { Yaw = goalYaw });
        return poses;
    }

    /// <summary>
    /// Drives the plan as the robot does: a heartbeat at every pose, on to the next one only while its body stays inside the
    /// permit cells it holds there. Returns the pose where its gate stops it, or the goal.
    /// </summary>
    private static SemanticPlanPose Drive(TrafficState s, Guid robot, (double Hl, double Hw, double Off) body, List<SemanticPlanPose> plan)
    {
        var fingerprint = "fp-v039";
        s.MarkOnline(robot, plan[0].X, plan[0].Y, localizationOk: true, poseYaw: plan[0].Yaw);
        s.AcquireSemanticPlan(new SemanticPlanProposeRequest(Guid.NewGuid(), robot, robot.ToString("N")[..6], fingerprint, 1,
            [.. plan], null, null, null, PlanHash: "h1", CommandId: Guid.NewGuid()));
        for (var i = 1; i < plan.Count; i++)
        {
            var next = plan[i];
            var cells = new HashSet<string>(StringComparer.Ordinal);
            SemanticReservation.RectCellsExact(next.X + body.Off * Math.Cos(next.Yaw), next.Y + body.Off * Math.Sin(next.Yaw), next.Yaw,
                body.Hl, body.Hw, 0.10, cells);
            var held = s.Snapshot().Robots.Single(r => r.RobotId == robot).Authority?.ResourceIds.ToHashSet(StringComparer.Ordinal) ?? [];
            if (!cells.IsSubsetOf(held))
            {
                return plan[i - 1];
            }

            s.MarkOnline(robot, next.X, next.Y, localizationOk: true, poseYaw: next.Yaw);
        }

        return plan[^1];
    }

    private static readonly (double X, double Y) QueueB = (3.508, -0.321);
    private static readonly (double X, double Y) Inspection = (4.272, 1.295);

    // Ways a robot stands at EP-PARKING-A (4.134, 0.299, 90 degrees): the poses recorded on production, then others within its
    // arrival tolerance (0.10 m from the point, 10 degrees). Of 170 such poses the two robots pass at 166; RBT-001 (its nose
    // is longer) is still refused past a robot parked 7-10 cm off towards the yard, which production never showed.
    public static TheoryData<double, double, double> ParkedPoses => new()
    {
        { 4.147, 0.234, 87 }, { 4.164, 0.294, 91 }, { 4.156, 0.237, 83.2 }, { 4.100, 0.343, 89.5 }, { 4.187, 0.224, 85.8 },
        { 4.084, 0.299, 90 }, { 4.084, 0.320, 80 }, { 4.063, 0.228, 100 }, { 4.234, 0.299, 90 }, { 4.134, 0.399, 100 }, { 4.134, 0.199, 80 }
    };

    [Theory]
    [MemberData(nameof(ParkedPoses))]
    public void RBT_002_drives_to_inspection_past_RBT_001_parked_at_PARKING_A(double x, double y, double degrees)
    {
        var s = NewState(Zones());
        var parked = (X: x, Y: y, Yaw: degrees * Math.PI / 180);
        s.MarkOnline(_rbt1, parked.X, parked.Y, localizationOk: true, poseYaw: parked.Yaw);

        var end = Drive(s, _rbt2, Body2, Sample(NavWay(QueueB, Inspection, parked, Body1), Math.PI / 2, 0));

        Assert.True(Math.Abs(end.X - Inspection.X) < 0.02 && Math.Abs(end.Y - Inspection.Y) < 0.02,
            $"stopped at ({end.X:F2}, {end.Y:F2}) | " + string.Join(" | ", s.Snapshot().RecentEvents.TakeLast(6)));
    }

    [Theory]
    [MemberData(nameof(ParkedPoses))]
    public void RBT_001_drives_to_inspection_past_RBT_002_parked_at_PARKING_A(double x, double y, double degrees)
    {
        var s = NewState(Zones());
        var parked = (X: x, Y: y, Yaw: degrees * Math.PI / 180);
        s.MarkOnline(_rbt2, parked.X, parked.Y, localizationOk: true, poseYaw: parked.Yaw);

        var end = Drive(s, _rbt1, Body1, Sample(NavWay(QueueB, Inspection, parked, Body2), Math.PI / 2, 0));

        Assert.True(Math.Abs(end.X - Inspection.X) < 0.02 && Math.Abs(end.Y - Inspection.Y) < 0.02,
            $"stopped at ({end.X:F2}, {end.Y:F2}) | " + string.Join(" | ", s.Snapshot().RecentEvents.TakeLast(6)));
    }

    [Fact]
    public void The_recorded_track_of_RBT_002_past_the_held_RBT_001_goes_through()
    {
        // 2026-12-23 11:31: it stopped at (3.763, 0.542); the poses after that are the way the manual rescue took it to QI.
        var s = NewState(Zones());
        s.MarkOnline(_rbt1, 4.164, 0.294, localizationOk: true, poseYaw: 91 * Math.PI / 180);
        List<(double X, double Y)> way =
            [(3.511, -0.325), (3.596, -0.049), (3.681, 0.223), (3.751, 0.504), (3.763, 0.542), (3.799, 0.616), (3.850, 0.850), (3.906, 1.100), (3.977, 1.246), Inspection];

        var end = Drive(s, _rbt2, Body2, Sample(way, 77.7 * Math.PI / 180, 0));

        Assert.Equal((Inspection.X, Inspection.Y), (Math.Round(end.X, 3), Math.Round(end.Y, 3)));
    }

    [Fact]
    public void A_way_that_would_come_too_close_to_the_parked_robot_is_still_refused()
    {
        // Straight at the robot's side: 0.03 m between the bodies.
        var s = NewState(Zones());
        s.MarkOnline(_rbt2, 4.147, 0.234, localizationOk: true, poseYaw: Math.PI / 2);

        var end = Drive(s, _rbt1, Body1, Sample([(3.865, -0.40), (3.865, 0.95), Inspection], Math.PI / 2, 0));

        Assert.True(end.Y < 0.05, $"drove on to ({end.X:F2}, {end.Y:F2})");
    }

    [Fact]
    public void Another_robot_standing_askew_in_the_way_is_not_driven_into()
    {
        // 2026-12-23 11:19: RBT-002 half out of its slot at (3.979, 0.515), 128 degrees. There is no room past it there.
        var s = NewState(Zones());
        s.MarkOnline(_rbt2, 3.979, 0.515, localizationOk: true, poseYaw: 128 * Math.PI / 180);

        var end = Drive(s, _rbt1, Body1, Sample([(3.604, -0.533), (3.73, 0.008), (3.80, 0.40), (3.90, 0.90), Inspection], 1.29, 0));

        Assert.True(end.Y < 0.35, $"drove on to ({end.X:F2}, {end.Y:F2})");
    }

    [Fact]
    public void A_smaller_PARKING_A_would_make_the_parked_robot_hold_the_yard_beside_it()
    {
        // The slot is as small as the place allows: a robot parked at the edge of its tolerance fills it (body + 0.02 m).
        // Cut 7 cm off its left side and that robot also holds EAST-N, the only way past it.
        bool HoldsYard(double left)
        {
            var s = NewState(Zones(parkingLeft: left));
            s.MarkOnline(_rbt1, 4.060, 0.299, localizationOk: true, poseYaw: 100 * Math.PI / 180);
            return s.Snapshot().Resources.Any(r => r.ResourceId == "zone:ZONE-EAST-N" && r.Holders.Contains(_rbt1));
        }

        Assert.False(HoldsYard(3.85));
        Assert.True(HoldsYard(3.92));
    }

    [Fact]
    public void The_gap_between_two_bodies_is_measured_corner_to_side_and_zero_when_they_cross()
    {
        var a = (X: 0.0, Y: 0.0, Yaw: 0.0, Hl: 0.2, Hw: 0.1);
        Assert.Equal(0.3, TrafficState.BoxGap(a, (0.6, 0.0, 0.0, 0.1, 0.1)), 6);
        Assert.Equal(Math.Sqrt(0.02), TrafficState.BoxGap(a, (0.4, 0.3, 0.0, 0.1, 0.1)), 6);
        Assert.Equal(0.4 - 0.1 * Math.Sqrt(2), TrafficState.BoxGap(a, (0.6, 0.0, Math.PI / 4, 0.1, 0.1)), 6);
        // A cross: no corner of one lies inside the other.
        Assert.Equal(0.0, TrafficState.BoxGap((0, 0, 0, 0.5, 0.05), (0, 0, Math.PI / 2, 0.5, 0.05)), 6);
    }
}
