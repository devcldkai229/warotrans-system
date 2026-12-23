using System.Collections.Immutable;
using WaroTrans.Fleet.Traffic;
using WaroTrans.WorkflowExecution.Execution;

namespace WaroTrans.UnitTests.WorkflowExecution.Execution;

/// <summary>
/// Production 2026-12-21 and 2026-12-23: the deadlock breaker took a robot that turned on the spot, or had only just got its
/// NAVIGATE, for one blocked by the robot beside it, and cancelled drives that were about to clear the way.
/// </summary>
public class HeldUpRobotTests
{
    private static bool Blocked(double distance, double heldUp, double frontStill) =>
        JobExecutionEngine.CountsAsPhysicalBlocker(distance, heldUp, frontStill, 0.0);

    [Fact]
    public void A_robot_turning_towards_its_goal_beside_a_parked_one_is_not_blocked()
    {
        // 2026-12-23 11:18:39: NAVIGATE 4 s ago, (3.98, -0.44) and turning at 0.9 rad/s, RBT-002 parked 0.72 m away.
        var held = JobExecutionEngine.HeldUpSeconds(positionStill: 4, headingStill: 0.3, sinceCommand: 4);
        Assert.False(Blocked(0.72, held, 300));
    }

    [Fact]
    public void The_time_it_stood_before_its_NAVIGATE_does_not_count()
    {
        // 2026-12-21 18:00:50 and 2026-12-23 11:31:35: 26 s at EP-QUEUE-B, NAVIGATE 0.5 s ago, the failed robot 0.93 m away.
        Assert.False(Blocked(0.93, JobExecutionEngine.HeldUpSeconds(26, 26, 0.5), 300));
        // It never starts: counts once it had its start-up time and the long wait.
        Assert.False(Blocked(0.93, JobExecutionEngine.HeldUpSeconds(33, 33, 7.5), 300));
        Assert.True(Blocked(0.93, JobExecutionEngine.HeldUpSeconds(34, 34, 8.1), 300));
    }

    [Fact]
    public void Two_robots_nose_to_nose_still_count_after_two_seconds()
    {
        // Mid-drive (the NAVIGATE is long out): decided as fast as before (lab 2026-11-30).
        Assert.True(Blocked(0.65, JobExecutionEngine.HeldUpSeconds(2.0, 30, 30), 2.0));
    }

    [Fact]
    public void A_robot_that_spins_on_and_on_in_front_of_another_counts_in_the_end()
    {
        Assert.False(Blocked(0.65, JobExecutionEngine.HeldUpSeconds(11, 0.2, 40), 20));
        Assert.True(Blocked(0.65, JobExecutionEngine.HeldUpSeconds(JobExecutionEngine.TurnExcuseSeconds, 0.2, 40), 20));
    }

    private static RobotTrafficView Idle(TrafficRobotPhase phase, TrafficWaitingReason waiting) =>
        new(Guid.NewGuid(), phase, null, 3.89, 0.25, true, ImmutableArray<string>.Empty, null, 1, waiting, null, null, null);

    [Fact]
    public void An_idle_robot_driving_home_with_its_way_granted_is_left_to_finish()
    {
        // 2026-12-21 17:41:20: 0.2 m before EP-PARKING-A at 0.18 m/s.
        Assert.True(JobExecutionEngine.IdleOnItsWay(Idle(TrafficRobotPhase.Authorized, TrafficWaitingReason.None), 0.5, 20));
        // Turning into its place.
        Assert.True(JobExecutionEngine.IdleOnItsWay(Idle(TrafficRobotPhase.Authorized, TrafficWaitingReason.None), 6, 0.4));
    }

    [Fact]
    public void An_idle_robot_that_stands_or_waits_itself_is_still_moved()
    {
        Assert.False(JobExecutionEngine.IdleOnItsWay(Idle(TrafficRobotPhase.Authorized, TrafficWaitingReason.None), 3, 3));
        Assert.False(JobExecutionEngine.IdleOnItsWay(Idle(TrafficRobotPhase.Authorized, TrafficWaitingReason.DeadlockRisk), 0.5, 0.5));
        Assert.False(JobExecutionEngine.IdleOnItsWay(Idle(TrafficRobotPhase.Idle, TrafficWaitingReason.None), 0.5, 0.5));
        Assert.False(JobExecutionEngine.IdleOnItsWay(null, 0, 0));
    }
}
