using Microsoft.EntityFrameworkCore;
using WaroTrans.BuildingBlocks.Abstractions;
using WaroTrans.WorkflowExecution.Contracts;
using WaroTrans.WorkflowExecution.Entities;
using WaroTrans.WorkflowExecution.Enums;
using WaroTrans.WorkflowExecution.Execution;

namespace WaroTrans.UnitTests.WorkflowExecution.Execution;

/// <summary>
/// Payload recovery unhappy cases of the lab list (2026-12-06) that had no test: PR-U18 no free transfer point, PR-U19 the
/// rescue robot fails on its way, PR-U20 the rescue robot fails after it took the cargo.
/// </summary>
public sealed partial class JobExecutionEngineTests
{
    /// <summary>PR-U18: every transfer point is taken: no robot is sent, and after a minute the Administrators hear of it.</summary>
    [Fact]
    public async Task PR_U18_no_free_transfer_point_sends_no_robot_and_goes_to_the_administrators()
    {
        var (jobId, _, queue, _) = await SecuredRecoveryAsync();
        var second = _fleet.AddRobot(_mapVersionId);
        // The only queue point is gone (taken); the parking place holds the failed robot.
        _navigation.OnMap.RemoveAll(e => e.Id == queue);

        await Queue().TickAsync();

        var waiting = await CaseOf(jobId);
        Assert.Equal(JobRecoveryStatuses.Open, waiting.Status);
        Assert.Null(waiting.ToRobotId);
        Assert.StartsWith(RecoveryWaiting.NoFreePoint, waiting.WaitingReason);
        Assert.DoesNotContain(_fleet.Commands, c => c.RobotId == second);
        Assert.Equal(0, await Phased().EscalateWaitingRecoveriesAsync()); // not yet: under a minute

        await AgeWaitingAsync(jobId);
        Assert.Equal(1, await Phased().EscalateWaitingRecoveriesAsync());
        var escalated = await CaseOf(jobId);
        Assert.Equal(RecoveryExceptions.NoPoint, escalated.ExceptionKind);
        Assert.NotNull(escalated.EscalatedAt);
        Assert.Null(escalated.ToRobotId);
    }

    /// <summary>
    /// PR-U19: a rescue robot that fails on its way is recorded (RESCUER_FAILED) and the system sends another; after three
    /// it stops (INTERVENTION_REQUIRED) and the Administrators decide; WAIT_FOR_ROBOT lets the system choose again.
    /// </summary>
    [Fact]
    public async Task PR_U19_three_failed_rescue_robots_need_a_person_and_waiting_lets_the_system_choose_again()
    {
        var (jobId, _, _, _) = await SecuredRecoveryAsync();

        for (var attempt = 1; attempt <= 3; attempt++)
        {
            var rescuer = _fleet.AddRobot(_mapVersionId);
            await Queue().TickAsync();
            var sent = await CaseOf(jobId);
            Assert.Equal(rescuer, sent.ToRobotId);
            Assert.Equal(RecoveryPhases.TargetEnRoute, sent.Phase);

            await RobotResultAsync(sent.MoveStepId!.Value, "FAILED");     // it broke down on the way (PR-01)
            _fleet.Robots[rescuer] = _fleet.Robots[rescuer] with { IsOnline = false };
            _db.ChangeTracker.Clear();
        }

        var stopped = await CaseOf(jobId);
        Assert.Equal(RecoveryPhases.InterventionRequired, stopped.Phase);
        Assert.Equal(RecoveryExceptions.Escalated, stopped.ExceptionKind);
        Assert.Null(stopped.RescueMode);
        Assert.Null(stopped.ToRobotId);
        Assert.Equal(3, await _db.RecoveryCaseEvents.CountAsync(e => e.CaseId == stopped.Id && e.Kind == RecoveryEventKinds.RescuerFailed));

        // A fourth free robot is not sent while a person has to decide.
        var fourth = _fleet.AddRobot(_mapVersionId);
        await Queue().TickAsync();
        Assert.Null((await CaseOf(jobId)).ToRobotId);
        Assert.DoesNotContain(_fleet.Commands, c => c.RobotId == fourth);

        await Phased().DecideRecoveryAsync(jobId, await As(jobId, Boss, "ADMIN"), RecoveryDecisions.WaitForRobot, "try once more");
        await Queue().TickAsync();
        var again = await CaseOf(jobId);
        Assert.Equal(fourth, again.ToRobotId);
        Assert.Equal(RecoveryPhases.TargetEnRoute, again.Phase);
    }

    /// <summary>
    /// PR-U25: a case nobody worked on for 15 minutes is reported to the Administrators once per quiet spell; the case
    /// itself is not changed (no new version), and a case whose rescue robot is on its way is never "stalled".
    /// </summary>
    [Fact]
    public async Task PR_U25_a_case_left_alone_for_fifteen_minutes_is_reported_once_per_quiet_spell()
    {
        var jobId = await JobOnTheWayWithCargoAsync();
        await RobotOfflineAsync();
        var opened = await CaseOf(jobId);
        Assert.Equal(0, await Phased().EscalateIdleRecoveriesAsync()); // just opened

        await AgeCaseAsync(jobId, minutes: 16);
        Assert.Equal(1, await Phased().EscalateIdleRecoveriesAsync());
        Assert.Equal(0, await Phased().EscalateIdleRecoveriesAsync()); // once, not every tick
        var stalled = await CaseOf(jobId);
        Assert.Equal(opened.Version, stalled.Version);                   // the case is not disturbed
        Assert.Null(stalled.ExceptionKind);
        var line = await _db.RecoveryCaseEvents.SingleAsync(e => e.CaseId == stalled.Id && e.Kind == RecoveryEventKinds.Stalled);
        Assert.Contains("technician has not assessed", line.Detail);
        Assert.Contains(_events.Of<RecoveryCaseChanged>(), e => e.Kind == RecoveryEventKinds.Stalled);

        // Someone acts, then the case is left alone again: a new quiet spell is reported again.
        _accounts.People[Tech1] = new AccountFacts(Tech1, "Tech One", "TECHNICIAN", true, [_fleet.RobotId]);
        await Phased().AssessRecoveryAsync(jobId, await As(jobId, Tech1, "TECHNICIAN"), null, [], "drive fault");
        Assert.Equal(0, await Phased().EscalateIdleRecoveriesAsync());
        await AgeCaseAsync(jobId, minutes: 16);
        Assert.Equal(1, await Phased().EscalateIdleRecoveriesAsync());

        // Off: never.
        await AgeCaseAsync(jobId, minutes: 40);
        Assert.Equal(0, await Engine(new RecoveryOptions { EscalateIdleAfterMinutes = 0 }).EscalateIdleRecoveriesAsync());
    }

    /// <summary>
    /// CA-19: the request is cancelled while the rescue robot drives to the transfer point. It is called back, nobody asks
    /// for a robot any more (the dispatcher sends none), the Administrators get REQUEST_CANCELLED and decide; waiting for
    /// a robot no longer fits, back to storage does.
    /// </summary>
    [Fact]
    public async Task CA_19_cancelling_the_request_mid_recovery_calls_the_rescue_robot_back_and_an_administrator_decides()
    {
        var (jobId, _, _, _) = await SecuredRecoveryAsync();
        var second = _fleet.AddRobot(_mapVersionId);
        await Queue().TickAsync();
        var sent = await CaseOf(jobId);
        Assert.Equal(second, sent.ToRobotId);
        Assert.Equal(RecoveryPhases.TargetEnRoute, sent.Phase);
        var requestId = (await _db.JobContainers.AsNoTracking().FirstAsync(c => c.JobId == jobId)).TransportRequestId;

        _requests.Status = "CANCELLING";
        await Engine().CancelForTransportRequestAsync(jobId, requestId, "customer cancelled");

        var cancelled = await CaseOf(jobId);
        Assert.Equal(RecoveryExceptions.RequestCancelled, cancelled.ExceptionKind);
        Assert.Equal(JobRecoveryStatuses.Open, cancelled.Status);
        Assert.Null(cancelled.ToRobotId);
        Assert.Null(cancelled.RescueMode);
        Assert.Equal(RecoveryPhases.SourceSecured, cancelled.Phase);
        var kinds = await _db.RecoveryCaseEvents.AsNoTracking().Where(e => e.CaseId == cancelled.Id)
            .OrderBy(e => e.At).Select(e => e.Kind).ToListAsync();
        // The recall comes before the exception, so the Administrators' alert is the last word (not resolved by it).
        Assert.Equal(RecoveryEventKinds.ExceptionRaised, kinds[^1]);
        Assert.Contains(RecoveryEventKinds.RescuerRecalled, kinds);
        Assert.Equal(JobStatus.RECOVERY_REQUIRED, (await _db.Jobs.AsNoTracking().SingleAsync(j => j.Id == jobId)).Status);

        // No robot is sent again for the cancelled cargo.
        var commands = _fleet.Commands.Count;
        _fleet.AddRobot(_mapVersionId);
        await Queue().TickAsync();
        Assert.Null((await CaseOf(jobId)).ToRobotId);
        Assert.Equal(commands, _fleet.Commands.Count);

        _requests.Status = "CANCELLED";
        var refused = await Assert.ThrowsAsync<WaroTrans.BuildingBlocks.Exceptions.ConflictException>(async () =>
            await Phased().DecideRecoveryAsync(jobId, await As(jobId, Boss, "ADMIN"), RecoveryDecisions.WaitForRobot, null));
        Assert.Equal("recovery_decision_not_fitting", refused.Code);
        await Phased().DecideRecoveryAsync(jobId, await As(jobId, Boss, "ADMIN"), RecoveryDecisions.ReturnToStorage, "back to the shelf");
        Assert.Equal(RecoveryDecisions.ReturnToStorage, (await CaseOf(jobId)).Decision);
    }

    private async Task AgeCaseAsync(Guid jobId, int minutes)
    {
        _db.ChangeTracker.Clear();
        var recovery = await _db.JobRecoveryCases.SingleAsync(c => c.JobId == jobId && c.ResolvedAt == null);
        recovery.CreatedAt = DateTimeOffset.UtcNow.AddMinutes(-minutes);
        foreach (var e in await _db.RecoveryCaseEvents.Where(e => e.CaseId == recovery.Id).ToListAsync())
            e.At = e.At.AddMinutes(-minutes);
        await _db.SaveChangesAsync();
        _db.ChangeTracker.Clear();
    }

    /// <summary>
    /// PR-U20:the rescue robot took the cargo and fails on the way to deliver it: a second case opens on the same Job, and
    /// the first failed robot, repaired, can be the rescue robot this time.
    /// </summary>
    [Fact]
    public async Task PR_U20_a_rescue_robot_failing_with_the_cargo_opens_a_second_case_on_the_same_job()
    {
        var (jobId, first, _, _) = await SecuredRecoveryAsync();
        var second = _fleet.AddRobot(_mapVersionId);
        await Queue().TickAsync();
        var firstCase = await CaseOf(jobId);
        Assert.Equal(second, firstCase.ToRobotId);
        await RobotResultAsync(firstCase.MoveStepId!.Value);
        _fleet.Robots[second] = _fleet.Robots[second] with { PoseX = 1.0, PoseY = 5.0 };
        await Phased().ConfirmRecoveryTransferAsync(jobId, [], _staff, null, access: await As(jobId, _staff, "STAFF"),
            expectedRobotId: second, scans: [Scan(C1), Scan(C2)]);
        var transferred = await _db.JobRecoveryCases.AsNoTracking().SingleAsync(c => c.Id == firstCase.Id);
        Assert.NotNull(transferred.ResolvedAt);

        // The rescue robot carries on with the Job, then breaks down with the cargo on board.
        await Engine().ResumeAsync(jobId, null, isAdministrator: true);
        var job = await _db.Jobs.SingleAsync(j => j.Id == jobId);
        Assert.Equal(JobStatus.RUNNING, job.Status);
        await Engine().PauseAsync(jobId, "drive fault", _staff);
        job = await _db.Jobs.SingleAsync(j => j.Id == jobId);
        job.FailureCode = "ROBOT_DRIVE_FAULT";
        await _db.SaveChangesAsync();
        await SetStepTimesAsync(jobId, DateTimeOffset.UtcNow.AddHours(-1));
        Assert.Equal(1, await Engine(new RecoveryOptions { AutoOpenOnRobotFaultPauseSeconds = 1 }).OpenRecoveriesForFaultedJobsAsync());

        var cases = await _db.JobRecoveryCases.AsNoTracking().Where(c => c.JobId == jobId).ToListAsync();
        Assert.Equal(2, cases.Count);
        var secondCase = Assert.Single(cases, c => c.ResolvedAt == null);
        Assert.Equal(second, secondCase.FromRobotId);
        Assert.Equal(new[] { C1, C2 }.Order(), secondCase.ContainerIds.Order());
        Assert.Equal(JobStatus.RECOVERY_REQUIRED, (await _db.Jobs.AsNoTracking().SingleAsync(j => j.Id == jobId)).Status);

        // The first robot was repaired: it may be the rescue robot of the second case.
        _fleet.Robots[first] = _fleet.Robots[first] with { IsOnline = true, MotionHeld = false, Status = WaroTrans.Fleet.Enums.RobotStatus.AVAILABLE };
        var candidates = (await Phased().EvaluateRescueAsync(jobId, CancellationToken.None)).Candidates;
        Assert.Contains(candidates, c => c.RobotId == first);
    }
}
