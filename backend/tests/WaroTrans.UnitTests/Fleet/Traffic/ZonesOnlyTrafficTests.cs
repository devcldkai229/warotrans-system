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
        TrafficZones: Zones, ZoneChain: true, ZonesOnly: true, ZoneLookahead: 1);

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

        // R2 coming along the corridor towards it is not given the corridor.
        var g2 = s.AcquireSemanticPlan(Plan(_r2, _cmd2, 1, Path((0.4, 0), (2.9, 0))));
        Assert.False(g2.Granted);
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
}
