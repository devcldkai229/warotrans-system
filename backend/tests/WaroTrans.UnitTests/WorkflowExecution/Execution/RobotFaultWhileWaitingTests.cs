using Microsoft.EntityFrameworkCore;
using WaroTrans.WorkflowExecution.Contracts;
using WaroTrans.WorkflowExecution.Enums;
using WaroTrans.WorkflowExecution.Execution;

namespace WaroTrans.UnitTests.WorkflowExecution.Execution;

/// <summary>
/// A robot that reports a fault with no command running (waiting for a zone, standing at a stop) stops its trip; a request
/// cancelled while the robot waits at the pickup for its load holds the robot until a person has looked (2026-12-17).
/// </summary>
public sealed partial class JobExecutionEngineTests
{
    private const string DriveFault = "ROBOT_DRIVE_FAULT";

    private void Faulted(string? fault = DriveFault) =>
        SetRobot(r => r with { IsOnline = true, ErrorCode = fault, LastTelemetryAt = DateTimeOffset.UtcNow });

    [Fact]
    public async Task A_robot_fault_with_cargo_and_no_command_running_opens_a_payload_recovery()
    {
        var jobId = await JobOnTheWayWithCargoAsync(reassignPolicy: false);
        var reporter = new RecordingIssueReporter();
        Faulted();

        Assert.Equal(1, await BatteryEngine(reporter).HandleFaultedRobotsAsync(holdSeconds: 0));

        _db.ChangeTracker.Clear();
        Assert.Equal(JobStatus.RECOVERY_REQUIRED, (await JobAsync(jobId)).Status);
        var opened = await _db.JobRecoveryCases.SingleAsync(c => c.JobId == jobId && c.ResolvedAt == null);
        Assert.Equal(DriveFault, opened.FaultErrorCode);
        Assert.Contains(_fleet.Stops, s => s.RobotId == _fleet.RobotId && s.Mode == "PAUSE");
    }

    [Fact]
    public async Task A_robot_fault_without_cargo_puts_the_trip_back_in_the_queue_and_lets_the_robot_go()
    {
        var jobId = await ProvisionAsync();
        await Engine().StartAsync(jobId, null);   // driving to the pickup, nothing on board
        var reporter = new RecordingIssueReporter();
        Faulted();

        Assert.Equal(1, await BatteryEngine(reporter).HandleFaultedRobotsAsync(holdSeconds: 0));

        _db.ChangeTracker.Clear();
        var job = await JobAsync(jobId);
        Assert.Equal(JobStatus.QUEUED, job.Status);
        Assert.StartsWith(DriveFault, job.BlockingReason);
        Assert.False(await _db.JobRecoveryCases.AnyAsync(c => c.JobId == jobId));
        Assert.Contains(_fleet.RobotId, _fleet.Resumes);
        Assert.Contains(reporter.SystemDrafts, d => d.SourceKey.StartsWith("robot-fault:") && d.High);
    }

    [Fact]
    public async Task A_robot_fault_at_the_pickup_before_the_load_is_confirmed_keeps_the_robot_held()
    {
        var jobId = await ProvisionAsync();
        await Engine().StartAsync(jobId, null);
        await RobotResultAsync(_fleet.Commands[^1].JobStepId);   // at the pickup, load not confirmed
        var reporter = new RecordingIssueReporter();
        Faulted();

        Assert.Equal(1, await BatteryEngine(reporter).HandleFaultedRobotsAsync(holdSeconds: 0));

        _db.ChangeTracker.Clear();
        Assert.Equal(JobStatus.QUEUED, (await JobAsync(jobId)).Status);
        Assert.DoesNotContain(_fleet.RobotId, _fleet.Resumes);
        var issue = Assert.Single(reporter.SystemDrafts, d => d.SourceKey.StartsWith("robot-fault:"));
        Assert.Contains("pickup", issue.Description);
    }

    [Fact]
    public async Task A_short_fault_or_none_does_not_stop_the_trip()
    {
        var jobId = await JobOnTheWayWithCargoAsync(reassignPolicy: false);

        Faulted(null);
        Assert.Equal(0, await BatteryEngine(new RecordingIssueReporter()).HandleFaultedRobotsAsync(holdSeconds: 0));
        Faulted();
        Assert.Equal(0, await BatteryEngine(new RecordingIssueReporter()).HandleFaultedRobotsAsync());

        Assert.Equal(JobStatus.RUNNING, (await JobAsync(jobId)).Status);
        Faulted(null);
        await BatteryEngine(new RecordingIssueReporter()).HandleFaultedRobotsAsync();   // forgets the fault
    }

    [Fact]
    public async Task Cancelling_the_request_at_the_pickup_before_the_load_is_confirmed_holds_the_robot()
    {
        var jobId = await ProvisionAsync();
        await Engine().StartAsync(jobId, null);
        await RobotResultAsync(_fleet.Commands[^1].JobStepId);   // at the pickup, load not confirmed
        var requestId = (await _db.JobContainers.FirstAsync(c => c.JobId == jobId)).TransportRequestId;
        var reporter = new RecordingIssueReporter();

        var outcomes = await EngineWith(reporter).CancelForTransportRequestAsync(jobId, requestId, "customer cancelled");

        Assert.All(outcomes, o => Assert.Equal(ContainerCancelOutcome.Cancelled, o.Outcome));
        Assert.Equal(JobStatus.CANCELLED, (await JobAsync(jobId)).Status);
        Assert.Equal((_fleet.RobotId, "PAUSE"), Assert.Single(_fleet.Stops));
        Assert.Empty(_fleet.Resumes);
        Assert.Contains(reporter.SystemDrafts, d => d.SourceKey == $"cancel-at-pickup:{jobId}" && d.High);
    }
}

public sealed partial class JobExecutionEngineTests
{
    [Fact]
    public async Task An_administrator_confirms_a_handover_without_a_scan_over_the_person_holding_it()
    {
        var (jobId, stepId) = await AtFirstHandoverAsync();
        await Engine().ClaimHumanStepAsync(stepId, _staff);
        var admin = Guid.NewGuid();

        await Engine().ConfirmHumanStepAsync(stepId, C1, HumanConfirmationSource.StaffApp(admin), adminOverride: true);

        Assert.Equal(JobContainerStatus.ONBOARD, (await _db.JobContainers.SingleAsync(c => c.JobId == jobId && c.ContainerId == C1)).Status);
        var record = await _db.HandoverConfirmations.SingleAsync(h => h.JobStepId == stepId);
        Assert.Equal(admin, record.ConfirmedBy);
        Assert.Null(record.Evidence);
        Assert.StartsWith("Confirmed by an Administrator from the web, without a scan, over the person who held it.", record.Note);
    }
}

public sealed partial class JobExecutionEngineTests
{
    /// <summary>
    /// Deadlock parted by hand: the robot's MOVE holds (its NAVIGATE cancelled, nothing failed), nothing wakes it while a
    /// person drives; ending the rescue makes the same Job drive on from where the robot stands.
    /// </summary>
    [Fact]
    public async Task A_manual_rescue_holds_the_move_and_ending_it_drives_the_job_on()
    {
        var jobId = await ProvisionAsync();
        await Engine().StartAsync(jobId, null);   // driving to the pickup
        var robotId = _fleet.RobotId;
        var firstCommand = _fleet.Commands[^1];
        SetRobot(r => r with { IsOnline = true, LastTelemetryAt = DateTimeOffset.UtcNow });

        var state = await Engine().StartManualRescueAsync(robotId, "deadlock", Guid.NewGuid(), "admin", CancellationToken.None);
        try
        {
            Assert.Equal(jobId, state.JobId);
            Assert.True(JobExecutionEngine.InManualRescue(robotId));
            Assert.Contains(_fleet.Cancels, c => c.RobotId == robotId && c.CommandId == firstCommand.CommandId);
            _db.ChangeTracker.Clear();
            var held = await _db.JobSteps.SingleAsync(s => s.Id == firstCommand.JobStepId);
            Assert.Equal(JobStepStatus.WAITING, held.Status);
            Assert.True(held.OutputValues.ContainsKey(JobExecutionEngine.ManualRescueKey));

            // Nothing drives it while the person does.
            var commands = _fleet.Commands.Count;
            await Engine().WakeDueWaitStepsAsync();
            Assert.Equal(commands, _fleet.Commands.Count);
            Assert.Equal(JobStatus.RUNNING, (await JobAsync(jobId)).Status);
        }
        finally
        {
            Assert.True(await Engine().FinishManualRescueAsync(robotId, "admin", CancellationToken.None));
        }

        Assert.False(JobExecutionEngine.InManualRescue(robotId));
        var before = _fleet.Commands.Count;
        await Engine().WakeDueWaitStepsAsync();
        _db.ChangeTracker.Clear();
        Assert.True(_fleet.Commands.Count > before, "the MOVE should drive again after the rescue");
        Assert.Equal(robotId, _fleet.Commands[^1].RobotId);
        Assert.Equal(firstCommand.JobStepId, _fleet.Commands[^1].JobStepId);
        Assert.Equal(JobStatus.RUNNING, (await JobAsync(jobId)).Status);
    }
}
