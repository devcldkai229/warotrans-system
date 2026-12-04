using WaroTrans.Fleet.Traffic;
using WaroTrans.WorkflowExecution.Execution;

namespace WaroTrans.UnitTests.WorkflowExecution.Execution;

/// <summary>
/// Lab V032 2026-12-04 H2: a robot waiting for ROOM-B was sent to EP-QUEUE-B, on the way the robot heading into ROOM-B
/// still had to drive. The waiting place must keep clear of the rest of that robot's plan.
/// </summary>
public sealed class ZoneApproachRestOfPathTests
{
    private static readonly SemanticPlanPose[] Plan =
    [
        new(4.2, 0.1, 0), new(3.8, -0.2, 0), new(3.5, -0.4, 0), new(3.4, 0.1, 0), new(2.9, 0.1, 0), new(2.2, -0.7, 0)
    ];

    [Fact]
    public void The_rest_starts_at_the_plan_point_nearest_to_the_robot()
    {
        var rest = JobExecutionEngine.RestOfPath(Plan, 3.48, -0.42);
        Assert.Equal(4, rest.Count);
        Assert.Equal(3.5, rest[0].X);
        Assert.Equal(2.2, rest[^1].X);
    }

    [Fact]
    public void A_robot_at_the_start_keeps_the_whole_plan_and_an_empty_plan_stays_empty()
    {
        Assert.Equal(Plan.Length, JobExecutionEngine.RestOfPath(Plan, 4.2, 0.1).Count);
        Assert.Empty(JobExecutionEngine.RestOfPath([], 1, 1));
    }
}
