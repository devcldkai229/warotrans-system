using System.Collections.Immutable;
using WaroTrans.Fleet.Traffic;
using Map = WaroTrans.UnitTests.Fleet.Traffic.PassParkedRobotToInspectionTests;

namespace WaroTrans.UnitTests.Fleet.Traffic;

/// <summary>
/// Production 2026-12-23 12:58 and 13:00, MAP-ONE-V039: RBT-001 on its way to the charger and RBT-002 on its way out of it
/// each took one of two neighbouring zones and then waited for the other one's, nose to nose, until somebody drove one of
/// them by hand. Two robots are driven step by step here, each only as far as its permit goes, on the map's zones.
/// </summary>
public class HeadOnLockTests
{
    private readonly Guid _rbt1 = new("69c17186-85e5-479b-bc93-c79c041e6ea7");
    private readonly Guid _rbt2 = new("838c01b5-b5bb-4379-840d-04566f2f3f56");

    // Endpoints (map) and the middle of the ways between them, and which of them are joined by open floor.
    private static readonly Dictionary<string, (double X, double Y)> Places = new()
    {
        ["INBOUND"] = (1.35, 2.50), ["QUEUE-A"] = (2.069, 1.768), ["NORTH-W"] = (2.80, 2.40), ["NORTH-E"] = (3.50, 2.40),
        ["OUTBOUND"] = (4.25, 2.40), ["LANE-DOWN"] = (2.80, 1.00), ["LANE-UP"] = (3.52, 1.30), ["QI"] = (4.272, 1.295),
        ["ROOM-B"] = (1.60, 0.80), ["ROOM-A"] = (1.60, -0.80), ["SOUTH"] = (2.80, -0.80), ["EAST-N"] = (3.50, 0.40),
        ["QUEUE-B"] = (3.508, -0.321), ["EAST-S"] = (3.50, -1.05), ["PARKING-A"] = (4.134, 0.299), ["CHARGE"] = (4.123, -0.268),
        ["PARKING-B"] = (4.105, -0.813)
    };

    private static readonly Dictionary<string, double> Headings = new()
    {
        ["QUEUE-A"] = Math.PI, ["QUEUE-B"] = Math.PI / 2, ["PARKING-A"] = Math.PI / 2, ["PARKING-B"] = Math.PI / 2,
        ["CHARGE"] = Math.PI / 2, ["QI"] = 0
    };

    private static readonly (string, string)[] Ways =
    [
        ("INBOUND", "NORTH-W"), ("QUEUE-A", "NORTH-W"), ("NORTH-W", "NORTH-E"), ("NORTH-E", "OUTBOUND"), ("NORTH-W", "LANE-DOWN"),
        ("NORTH-E", "LANE-UP"), ("LANE-UP", "QI"), ("LANE-DOWN", "ROOM-B"), ("LANE-DOWN", "SOUTH"), ("SOUTH", "ROOM-A"),
        ("SOUTH", "EAST-S"), ("EAST-S", "QUEUE-B"), ("QUEUE-B", "EAST-N"), ("EAST-N", "LANE-UP"), ("EAST-N", "PARKING-A"),
        ("QUEUE-B", "CHARGE"), ("EAST-S", "PARKING-B")
    ];

    private static readonly string[] Stops =
        ["INBOUND", "QUEUE-A", "OUTBOUND", "QI", "ROOM-B", "ROOM-A", "QUEUE-B", "PARKING-A", "CHARGE", "PARKING-B"];

    internal static SemanticTrafficPolicy Policy() => new(
        "fp-v039", Guid.NewGuid(), "MAP-ONE-V039", CellSizeMeters: 0.10, HorizonMeters: 20.0,
        FootprintHalfLength: 0.16, FootprintHalfWidth: 0.135, [], [], PathToleranceMeters: 0.15,
        LaneHalfWidthMeters: 0.14, ZoneMarginMeters: 0.05, TrafficZones: Map.Zones(), ZoneChain: true, ZonesOnly: true,
        ZoneLookahead: 4, ZoneRequestMeters: 0.6, BodyMarginMeters: 0.05);

    private TrafficState NewState(bool safeStateCheck)
    {
        var state = new TrafficState(
            new TrafficOptions
            {
                Mode = TrafficCoordinatorMode.Semantic, EventLogCapacity = 20000, AuthorityTtlSec = 600, LocalizationMarginMeters = 0.05,
                SemanticPrefixGrant = true, SemanticResourceModel = "Zones", SemanticZoneRequestMeters = 0.6,
                SemanticSafeStateCheck = safeStateCheck
            },
            new FakeTimeProvider());
        state.BeginEpoch(100);
        Assert.True(state.BindSemanticPolicy(Policy()).Ok);
        state.CompleteReconciliation([]);
        state.SetRobotFootprint(_rbt1, Map.Body1.Hl, Map.Body1.Hw, Map.Body1.Off);
        state.SetRobotFootprint(_rbt2, Map.Body2.Hl, Map.Body2.Hw, Map.Body2.Off);
        return state;
    }

    private static List<SemanticPlanPose> Plan(string from, string to)
    {
        var before = new Dictionary<string, string> { [from] = from };
        var open = new Queue<string>([from]);
        while (open.TryDequeue(out var at) && at != to)
        {
            foreach (var next in Ways.Where(w => w.Item1 == at).Select(w => w.Item2).Concat(Ways.Where(w => w.Item2 == at).Select(w => w.Item1)))
            {
                if (before.TryAdd(next, at))
                {
                    open.Enqueue(next);
                }
            }
        }

        var way = new List<(double X, double Y)>();
        for (var at = to; ; at = before[at])
        {
            way.Insert(0, Places[at]);
            if (at == from)
            {
                break;
            }
        }

        // It stands (and arrives) at the endpoint's own heading where the map has one.
        return Map.Sample(way, Headings.TryGetValue(from, out var f) ? f : Math.Atan2(way[1].Y - way[0].Y, way[1].X - way[0].X),
            Headings.TryGetValue(to, out var t) ? t : Math.Atan2(way[^1].Y - way[^2].Y, way[^1].X - way[^2].X));
    }

    /// <summary>How far round its body the robot's gate looks (semantic_traffic_client stop_margin_m 0.05), less 2 cm it rolls on.</summary>
    private const double GateStopMargin = 0.03;

    private sealed class Driver(TrafficState state, Guid id, (double Hl, double Hw, double Off) body, List<SemanticPlanPose> plan)
    {
        private readonly Guid _command = Guid.NewGuid();
        public int At { get; private set; }
        public bool Arrived => At == plan.Count - 1;
        public SemanticPlanPose Pose => plan[At];

        private HashSet<string>? _permit;

        public void Stand()
        {
            state.MarkOnline(id, plan[At].X, plan[At].Y, localizationOk: true, poseYaw: plan[At].Yaw);
            _permit = null;
            if (_asked && !Arrived && state.Snapshot().Robots.Single(r => r.RobotId == id).Authority is null)
            {
                Ask(); // it asks again, from where it is, while it has no grant
            }
        }

        /// <summary>The other robot's heartbeat may have changed what this one holds.</summary>
        public void Refresh() => _permit = null;

        public void Ask()
        {
            _asked = true;
            state.AcquireSemanticPlan(new SemanticPlanProposeRequest(Guid.NewGuid(), id, id.ToString("N")[..6], "fp-v039", ++_revision,
                [.. plan.Skip(At)], null, null, null, PlanHash: $"h{_revision}", CommandId: _command));
        }

        private bool _asked;
        private int _revision;

        /// <summary>On to the next pose if its body stays inside the permit there.</summary>
        public bool Step()
        {
            if (Arrived)
            {
                return false;
            }

            var next = plan[At + 1];
            var cells = new HashSet<string>(StringComparer.Ordinal);
            SemanticReservation.RectCellsExact(next.X + body.Off * Math.Cos(next.Yaw), next.Y + body.Off * Math.Sin(next.Yaw), next.Yaw,
                body.Hl + GateStopMargin, body.Hw + GateStopMargin, 0.10, cells);
            _permit ??= state.Snapshot().Robots.Single(r => r.RobotId == id).Authority?.ResourceIds.ToHashSet(StringComparer.Ordinal) ?? [];
            if (!cells.IsSubsetOf(_permit))
            {
                return false;
            }

            At++;
            return true;
        }
    }


    /// <summary>Drives both until one arrives (true) or neither can move any more (false).</summary>
    private static bool OneArrives(Driver a, Driver b, Random random, double shareOfA, int posesPerHeartbeat)
    {
        a.Stand();
        b.Stand();
        var first = random.Next(2) == 0 ? a : b;
        first.Ask();
        (first == a ? b : a).Ask();
        for (var idle = 0; idle < 6;)
        {
            var moved = false;
            for (var k = 0; k < posesPerHeartbeat; k++)
            {
                moved |= random.NextDouble() < shareOfA ? a.Step() : b.Step();
            }

            a.Stand();
            b.Stand();
            a.Refresh();
            if (a.Arrived || b.Arrived)
            {
                return true;
            }

            idle = moved ? 0 : idle + 1;
        }

        return false;
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public void To_the_charger_from_the_north_while_the_other_comes_from_the_south(bool safeStateCheck)
    {
        // 13:00: RBT-001 EP-QUEUE-A -> EP-CHARGE, RBT-002 from room A -> EP-QUEUE-A: they met in EAST-N / QUEUE-B.
        var locks = 0;
        var where = "";
        for (var seed = 0; seed < 10; seed++)
        {
            var s = NewState(safeStateCheck);
            var random = new Random(seed);
            var one = new Driver(s, _rbt1, Map.Body1, Plan("QUEUE-A", "CHARGE"));
            var two = new Driver(s, _rbt2, Map.Body2, Through("ROOM-A", "EAST-S", "QUEUE-B", "EAST-N", "LANE-UP", "NORTH-E", "OUTBOUND"));
            if (!OneArrives(one, two, random, 0.4 + 0.02 * seed, 8 + seed % 14))
            {
                locks++;
                where = $"RBT-001 at ({one.Pose.X:F2}, {one.Pose.Y:F2}), RBT-002 at ({two.Pose.X:F2}, {two.Pose.Y:F2}) | "
                        + string.Join("\n", s.Snapshot().RecentEvents.Where(e => e.Contains("|zones-") && !e.Contains("no-creep")).Distinct().TakeLast(20));
            }
        }

        Assert.True(safeStateCheck ? locks == 0 : locks > 0, $"{locks} of 10 locked: {where}");
    }

    private static List<SemanticPlanPose> Through(params string[] places)
    {
        var way = places.SelectMany((p, i) => i == 1 ? new[] { Places["SOUTH"], Places[p] } : [Places[p]]).ToList();
        return Map.Sample(way, Math.Atan2(way[1].Y - way[0].Y, way[1].X - way[0].X), 0);
    }

    [Fact]
    public void Out_of_the_charger_the_robot_waits_there_when_the_other_already_took_the_yard()
    {
        // 12:58: RBT-001 leaves PARKING-A for EP-QUEUE-B, RBT-002 leaves the charger for EP-QUEUE-A.
        var s = NewState(safeStateCheck: true);
        var one = new Driver(s, _rbt1, Map.Body1, Plan("PARKING-A", "QUEUE-B"));
        var two = new Driver(s, _rbt2, Map.Body2, Plan("CHARGE", "QUEUE-A"));
        one.Stand();
        two.Stand();
        one.Ask();
        two.Ask();
        for (var i = 0; i < 200 && !one.Arrived; i++)
        {
            one.Step();
            two.Step();
            one.Stand();
            two.Stand();
        }

        Assert.True(one.Arrived, $"RBT-001 stands at ({one.Pose.X:F2}, {one.Pose.Y:F2}), RBT-002 at ({two.Pose.X:F2}, {two.Pose.Y:F2})");
    }

    [Fact]
    public void Two_robots_kept_out_of_each_others_way_are_known_to_wait()
    {
        // Simulation 2026-12-23: RBT-001 almost at the charger, RBT-002 sent out of PARKING-B towards it. Neither may go on (each
        // one's goal lies behind the other one); there both stood still with "waits for nobody", so nothing parted them. Here:
        // whatever moment RBT-002 is sent off, a pair that stands still is known to wait.
        var (stood, unknown) = (0, new List<string>());
        for (var later = 0; later < 160; later += 4)
        {
            var s = NewState(safeStateCheck: true);
            var one = new Driver(s, _rbt1, Map.Body1, Map.Sample(
                [Places["QUEUE-A"], Places["NORTH-W"], Places["NORTH-E"], Places["LANE-UP"], (3.446, 0.389), Places["CHARGE"]], Math.PI, Math.PI / 2));
            var two = new Driver(s, _rbt2, Map.Body2, Map.Sample(
                [Places["PARKING-B"], (4.114, -0.688), (4.12, -0.53), (4.02, -0.43), Places["EAST-N"], Places["LANE-UP"], Places["NORTH-E"],
                    Places["NORTH-W"], Places["QUEUE-A"]], Math.PI / 2, Math.PI));
            one.Stand();
            two.Stand();
            one.Ask();
            for (var (i, still) = (0, 0); still < 12 && !one.Arrived && !two.Arrived; i++)
            {
                if (i == later)
                {
                    two.Ask();
                }

                var moved = one.Step() | one.Step() | (i >= later && two.Step());
                one.Stand();
                two.Stand();
                one.Refresh();
                still = moved ? 0 : still + 1;
            }

            if (one.Arrived || two.Arrived)
            {
                continue;
            }

            stood++;
            var robots = s.Snapshot().Robots;
            if (robots.Any(r => r.WaitingReason == TrafficWaitingReason.None))
            {
                unknown.Add($"{later}: RBT-001 ({one.Pose.X:F2}, {one.Pose.Y:F2}) {robots.Single(r => r.RobotId == _rbt1).WaitingReason}, "
                            + $"RBT-002 ({two.Pose.X:F2}, {two.Pose.Y:F2}) {robots.Single(r => r.RobotId == _rbt2).WaitingReason}");
            }
        }

        Assert.True(stood > 0, "no pair stood still: this proves nothing");
        Assert.True(unknown.Count == 0, $"{unknown.Count} of {stood}: " + string.Join("\n", unknown));
    }

    [Fact]
    public void Only_zones_far_from_the_body_are_left_out_when_its_zones_are_looked_up()
    {
        var policy = Policy();
        var random = new Random(7);
        for (var n = 0; n < 3000; n++)
        {
            var (x, y, yaw, m) = (0.7 + 4.3 * random.NextDouble(), -1.8 + 5 * random.NextDouble(), 7 * random.NextDouble(), 0.07 * random.NextDouble());
            var (hl, hw) = (policy.FootprintHalfLength + m, policy.FootprintHalfWidth + m);
            var corners = new[] { (hl, hw), (hl, -hw), (-hl, hw), (-hl, -hw), (0.0, 0.0) }.Select(p => TrafficZones.ZoneAt(Map.Zones(),
                x + p.Item1 * Math.Cos(yaw) - p.Item2 * Math.Sin(yaw), y + p.Item1 * Math.Sin(yaw) + p.Item2 * Math.Cos(yaw))?.Code).OfType<string>();
            Assert.Subset(SemanticReservation.ObbZoneCodes(policy, x, y, yaw, m), corners.ToHashSet());
        }
    }

    private static ulong Standing(SemanticTrafficPolicy body, List<SemanticPlanPose> plan) => SemanticReservation.ZoneMask(body,
        SemanticReservation.ObbZoneCodes(body, plan[0].X, plan[0].Y, plan[0].Yaw, SemanticReservation.StandingZoneMarginMeters));

    [Fact]
    public void Two_robots_with_any_two_trips_never_lock_when_one_of_them_could_have_finished()
    {
        var full = int.TryParse(Environment.GetEnvironmentVariable("WARO_ALL_TRIPS"), out var part); // one part of all trips, by hand
        var random = new Random(20261223);
        var trips = Stops.SelectMany(f => Stops.Where(t => t != f).Select(t => (From: f, To: t))).ToList();
        var pairs = trips.SelectMany(a => trips.Where(b => b.From != a.From && b.To != a.To).Select(b => (A: a, B: b)))
            .OrderBy(_ => random.Next()).Skip(part * 400).Take(full ? 400 : 40).ToList();
        var policy = Policy();
        var (locked, without, possible) = (new System.Collections.Concurrent.ConcurrentBag<string>(), 0, 0);
        Parallel.ForEach(pairs.Select((p, i) => (p, i)), x =>
        {
            var ((a, b), i) = x;
            var (planA, planB) = (Plan(a.From, a.To), Plan(b.From, b.To));
            var bodyA = policy with { FootprintHalfWidth = 0.13, FootprintCenterOffset = 0.05 };
            var bodyB = policy with { FootprintHalfLength = 0.135, FootprintHalfWidth = 0.12 };
            var wayA = SemanticReservation.SafeStateWay(bodyA, [.. planA])!;
            var wayB = SemanticReservation.SafeStateWay(bodyB, [.. planB])!;
            if (!SafeState.OneCanFinish(wayA, 0, Standing(bodyA, planA), wayB, 0, Standing(bodyB, planB)))
            {
                return; // each one's goal or start is in the other one's only way: no order gets either through
            }

            Interlocked.Increment(ref possible);
            var share = 0.3 + 0.4 * new Random(i).NextDouble();
            foreach (var check in full && part > 0 ? new[] { true } : [true, false])
            {
                var s = NewState(check);
                var (one, two) = (new Driver(s, _rbt1, Map.Body1, planA), new Driver(s, _rbt2, Map.Body2, planB));
                if (!OneArrives(one, two, new Random(i), share, 8 + i % 14))
                {
                    if (check)
                    {
                        locked.Add($"RBT-001 {a.From}->{a.To} at ({one.Pose.X:F2}, {one.Pose.Y:F2}), RBT-002 {b.From}->{b.To} at ({two.Pose.X:F2}, {two.Pose.Y:F2})"
                                   + (full ? "" : " | " + string.Join(" ", s.Snapshot().RecentEvents.Where(e => e.Contains("|zones-") && !e.Contains("no-creep")).Select(e => e[(e.IndexOf('|') + 1)..]).Distinct().Take(14))));
                    }
                    else
                    {
                        Interlocked.Increment(ref without);
                    }
                }
            }
        });

        Assert.True(without > 0 || (full && part > 0), "the trips tried here never locked without the check either: they prove nothing");
        Assert.True(locked.IsEmpty, $"{locked.Count} of {possible} locked ({without} without the check): " + string.Join("\n", locked.Order().Take(12)));
        if (full)
        {
            Assert.Fail($"part {part}: 0 of {possible} locked, {without} without the check");
        }
    }
}
