using WaroTrans.BuildingBlocks.Mqtt.Messages;
using WaroTrans.WorkflowExecution.Services;

namespace WaroTrans.UnitTests.WorkflowExecution.Services;

/// <summary>Signal tower hints from the Host: one per robot, FAULT first, renewed before the robot's TTL, cleared once.</summary>
public sealed class RobotIndicatorHostedServiceTests
{
    private static readonly Guid A = Guid.NewGuid();
    private static readonly Guid B = Guid.NewGuid();

    [Fact]
    public void A_job_in_recovery_wins_over_a_waiting_step_of_the_same_robot()
    {
        var hints = RobotIndicatorHostedService.Decide(
        [
            new(A, RobotIndicatorMessage.WaitingForPeople, "PICKUP_CONFIRM"),
            new(A, RobotIndicatorMessage.Fault, "RECOVERY_REQUIRED"),
            new(B, RobotIndicatorMessage.WaitingForPeople, "DROPOFF_CONFIRM")
        ]);

        Assert.Equal((RobotIndicatorMessage.Fault, "RECOVERY_REQUIRED"), hints[A]);
        Assert.Equal((RobotIndicatorMessage.WaitingForPeople, "DROPOFF_CONFIRM"), hints[B]);
    }

    [Fact]
    public void A_hint_is_sent_when_new_or_changed_renewed_before_it_expires_and_cleared_once()
    {
        var now = DateTimeOffset.UtcNow;
        var wanted = new Dictionary<Guid, (string State, string Reason)> { [A] = (RobotIndicatorMessage.WaitingForPeople, "PICKUP_CONFIRM") };

        Assert.Single(RobotIndicatorHostedService.Plan(wanted, new Dictionary<Guid, (string, string, DateTimeOffset)>(), now));

        var fresh = new Dictionary<Guid, (string State, string Reason, DateTimeOffset SentAt)>
        {
            [A] = (RobotIndicatorMessage.WaitingForPeople, "PICKUP_CONFIRM", now.AddSeconds(-2))
        };
        Assert.Empty(RobotIndicatorHostedService.Plan(wanted, fresh, now));

        var due = new Dictionary<Guid, (string State, string Reason, DateTimeOffset SentAt)>
        {
            [A] = (RobotIndicatorMessage.WaitingForPeople, "PICKUP_CONFIRM", now.AddSeconds(-RobotIndicatorHostedService.RenewSeconds))
        };
        Assert.Single(RobotIndicatorHostedService.Plan(wanted, due, now));
        Assert.True(RobotIndicatorHostedService.RenewSeconds * 2 < RobotIndicatorHostedService.TtlSeconds);

        var changed = new Dictionary<Guid, (string State, string Reason)> { [A] = (RobotIndicatorMessage.Fault, "RECOVERY_REQUIRED") };
        Assert.Equal(RobotIndicatorMessage.Fault, Assert.Single(RobotIndicatorHostedService.Plan(changed, fresh, now)).State);

        var cleared = Assert.Single(RobotIndicatorHostedService.Plan(new Dictionary<Guid, (string, string)>(), fresh, now));
        Assert.Equal(A, cleared.RobotId);
        Assert.Null(cleared.State);
    }
}
