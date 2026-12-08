using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.Logging.Abstractions;
using Microsoft.Extensions.Options;
using WaroTrans.BuildingBlocks.Exceptions;
using WaroTrans.BuildingBlocks.IntegrationEvents;
using WaroTrans.Fleet.Features.Dispatch;
using WaroTrans.Navigation.Contracts;
using WaroTrans.Warehouse.Contracts;
using WaroTrans.WorkflowExecution.Contracts;
using WaroTrans.WorkflowExecution.Enums;
using WaroTrans.WorkflowExecution.Execution;
using WaroTrans.WorkflowExecution.Runtime;

namespace WaroTrans.UnitTests.WorkflowExecution.Execution;

/// <summary>
/// Business unhappy cases of 2026-12-07: N1 the battery runs out mid-trip, N7 the wrong shelf or a full shelf at the
/// put-away.
/// </summary>
public sealed partial class JobExecutionEngineTests
{
    private JobExecutionEngine BatteryEngine(RecordingIssueReporter reporter) =>
        new(_db, _fleet, _navigation, _requests, new StepInputResolver(), _events, NullLogger<JobExecutionEngine>.Instance,
            issueReporter: reporter, warehouse: _warehouse, recoveryOptions: Options.Create(new RecoveryOptions { RequireSourceSecured = true }),
            accounts: _accounts, batteryOptions: Options.Create(new BatteryOptions()));

    private void Battery(decimal percent)
    {
        _fleet.Battery = percent;   // FakeFleet answers every robot with this level
        SetRobot(r => r with { IsOnline = true, BatteryMeasuredAt = DateTimeOffset.UtcNow, LastTelemetryAt = DateTimeOffset.UtcNow });
    }

    /// <summary>N1: low (20 %) mid-trip with cargo: the trip goes on, the Administrators are told once.</summary>
    [Fact]
    public async Task N1_a_low_battery_mid_trip_lets_the_trip_finish_and_tells_the_administrators()
    {
        var jobId = await JobOnTheWayWithCargoAsync(reassignPolicy: false);
        var reporter = new RecordingIssueReporter();
        Battery(18);

        Assert.Equal(0, await BatteryEngine(reporter).HandleLowBatteryRobotsAsync(criticalHoldSeconds: 0));

        Assert.Equal(JobStatus.RUNNING, (await JobAsync(jobId)).Status);
        var issue = Assert.Single(reporter.SystemDrafts);
        Assert.StartsWith("battery-low:", issue.SourceKey);
    }

    /// <summary>N1: critical with cargo: the trip stops and a payload recovery opens (it goes first in the queue).</summary>
    [Fact]
    public async Task N1_a_critical_battery_with_cargo_stops_the_trip_and_opens_a_payload_recovery()
    {
        var jobId = await JobOnTheWayWithCargoAsync(reassignPolicy: false);
        var reporter = new RecordingIssueReporter();
        Battery(8);

        Assert.Equal(1, await BatteryEngine(reporter).HandleLowBatteryRobotsAsync(criticalHoldSeconds: 0));

        _db.ChangeTracker.Clear();
        var job = await JobAsync(jobId);
        Assert.Equal(JobStatus.RECOVERY_REQUIRED, job.Status);
        var opened = await _db.JobRecoveryCases.SingleAsync(c => c.JobId == jobId && c.ResolvedAt == null);
        Assert.Equal(JobExecutionEngine.BatteryCriticalCode, opened.FaultErrorCode);
    }

    /// <summary>N1: critical with nothing on board: the trip goes back to the queue for another robot, this one is let go.</summary>
    [Fact]
    public async Task N1_a_critical_battery_without_cargo_puts_the_trip_back_in_the_queue()
    {
        var jobId = await ProvisionAsync();
        await Engine().StartAsync(jobId, null);   // driving to the pickup, nothing on board
        var reporter = new RecordingIssueReporter();
        Battery(7);

        Assert.Equal(1, await BatteryEngine(reporter).HandleLowBatteryRobotsAsync(criticalHoldSeconds: 0));

        _db.ChangeTracker.Clear();
        var job = await JobAsync(jobId);
        Assert.Equal(JobStatus.QUEUED, job.Status);
        Assert.StartsWith(JobExecutionEngine.BatteryCriticalCode, job.BlockingReason);
        Assert.False(await _db.JobRecoveryCases.AnyAsync(c => c.JobId == jobId));
        Assert.Contains(reporter.SystemDrafts, d => d.SourceKey.StartsWith("battery-critical:") && d.High);
    }

    /// <summary>N1: a dip under load is not an empty battery: nothing happens before the critical reading has lasted.</summary>
    [Fact]
    public async Task N1_a_short_critical_dip_does_not_stop_the_trip()
    {
        var jobId = await JobOnTheWayWithCargoAsync(reassignPolicy: false);
        Battery(9);

        Assert.Equal(0, await BatteryEngine(new RecordingIssueReporter()).HandleLowBatteryRobotsAsync());

        Assert.Equal(JobStatus.RUNNING, (await JobAsync(jobId)).Status);
    }

    private async Task<(Guid JobId, Guid DropStep, Guid Planned, Guid Other)> AtShelfDropOffAsync()
    {
        var warehouseId = Guid.NewGuid();
        var planned = Guid.NewGuid();
        var other = Guid.NewGuid();
        _c1Shelf = (planned, 2);
        var jobId = await JobOnTheWayWithCargoAsync(reassignPolicy: false);
        _navigation.Map = new MapVersionSnapshot(_mapVersionId, warehouseId, 1, WaroTrans.Navigation.Enums.MapStatus.PUBLISHED, "MAP");
        _warehouse.Shelves[planned] = new StorageLocationSnapshot(planned, warehouseId, D, "SH-D-1", "Shelf D-1", true);
        _warehouse.Shelves[other] = new StorageLocationSnapshot(other, warehouseId, D, "SH-D-2", "Shelf D-2", true);
        await RobotResultAsync(_fleet.Commands[^1].JobStepId);   // at D
        return (jobId, await CurrentStepIdAsync(jobId), planned, other);
    }

    /// <summary>N7: the shelf next to the right one is scanned at the put-away: refused, nothing is delivered.</summary>
    [Fact]
    public async Task N7_scanning_another_shelf_than_the_destination_is_refused()
    {
        var (jobId, step, _, _) = await AtShelfDropOffAsync();

        var refused = await Assert.ThrowsAsync<DomainValidationException>(() => Engine().ConfirmHumanStepAsync(step, C1,
            HumanConfirmationSource.StaffApp(_staff, locationCode: "SH-D-2")));

        Assert.Equal("putaway_location_mismatch", refused.Code);
        Assert.Contains("SH-D-1", refused.Message);
        _db.ChangeTracker.Clear();
        Assert.NotEqual(JobContainerStatus.DELIVERED, (await _db.JobContainers.SingleAsync(c => c.JobId == jobId && c.ContainerId == C1)).Status);
    }

    /// <summary>N7: the right shelf scanned: delivered as planned, the event carries the shelf.</summary>
    [Fact]
    public async Task N7_scanning_the_destination_shelf_confirms_the_put_away()
    {
        var (jobId, step, planned, _) = await AtShelfDropOffAsync();

        await Engine().ConfirmHumanStepAsync(step, C1, HumanConfirmationSource.StaffApp(_staff, locationCode: "sh-d-1"));

        _db.ChangeTracker.Clear();
        Assert.Equal(JobContainerStatus.DELIVERED, (await _db.JobContainers.SingleAsync(c => c.JobId == jobId && c.ContainerId == C1)).Status);
        var delivered = _events.Of<JobContainerStatusChanged>().Last(e => e.ContainerId == C1 && e.Status == "DELIVERED");
        Assert.Equal(planned, delivered.PutawayStorageLocationId);
        Assert.Equal((short)2, delivered.PutawayLevelNo);
        Assert.Null(delivered.PutawayReason);
    }

    /// <summary>
    /// N7: the destination is full: the shelf really used is scanned with SHELF_FULL; the drop-off is confirmed there, the
    /// stock follows that shelf (event) and the Administrators get an issue about the full shelf.
    /// </summary>
    [Fact]
    public async Task N7_a_full_destination_shelf_stores_the_container_where_it_was_put_and_reports_it()
    {
        var (jobId, step, _, other) = await AtShelfDropOffAsync();
        var reporter = new RecordingIssueReporter();

        await EngineWith(reporter).ConfirmHumanStepAsync(step, C1,
            HumanConfirmationSource.StaffApp(_staff, locationCode: "SH-D-2", levelNo: 3, putawayReason: "SHELF_FULL"));

        _db.ChangeTracker.Clear();
        Assert.Equal(JobContainerStatus.DELIVERED, (await _db.JobContainers.SingleAsync(c => c.JobId == jobId && c.ContainerId == C1)).Status);
        var delivered = _events.Of<JobContainerStatusChanged>().Last(e => e.ContainerId == C1 && e.Status == "DELIVERED");
        Assert.Equal(other, delivered.PutawayStorageLocationId);
        Assert.Equal((short)3, delivered.PutawayLevelNo);
        Assert.Equal("SHELF_FULL", delivered.PutawayReason);
        var issue = Assert.Single(reporter.SystemDrafts, d => d.SourceKey.StartsWith("putaway-elsewhere:"));
        Assert.Contains("SH-D-1", issue.Description);
        Assert.Contains("SH-D-2", issue.Description);
    }

    /// <summary>N7: a drop-off at a gate has no shelf: a shelf scan there is refused.</summary>
    [Fact]
    public async Task N7_a_shelf_scan_at_a_drop_off_that_is_no_shelf_is_refused()
    {
        var jobId = await JobOnTheWayWithCargoAsync(reassignPolicy: false);
        await RobotResultAsync(_fleet.Commands[^1].JobStepId);

        var refused = await Assert.ThrowsAsync<DomainValidationException>(() => Engine().ConfirmHumanStepAsync(
            CurrentStepIdAsync(jobId).Result, C1, HumanConfirmationSource.StaffApp(_staff, locationCode: "SH-D-1", putawayReason: "SHELF_FULL")));

        Assert.Equal("putaway_not_a_shelf", refused.Code);
    }

    /// <summary>
    /// N3: every robot went off the network together (Wi-Fi / broker down): no payload recovery is opened for the robot
    /// standing with cargo, the Administrators get one alert naming the outage.
    /// </summary>
    [Fact]
    public async Task N3_a_whole_fleet_outage_opens_no_payload_recovery_and_raises_one_alert()
    {
        var jobId = await JobOnTheWayWithCargoAsync(reassignPolicy: false);
        var other = _fleet.AddRobot(_mapVersionId);
        var silentSince = DateTimeOffset.UtcNow.AddMinutes(-5);
        SetRobot(r => r with { IsOnline = false, LastTelemetryAt = silentSince });
        _fleet.Robots[other] = _fleet.Robots[other] with { Code = "RBT-SIM-02", IsOnline = false, LastTelemetryAt = silentSince.AddSeconds(4) };
        var reporter = new RecordingIssueReporter();

        Assert.Equal(0, await EngineWith(reporter).HandleOfflineRobotsAsync());

        Assert.False(await _db.JobRecoveryCases.AnyAsync(c => c.JobId == jobId));
        Assert.NotEqual(JobStatus.RECOVERY_REQUIRED, (await JobAsync(jobId)).Status);
        var alert = Assert.Single(reporter.SystemDrafts, d => d.SourceKey.StartsWith("fleet-outage:"));
        Assert.True(alert.High);
        Assert.Contains("RBT-SIM-02", alert.Description);
    }

    /// <summary>N3 control: only this robot went silent (the other one is online): its cargo gets a payload recovery as before.</summary>
    [Fact]
    public async Task N3_one_robot_silent_while_the_others_are_online_still_opens_a_payload_recovery()
    {
        var jobId = await JobOnTheWayWithCargoAsync(reassignPolicy: false);
        _fleet.AddRobot(_mapVersionId);   // online
        SetRobot(r => r with { IsOnline = false, LastTelemetryAt = DateTimeOffset.UtcNow.AddMinutes(-5) });

        Assert.Equal(1, await EngineWith(new RecordingIssueReporter()).HandleOfflineRobotsAsync());

        Assert.True(await _db.JobRecoveryCases.AnyAsync(c => c.JobId == jobId && c.ResolvedAt == null));
    }

    /// <summary>
    /// N10: the Host restarted and missed the NAVIGATE RESULT (Fleet ends it as COMMAND_RESULT_LOST): the trip goes on, on
    /// the same robot, with or without cargo; it is not put back in the queue for another robot.
    /// </summary>
    [Fact]
    public async Task N10_a_result_lost_across_a_host_restart_resumes_the_trip_on_the_same_robot()
    {
        var jobId = await ProvisionAsync();
        await Engine().StartAsync(jobId, null);
        var lost = _fleet.Commands[^1];
        await ResultHandler().HandleAsync(new RobotCommandLifecycleChanged(
            lost.CommandId, _fleet.RobotId, "RBT-SIM-01", "NAVIGATE_TO_POSE", "ABORTED", null, lost.JobStepId, null,
            JobExecutionEngine.ResultLostCode, RobotCommandLifecycleChanged.Phases.OfflineAbort));
        _db.ChangeTracker.Clear();
        Assert.Equal(JobExecutionEngine.ResultLostCode, (await JobAsync(jobId)).FailureCode);

        Assert.Equal(0, await Engine().RequeueTripsOfLostRobotsAsync());   // not handed to another robot
        var step = await _db.JobSteps.SingleAsync(s => s.Id == lost.JobStepId);
        step.CompletedAt = DateTimeOffset.UtcNow.AddSeconds(-10);         // past the settle time
        await _db.SaveChangesAsync();
        _db.ChangeTracker.Clear();
        SetRobot(r => r with { IsOnline = true, LastTelemetryAt = DateTimeOffset.UtcNow });

        Assert.Equal(1, await Engine().ResumeJobsOfReconnectedRobotsAsync());

        _db.ChangeTracker.Clear();
        Assert.Equal(JobStatus.RUNNING, (await JobAsync(jobId)).Status);
        Assert.Equal(_fleet.RobotId, _fleet.Commands[^1].RobotId);
        Assert.NotEqual(lost.CommandId, _fleet.Commands[^1].CommandId);
    }
}
