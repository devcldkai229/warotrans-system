using WaroTrans.Fleet.Traffic;
using WaroTrans.UnitTests.Fleet.Traffic;
using WaroTrans.WorkflowExecution.Execution;
using WaroTrans.WorkflowExecution.Services;

namespace WaroTrans.UnitTests.WorkflowExecution.Execution;

/// <summary>
/// Prod 2026-12-23 13:00: RBT-001 on its way to the charger and RBT-002, sent out of the way without a Job, stood 0.44 m
/// apart. Nav2 cannot turn or drive off that close; the idle robot now backs out of the zone the other one waits for.
/// </summary>
public class IdleStepBackTests
{
    private static readonly DateTimeOffset Now = new(2026, 12, 23, 13, 1, 0, TimeSpan.FromHours(7));

    [Fact]
    public void Both_must_have_stood_still_and_the_idle_one_not_just_sent_off()
    {
        Assert.True(JobExecutionEngine.IdleStepBackDue(7, 7, 30, 7, null, Now));
        Assert.False(JobExecutionEngine.IdleStepBackDue(2, 7, 30, 7, null, Now));
        Assert.False(JobExecutionEngine.IdleStepBackDue(7, 2, 30, 7, null, Now));
        Assert.False(JobExecutionEngine.IdleStepBackDue(7, 60, 1, 7, null, Now));
        // Its own drive refused and sent again every few seconds: that must not put it off for ever.
        Assert.True(JobExecutionEngine.IdleStepBackDue(20, 60, 1, 20, null, Now));
    }

    [Fact]
    public void Not_again_at_once_and_not_for_ever()
    {
        Assert.False(JobExecutionEngine.IdleStepBackDue(7, 7, 30, 7, (1, Now.AddSeconds(-5), Now.AddSeconds(-5)), Now));
        Assert.True(JobExecutionEngine.IdleStepBackDue(7, 7, 30, 7, (1, Now.AddSeconds(-20), Now.AddSeconds(-20)), Now));
        Assert.False(JobExecutionEngine.IdleStepBackDue(7, 7, 30, 7, (JobExecutionEngine.MaxIdleStepBacks, Now.AddSeconds(-90), Now.AddSeconds(-20)), Now));
        Assert.True(JobExecutionEngine.IdleStepBackDue(7, 7, 30, 7, (JobExecutionEngine.MaxIdleStepBacks, Now.AddSeconds(-130), Now.AddSeconds(-60)), Now));
    }

    [Fact]
    public void It_backs_out_of_the_zone_the_other_robot_waits_for()
    {
        var policy = HeadOnLockTests.Policy() with { FootprintHalfLength = 0.135, FootprintHalfWidth = 0.12, FootprintCenterOffset = 0 };
        HashSet<string> ZonesAt(double x, double y, double yaw) =>
            SemanticReservation.ObbZoneCodes(policy, x, y, yaw, SemanticReservation.StandingZoneMarginMeters);
        var rbt2 = new EscapeBody(3.46, -0.13, Math.PI / 2, 0.135, 0.12);
        var rbt1 = new EscapeBody(3.58, 0.29, -Math.PI / 2, 0.16, 0.13, 0.05);
        (double, double)[] toTheCharger = [(3.58, 0.29), (3.51, -0.30), (4.12, -0.27)];
        Assert.Contains("ZONE-QUEUE-B", ZonesAt(rbt2.X, rbt2.Y, rbt2.Yaw));

        // The floor of the map: free wherever there is a zone.
        var cost = new byte[78 * 94];
        for (var i = 0; i < cost.Length; i++)
        {
            cost[i] = TrafficZones.ZoneAt(policy.TrafficZones, 0.9 + (i % 78 + 0.5) * 0.05, -1.6 + (i / 78 + 0.5) * 0.05) is null ? (byte)100 : (byte)0;
        }

        var best = EscapeManeuverPlanner.Best(new RouteCostEvaluator.CostGrid(78, 94, 0.05, 0.9, -1.6, cost), rbt2, rbt1, toTheCharger,
            poseAllowed: (x, y, yaw) => !ZonesAt(x, y, yaw).Contains("ZONE-EAST-N") || y <= rbt2.Y + 0.01,
            endAllowed: (x, y, yaw) => !ZonesAt(x, y, yaw).Contains("ZONE-QUEUE-B"));

        Assert.NotNull(best);
        Assert.DoesNotContain("ZONE-QUEUE-B", ZonesAt(best!.FinalX, best.FinalY, best.FinalYaw));
        Assert.True(best.BackMeters <= 0.5 && best.ThenBackMeters <= 0.4, best.Why);
    }
}
