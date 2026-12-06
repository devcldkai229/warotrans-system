using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.Logging.Abstractions;
using Microsoft.Extensions.Options;
using WaroTrans.Navigation.Contracts;
using WaroTrans.WorkflowExecution.Runtime;
using WaroTrans.BuildingBlocks.Abstractions;
using WaroTrans.BuildingBlocks.Exceptions;
using WaroTrans.BuildingBlocks.Mqtt.Messages;
using WaroTrans.Fleet.Contracts;
using WaroTrans.Fleet.Enums;
using WaroTrans.Warehouse.Contracts;
using WaroTrans.Warehouse.Enums;
using WaroTrans.WorkflowExecution.Contracts;
using WaroTrans.WorkflowExecution.Entities;
using WaroTrans.WorkflowExecution.Enums;
using WaroTrans.WorkflowExecution.Execution;

namespace WaroTrans.UnitTests.WorkflowExecution.Execution;

/// <summary>
/// Payload recovery, who does what (2026-12-03): staff the cargo, the technician the failed robot, the system the rescue
/// robot, the Administrator people, priority, override and decisions.
/// </summary>
public sealed partial class JobExecutionEngineTests
{
    private readonly FakeAccounts _accounts = new();
    private static readonly Guid Tech1 = Guid.NewGuid(), Tech2 = Guid.NewGuid(), Staff2 = Guid.NewGuid(), Boss = Guid.NewGuid();

    private sealed class FakeAccounts : IAccountNameLookup
    {
        public readonly Dictionary<Guid, AccountFacts> People = [];

        public Task<IReadOnlyDictionary<Guid, string>> GetNamesAsync(IReadOnlyCollection<Guid> accountIds, CancellationToken cancellationToken = default) =>
            Task.FromResult<IReadOnlyDictionary<Guid, string>>(accountIds.Where(People.ContainsKey).ToDictionary(id => id, id => People[id].Name));

        public Task<AccountFacts?> GetFactsAsync(Guid accountId, CancellationToken cancellationToken = default) =>
            Task.FromResult(People.GetValueOrDefault(accountId));
    }

    private async Task<RecoveryCaseAccess> As(Guid jobId, Guid actor, string role)
    {
        var open = await _db.JobRecoveryCases.AsNoTracking().SingleAsync(c => c.JobId == jobId && c.ResolvedAt == null);
        return new RecoveryCaseAccess(open.Id, open.Version, actor, role);
    }

    private Task<JobRecoveryCase> CaseOf(Guid jobId) =>
        _db.JobRecoveryCases.AsNoTracking().OrderByDescending(c => c.CreatedAt).FirstAsync(c => c.JobId == jobId);

    private HandoverStopScan Scan(Guid container) => new(container, _warehouse.Containers[container].Barcode);

    /// <summary>
    /// Steps 1–4 done by their owners: the technician assessed and carried the failed robot to the parking place, staff
    /// claimed the case and hold both containers.
    /// </summary>
    private async Task<(Guid JobId, Guid Failed, Guid Queue, Guid Park)> SecuredRecoveryAsync()
    {
        var jobId = await JobOnTheWayWithCargoAsync();
        var failed = _fleet.RobotId;
        PlaceRobot(failed, 6.0, 2.0);
        await RobotOfflineAsync();
        var (queue, park) = RecoveryPlaces();
        _warehouse.Set(C1, ContainerStatus.IN_TRANSIT);
        _warehouse.Set(C2, ContainerStatus.IN_TRANSIT);
        _accounts.People[Tech1] = new AccountFacts(Tech1, "Tech One", "TECHNICIAN", true, [failed]);
        _accounts.People[_staff] = new AccountFacts(_staff, "Staff One", "STAFF", true, []);

        await Phased().SetRecoveryClaimAsync(jobId, await As(jobId, _staff, "STAFF"), false, CancellationToken.None);
        await Phased().AssessRecoveryAsync(jobId, await As(jobId, Tech1, "TECHNICIAN"), null, [], "drive fault");
        _fleet.Robots[failed] = _fleet.Robots[failed] with { MotionHeld = true };
        await Phased().UnloadRecoveryCargoAsync(jobId, await As(jobId, _staff, "STAFF"), [Scan(C1), Scan(C2)], "STAFF", null, null);
        await Phased().CarryRecoverySourceAsync(jobId, await As(jobId, Tech1, "TECHNICIAN"), park, null);
        return (jobId, failed, queue, park);
    }

    [Fact]
    public async Task Carrying_the_failed_robot_away_makes_the_system_ask_for_the_rescue_robot()
    {
        var (jobId, _, _, _) = await SecuredRecoveryAsync();

        var recovery = await CaseOf(jobId);
        Assert.Equal(RescueModes.System, recovery.RescueMode);
        Assert.Null(recovery.RescueRequestedBy); // the system asked, not a person
        Assert.Equal(Tech1, recovery.TechnicianId);
        var kinds = await _db.RecoveryCaseEvents.Where(e => e.CaseId == recovery.Id).Select(e => e.Kind).ToListAsync();
        Assert.Contains(RecoveryEventKinds.SourceSecured, kinds);
        Assert.Contains(RecoveryEventKinds.RescueRequested, kinds);
        Assert.Contains(_events.Of<RecoveryCaseChanged>(), e => e.Kind == RecoveryEventKinds.RescueRequested);
    }

    [Fact]
    public async Task Staff_cannot_name_the_rescue_robot_but_an_administrator_can()
    {
        var (jobId, _, _, _) = await SecuredRecoveryAsync();
        var second = _fleet.AddRobot(_mapVersionId);

        var refused = await Assert.ThrowsAsync<AppException>(async () =>
            await Phased().AssignRecoveryRobotAsync(jobId, second, null, access: await As(jobId, _staff, "STAFF")));
        Assert.Equal("recovery_robot_by_system", refused.Code);

        await Phased().OverrideRescueRobotAsync(jobId, await As(jobId, Boss, "ADMIN"), second);

        var recovery = await CaseOf(jobId);
        Assert.Equal(JobRecoveryStatuses.TargetAssigned, recovery.Status);
        Assert.Equal(second, recovery.ToRobotId);
        Assert.Contains(await _db.RecoveryCaseEvents.Where(e => e.CaseId == recovery.Id).ToListAsync(),
            e => e.Kind == RecoveryEventKinds.RobotOverridden && e.ActorRole == "ADMIN");
    }

    [Fact]
    public async Task An_administrator_cannot_force_a_robot_that_does_not_qualify()
    {
        var (jobId, _, _, _) = await SecuredRecoveryAsync();
        var second = _fleet.AddRobot(_mapVersionId);
        _fleet.Robots[second] = _fleet.Robots[second] with { IsOnline = false };

        await Assert.ThrowsAnyAsync<AppException>(async () =>
            await Phased().OverrideRescueRobotAsync(jobId, await As(jobId, Boss, "ADMIN"), second));
        Assert.Equal(JobRecoveryStatuses.Open, (await CaseOf(jobId)).Status);
    }

    [Fact]
    public async Task A_technician_cannot_work_a_failed_robot_another_technician_is_in_charge_of()
    {
        var jobId = await JobOnTheWayWithCargoAsync();
        await RobotOfflineAsync();
        await Phased().AssessRecoveryAsync(jobId, await As(jobId, Tech1, "TECHNICIAN"), null, [], "drive fault");

        var other = await Assert.ThrowsAsync<ConflictException>(async () =>
            await Phased().VerifyRecoveryLocationAsync(jobId, await As(jobId, Tech2, "TECHNICIAN"), null, 1.0, 1.0));
        Assert.Equal("recovery_technician_other", other.Code);
    }

    [Fact]
    public async Task Giving_the_case_to_another_staff_member_moves_no_cargo_until_they_scan_it()
    {
        var (jobId, _, _, _) = await SecuredRecoveryAsync();
        _accounts.People[Staff2] = new AccountFacts(Staff2, "Staff Two", "STAFF", true, []);

        // The current operator holds the cargo: cannot walk away from it.
        var holds = await Assert.ThrowsAsync<ConflictException>(async () =>
            await Phased().SetRecoveryClaimAsync(jobId, await As(jobId, _staff, "STAFF"), true, CancellationToken.None));
        Assert.Equal("recovery_operator_holds_cargo", holds.Code);

        await Phased().AssignRecoveryOperatorAsync(jobId, await As(jobId, Boss, "ADMIN"), Staff2);
        var pending = await CaseOf(jobId);
        Assert.Equal(_staff, pending.ClaimedBy);
        Assert.Equal(Staff2, pending.PendingOperatorId);
        var before = await Phased().RecoveryCustodyAsync(pending, CancellationToken.None);
        Assert.All(before.Values, held => Assert.Equal((CustodyTypes.Staff, (Guid?)_staff), held));

        await Phased().ConfirmOperatorHandoverAsync(jobId, await As(jobId, Staff2, "STAFF"), [Scan(C1), Scan(C2)]);

        var after = await CaseOf(jobId);
        Assert.Equal(Staff2, after.ClaimedBy);
        Assert.Null(after.PendingOperatorId);
        var custody = await Phased().RecoveryCustodyAsync(after, CancellationToken.None);
        Assert.All(custody.Values, held => Assert.Equal((CustodyTypes.Staff, (Guid?)Staff2), held));
    }

    [Fact]
    public async Task A_missing_container_waits_for_the_administrator_and_then_leaves_the_job_with_an_issue()
    {
        var (jobId, _, _, _) = await SecuredRecoveryAsync();

        await Phased().ReportRecoveryDiscrepancyAsync(jobId, await As(jobId, _staff, "STAFF"),
            [new RecoveryDiscrepancyItem(C2, "MISSING", "not on the trolley")]);
        var reported = await CaseOf(jobId);
        Assert.Equal(RecoveryExceptions.Discrepancy, reported.ExceptionKind);
        Assert.Equal(2, reported.ContainerIds.Count); // only reported: the container stays on the request

        await Phased().DecideRecoveryAsync(jobId, await As(jobId, Boss, "ADMIN"), RecoveryDecisions.ContinueWithout, "search the aisle");

        var decided = await CaseOf(jobId);
        Assert.Null(decided.ExceptionKind);
        Assert.Equal([C1], decided.ContainerIds);
        var c2 = await _db.JobContainers.AsNoTracking().SingleAsync(c => c.JobId == jobId && c.ContainerId == C2);
        Assert.Equal(JobContainerStatus.FAILED, c2.Status);
        Assert.Equal(ContainerProblemCodes.MissingContainer, c2.FailureCode);
        Assert.Contains(await _db.CargoTransferRecords.Where(r => r.ContainerId == C2).ToListAsync(), r => r.ToCustodyType == CustodyTypes.Missing);
    }

    [Fact]
    public async Task Delivering_by_hand_needs_the_administrator_and_posts_the_cargo_as_delivered()
    {
        var (jobId, _, _, _) = await SecuredRecoveryAsync();
        var staff = await As(jobId, _staff, "STAFF");

        var undecided = await Assert.ThrowsAsync<ConflictException>(() =>
            Phased().ConfirmManualDeliveryAsync(jobId, staff, [Scan(C1)], null, default, "EP-9"));
        Assert.Equal("recovery_decision_required", undecided.Code);

        await Phased().DecideRecoveryAsync(jobId, await As(jobId, Boss, "ADMIN"), RecoveryDecisions.ManualDelivery, "no robot today");
        // Delivered only where it goes: C1 goes to EP-9, C2 to EP-9.5 (one confirmation per place).
        var wrong = await Assert.ThrowsAsync<DomainValidationException>(async () =>
            await Phased().ConfirmManualDeliveryAsync(jobId, await As(jobId, _staff, "STAFF"), [Scan(C1)], null, default, "EP-9.5"));
        Assert.Equal("recovery_location_mismatch", wrong.Code);
        await Phased().ConfirmManualDeliveryAsync(jobId, await As(jobId, _staff, "STAFF"), [Scan(C1)], "trolley to D", default, "EP-9");
        await Phased().ConfirmManualDeliveryAsync(jobId, await As(jobId, _staff, "STAFF"), [Scan(C2)], "trolley to E", default, "EP-9.5");

        var job = await _db.Jobs.AsNoTracking().Include(j => j.JobContainers).SingleAsync(j => j.Id == jobId);
        Assert.Equal(JobStatus.COMPLETED, job.Status);
        Assert.All(job.JobContainers, c => Assert.Equal(JobContainerStatus.DELIVERED, c.Status));
        var closed = await CaseOf(jobId);
        Assert.Equal(JobRecoveryStatuses.DeliveredByHand, closed.Status);
        Assert.NotNull(closed.ResolvedAt);
    }

    [Fact]
    public async Task A_robot_that_carries_one_container_takes_one_trip_and_the_rest_waits_in_a_continuation_job()
    {
        var (jobId, _, queue, _) = await SecuredRecoveryAsync();
        var second = _fleet.AddRobot(_mapVersionId);
        _fleet.Robots[second] = _fleet.Robots[second] with { MaxContainers = 1 };

        await Phased().DecideRecoveryAsync(jobId, await As(jobId, Boss, "ADMIN"), RecoveryDecisions.ApproveSplit, null);
        var planned = await CaseOf(jobId);
        Assert.Single(planned.TripContainerIds!);
        var trip = planned.TripContainerIds![0];
        var rest = trip == C1 ? C2 : C1;

        await Phased().OverrideRescueRobotAsync(jobId, await As(jobId, Boss, "ADMIN"), second);
        await RobotResultAsync(_fleet.Commands[^1].JobStepId);
        PlaceRobot(second, 1.0, 5.0);
        await Phased().ConfirmRecoveryTransferAsync(jobId, [], _staff, null, access: await As(jobId, _staff, "STAFF"),
            expectedRobotId: second, scans: [Scan(trip)]);

        // The loaded Job keeps only its trip; the rest is a new Job of the same request, waiting for a robot.
        Assert.Equal([trip], await _db.JobContainers.Where(c => c.JobId == jobId).Select(c => c.ContainerId).ToListAsync());
        var continuation = await _db.JobContainers.AsNoTracking().SingleAsync(c => c.ContainerId == rest);
        Assert.NotEqual(jobId, continuation.JobId);
        var next = await _db.Jobs.AsNoTracking().SingleAsync(j => j.Id == continuation.JobId);
        Assert.Equal(JobStatus.RECOVERY_REQUIRED, next.Status);
        var nextCase = await CaseOf(next.Id);
        Assert.Equal(2, nextCase.TripNo);
        Assert.Equal(RescueModes.System, nextCase.RescueMode);
        Assert.Equal([rest], nextCase.ContainerIds);
        var held = await Phased().RecoveryCustodyAsync(nextCase, CancellationToken.None);
        Assert.Equal((CustodyTypes.Staff, (Guid?)_staff), held[rest]);
    }

    [Fact]
    public async Task Waiting_without_a_qualifying_robot_goes_to_the_administrators_busy_robots_do_not()
    {
        var (jobId, _, _, _) = await SecuredRecoveryAsync();

        await Phased().NoteRecoveryWaitingAsync(jobId, $"{RecoveryWaiting.Busy}: RBT-001 busy");
        await AgeWaitingAsync(jobId);
        Assert.Equal(0, await Phased().EscalateWaitingRecoveriesAsync());

        _db.ChangeTracker.Clear();
        var tracked = await _db.JobRecoveryCases.SingleAsync(c => c.JobId == jobId && c.ResolvedAt == null);
        tracked.WaitingReason = null;
        await _db.SaveChangesAsync();
        await Phased().NoteRecoveryWaitingAsync(jobId, $"{RecoveryWaiting.NoRobot}: RBT-001 battery_low");
        await AgeWaitingAsync(jobId);
        Assert.Equal(1, await Phased().EscalateWaitingRecoveriesAsync());
        var escalated = await CaseOf(jobId);
        Assert.Equal(RecoveryExceptions.NoRobot, escalated.ExceptionKind);
        Assert.NotNull(escalated.EscalatedAt);
    }

    [Theory]
    [InlineData("NORMAL", false)] // the free robot first does the work queued before the rescue
    [InlineData("HIGH", true)]    // the rescue goes before every queued Job
    public async Task The_rescue_waits_its_turn_unless_an_administrator_makes_it_high(string priority, bool rescueFirst)
    {
        var (jobId, _, _, _) = await SecuredRecoveryAsync();
        var queued = await ProvisionAnotherAsync();
        await QueueSinceAsync(queued, minutesAgo: 5); // queued before the system asked for a rescue robot
        var second = _fleet.AddRobot(_mapVersionId);
        if (priority == "HIGH")
            await Phased().SetRecoveryPriorityAsync(jobId, await As(jobId, Boss, "ADMIN"), priority, "cargo is urgent");

        await Queue().TickAsync();

        var recovery = await CaseOf(jobId);
        var job = await _db.Jobs.AsNoTracking().SingleAsync(j => j.Id == queued);
        if (rescueFirst)
        {
            Assert.Equal(second, recovery.ToRobotId);
            Assert.Equal(JobStatus.QUEUED, job.Status);
        }
        else
        {
            Assert.Equal(JobRecoveryStatuses.Open, recovery.Status);
            Assert.NotEqual(JobStatus.QUEUED, job.Status);
            Assert.StartsWith(RecoveryWaiting.Queued, recovery.WaitingReason);
        }
    }

    /// <summary>A robot that fails before it picked anything up has no cargo to rescue: no case; the Job goes to another robot.</summary>
    [Fact]
    public async Task A_robot_failing_before_pickup_gets_no_recovery_case()
    {
        var jobId = await ProvisionAsync();
        await Engine().StartAsync(jobId, _fleet.RobotId);
        var job = await _db.Jobs.SingleAsync(j => j.Id == jobId);
        job.Status = JobStatus.PAUSED;
        job.FailureCode = "NAVIGATION_CANCELED"; // the robot's fault, nothing on board
        await _db.SaveChangesAsync();
        foreach (var step in await _db.JobSteps.Where(s => s.JobTask.JobId == jobId).ToListAsync())
            step.StartedAt = DateTimeOffset.UtcNow.AddHours(-1);
        await _db.SaveChangesAsync();
        _db.ChangeTracker.Clear();

        Assert.Equal(0, await Engine(new RecoveryOptions { AutoOpenOnRobotFaultPauseSeconds = 1 }).OpenRecoveriesForFaultedJobsAsync());
        var refused = await Assert.ThrowsAsync<ConflictException>(() => Phased().RequestRecoveryAsync(jobId, "help"));
        Assert.Equal("recovery_no_cargo", refused.Code);
        Assert.False(await _db.JobRecoveryCases.AnyAsync(c => c.JobId == jobId));
    }

    [Fact]
    public async Task A_robot_failing_with_cargo_gets_its_case_by_itself()
    {
        var jobId = await JobOnTheWayWithCargoAsync();
        await Engine().PauseAsync(jobId, "test", _staff);
        var job = await _db.Jobs.SingleAsync(j => j.Id == jobId);
        job.FailureCode = "NAVIGATION_CANCELED"; // the robot's fault, cargo on board
        foreach (var step in await _db.JobSteps.Where(s => s.JobTask.JobId == jobId).ToListAsync())
        {
            step.StartedAt = DateTimeOffset.UtcNow.AddHours(-1);
            step.CompletedAt = step.CompletedAt is null ? null : DateTimeOffset.UtcNow.AddHours(-1);
        }
        await _db.SaveChangesAsync();
        _db.ChangeTracker.Clear();

        Assert.Equal(1, await Engine(new RecoveryOptions { AutoOpenOnRobotFaultPauseSeconds = 1 }).OpenRecoveriesForFaultedJobsAsync());
        Assert.Equal(JobStatus.RECOVERY_REQUIRED, (await _db.Jobs.AsNoTracking().SingleAsync(j => j.Id == jobId)).Status);
    }

    /// <summary>
    /// Lab 2026-12-05: a robot off the network for one minute got a recovery case, because the Fleet writes
    /// ROBOT_OFFLINE / ROBOT_RESTARTED and only "robot_offline" waited for the robot to come back.
    /// </summary>
    [Theory]
    [InlineData("ROBOT_OFFLINE")]
    [InlineData("ROBOT_RESTARTED")]
    public async Task A_robot_off_the_network_with_cargo_gets_time_to_come_back_before_a_case(string code)
    {
        var jobId = await JobOnTheWayWithCargoAsync();
        await Engine().PauseAsync(jobId, "test", _staff);
        var job = await _db.Jobs.SingleAsync(j => j.Id == jobId);
        job.FailureCode = code;
        await SetStepTimesAsync(jobId, DateTimeOffset.UtcNow.AddMinutes(-2));

        Assert.Equal(0, await Engine(new RecoveryOptions { AutoOpenOnRobotFaultPauseSeconds = 60 }).OpenRecoveriesForFaultedJobsAsync());

        await SetStepTimesAsync(jobId, DateTimeOffset.UtcNow.AddMinutes(-11));
        Assert.Equal(1, await Engine(new RecoveryOptions { AutoOpenOnRobotFaultPauseSeconds = 60 }).OpenRecoveriesForFaultedJobsAsync());
    }

    private async Task SetStepTimesAsync(Guid jobId, DateTimeOffset at)
    {
        foreach (var step in await _db.JobSteps.Where(s => s.JobTask.JobId == jobId).ToListAsync())
        {
            step.StartedAt = at;
            step.CompletedAt = step.CompletedAt is null ? null : at;
        }

        await _db.SaveChangesAsync();
        _db.ChangeTracker.Clear();
    }

    [Fact]
    public async Task Waiting_its_turn_never_counts_toward_no_robot()
    {
        var (jobId, _, _, _) = await SecuredRecoveryAsync();
        await Phased().NoteRecoveryWaitingAsync(jobId, $"{RecoveryWaiting.Queued}: RBT-001 → J-1");
        await AgeWaitingAsync(jobId);

        // The robot turns out not to qualify: a new clock starts, no escalation at once.
        await Phased().NoteRecoveryWaitingAsync(jobId, $"{RecoveryWaiting.NoRobot}: RBT-001 battery_low");
        Assert.Equal(0, await Phased().EscalateWaitingRecoveriesAsync());
        Assert.True((await CaseOf(jobId)).WaitingSince > DateTimeOffset.UtcNow.AddMinutes(-1));
    }

    [Fact]
    public async Task A_cancelled_request_cannot_be_waited_for_or_split()
    {
        var (jobId, _, _, _) = await SecuredRecoveryAsync();
        _db.ChangeTracker.Clear();
        var recovery = await _db.JobRecoveryCases.SingleAsync(c => c.JobId == jobId && c.ResolvedAt == null);
        recovery.ExceptionKind = RecoveryExceptions.RequestCancelled;
        await _db.SaveChangesAsync();
        _db.ChangeTracker.Clear();
        _requests.Status = "CANCELLED"; // the only request on the Job

        var refused = await Assert.ThrowsAsync<ConflictException>(async () =>
            await Phased().DecideRecoveryAsync(jobId, await As(jobId, Boss, "ADMIN"), RecoveryDecisions.WaitForRobot, null));
        Assert.Equal("recovery_decision_not_fitting", refused.Code);
        await Phased().DecideRecoveryAsync(jobId, await As(jobId, Boss, "ADMIN"), RecoveryDecisions.ReturnToStorage, "back to the shelf");
    }

    /// <summary>Lỗ hổng 2: the failed robot goes into maintenance once its case is over (no Job takes a broken robot).</summary>
    [Fact]
    public async Task The_failed_robot_goes_into_maintenance_once_its_cargo_is_on_the_rescue_robot()
    {
        var (jobId, failed, _, _) = await SecuredRecoveryAsync();
        var second = _fleet.AddRobot(_mapVersionId);
        await Phased().OverrideRescueRobotAsync(jobId, await As(jobId, Boss, "ADMIN"), second);
        await RobotResultAsync(_fleet.Commands[^1].JobStepId);
        PlaceRobot(second, 1.0, 5.0);
        Assert.DoesNotContain(failed, _fleet.Maintenance);

        await Phased().ConfirmRecoveryTransferAsync(jobId, [], _staff, null, access: await As(jobId, _staff, "STAFF"),
            expectedRobotId: second, scans: [Scan(C1), Scan(C2)]);

        Assert.Contains(failed, _fleet.Maintenance);
        Assert.DoesNotContain(second, _fleet.Maintenance);
    }

    /// <summary>Lỗ hổng 4: the robot works again with its cargo on it; the administrator lets it carry on.</summary>
    [Fact]
    public async Task A_robot_that_works_again_carries_its_own_cargo_on_once_the_administrator_agrees()
    {
        var jobId = await JobOnTheWayWithCargoAsync();
        var failed = _fleet.RobotId;
        await RobotOfflineAsync();
        _accounts.People[Tech1] = new AccountFacts(Tech1, "Tech One", "TECHNICIAN", true, [failed]);
        await Phased().AssessRecoveryAsync(jobId, await As(jobId, Tech1, "TECHNICIAN"), null, [], "rebooted");
        _fleet.Robots[failed] = _fleet.Robots[failed] with { IsOnline = true, LocalizationStatus = LocalizationStatus.LOCALIZED, MotionHeld = true };

        // Only the administrator decides; without the technician's report the decision does not fit.
        var early = await Assert.ThrowsAsync<ConflictException>(async () =>
            await Phased().DecideRecoveryAsync(jobId, await As(jobId, Boss, "ADMIN"), RecoveryDecisions.ResumeSameRobot, null));
        Assert.Equal("recovery_decision_not_fitting", early.Code);

        await Phased().ReportRobotRecoveredAsync(jobId, await As(jobId, Tech1, "TECHNICIAN"), "restarted, localized");
        Assert.Equal(RecoveryExceptions.RobotRecovered, (await CaseOf(jobId)).ExceptionKind);
        await Phased().DecideRecoveryAsync(jobId, await As(jobId, Boss, "ADMIN"), RecoveryDecisions.ResumeSameRobot, "ok");

        var closed = await CaseOf(jobId);
        Assert.Equal(JobRecoveryStatuses.ResumedSameRobot, closed.Status);
        var job = await _db.Jobs.AsNoTracking().SingleAsync(j => j.Id == jobId);
        Assert.Equal(JobStatus.PAUSED, job.Status);
        Assert.Equal(JobExecutionEngine.RobotRecoveredCode, job.FailureCode);
        Assert.False(JobActionPolicy.StoppedByRobotFault(job)); // staff may resume it
        Assert.Contains(failed, _fleet.Resumes);
        Assert.DoesNotContain(failed, _fleet.Maintenance);
    }

    [Fact]
    public async Task A_robot_whose_cargo_was_taken_off_cannot_carry_on_itself()
    {
        var (jobId, _, _, _) = await SecuredRecoveryAsync();
        var refused = await Assert.ThrowsAsync<ConflictException>(async () =>
            await Phased().ReportRobotRecoveredAsync(jobId, await As(jobId, Tech1, "TECHNICIAN"), null));
        Assert.Equal("recovery_cargo_off_robot", refused.Code);
    }

    /// <summary>Lỗ hổng 5: after "wait for a robot" the administrators are not asked again and again.</summary>
    [Fact]
    public async Task After_deciding_to_wait_the_administrators_are_not_asked_again()
    {
        var (jobId, _, _, _) = await SecuredRecoveryAsync();
        await Phased().NoteRecoveryWaitingAsync(jobId, $"{RecoveryWaiting.NoRobot}: RBT-001 battery_low");
        await AgeWaitingAsync(jobId);
        Assert.Equal(1, await Phased().EscalateWaitingRecoveriesAsync());
        await Phased().DecideRecoveryAsync(jobId, await As(jobId, Boss, "ADMIN"), RecoveryDecisions.WaitForRobot, "charging");

        await AgeWaitingAsync(jobId);
        Assert.Equal(0, await Phased().EscalateWaitingRecoveriesAsync());
    }

    /// <summary>Lỗ hổng 1: failed after picking up part of it, and the rescue robot carries less: what was never picked up
    /// goes to an ordinary queued trip of the same request; the rescue takes only what fits.</summary>
    [Fact]
    public async Task Containers_never_picked_up_go_to_a_queued_trip_when_the_rescue_robot_has_no_room_for_them()
    {
        var jobId = await JobOnTheWayWithCargoAsync();
        var failed = _fleet.RobotId;
        // C2 was never picked up.
        var c2 = await _db.JobContainers.SingleAsync(c => c.JobId == jobId && c.ContainerId == C2);
        c2.Status = JobContainerStatus.ASSIGNED;
        await _db.SaveChangesAsync();
        _db.ChangeTracker.Clear();
        await RobotOfflineAsync();
        var (queue, park) = RecoveryPlaces();
        _warehouse.Set(C1, ContainerStatus.IN_TRANSIT);
        _accounts.People[Tech1] = new AccountFacts(Tech1, "Tech One", "TECHNICIAN", true, [failed]);
        Assert.Equal([C1], (await CaseOf(jobId)).ContainerIds);

        await Phased().SetRecoveryClaimAsync(jobId, await As(jobId, _staff, "STAFF"), false, CancellationToken.None);
        await Phased().AssessRecoveryAsync(jobId, await As(jobId, Tech1, "TECHNICIAN"), null, [], "drive fault");
        _fleet.Robots[failed] = _fleet.Robots[failed] with { MotionHeld = true };
        await Phased().UnloadRecoveryCargoAsync(jobId, await As(jobId, _staff, "STAFF"), [Scan(C1)], "STAFF", null, null);
        await Phased().CarryRecoverySourceAsync(jobId, await As(jobId, Tech1, "TECHNICIAN"), park, null);
        var second = _fleet.AddRobot(_mapVersionId);
        _fleet.Robots[second] = _fleet.Robots[second] with { MaxContainers = 1 };

        await Phased().DecideRecoveryAsync(jobId, await As(jobId, Boss, "ADMIN"), RecoveryDecisions.ApproveSplit, null);
        Assert.Equal([C1], (await CaseOf(jobId)).TripContainerIds);
        await Phased().OverrideRescueRobotAsync(jobId, await As(jobId, Boss, "ADMIN"), second);
        await RobotResultAsync(_fleet.Commands[^1].JobStepId);
        PlaceRobot(second, 1.0, 5.0);
        await Phased().ConfirmRecoveryTransferAsync(jobId, [], _staff, null, access: await As(jobId, _staff, "STAFF"),
            expectedRobotId: second, scans: [Scan(C1)]);

        Assert.Equal([C1], await _db.JobContainers.Where(c => c.JobId == jobId).Select(c => c.ContainerId).ToListAsync());
        var moved = await _db.JobContainers.AsNoTracking().SingleAsync(c => c.ContainerId == C2);
        Assert.NotEqual(jobId, moved.JobId);
        Assert.Equal(JobContainerStatus.PENDING, moved.Status);
        var next = await _db.Jobs.AsNoTracking().SingleAsync(j => j.Id == moved.JobId);
        Assert.Equal(JobStatus.QUEUED, next.Status);
        Assert.False(await _db.JobRecoveryCases.AnyAsync(c => c.JobId == next.Id)); // nothing of it is in anyone's hands
    }

    /// <summary>
    /// Đỏ 3: a request of the Job was cancelled, another is still running: the cancelled cargo leaves the Job, the rest goes
    /// on with a robot (the whole load is not blocked).
    /// </summary>
    [Fact]
    public async Task Cargo_of_a_running_request_still_goes_on_when_another_request_on_the_job_was_cancelled()
    {
        var (jobId, _, _, _) = await SecuredRecoveryAsync();
        _db.ChangeTracker.Clear();
        var job = await _db.Jobs.Include(j => j.JobContainers).SingleAsync(j => j.Id == jobId);
        var cancelledRequest = Guid.NewGuid();
        job.JobContainers.Single(c => c.ContainerId == C2).TransportRequestId = cancelledRequest;
        job.FailureCode = JobExecutionEngine.CargoOnboardCancelCode;
        var recovery = await _db.JobRecoveryCases.SingleAsync(c => c.JobId == jobId && c.ResolvedAt == null);
        recovery.ExceptionKind = RecoveryExceptions.RequestCancelled;
        await _db.SaveChangesAsync();
        _db.ChangeTracker.Clear();
        _requests.Status = "IN_PROGRESS"; // C1's request runs on

        // Waiting for a robot fits: some of the cargo belongs to a running request.
        await Phased().DecideRecoveryAsync(jobId, await As(jobId, Boss, "ADMIN"), RecoveryDecisions.WaitForRobot, "C1 still goes");
        // The transfer is no longer refused for the whole load (internal check, read through reflection).
        var denial = typeof(JobExecutionEngine).GetMethod("RecoveryRequestDenialAsync",
            System.Reflection.BindingFlags.Instance | System.Reflection.BindingFlags.NonPublic, [typeof(Guid), typeof(CancellationToken)])!;
        Assert.Null(await (Task<string?>)denial.Invoke(Phased(), [jobId, CancellationToken.None])!);
    }

    /// <summary>
    /// Back to storage by the scanned shelf label: any shelf of the warehouse (another free one, or any shelf for cargo
    /// that came from a gate and has no shelf of its own). An unknown label is refused.
    /// </summary>
    [Fact]
    public async Task Cargo_goes_back_on_the_shelf_whose_label_was_scanned()
    {
        var (jobId, _, _, _) = await SecuredRecoveryAsync();
        var warehouseId = Guid.NewGuid();
        _navigation.Map = new MapVersionSnapshot(_mapVersionId, warehouseId, 1, WaroTrans.Navigation.Enums.MapStatus.PUBLISHED, "MAP");
        var shelf = Guid.NewGuid();
        _warehouse.Shelves[shelf] = new StorageLocationSnapshot(shelf, warehouseId, A, "SH-B-2", "Shelf B-2", true);
        await Phased().DecideRecoveryAsync(jobId, await As(jobId, Boss, "ADMIN"), RecoveryDecisions.ReturnToStorage, "back");

        var unknown = await Assert.ThrowsAsync<DomainValidationException>(async () => await Phased().ResolveRecoveryManuallyAsync(jobId,
            await As(jobId, _staff, "STAFF"), RecoveryDispositions.ReturnToStorage, [Scan(C1)], null, null, default, null, null, "SH-NOPE"));
        Assert.Equal("recovery_location_unknown", unknown.Code);

        await Phased().ResolveRecoveryManuallyAsync(jobId, await As(jobId, _staff, "STAFF"), RecoveryDispositions.ReturnToStorage,
            [Scan(C1), Scan(C2)], null, null, default, null, 3, "sh-b-2");

        Assert.Equal([(C1, shelf, (short)3), (C2, shelf, (short)3)], _warehouse.Returned.OrderBy(r => r.ContainerId == C1 ? 0 : 1).ToList());
        Assert.Equal(JobRecoveryStatuses.ReturnedToStorage, (await CaseOf(jobId)).Status);
    }

    /// <summary>Mục 10: the failed robot could not be put in maintenance: a high issue says so (it stays held meanwhile).</summary>
    [Fact]
    public async Task A_robot_that_cannot_be_put_in_maintenance_is_reported()
    {
        var (jobId, failed, _, _) = await SecuredRecoveryAsync();
        var second = _fleet.AddRobot(_mapVersionId);
        await Phased().OverrideRescueRobotAsync(jobId, await As(jobId, Boss, "ADMIN"), second);
        await RobotResultAsync(_fleet.Commands[^1].JobStepId);
        PlaceRobot(second, 1.0, 5.0);
        _fleet.MaintenanceRefused = true;
        var issues = new RecordingIssueReporter();
        var engine = new JobExecutionEngine(_db, _fleet, _navigation, _requests, new StepInputResolver(), _events,
            NullLogger<JobExecutionEngine>.Instance, issueReporter: issues, warehouse: _warehouse,
            recoveryOptions: Options.Create(new RecoveryOptions { RequireSourceSecured = true }), accounts: _accounts);

        await engine.ConfirmRecoveryTransferAsync(jobId, [], _staff, null, access: await As(jobId, _staff, "STAFF"),
            expectedRobotId: second, scans: [Scan(C1), Scan(C2)]);

        var issue = Assert.Single(issues.SystemDrafts, d => d.SourceKey.StartsWith("recovery-maintenance:", StringComparison.Ordinal));
        Assert.Equal(failed, issue.RobotId);
        Assert.True(issue.High);
        Assert.DoesNotContain(failed, _fleet.Maintenance);
    }

    private async Task AgeWaitingAsync(Guid jobId)
    {
        _db.ChangeTracker.Clear();
        var recovery = await _db.JobRecoveryCases.SingleAsync(c => c.JobId == jobId && c.ResolvedAt == null);
        recovery.WaitingSince = DateTimeOffset.UtcNow.AddMinutes(-10);
        await _db.SaveChangesAsync();
        _db.ChangeTracker.Clear();
    }

    [Fact]
    public async Task Taking_cargo_off_the_request_by_hand_follows_the_administrators_decision()
    {
        var (jobId, _, _, _) = await SecuredRecoveryAsync();
        await Phased().DecideRecoveryAsync(jobId, await As(jobId, Boss, "ADMIN"), RecoveryDecisions.Quarantine, "dented");

        var mismatch = await Assert.ThrowsAsync<ConflictException>(async () => await Phased().ResolveRecoveryManuallyAsync(jobId,
            await As(jobId, _staff, "STAFF"), RecoveryDispositions.ReturnToStorage, [Scan(C1)], null, null));
        Assert.Equal("recovery_decision_mismatch", mismatch.Code);
    }
}
