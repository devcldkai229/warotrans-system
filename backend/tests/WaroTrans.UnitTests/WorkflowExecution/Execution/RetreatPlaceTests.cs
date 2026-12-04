using WaroTrans.WorkflowExecution.Execution;

namespace WaroTrans.UnitTests.WorkflowExecution.Execution;

/// <summary>Lab V030 2026-12-01 H3: a deadlock back-off to a place the robot already counts as reached moved nothing.</summary>
public sealed class RetreatPlaceTests
{
    [Fact]
    public void A_place_within_the_arrival_tolerance_does_not_give_way_when_the_robot_is_in_the_way_where_it_stands()
    {
        // RBT-001 parked 0.34 m from EP-QUEUE-A (tolerance 0.35), 0.4 m from RBT-002's way.
        Assert.False(JobExecutionEngine.RetreatPlaceGivesWay(0.34, 0.15, 0.4));
        Assert.False(JobExecutionEngine.RetreatPlaceGivesWay(0.36, 0.15, 0.4)); // within the 2 cm margin
    }

    [Fact]
    public void A_place_within_the_tolerance_gives_way_when_where_it_stands_is_already_clear()
    {
        Assert.True(JobExecutionEngine.RetreatPlaceGivesWay(0.05, 0.15, JobExecutionEngine.WaitClearanceMeters));
    }

    [Fact]
    public void A_place_beyond_the_tolerance_is_driven_to()
    {
        Assert.True(JobExecutionEngine.RetreatPlaceGivesWay(0.6, 0.15, 0.2));
        // An endpoint with a wider tolerance of its own is reached from farther away.
        Assert.False(JobExecutionEngine.RetreatPlaceGivesWay(0.45, 0.45, 0.2));
    }
}
