using System.Collections.Immutable;
using WaroTrans.Fleet.Traffic;

namespace WaroTrans.UnitTests.Fleet.Traffic;

/// <summary>
/// "Zones" resource model (lab 2026-11-26): a robot holds the zone it is in and the next one on its path, nothing
/// more; cells are only the robot gate's permit. Same test map as <see cref="ZoneChainTrafficTests"/>.
/// </summary>
public class ZonesOnlyTrafficTests
{
    private static ImmutableArray<(double X, double Y)> Rect(double x0, double y0, double x1, double y1) =>
        ImmutableArray.Create((x0, y0), (x1, y0), (x1, y1), (x0, y1));

    private static readonly ImmutableArray<TrafficZone> Zones =
    [
        new("SLOT-A", TrafficZoneKind.Slot, Rect(-0.3, -0.3, 0.3, 0.3), [], ["EP-PARK-A"]),
        new("SLOT-B", TrafficZoneKind.Slot, Rect(-0.3, 0.9, 0.3, 1.5), [], ["EP-PARK-B"]),
        new("YARD", TrafficZoneKind.Yard, Rect(-1.0, -0.6, 1.0, 1.8), [], []),
        new("SPINE", TrafficZoneKind.Transit, Rect(1.0, -0.6, 3.0, 0.6), [], []),
        new("BAY-E", TrafficZoneKind.Bay, Rect(3.0, -0.6, 4.2, 0.6), ["EP-PARK-B"], ["EP-EAST"]),
        new("BAY-N", TrafficZoneKind.Bay, Rect(2.0, 0.6, 3.0, 1.8), ["EP-PARK-A"], ["EP-NORTH"])
    ];

    private readonly FakeTimeProvider _clock = new();
    private readonly SemanticTrafficPolicy _policy = new(
        "fp-zones", Guid.NewGuid(), "MAP-ZONES", CellSizeMeters: 0.10, HorizonMeters: 20.0,
        FootprintHalfLength: 0.16, FootprintHalfWidth: 0.135, [], [], PathToleranceMeters: 0.10,
        TrafficZones: Zones, ZoneChain: true, ZonesOnly: true, ZoneLookahead: 4);

    private readonly Guid _r1 = new("00000000-0000-0000-0000-0000000000a1");
    private readonly Guid _r2 = new("00000000-0000-0000-0000-0000000000b2");
    private readonly Guid _cmd1 = Guid.NewGuid();
    private readonly Guid _cmd2 = Guid.NewGuid();

    private TrafficState NewState()
    {
        var state = new TrafficState(
            new TrafficOptions
            {
                Mode = TrafficCoordinatorMode.Semantic,
                EventLogCapacity = 256,
                AuthorityTtlSec = 30,
                LocalizationMarginMeters = 0.05,
                SemanticPrefixGrant = true,
                SemanticResourceModel = "Zones"
            },
            _clock);
        state.BeginEpoch(100);
        Assert.True(state.BindSemanticPolicy(_policy).Ok);
        state.CompleteReconciliation([]);
        return state;
    }

    private static ImmutableArray<SemanticPlanPose> Path(params (double X, double Y)[] corners)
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

    private SemanticPlanProposeRequest Plan(Guid robot, Guid command, long revision, ImmutableArray<SemanticPlanPose> poses) =>
        new(Guid.NewGuid(), robot, robot.ToString("N")[..6], _policy.SemanticMapFingerprint, revision, poses,
            null, null, null, PlanHash: $"h{revision}", CommandId: command);

    private static RobotTrafficView View(TrafficState s, Guid robot) => s.Snapshot().Robots.Single(r => r.RobotId == robot);

    private static ImmutableArray<SemanticPlanPose> ToEast() => Path((0, 0), (0.8, 0), (3.6, 0));
    private static ImmutableArray<SemanticPlanPose> ToNorth() => Path((0, 1.2), (0.8, 0.9), (1.6, 0.1), (2.5, 0.3), (2.5, 1.2));

    [Fact]
    public void A_plan_holds_the_zone_it_starts_in_and_the_next_one_only()
    {
        var s = NewState();
        var g = s.AcquireSemanticPlan(Plan(_r1, _cmd1, 1, ToEast()));

        Assert.True(g.Granted);
        Assert.Contains("zone:SLOT-A", g.Authority!.ResourceIds);
        Assert.Contains("zone:YARD", g.Authority.ResourceIds);
        Assert.DoesNotContain("zone:SPINE", g.Authority.ResourceIds);
        Assert.DoesNotContain("zone:BAY-E", g.Authority.ResourceIds);
        // The gate's permit: a cell in the yard, none in the corridor.
        Assert.Contains(SemanticReservation.CellId(5, 0), g.Authority.ResourceIds);
        Assert.DoesNotContain(SemanticReservation.CellId(20, 0), g.Authority.ResourceIds);
    }

    [Fact]
    public void Crossing_plans_do_not_block_each_other_until_they_need_the_same_zone()
    {
        var s = NewState();
        // R1 in the corridor going east; R2 at SLOT-B going north through the same corridor later.
        Assert.True(s.AcquireSemanticPlan(Plan(_r1, _cmd1, 1, Path((1.5, 0), (3.6, 0)))).Granted);
        var g2 = s.AcquireSemanticPlan(Plan(_r2, _cmd2, 1, ToNorth()));
        Assert.True(g2.Granted); // the cell model made it wait for R1's whole path
        Assert.DoesNotContain("zone:SPINE", g2.Authority!.ResourceIds);

        // R2 drove into the yard: the corridor is still R1's, so its window does not move on.
        s.MarkOnline(_r2, 0.8, 0.9, localizationOk: true);
        Assert.DoesNotContain("zone:SPINE", View(s, _r2).Authority!.ResourceIds);

        // R1 is in BAY-E now: it lets the corridor go, and R2's next heartbeat takes it.
        s.MarkOnline(_r1, 3.5, 0.0, localizationOk: true);
        s.MarkOnline(_r2, 0.9, 0.8, localizationOk: true);
        Assert.Contains("zone:SPINE", View(s, _r2).Authority!.ResourceIds);
        foreach (var res in s.Snapshot().Resources.Where(r => r.ResourceId.StartsWith("zone:", StringComparison.Ordinal)))
        {
            Assert.True(res.Holders.Length <= 1, $"{res.ResourceId} held by {res.Holders.Length}");
        }
    }

    [Fact]
    public void A_robot_standing_at_a_zone_edge_holds_the_zone_across_it_so_nobody_drives_up_face_to_face()
    {
        var s = NewState();
        // R1 stopped in BAY-E 0.2 m from the corridor: its body reaches into SPINE.
        s.MarkOnline(_r1, 3.2, 0.0, localizationOk: true);
        Assert.Contains(s.Snapshot().Resources, r => r.ResourceId == "zone:SPINE" && r.Holders.Contains(_r1));

        // R2 coming along the corridor towards it is not given the corridor: its window ends before it, and it waits.
        var g2 = s.AcquireSemanticPlan(Plan(_r2, _cmd2, 1, Path((0.4, 0), (2.9, 0))));
        Assert.DoesNotContain("zone:SPINE", g2.Authority?.ResourceIds ?? []);
        Assert.NotEqual(TrafficWaitingReason.None, View(s, _r2).WaitingReason);
    }

    [Fact]
    public void A_window_holds_the_next_zone_as_soon_as_the_body_would_touch_it()
    {
        var s = NewState();
        // Stops 0.2 m before BAY-E: its body (+5 cm) reaches into BAY-E, so BAY-E is held too.
        var g = s.AcquireSemanticPlan(Plan(_r1, _cmd1, 1, Path((1.5, 0), (2.8, 0))));
        Assert.True(g.Granted);
        Assert.Contains("zone:BAY-E", g.Authority!.ResourceIds);
    }

    [Fact]
    public void Two_robots_stopped_close_together_are_not_quarantined_and_the_one_driving_away_goes_first()
    {
        var s = NewState();
        // Both stopped at the YARD / SPINE edge, 0.42 m apart: each body touches both zones.
        s.MarkOnline(_r1, 0.9, 0.0, localizationOk: true);
        s.MarkOnline(_r2, 1.3, 0.1, localizationOk: true);
        Assert.NotEqual(TrafficRobotPhase.Quarantined, View(s, _r2).Phase);

        // R2 heading towards R1 waits; R1 driving away from R2 is granted.
        Assert.False(s.AcquireSemanticPlan(Plan(_r2, _cmd2, 1, Path((1.3, 0.1), (0.5, 0.1)))).Granted);
        Assert.True(s.AcquireSemanticPlan(Plan(_r1, _cmd1, 1, Path((0.9, 0.0), (0.0, 0.0)))).Granted);
    }

    [Fact]
    public void A_robot_finishing_into_its_own_bay_is_not_held_back_by_a_robot_queued_for_a_zone_it_stands_in()
    {
        // Lab V030 2026-11-29: RBT-002 stood 7 cm short of PARKING-A with its body still in EAST-N; RBT-001 had queued
        // for EAST-N, so RBT-002 was told to wait for RBT-001 and neither moved.
        var s = NewState();
        s.MarkOnline(_r1, 3.15, 0.0, localizationOk: true); // in BAY-E, body reaching into SPINE
        Assert.Contains(s.Snapshot().Resources, r => r.ResourceId == "zone:SPINE" && r.Holders.Contains(_r1));

        // R2 comes along the corridor and is queued for it.
        s.MarkOnline(_r2, 0.75, 0.0, localizationOk: true);
        var g2 = s.AcquireSemanticPlan(Plan(_r2, _cmd2, 1, Path((0.75, 0), (2.9, 0))));
        Assert.DoesNotContain("zone:SPINE", g2.Authority?.ResourceIds ?? []);
        Assert.Contains(s.Snapshot().Resources, r => r.ResourceId == "zone:SPINE" && r.Waiters.Contains(_r2));

        // R1 drives the last bit into its bay (away from the corridor): granted, no wait for R2.
        var g1 = s.AcquireSemanticPlan(Plan(_r1, _cmd1, 1, Path((3.15, 0.0), (3.6, 0.0))));
        Assert.True(g1.Granted, $"{g1.Reason}");
        Assert.Equal(TrafficWaitingReason.None, View(s, _r1).WaitingReason);
    }

    // ---- lab 2026-11-28: body rectangle, just-in-time zones, corridors in one piece, per-robot body ----

    private static readonly ImmutableArray<TrafficZone> TwoLanes =
    [
        new("WEST", TrafficZoneKind.Yard, Rect(-1.0, 0.0, 0.0, 1.54), [], []),
        new("LANE-A", TrafficZoneKind.Transit, Rect(0.0, 0.0, 2.0, 0.77), [], []),
        new("LANE-B", TrafficZoneKind.Transit, Rect(0.0, 0.77, 2.0, 1.54), [], []),
        new("EAST", TrafficZoneKind.Yard, Rect(2.0, 0.0, 3.0, 1.54), [], [])
    ];

    private SemanticTrafficPolicy LanePolicy => _policy with { TrafficZones = TwoLanes };

    [Fact]
    public void Driving_down_the_middle_of_a_0_77_m_corridor_does_not_hold_the_corridor_beside_it()
    {
        // The any-heading disc (0.21 + 0.05 m) reached across the shared edge 0.385 m away; the body rectangle does not.
        var window = SemanticReservation.ZoneWindow(LanePolicy, Path((0.3, 0.385), (1.7, 0.385)), startYaw: 0);
        Assert.Contains("zone:LANE-A", window);
        Assert.DoesNotContain("zone:LANE-B", window);
    }

    [Fact]
    public void A_zone_ahead_is_asked_for_only_within_the_request_distance()
    {
        // From the slot, the corridor starts 0.79 m of driving ahead (body + margin): not yet.
        var far = SemanticReservation.ZoneWindow(_policy, Path((0, 0), (3.6, 0)), startYaw: 0);
        Assert.DoesNotContain("zone:SPINE", far);
        // From 0.5 m on it is 0.29 m ahead: taken, and in one piece through to the bay where it may stop.
        var near = SemanticReservation.ZoneWindow(_policy, Path((0.5, 0), (3.6, 0)), startYaw: 0);
        Assert.Contains("zone:SPINE", near);
        Assert.Contains("zone:BAY-E", near);
    }

    [Fact]
    public void A_corridor_is_not_entered_when_the_zone_after_it_is_taken()
    {
        var s = NewState();
        Assert.True(s.AcquireSemanticPlan(Plan(_r2, _cmd2, 1, Path((0, 0), (3.6, 0)))).Granted);
        // R1 stands in the bay at the end of the corridor.
        s.MarkOnline(_r1, 3.6, 0.0, localizationOk: true, poseYaw: 0);

        // R2 drives up to the corridor: it gets neither the corridor nor the bay, and waits in the yard for them.
        s.MarkOnline(_r2, 0.5, 0.0, localizationOk: true, poseYaw: 0);
        var r2 = View(s, _r2);
        Assert.DoesNotContain("zone:SPINE", r2.Authority!.ResourceIds);
        Assert.DoesNotContain(s.Snapshot().Resources, r => r.ResourceId == "zone:SPINE" && r.Holders.Contains(_r2));
        // No permit cell in the middle of the corridor.
        Assert.DoesNotContain(SemanticReservation.CellId(20, 0), r2.Authority.ResourceIds);
    }

    [Fact]
    public void A_smaller_robot_touches_fewer_zones_than_the_shared_footprint()
    {
        // 0.25 m before the corridor, heading for it.
        var big = _policy with { FootprintHalfLength = 0.16, FootprintHalfWidth = 0.13, FootprintCenterOffset = 0.05 };
        var small = _policy with { FootprintHalfLength = 0.135, FootprintHalfWidth = 0.12, FootprintCenterOffset = 0.0 };
        Assert.Contains("SPINE", SemanticReservation.ObbZoneCodes(big, 0.75, 0.0, 0.0, 0.05));
        Assert.DoesNotContain("SPINE", SemanticReservation.ObbZoneCodes(small, 0.75, 0.0, 0.0, 0.05));
    }

    [Fact]
    public void The_permit_grid_never_reaches_into_the_middle_of_a_zone_not_held()
    {
        var plans = new[]
        {
            Path((0, 0), (3.6, 0)), Path((0.5, 0), (3.6, 0)), ToNorth(), Path((0, 1.2), (0, 0)),
            Path((0.2, 0.4), (0.8, 0.3), (2.5, 0.2), (2.5, 1.5))
        };
        foreach (var poses in plans)
        {
            var window = SemanticReservation.ZoneWindow(_policy, poses, poses[0].Yaw);
            var held = window.Where(r => r.StartsWith("zone:", StringComparison.Ordinal)).Select(r => r[5..]).ToHashSet();
            var start = new HashSet<string>();
            SemanticReservation.RectCellsExact(poses[0].X, poses[0].Y, poses[0].Yaw, 0.16 + 0.1, 0.135 + 0.1, 0.10, start);
            foreach (var cell in window.Where(r => r.StartsWith("cell:", StringComparison.Ordinal) && !start.Contains(r)))
            {
                var p = cell.Split(':');
                var (ix, iy) = (int.Parse(p[1]), int.Parse(p[2]));
                var pts = new[] { (ix + 0.5, iy + 0.5), (ix, iy), (ix + 1.0, iy), (ix, iy + 1.0), (ix + 1.0, iy + 1.0) };
                Assert.True(
                    pts.Any(q => TrafficZones.ZoneAt(Zones, q.Item1 * 0.1, q.Item2 * 0.1) is not { } z || held.Contains(z.Code)),
                    $"{cell} lies in a zone not held ({string.Join(",", held)})");
            }
        }
    }

    [Fact]
    public void The_zone_route_follows_the_centre_line_and_ignores_wiggles_in_a_corridor()
    {
        var straight = SemanticReservation.ZoneRoute(_policy, Path((0.5, 0), (3.6, 0)));
        var wiggly = SemanticReservation.ZoneRoute(_policy, Path((0.5, 0), (1.5, 0.15), (2.2, -0.12), (3.6, 0)));
        Assert.Equal(new[] { "YARD", "SPINE", "BAY-E" }, straight.ToArray());
        Assert.Equal(straight.ToArray(), wiggly.ToArray());
    }

    [Fact]
    public void A_turn_where_it_stands_never_takes_a_zone_another_robot_holds()
    {
        // Facing north 0.2 m below BAY-N, about to turn east down the corridor: the turning body reaches into BAY-N
        // (sim V029 2026-11-29: a robot turning at QUEUE-B took PARKING-A where the other robot was parked).
        var poses = Path((2.5, 0.40), (3.6, 0.40));
        var blocked = new List<string>();
        var window = SemanticReservation.ZoneWindow(_policy, poses, Math.PI / 2, c => c != "BAY-N", blocked);
        Assert.DoesNotContain("zone:BAY-N", window);
        Assert.Contains("BAY-N", blocked);
        // No permit cell in the middle of BAY-N.
        Assert.DoesNotContain(SemanticReservation.CellId(25, 10), window);
        // Without the other robot it may turn there, and the swept body (not the whole circle) holds BAY-N.
        Assert.Contains("zone:BAY-N", SemanticReservation.ZoneWindow(_policy, poses, Math.PI / 2));
    }

    [Fact]
    public void A_turn_holds_the_swept_body_not_the_whole_turning_circle()
    {
        // Driving east along the corridor at y = 0.25, turning north into BAY-N at x = 2.5: the circle (0.21 + 0.05 m
        // at the corner) would reach back across x = 2.0 into the yard beside the bay; the swept rectangle does not.
        var window = SemanticReservation.ZoneWindow(_policy, Path((2.0, 0.25), (2.5, 0.25), (2.5, 1.2)), 0.0);
        Assert.Contains("zone:BAY-N", window);
        Assert.DoesNotContain("zone:BAY-E", window);
    }

    [Fact]
    public void A_zone_granted_ahead_is_not_dropped_when_a_stale_pose_puts_the_robot_farther_back()
    {
        var s = NewState();
        var g = s.AcquireSemanticPlan(Plan(_r1, _cmd1, 1, Path((0.5, 0), (3.6, 0))));
        Assert.True(g.Granted);
        Assert.Contains("zone:SPINE", g.Authority!.ResourceIds);
        // A heartbeat pose 0.4 m behind (1 Hz, the robot drives on): the corridor is now 0.69 m ahead, past the request
        // distance. It stays granted: the robot may already be driving into it.
        s.MarkOnline(_r1, 0.1, 0.0, localizationOk: true, poseYaw: 0);
        Assert.Contains("zone:SPINE", View(s, _r1).Authority!.ResourceIds);
        Assert.Contains(s.Snapshot().Resources, r => r.ResourceId == "zone:SPINE" && r.Holders.Contains(_r1));
    }

    [Fact]
    public void A_robot_may_drive_past_a_parked_robot_s_slot_with_its_margin_but_not_with_its_body()
    {
        var s = NewState();
        // R2 parked in SLOT-A (top edge y = 0.3).
        s.MarkOnline(_r2, 0.0, 0.0, localizationOk: true, poseYaw: 0);
        Assert.Contains(s.Snapshot().Resources, r => r.ResourceId == "zone:SLOT-A" && r.Holders.Contains(_r2));

        // R1 drives east along y = 0.47: its body (half width 0.135) stays out of the slot, its 5 cm margin brushes it.
        var past = s.AcquireSemanticPlan(Plan(_r1, _cmd1, 1, Path((-0.8, 0.47), (0.8, 0.47))));
        Assert.True(past.Granted, $"{past.Reason} {past.WaitingReason} {past.BlockingOwner}");
        Assert.DoesNotContain("zone:SLOT-A", past.Authority!.ResourceIds);
        Assert.Contains("pass:SLOT-A", past.Authority.ResourceIds);
        Assert.DoesNotContain(s.Snapshot().Resources, r => r.ResourceId == "zone:SLOT-A" && r.Holders.Contains(_r1));

        // Along y = 0.34 its body would enter the slot and come within 0.07 m of R2's body: its window ends before it (no cell
        // of the slot, no slot). Until 2026-12-23 y = 0.40 was refused too, 0.13 m from R2: the turning disc was compared
        // instead of the body, and robots waited for good beside a parked one they had room to pass.
        var s2 = NewState();
        s2.MarkOnline(_r2, 0.0, 0.0, localizationOk: true, poseYaw: 0);
        var into = s2.AcquireSemanticPlan(Plan(_r1, _cmd1, 1, Path((-0.8, 0.34), (0.8, 0.34))));
        var ids = into.Authority?.ResourceIds ?? [];
        Assert.DoesNotContain("zone:SLOT-A", ids);
        Assert.DoesNotContain(SemanticReservation.CellId(0, 2), ids); // centre (0.05, 0.25): in the slot
    }

    [Fact]
    public void A_robot_may_clip_a_parked_robot_s_slot_where_it_stays_well_clear_of_that_robot()
    {
        // Sim PR2 2026-12-01: a failed robot parked deep in its slot; the other robot's body clipped the slot's edge 0.24 m
        // from it and waited for good. Here R2 stands 0.12 m below the middle of SLOT-A; R1 along y = 0.40 enters the slot by
        // 3.5 cm but passes >= 0.10 m clear of R2's padded body: it may pass (the slot is not taken).
        var s = NewState();
        s.MarkOnline(_r2, 0.0, -0.12, localizationOk: true, poseYaw: 0);
        var past = s.AcquireSemanticPlan(Plan(_r1, _cmd1, 1, Path((-0.8, 0.40), (0.8, 0.40))));

        Assert.True(past.Granted, $"{past.Reason} {past.WaitingReason} {past.BlockingOwner}");
        Assert.DoesNotContain("zone:SLOT-A", past.Authority!.ResourceIds);
        Assert.Contains("pass:SLOT-A", past.Authority.ResourceIds);
        Assert.Contains(SemanticReservation.CellId(0, 2), past.Authority.ResourceIds); // centre (0.05, 0.25): in the slot
        Assert.Contains(SemanticReservation.CellId(7, 4), past.Authority.ResourceIds); // beyond the slot, the way on
    }

    [Fact]
    public void A_step_back_holds_the_body_along_the_reverse_line_without_a_turning_circle()
    {
        // Facing east 0.3 m left of the corridor, it backs 0.3 m west: the body never turns, so the corridor beside the
        // turning circle (0.26 m + margin) is not held.
        var poses = ImmutableArray.Create(new SemanticPlanPose(0.70, 0.0, 0.0), new SemanticPlanPose(0.55, 0.0, 0.0),
            new SemanticPlanPose(0.40, 0.0, 0.0));
        var window = SemanticReservation.ZoneWindow(_policy with { FootprintHalfLength = 0.135, FootprintHalfWidth = 0.12 }, poses, 0.0);
        Assert.Contains("zone:YARD", window);
        Assert.DoesNotContain("zone:SPINE", window);
    }

    [Fact]
    public void A_robot_given_its_own_body_holds_by_that_body()
    {
        var s = NewState();
        s.SetRobotFootprint(_r1, 0.135, 0.12, 0.0);
        // Standing 0.25 m before the corridor facing it: the small body does not reach SPINE, the shared one would.
        s.MarkOnline(_r1, 0.75, 0.0, localizationOk: true, poseYaw: 0);
        Assert.DoesNotContain(s.Snapshot().Resources, r => r.ResourceId == "zone:SPINE" && r.Holders.Contains(_r1));
    }

    [Fact]
    public void A_robot_whose_plan_runs_into_another_robot_stops_well_short_of_it()
    {
        // Lab 2026-11-30: the gate let it drive up to the edge of what it held, nose to nose with the robot beyond it
        // (2-8 cm), where only a back-off-turn-back-off parted them. Now its permit ends ~0.3 m short of that body.
        var s = NewState();
        s.MarkOnline(_r2, 0.0, 1.2, localizationOk: true);                 // parked in SLOT-B
        s.MarkOnline(_r1, -0.8, 1.2, localizationOk: true, poseYaw: 0);   // in the yard, heading for it
        var g = s.AcquireSemanticPlan(Plan(_r1, _cmd1, 1, Path((-0.8, 1.2), (0.8, 1.2))));

        var cells = g.Authority!.ResourceIds;
        Assert.Contains("zone:YARD", cells);
        // Yard cells 0.24 m from R2's body are not in the permit; 0.44 m away they are, and so is where R1 stands.
        Assert.DoesNotContain(SemanticReservation.CellId(-5, 12), cells);
        Assert.Contains(SemanticReservation.CellId(-7, 12), cells);
        Assert.Contains(SemanticReservation.CellId(-8, 12), cells);
    }

    [Fact]
    public void A_robot_passing_a_parked_robot_keeps_its_permit_beside_it()
    {
        // Its body passes 0.10 m from the parked robot: not in the way, nothing is taken out.
        var s = NewState();
        s.MarkOnline(_r2, 0.0, 1.2, localizationOk: true);
        s.MarkOnline(_r1, -0.8, 0.75, localizationOk: true, poseYaw: 0);
        var g = s.AcquireSemanticPlan(Plan(_r1, _cmd1, 1, Path((-0.8, 0.75), (0.8, 0.75))));

        Assert.True(g.Granted);
        Assert.Contains(SemanticReservation.CellId(0, 7), g.Authority!.ResourceIds);
    }
}
