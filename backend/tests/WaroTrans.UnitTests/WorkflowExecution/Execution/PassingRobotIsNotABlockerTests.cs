using System.Text.Json;
using WaroTrans.WorkflowExecution.Execution;

namespace WaroTrans.UnitTests.WorkflowExecution.Execution;

/// <summary>
/// Lab V032 2026-12-08 20:06 (J081226012 / J081226013): RBT-002 drove from PARKING-B up to INBOUND and stopped at
/// (3.68, 0.67) while RBT-001 crossed in front of it on its way to QUALITY-INSPECTION. At 20:06:25.5 RBT-001 had passed
/// and stood at QI (4.15, 1.34), 0.79 m away at 46 degrees, yet the breaker counted RBT-002 as physically blocked by it
/// and sent it back to EP-QUEUE-A, where it then held 4 s by a free INBOUND.
/// </summary>
public class PassingRobotIsNotABlockerTests
{
    private static readonly DateTimeOffset T0 = new(2026, 12, 8, 13, 6, 25, 500, TimeSpan.Zero);

    // RBT-001 poses as the breaker saw them (about 1 Hz) up to 20:06:25.5.
    private static readonly List<(DateTimeOffset T, double X, double Y)> Rbt1Crossing =
    [
        (T0.AddSeconds(-6.2), 3.11, 1.36),
        (T0.AddSeconds(-4.8), 3.42, 1.35),
        (T0.AddSeconds(-3.6), 3.72, 1.35),
        (T0.AddSeconds(-2.2), 3.97, 1.34),
        (T0.AddSeconds(-0.5), 4.12, 1.34)
    ];

    [Fact]
    public void A_robot_that_just_crossed_in_front_does_not_block()
    {
        var far = JobExecutionEngine.MovedWithin(Rbt1Crossing, T0, JobExecutionEngine.PhysicalBlockSeconds, 4.15, 1.34);
        Assert.True(far >= JobExecutionEngine.BlockerSettledMeters);

        // RBT-002 had stood 8.7 s: the old rule (robot still 6 s, other robot within 0.95 m ahead) fired here. RBT-001
        // was still rolling into QI (not still for 2 s).
        Assert.False(JobExecutionEngine.CountsAsPhysicalBlocker(0.79, 8.7, 0.0, far));
    }

    [Fact]
    public void Nose_to_nose_both_still_still_counts_at_once()
    {
        // Lab 2026-11-30: both robots stood face to face, 0.65 m centre to centre, for 2 s.
        Assert.True(JobExecutionEngine.CountsAsPhysicalBlocker(0.65, 2.0, 2.0, 0.01));
        // Close, but the other robot is still moving: not yet.
        Assert.False(JobExecutionEngine.CountsAsPhysicalBlocker(0.65, 2.0, 0.5, 0.01));
    }

    [Fact]
    public void A_robot_that_stays_put_in_front_counts_after_the_long_wait()
    {
        Assert.True(JobExecutionEngine.CountsAsPhysicalBlocker(0.90, 6.0, 0.0, 0.04));
        Assert.False(JobExecutionEngine.CountsAsPhysicalBlocker(0.90, 5.0, 0.0, 0.04));
    }

    [Fact]
    public void A_robot_that_arrived_in_front_only_lately_counts_only_once_it_stayed_the_long_wait()
    {
        // Stood still 2 s in front but drove up within the last 6 s: not yet.
        Assert.False(JobExecutionEngine.CountsAsPhysicalBlocker(0.90, 8.0, 2.0, 0.60));
    }

    [Fact]
    public void Amcl_jitter_is_not_moving()
    {
        List<(DateTimeOffset T, double X, double Y)> jitter =
            [(T0.AddSeconds(-3), 4.20, 1.34), (T0.AddSeconds(-2), 4.23, 1.33), (T0.AddSeconds(-1), 4.21, 1.36)];
        var moved = JobExecutionEngine.MovedWithin(jitter, T0, JobExecutionEngine.PhysicalBlockSeconds, 4.22, 1.34);
        Assert.True(moved < JobExecutionEngine.BlockerSettledMeters);
    }

    [Fact]
    public void Nothing_known_counts_as_standing()
    {
        Assert.Equal(0, JobExecutionEngine.MovedWithin([], T0, 6, 1, 1));
    }

    [Fact]
    public void Reaching_a_retreat_point_is_looked_at_again_at_once()
    {
        var outputs = new Dictionary<string, JsonElement>
        {
            [JobExecutionEngine.AreaQueueZoneKey] = JsonSerializer.SerializeToElement(JobExecutionEngine.DeadlockRetreatZone),
            [JobExecutionEngine.RetreatFromStepKey] = JsonSerializer.SerializeToElement(Guid.NewGuid()),
            [JobExecutionEngine.WaitUntilKey] = JsonSerializer.SerializeToElement(T0.AddSeconds(JobExecutionEngine.DeadlockHoldSeconds))
        };

        JobExecutionEngine.RetreatArrivalOutputs(outputs, T0);

        Assert.Equal(T0.AddSeconds(JobExecutionEngine.WaitRecheckSeconds), outputs[JobExecutionEngine.WaitUntilKey].GetDateTimeOffset());
        Assert.True(JobExecutionEngine.InRetreatArrivalHold(outputs, T0.AddSeconds(1)));
        Assert.False(JobExecutionEngine.InRetreatArrivalHold(outputs, T0.AddSeconds(JobExecutionEngine.DeadlockHoldSeconds)));
    }

    [Fact]
    public void An_ordinary_queue_point_keeps_its_wake_time()
    {
        var until = T0.AddSeconds(JobExecutionEngine.WaitRecheckSeconds);
        var outputs = new Dictionary<string, JsonElement>
        {
            [JobExecutionEngine.AreaQueueZoneKey] = JsonSerializer.SerializeToElement("ZONE:ZONE-INBOUND"),
            [JobExecutionEngine.WaitUntilKey] = JsonSerializer.SerializeToElement(until)
        };

        JobExecutionEngine.RetreatArrivalOutputs(outputs, T0);

        Assert.False(outputs.ContainsKey(JobExecutionEngine.RetreatArrivedAtKey));
        Assert.Equal(until, outputs[JobExecutionEngine.WaitUntilKey].GetDateTimeOffset());
    }
}
