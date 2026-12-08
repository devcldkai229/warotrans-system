using WaroTrans.WorkflowExecution.Execution;
using Xunit;

namespace WaroTrans.UnitTests.WorkflowExecution.Execution;

/// <summary>
/// Who gives way for a busy bay (lab V032 2026-12-08, R081226002: RBT-002 drove from PARKING-B to INBOUND, RBT-001
/// parked at PARKING-A got a trip there too, was judged "in the way" of RBT-002's lane past PARKING-A, "went first", and
/// RBT-002, never told, stopped at the INBOUND edge in the corridor).
/// </summary>
public sealed class ZoneApproachGiveWayTests
{
    [Fact]
    public void A_robot_parked_next_to_the_lane_is_not_in_the_way_while_traffic_lets_the_other_robot_pass()
    {
        // RBT-001 at PARKING-A, RBT-002's plan up from PARKING-B passes within 0.55 m: geometrically "on its way".
        Assert.False(JobExecutionEngine.CountsAsInTheWay(standsParked: true, trafficSaysBlockedByMe: false,
            leavingAndBlockedByMe: false, onItsWay: true));
    }

    [Fact]
    public void A_parked_robot_that_traffic_says_stops_the_other_one_is_in_the_way()
    {
        Assert.True(JobExecutionEngine.CountsAsInTheWay(standsParked: true, trafficSaysBlockedByMe: true,
            leavingAndBlockedByMe: false, onItsWay: false));
    }

    [Theory]
    [InlineData(true, false, true)]   // on the other robot's planned way (corridor, work point)
    [InlineData(false, true, true)]   // the leaving robot waits for it
    [InlineData(false, false, false)]
    public void A_robot_that_is_not_parked_keeps_the_geometric_rule(bool onItsWay, bool leavingAndBlocked, bool expected)
    {
        Assert.Equal(expected, JobExecutionEngine.CountsAsInTheWay(standsParked: false, trafficSaysBlockedByMe: false,
            leavingAndBlockedByMe: leavingAndBlocked, onItsWay: onItsWay));
    }

    [Fact]
    public void The_robot_that_claimed_the_bay_keeps_its_turn_while_it_is_still_driving()
    {
        // RBT-002 had a grant and was moving: RBT-001 must not go first, it waits where it stands.
        Assert.False(JobExecutionEngine.MayGoFirst(inTheWay: true, claimantOnItsWayIn: true, claimantBlockedByMe: false));
    }

    [Fact]
    public void A_robot_goes_first_only_when_the_claimant_is_stopped_by_it()
    {
        Assert.True(JobExecutionEngine.MayGoFirst(inTheWay: true, claimantOnItsWayIn: true, claimantBlockedByMe: true));
        Assert.False(JobExecutionEngine.MayGoFirst(inTheWay: false, claimantOnItsWayIn: true, claimantBlockedByMe: true));
        Assert.False(JobExecutionEngine.MayGoFirst(inTheWay: true, claimantOnItsWayIn: false, claimantBlockedByMe: true));
    }
}
