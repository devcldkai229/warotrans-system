using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.Logging.Abstractions;
using Microsoft.Extensions.Options;
using WaroTrans.BuildingBlocks.Abstractions;
using WaroTrans.BuildingBlocks.Exceptions;
using WaroTrans.Fleet.Contracts;
using WaroTrans.Navigation.Contracts;
using WaroTrans.Warehouse.Enums;
using WaroTrans.WorkflowExecution.Contracts;
using WaroTrans.WorkflowExecution.Entities;
using WaroTrans.WorkflowExecution.Enums;
using WaroTrans.WorkflowExecution.Execution;
using WaroTrans.WorkflowExecution.Features.RobotCare;
using WaroTrans.WorkflowExecution.Runtime;
using WaroTrans.WorkflowExecution.Services;

namespace WaroTrans.UnitTests.WorkflowExecution.Execution;

/// <summary>
/// Report 5 unit test cases of the payload recovery steps (WFE-06 assess, WFE-07 unload, WFE-08 carry the failed robot,
/// WFE-09 send the rescue robot, WFE-10 confirm the transfer): the refusals that had no test of their own.
/// </summary>
public sealed partial class JobExecutionEngineTests
{
    /// <summary>The robot failed with both containers, a technician is named, the case is claimed by staff and nothing is assessed yet.</summary>
    private async Task<(Guid JobId, Guid Failed, Guid Queue, Guid Park)> FailedWithCargoAsync(bool robotOnline = true)
    {
        var jobId = await JobOnTheWayWithCargoAsync();
        var failed = _fleet.RobotId;
        PlaceRobot(failed, 6.0, 2.0);
        await RobotOfflineAsync();
        if (!robotOnline)
            _fleet.Robots[failed] = _fleet.Robots[failed] with { IsOnline = false };
        var (queue, park) = RecoveryPlaces();
        _warehouse.Set(C1, ContainerStatus.IN_TRANSIT);
        _warehouse.Set(C2, ContainerStatus.IN_TRANSIT);
        _accounts.People[Tech1] = new AccountFacts(Tech1, "Tech One", "TECHNICIAN", true, [failed]);
        _accounts.People[_staff] = new AccountFacts(_staff, "Staff One", "STAFF", true, []);
        await Phased().SetRecoveryClaimAsync(jobId, await As(jobId, _staff, "STAFF"), false, CancellationToken.None);
        return (jobId, failed, queue, park);
    }

    /// <summary>Assessed by the technician and held (STOP), both containers taken off by staff; not carried away yet.</summary>
    private async Task<(Guid JobId, Guid Failed, Guid Queue, Guid Park)> AssessedAndUnloadedAsync()
    {
        var (jobId, failed, queue, park) = await FailedWithCargoAsync();
        await Phased().AssessRecoveryAsync(jobId, await As(jobId, Tech1, "TECHNICIAN"), null, [], "drive fault");
        _fleet.Robots[failed] = _fleet.Robots[failed] with { MotionHeld = true };
        await Phased().UnloadRecoveryCargoAsync(jobId, await As(jobId, _staff, "STAFF"), [Scan(C1), Scan(C2)], "STAFF", null, null);
        return (jobId, failed, queue, park);
    }

    // ------------------------------------------------------------------ WFE-06 assess

    [Fact]
    public async Task Assessing_with_a_lower_case_verdict_while_the_robot_is_offline_records_it_and_sends_no_stop()
    {
        var (jobId, failed, _, _) = await FailedWithCargoAsync(robotOnline: false);
        var before = await CaseOf(jobId);

        await Phased().AssessRecoveryAsync(jobId, await As(jobId, Tech1, "TECHNICIAN"), "manual_recovery_required", [], null);

        var assessed = await CaseOf(jobId);
        Assert.Equal(RecoveryAssessmentResults.ManualRecoveryRequired, assessed.AssessmentResult);
        Assert.Equal(RecoveryModes.Manual, assessed.RecoveryMode);
        Assert.Equal(RecoveryPhases.Assessed, assessed.Phase);
        Assert.Equal(before.Version + 1, assessed.Version);
        Assert.DoesNotContain(_fleet.Stops, stop => stop.RobotId == failed);
    }

    [Fact]
    public async Task Assessing_without_a_verdict_while_the_robot_already_holds_motion_sends_no_second_stop()
    {
        var (jobId, failed, _, _) = await FailedWithCargoAsync();
        _fleet.Robots[failed] = _fleet.Robots[failed] with { MotionHeld = true };
        var before = await CaseOf(jobId);

        await Phased().AssessRecoveryAsync(jobId, await As(jobId, Tech1, "TECHNICIAN"), null, [], null);

        var assessed = await CaseOf(jobId);
        Assert.Equal(RecoveryAssessmentResults.ManualRecoveryRequired, assessed.AssessmentResult);
        Assert.Equal(RecoveryModes.Manual, assessed.RecoveryMode);
        Assert.Equal(RecoveryPhases.Assessed, assessed.Phase);
        Assert.Equal(before.Version + 1, assessed.Version);
        Assert.DoesNotContain(_fleet.Stops, stop => stop.RobotId == failed);
    }

    [Fact]
    public async Task Assessing_with_an_old_case_version_is_refused_and_changes_nothing()
    {
        var (jobId, _, _, _) = await FailedWithCargoAsync();
        var open = await CaseOf(jobId);

        var refused = await Assert.ThrowsAsync<ConflictException>(() =>
            Phased().AssessRecoveryAsync(jobId, new RecoveryCaseAccess(open.Id, open.Version - 1, Tech1, "TECHNICIAN"), null, [], null));

        Assert.Equal("recovery_case_changed", refused.Code);
        var after = await CaseOf(jobId);
        Assert.Null(after.AssessmentResult);
        Assert.Equal(open.Version, after.Version);
    }

    [Fact]
    public async Task Assessing_again_after_the_rescue_robot_was_sent_is_refused()
    {
        var (jobId, _, queue, _) = await FailedWithCargoAsync();
        await Phased().AssessRecoveryAsync(jobId, await As(jobId, Tech1, "TECHNICIAN"), null, [], null);
        _fleet.Robots[_fleet.RobotId] = _fleet.Robots[_fleet.RobotId] with { MotionHeld = true };
        await Phased().UnloadRecoveryCargoAsync(jobId, await As(jobId, _staff, "STAFF"), [Scan(C1), Scan(C2)], "STAFF", null, null);
        await Phased().CarryRecoverySourceAsync(jobId, await As(jobId, Tech1, "TECHNICIAN"), RecoveryPlacesPark(), null);
        var second = _fleet.AddRobot(_mapVersionId);
        await Phased().AssignRecoveryRobotAsync(jobId, second, queue, access: await AccessAsync(jobId));
        Assert.Equal(JobRecoveryStatuses.TargetAssigned, (await CaseOf(jobId)).Status);

        var refused = await Assert.ThrowsAsync<ConflictException>(async () =>
            await Phased().AssessRecoveryAsync(jobId, await As(jobId, Tech1, "TECHNICIAN"), null, [], null));

        Assert.Equal("recovery_target_assigned", refused.Code);
    }

    /// <summary>The PARK-A of <see cref="RecoveryPlaces"/>, looked up again (it was registered by the case set-up).</summary>
    private Guid RecoveryPlacesPark() => _navigation.OnMap.Single(e => e.Code == "EP-PARKING-A").Id;

    // ------------------------------------------------------------------ WFE-07 unload

    [Fact]
    public async Task Unloading_to_a_recovery_station_without_saying_which_point_is_refused()
    {
        var (jobId, failed, _, _) = await FailedWithCargoAsync();
        await Phased().AssessRecoveryAsync(jobId, await As(jobId, Tech1, "TECHNICIAN"), null, [], null);
        _fleet.Robots[failed] = _fleet.Robots[failed] with { MotionHeld = true };

        var refused = await Assert.ThrowsAsync<DomainValidationException>(async () =>
            await Phased().UnloadRecoveryCargoAsync(jobId, await As(jobId, _staff, "STAFF"), [Scan(C1), Scan(C2)], "RECOVERY_STATION", null, null));

        Assert.Equal("recovery_holder_invalid", refused.Code);
        Assert.Empty(await _db.CargoTransferRecords.Where(r => r.JobId == jobId).ToListAsync());
    }

    [Fact]
    public async Task Unloading_a_container_that_is_not_in_the_case_is_refused()
    {
        var (jobId, failed, _, _) = await FailedWithCargoAsync();
        await Phased().AssessRecoveryAsync(jobId, await As(jobId, Tech1, "TECHNICIAN"), null, [], null);
        _fleet.Robots[failed] = _fleet.Robots[failed] with { MotionHeld = true };

        var refused = await Assert.ThrowsAsync<DomainValidationException>(async () =>
            await Phased().UnloadRecoveryCargoAsync(jobId, await As(jobId, _staff, "STAFF"),
                [new HandoverStopScan(Guid.NewGuid(), "CTN-NOT-IN-THE-CASE")], "STAFF", null, null));

        Assert.Equal("recovery_containers_mismatch", refused.Code);
        Assert.Empty(await _db.CargoTransferRecords.Where(r => r.JobId == jobId).ToListAsync());
    }

    // ------------------------------------------------------------------ WFE-08 carry the failed robot away

    [Fact]
    public async Task Carrying_the_failed_robot_before_a_technician_assessed_it_is_refused()
    {
        var (jobId, failed, _, park) = await FailedWithCargoAsync();
        _fleet.Robots[failed] = _fleet.Robots[failed] with { MotionHeld = true };
        // The earlier flow (no assessment needed to unload): the cargo is off the robot, the robot is held and online.
        await Engine().UnloadRecoveryCargoAsync(jobId, await AccessAsync(jobId), [Scan(C1), Scan(C2)], "STAFF", null, null);

        var refused = await Assert.ThrowsAsync<ConflictException>(async () =>
            await Phased().CarryRecoverySourceAsync(jobId, await As(jobId, Tech1, "TECHNICIAN"), park, null));

        Assert.Equal("recovery_assessment_required", refused.Code);
        Assert.Empty(_fleet.Localizes);
    }

    [Fact]
    public async Task Carrying_the_failed_robot_to_a_parking_place_another_robot_is_heading_for_is_refused()
    {
        var (jobId, _, _, _) = await AssessedAndUnloadedAsync();
        var parkB = Guid.NewGuid();
        _navigation.Poses[parkB] = new EndpointPoseSnapshot(parkB, _mapVersionId, "EP-PARKING-B", 4.0, 5.0, 0.0, true);
        _navigation.OnMap.Add(new EndpointPoseWithType(parkB, "EP-PARKING-B", "Parking B", WaroTrans.Navigation.Enums.EndpointType.PARK, true, 4.0, 5.0, 0.1));
        var other = _fleet.AddRobot(_mapVersionId);
        _fleet.Positioning[other] = parkB;                       // another robot is already driving to PARK-B
        var withSelector = new JobExecutionEngine(_db, _fleet, _navigation, _requests, new StepInputResolver(), _events,
            NullLogger<JobExecutionEngine>.Instance, warehouse: _warehouse,
            recoveryOptions: Options.Create(new RecoveryOptions { RequireSourceSecured = true }), accounts: _accounts,
            freeEndpoints: new FreeEndpointSelector(_db, _fleet, Options.Create(new FleetIdleOptions())));

        var refused = await Assert.ThrowsAsync<ConflictException>(async () =>
            await withSelector.CarryRecoverySourceAsync(jobId, await As(jobId, Tech1, "TECHNICIAN"), parkB, null));

        Assert.Equal("recovery_point_unsuitable", refused.Code);
        Assert.Empty(_fleet.Localizes);
        Assert.Null((await CaseOf(jobId)).SourceSecuredAt);
    }

    // ------------------------------------------------------------------ WFE-09 send the rescue robot

    [Fact]
    public async Task Naming_a_rescue_robot_again_while_one_is_already_on_its_way_is_refused()
    {
        var (jobId, _, queue, _) = await SecuredRecoveryAsync();
        var second = _fleet.AddRobot(_mapVersionId);
        await Phased().AssignRecoveryRobotAsync(jobId, second, queue, access: await AccessAsync(jobId));
        Assert.Equal(JobRecoveryStatuses.TargetAssigned, (await CaseOf(jobId)).Status);

        var refused = await Assert.ThrowsAsync<ConflictException>(async () =>
            await Phased().AssignRecoveryRobotAsync(jobId, second, queue, access: await AccessAsync(jobId)));

        Assert.Equal("recovery_target_assigned", refused.Code);
        Assert.Equal(second, (await CaseOf(jobId)).ToRobotId);
    }

    // ------------------------------------------------------------------ WFE-10 confirm the transfer

    /// <summary>The rescue robot stands at the queue point; both containers are in staff's hands.</summary>
    private async Task<(Guid JobId, Guid Second)> RescueRobotArrivedAsync()
    {
        var (jobId, _, queue, _) = await SecuredRecoveryAsync();
        var second = _fleet.AddRobot(_mapVersionId);
        await Phased().AssignRecoveryRobotAsync(jobId, second, queue, access: await AccessAsync(jobId));
        await RobotResultAsync(_fleet.Commands[^1].JobStepId);
        PlaceRobot(second, 1.0, 5.0);
        return (jobId, second);
    }

    [Fact]
    public async Task Confirming_the_transfer_with_only_one_of_the_containers_scanned_is_refused()
    {
        var (jobId, second) = await RescueRobotArrivedAsync();

        await Assert.ThrowsAsync<DomainValidationException>(async () =>
            await Phased().ConfirmRecoveryTransferAsync(jobId, [], _staff, null, access: await AccessAsync(jobId),
                expectedRobotId: second, scans: [Scan(C1)]));

        Assert.Equal(JobRecoveryStatuses.TargetAssigned, (await CaseOf(jobId)).Status);
        Assert.Equal(JobStatus.RECOVERY_REQUIRED, (await _db.Jobs.AsNoTracking().SingleAsync(j => j.Id == jobId)).Status);
    }

    [Fact]
    public async Task Confirming_the_transfer_for_another_robot_than_the_one_sent_is_refused()
    {
        var (jobId, _) = await RescueRobotArrivedAsync();

        var refused = await Assert.ThrowsAsync<ConflictException>(async () =>
            await Phased().ConfirmRecoveryTransferAsync(jobId, [], _staff, null, access: await AccessAsync(jobId),
                expectedRobotId: Guid.NewGuid(), scans: [Scan(C1), Scan(C2)]));

        Assert.Equal("recovery_target_changed", refused.Code);
        Assert.Equal(JobRecoveryStatuses.TargetAssigned, (await CaseOf(jobId)).Status);
    }
}
