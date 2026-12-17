using WaroTrans.Fleet.Features.Positioning;
using WaroTrans.WorkflowExecution.Features.RobotCare;

namespace WaroTrans.UnitTests.WorkflowExecution.Execution;

/// <summary>
/// Deadlock B6, lab 2026-12-15 after an inbound run (the case seen at the defence demo): RBT-001 drove home to PARKING-A
/// past EP-CHARGE; RBT-002, parked at PARKING-B, took that for "the charger is taken", left at once for EP-QUEUE-A and
/// stopped behind RBT-001, now parked on PARKING-A. Traffic held RBT-002 for ZONE-PARKING-A, the stall check took it for a
/// normal wait and no swap was made: both stood for good. Four guards, each tested here:
/// (1) driving past a charger does not take it (ChargerGuard.StandingAt, ChargerFenceAndFaceOffTests);
/// (2) a parked robot leaves a fence only once the charger stays taken (FenceSettled, "don't rush");
/// (3) a parked robot in the way of a trip to a wait point: the trip stops and parks at the free place, else a swap;
/// (4) a trip home waiting for robots that all stand idle is a stall after 60 s (WaitIsOnPurpose).
/// </summary>
public class DeadlockB6ParkedInTheWayTests
{
    [Fact]
    public void A_trip_to_a_wait_point_behind_a_parked_robot_stops_and_parks_when_a_place_is_free_again()
    {
        Assert.Equal(RobotCareService.ParkedInTheWay.StopAndRepark,
            RobotCareService.DecideParkedInTheWay(waiterGoesToPark: false, waiterGoesToWaitPoint: true, otherParkFree: true, waiterStoppedRecently: false));
    }

    [Fact]
    public void Stopped_a_moment_ago_it_is_not_stopped_again()
    {
        Assert.Equal(RobotCareService.ParkedInTheWay.Wait,
            RobotCareService.DecideParkedInTheWay(false, true, true, waiterStoppedRecently: true));
    }

    [Fact]
    public void No_free_parking_place_the_two_swap()
    {
        Assert.Equal(RobotCareService.ParkedInTheWay.Swap, RobotCareService.DecideParkedInTheWay(false, true, otherParkFree: false, false));
        Assert.Equal(RobotCareService.ParkedInTheWay.Swap, RobotCareService.DecideParkedInTheWay(waiterGoesToPark: true, false, false, false));
    }

    [Fact]
    public void A_trip_that_is_not_going_home_is_left_to_traffic()
    {
        Assert.Equal(RobotCareService.ParkedInTheWay.None, RobotCareService.DecideParkedInTheWay(false, false, true, false));
    }

    [Fact]
    public void A_parked_robot_does_not_rush_out_of_a_fence_for_a_robot_passing_by()
    {
        var robot = Guid.NewGuid();
        var t0 = DateTimeOffset.UtcNow;

        Assert.False(RobotCareService.FenceSettled(robot, true, t0));
        Assert.False(RobotCareService.FenceSettled(robot, true, t0.AddSeconds(5)));
        // The robot passing by is gone: the count starts again.
        Assert.False(RobotCareService.FenceSettled(robot, false, t0.AddSeconds(6)));
        Assert.False(RobotCareService.FenceSettled(robot, true, t0.AddSeconds(7)));
        Assert.False(RobotCareService.FenceSettled(robot, true, t0.AddSeconds(16)));
        Assert.True(RobotCareService.FenceSettled(robot, true, t0.AddSeconds(7 + RobotCareService.FenceSettleSeconds)));
        RobotCareService.FenceSettled(robot, false, t0.AddSeconds(30));
    }

    [Fact]
    public void Waiting_for_a_robot_that_can_move_is_on_purpose_waiting_for_idle_robots_only_for_60_s()
    {
        var limit = RobotPositioningService.IdleBlockerStallAfter;

        Assert.True(RobotPositioningService.WaitIsOnPurpose(0, 0, TimeSpan.FromMinutes(10)));
        Assert.True(RobotPositioningService.WaitIsOnPurpose(1, 0, TimeSpan.FromMinutes(10)));
        Assert.True(RobotPositioningService.WaitIsOnPurpose(2, 1, TimeSpan.FromMinutes(10)));
        Assert.True(RobotPositioningService.WaitIsOnPurpose(1, 1, limit - TimeSpan.FromSeconds(1)));
        Assert.False(RobotPositioningService.WaitIsOnPurpose(1, 1, limit));
    }
}
