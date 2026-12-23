using System.Text;
using WaroTrans.Fleet.Traffic;
using WaroTrans.UnitTests.Fleet.Traffic;
using WaroTrans.WorkflowExecution.Services;

namespace WaroTrans.UnitTests.WorkflowExecution;

/// <summary>A queue point is used only when a robot waiting there leaves the goal open (decided on the map itself).</summary>
public class QueuePassabilityTests
{
    /// <summary>3 m x 3 m room (0.05 m cells, origin 0,0), and in its top-middle a dead-end bay of the given inner width
    /// (walls 0.05 m thick) running from y = 1.5 m to the top wall.</summary>
    private static string Bundle(double bayWidth)
    {
        const int n = 60;
        var px = Enumerable.Repeat((byte)254, n * n).ToArray();
        void Wall(double x0, double y0, double x1, double y1)
        {
            for (var r = 0; r < n; r++)
            {
                for (var c = 0; c < n; c++)
                {
                    var (x, y) = ((c + 0.5) * 0.05, (n - 1 - r + 0.5) * 0.05);  // PGM row 0 = top
                    if (x >= x0 && x <= x1 && y >= y0 && y <= y1)
                    {
                        px[r * n + c] = 0;
                    }
                }
            }
        }

        Wall(0, 0, 3, 0.05); Wall(0, 2.95, 3, 3); Wall(0, 0, 0.05, 3); Wall(2.95, 0, 3, 3);
        var left = 1.5 - bayWidth / 2;
        Wall(left - 0.05, 1.5, left, 3);
        Wall(1.5 + bayWidth / 2, 1.5, 1.5 + bayWidth / 2 + 0.05, 3);

        var dir = Directory.CreateTempSubdirectory("wt-queue").FullName;
        File.WriteAllBytes(Path.Combine(dir, "map.pgm"), Encoding.ASCII.GetBytes($"P5\n{n} {n}\n255\n").Concat(px).ToArray());
        File.WriteAllText(Path.Combine(dir, "map.yaml"), "image: map.pgm\nresolution: 0.05\norigin: [0.0, 0.0, 0.0]\n");
        return dir;
    }

    [Fact]
    public void A_queue_point_inside_a_narrow_dead_end_would_seal_the_goal_and_is_refused()
    {
        var dir = Bundle(bayWidth: 0.6);   // the waiting robot fills the bay: nothing passes it
        Assert.False(QueuePassability.KeepsGoalOpen(dir, 1.5, 2.6, 1.5, 1.9, Math.PI / 2, 0.18, 0.15));
    }

    [Fact]
    public void A_queue_point_at_the_side_of_a_wide_bay_leaves_the_way_past_it_open()
    {
        var dir = Bundle(bayWidth: 1.0);   // MAP-ONE-V019-like: waiting at the right side, passing on the left
        Assert.True(QueuePassability.KeepsGoalOpen(dir, 1.5, 2.6, 1.75, 1.9, Math.PI / 2, 0.18, 0.15));
    }

    /// <summary>MAP-ONE-V039's floor without its shelves: open wherever a traffic zone is (origin 0.9, -1.6).</summary>
    private static string V039Floor()
    {
        const int w = 78, h = 94;
        var zones = PassParkedRobotToInspectionTests.Zones();
        var px = new byte[w * h];
        for (var r = 0; r < h; r++)
        {
            for (var c = 0; c < w; c++)
            {
                var (x, y) = (0.9 + (c + 0.5) * 0.05, -1.6 + (h - 1 - r + 0.5) * 0.05);
                px[r * w + c] = TrafficZones.ZoneAt(zones, x, y) is null ? (byte)0 : (byte)254;
            }
        }

        var dir = Directory.CreateTempSubdirectory("wt-queue").FullName;
        File.WriteAllBytes(Path.Combine(dir, "map.pgm"), Encoding.ASCII.GetBytes($"P5\n{w} {h}\n255\n").Concat(px).ToArray());
        File.WriteAllText(Path.Combine(dir, "map.yaml"), "image: map.pgm\nresolution: 0.05\norigin: [0.9, -1.6, 0.0]\n");
        return dir;
    }

    [Theory]
    // Prod 2026-12-23 12:58: RBT-001 waited for the charger at EP-QUEUE-B, the only way out of it, and RBT-002 was in there.
    [InlineData("ZONE-CHARGE", "ZONE-QUEUE-B", false)]
    [InlineData("ZONE-CHARGE", "ZONE-PARKING-A", true)]
    [InlineData("ZONE-CHARGE", "ZONE-PARKING-B", true)]
    [InlineData("ZONE-CHARGE", "ZONE-QUEUE-A", true)]
    // Queue A is where a robot waits for INBOUND, beside the way in and out.
    [InlineData("ZONE-INBOUND", "ZONE-QUEUE-A", true)]
    [InlineData("ZONE-PARKING-A", "ZONE-QUEUE-B", true)]
    [InlineData("ZONE-PARKING-B", "ZONE-QUEUE-B", true)]
    // On the goal itself.
    [InlineData("ZONE-CHARGE", "ZONE-CHARGE", false)]
    public void A_waiting_robots_zone_may_not_be_the_only_way_out_of_the_goal(string goal, string waitsIn, bool open)
    {
        var zones = PassParkedRobotToInspectionTests.Zones();
        var ring = zones.Single(z => z.Code == goal).Ring;
        var (x, y) = ((ring.Min(p => p.X) + ring.Max(p => p.X)) / 2, (ring.Min(p => p.Y) + ring.Max(p => p.Y)) / 2);
        if (goal == "ZONE-INBOUND")
        {
            (x, y) = (1.35, 2.50);
        }

        Assert.Equal(open, QueuePassability.KeepsGoalOpenByZones(V039Floor(), x, y, zones, new HashSet<string> { waitsIn },
            new HashSet<string> { "ZONE-PARKING-A", "ZONE-PARKING-B", "ZONE-CHARGE" }));
    }

    [Fact]
    public void Without_a_map_there_is_no_veto() =>
        Assert.True(QueuePassability.KeepsGoalOpen(null, 0, 0, 1, 1, 0, 0.18, 0.15));
}
