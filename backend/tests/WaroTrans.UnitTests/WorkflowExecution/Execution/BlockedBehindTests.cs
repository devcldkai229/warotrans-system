using WaroTrans.WorkflowExecution.Execution;

namespace WaroTrans.UnitTests.WorkflowExecution.Execution;

/// <summary>
/// Audit 2026-12-15: a robot with work stuck behind a robot with no drive out (paused, offline, waiting for people) gets
/// one episode while that robot stays put; going round it is capped and a technician is told once.
/// </summary>
public class BlockedBehindTests
{
    private static readonly DateTimeOffset T0 = new(2026, 12, 15, 8, 0, 0, TimeSpan.Zero);

    [Fact]
    public void A_first_look_opens_an_episode()
    {
        var e = JobExecutionEngine.NextBlockedBehind(null, 2.0, 1.0, T0);

        Assert.Equal(T0, e.Since);
        Assert.Equal(0, e.GoArounds);
        Assert.False(e.Reported);
    }

    [Fact]
    public void The_episode_runs_on_while_the_robot_in_the_way_stays_put()
    {
        var e = JobExecutionEngine.NextBlockedBehind(null, 2.0, 1.0, T0) with { GoArounds = 2, Reported = true };

        // AMCL jitter and a few centimetres are not a move; looks every 30 s (a go-round in between) keep it alive.
        var later = JobExecutionEngine.NextBlockedBehind(e, 2.08, 1.05, T0.AddSeconds(30));
        later = JobExecutionEngine.NextBlockedBehind(later, 2.05, 0.98, T0.AddSeconds(85));

        Assert.Equal(T0, later.Since);
        Assert.Equal(2, later.GoArounds);
        Assert.True(later.Reported);
        Assert.Equal(T0.AddSeconds(85), later.LastSeen);
    }

    [Fact]
    public void The_episode_ends_when_the_robot_in_the_way_moves()
    {
        var e = JobExecutionEngine.NextBlockedBehind(null, 2.0, 1.0, T0) with { GoArounds = 2, Reported = true };

        var moved = JobExecutionEngine.NextBlockedBehind(e, 2.0, 1.0 + JobExecutionEngine.BlockedBehindMovedMeters + 0.05, T0.AddSeconds(10));

        Assert.Equal(T0.AddSeconds(10), moved.Since);
        Assert.Equal(0, moved.GoArounds);
        Assert.False(moved.Reported);
    }

    [Fact]
    public void An_episode_not_looked_at_for_a_minute_is_forgotten()
    {
        var e = JobExecutionEngine.NextBlockedBehind(null, 2.0, 1.0, T0) with { GoArounds = 2 };

        var much = JobExecutionEngine.NextBlockedBehind(e, 2.0, 1.0, T0.AddSeconds(JobExecutionEngine.BlockedBehindForgetSeconds + 1));

        Assert.Equal(0, much.GoArounds);
    }

    [Fact]
    public void An_unknown_pose_neither_ends_the_episode_nor_hides_a_later_move()
    {
        var e = JobExecutionEngine.NextBlockedBehind(null, null, null, T0);
        e = JobExecutionEngine.NextBlockedBehind(e, 2.0, 1.0, T0.AddSeconds(5)); // first known pose is kept
        Assert.Equal(T0, e.Since);
        Assert.Equal(2.0, e.BlockerX);

        e = JobExecutionEngine.NextBlockedBehind(e, null, null, T0.AddSeconds(10)); // offline: pose unknown, still the same
        Assert.Equal(T0, e.Since);

        e = JobExecutionEngine.NextBlockedBehind(e, 3.0, 1.0, T0.AddSeconds(15)); // then it did move
        Assert.Equal(T0.AddSeconds(15), e.Since);
    }

    [Fact]
    public void The_limits_report_well_after_the_breaker_had_its_tries()
    {
        // The two go-rounds (6 s still + 12 s cooldown each) come first; the report only once they could not help.
        Assert.Equal(2, JobExecutionEngine.MaxGoAroundsPerBlocker);
        Assert.True(JobExecutionEngine.BlockedBehindReportSeconds > 2 * (JobExecutionEngine.ImmovableBlockerSeconds + JobExecutionEngine.DeadlockCooldownSeconds));
        Assert.True(JobExecutionEngine.BlockedBehindForgetSeconds > JobExecutionEngine.DeadlockCooldownSeconds);
    }
}
