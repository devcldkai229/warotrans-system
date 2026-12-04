using WaroTrans.WorkflowExecution.Execution;

namespace WaroTrans.UnitTests.WorkflowExecution.Execution;

/// <summary>
/// Lab V032 2026-12-04 (outbound): RBT-001 with cargo stood at (3.36, -0.92) bound north through QUEUE-B to OUTBOUND;
/// idle RBT-002 stood 0.33 m short of PARKING-B. The breaker sent RBT-002 to EP-QUEUE-B, on RBT-001's way: refused for
/// 65 s. A give-way place must keep off the way the working robot is about to drive.
/// </summary>
public class IdleRerouteClearOfPathTests
{
    // RBT-001's way north: round the bottom of the wall, up the yard (QUEUE-B, EAST-N), into LANE-UP.
    private static readonly IReadOnlyList<(double X, double Y)> Rbt1North =
    [
        (1.85, -0.93), (2.70, -0.96), (3.36, -0.92), (3.45, -0.60), (3.47, -0.30), (3.45, 0.10), (3.50, 0.80), (3.52, 1.50)
    ];

    [Fact]
    public void EP_QUEUE_B_on_the_way_north_is_not_a_give_way_place()
    {
        var ahead = JobExecutionEngine.PathAhead(Rbt1North, 3.36, -0.92);
        Assert.False(JobExecutionEngine.IdleRerouteClearOfPath(ahead, 3.51, -0.32)); // EP-QUEUE-B
    }

    [Fact]
    public void PARKING_B_beside_the_yard_is_a_give_way_place()
    {
        var ahead = JobExecutionEngine.PathAhead(Rbt1North, 3.36, -0.92);
        Assert.True(JobExecutionEngine.IdleRerouteClearOfPath(ahead, 4.07, -0.82)); // EP-PARKING-B
    }

    [Fact]
    public void Only_the_path_ahead_counts()
    {
        // The robot already left SHELF-A-2's corridor behind: a place beside what it drove does not block it.
        var ahead = JobExecutionEngine.PathAhead(Rbt1North, 3.45, -0.60);
        Assert.Equal((3.45, -0.60), ahead[0]);
        Assert.True(JobExecutionEngine.IdleRerouteClearOfPath(ahead, 2.70, -0.96));
    }

    [Fact]
    public void No_known_path_blocks_nothing()
    {
        Assert.True(JobExecutionEngine.IdleRerouteClearOfPath([], 3.51, -0.32));
    }
}
