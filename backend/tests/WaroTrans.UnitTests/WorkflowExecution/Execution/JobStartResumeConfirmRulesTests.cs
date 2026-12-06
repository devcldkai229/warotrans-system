using Microsoft.EntityFrameworkCore;
using WaroTrans.BuildingBlocks.Exceptions;
using WaroTrans.WorkflowExecution.Contracts;
using WaroTrans.WorkflowExecution.Entities;
using WaroTrans.WorkflowExecution.Enums;
using WaroTrans.WorkflowExecution.Execution;

namespace WaroTrans.UnitTests.WorkflowExecution.Execution;

/// <summary>
/// Report 5 unit test cases of WFE-01 (confirm a human step), WFE-02 (resume a Job) and WFE-04 (start a Job): the
/// partitions the engine tests above did not name. Same fixtures: InMemory database, fake Fleet / Navigation / Warehouse.
/// </summary>
public sealed partial class JobExecutionEngineTests
{
    private async Task SetJobStatusAsync(Guid jobId, JobStatus status)
    {
        var job = await _db.Jobs.SingleAsync(j => j.Id == jobId);
        job.Status = status;
        await _db.SaveChangesAsync();
    }

    // ------------------------------------------------------------------ WFE-01 confirm a human step

    [Fact]
    public async Task Confirming_a_handover_trims_the_note_and_puts_the_container_on_board()
    {
        var (jobId, stepId) = await AtFirstHandoverAsync();

        await Engine().ConfirmHumanStepAsync(stepId, C1, HumanConfirmationSource.StaffApp(_staff, " ok "));

        Assert.Equal(JobStepStatus.COMPLETED, (await _db.JobSteps.SingleAsync(s => s.Id == stepId)).Status);
        Assert.Equal(JobContainerStatus.ONBOARD, (await _db.JobContainers.SingleAsync(c => c.JobId == jobId && c.ContainerId == C1)).Status);
        var saved = await _db.HandoverConfirmations.SingleAsync(h => h.JobStepId == stepId);
        Assert.Equal(C1, saved.ContainerId);
        Assert.Equal(_staff, saved.ConfirmedBy);
        Assert.Equal("ok", saved.Note);
    }

    [Fact]
    public async Task Confirming_a_handover_without_a_container_id_is_refused()
    {
        var (_, stepId) = await AtFirstHandoverAsync();

        var refused = await Assert.ThrowsAsync<DomainValidationException>(() =>
            Engine().ConfirmHumanStepAsync(stepId, null, HumanConfirmationSource.StaffApp(_staff)));

        Assert.Equal("handover_container_mismatch", refused.Code);
        Assert.Equal(JobStepStatus.WAITING, (await _db.JobSteps.SingleAsync(s => s.Id == stepId)).Status);
        Assert.Empty(await _db.HandoverConfirmations.ToListAsync());
    }

    [Fact]
    public async Task Confirming_a_step_that_is_already_completed_is_refused()
    {
        var (_, stepId) = await AtFirstHandoverAsync();
        await Engine().ConfirmHumanStepAsync(stepId, C1, HumanConfirmationSource.StaffApp(_staff));

        var refused = await Assert.ThrowsAsync<ConflictException>(() =>
            Engine().ConfirmHumanStepAsync(stepId, C1, HumanConfirmationSource.StaffApp(_staff)));

        Assert.Equal("job_step_not_waiting", refused.Code);
        Assert.Single(await _db.HandoverConfirmations.Where(h => h.JobStepId == stepId).ToListAsync());
    }

    [Fact]
    public async Task Confirming_a_step_of_a_paused_job_is_refused()
    {
        var (jobId, stepId) = await AtFirstHandoverAsync();
        await SetJobStatusAsync(jobId, JobStatus.PAUSED);

        var refused = await Assert.ThrowsAsync<ConflictException>(() =>
            Engine().ConfirmHumanStepAsync(stepId, C1, HumanConfirmationSource.StaffApp(_staff)));

        Assert.Equal("job_not_running", refused.Code);
        Assert.Equal(JobStepStatus.WAITING, (await _db.JobSteps.SingleAsync(s => s.Id == stepId)).Status);
    }

    [Fact]
    public async Task Confirming_from_the_staff_app_without_an_account_is_unauthenticated()
    {
        var (_, stepId) = await AtFirstHandoverAsync();

        var refused = await Assert.ThrowsAsync<AppException>(() =>
            Engine().ConfirmHumanStepAsync(stepId, C1, new HumanConfirmationSource(ConfirmationSource.STAFF_APP)));

        Assert.Equal(401, refused.StatusCode);
        Assert.Equal("unauthenticated", refused.Code);
        Assert.Equal(JobStepStatus.WAITING, (await _db.JobSteps.SingleAsync(s => s.Id == stepId)).Status);
    }

    [Fact]
    public async Task Confirming_with_the_robot_button_without_a_message_id_is_refused()
    {
        var (_, stepId) = await AtFirstHandoverAsync();

        var refused = await Assert.ThrowsAsync<DomainValidationException>(() =>
            Engine().ConfirmHumanStepAsync(stepId, C1, new HumanConfirmationSource(ConfirmationSource.ROBOT_BUTTON, RobotId: _fleet.RobotId)));

        Assert.Equal("interaction_source_incomplete", refused.Code);
        Assert.Equal(JobStepStatus.WAITING, (await _db.JobSteps.SingleAsync(s => s.Id == stepId)).Status);
    }

    [Fact]
    public async Task Confirming_an_unknown_step_is_not_found()
    {
        await AtFirstHandoverAsync();

        var refused = await Assert.ThrowsAsync<NotFoundException>(() =>
            Engine().ConfirmHumanStepAsync(Guid.NewGuid(), C1, HumanConfirmationSource.StaffApp(_staff)));

        Assert.Equal("job_step_not_found", refused.Code);
    }

    // ------------------------------------------------------------------ WFE-02 resume a Job

    [Fact]
    public async Task A_reassigning_job_without_cargo_resumes_on_another_robot()
    {
        var jobId = await ProvisionAsync();
        await MovesRequestReassignAsync();
        await Engine().StartAsync(jobId, null);
        var first = _fleet.RobotId;
        await RobotOfflineAsync();
        Assert.Equal(JobStatus.REASSIGNING, (await _db.Jobs.SingleAsync(j => j.Id == jobId)).Status);
        var other = _fleet.AddRobot(_mapVersionId);

        await Engine().ResumeAsync(jobId, other, isAdministrator: true);

        var job = await _db.Jobs.SingleAsync(j => j.Id == jobId);
        Assert.Equal(JobStatus.RUNNING, job.Status);
        Assert.Equal(other, _fleet.Commands[^1].RobotId);
        Assert.Equal(other, (await _db.JobRobotAssignments.SingleAsync(a => a.JobId == jobId && a.EndedAt == null)).RobotId);
        Assert.NotEqual(first, other);
        Assert.DoesNotContain(await StepsAsync(jobId), s => s.Status is JobStepStatus.FAILED or JobStepStatus.CANCELLED);
    }

    [Fact]
    public async Task A_paused_job_with_cargo_resumes_on_its_own_robot()
    {
        var jobId = await JobOnTheWayWithCargoAsync(reassignPolicy: false);
        var operatorId = Guid.NewGuid();
        await Engine().PauseAsync(jobId, "pallet in the aisle", operatorId);
        Assert.Equal(JobStatus.PAUSED, (await _db.Jobs.SingleAsync(j => j.Id == jobId)).Status);
        Assert.Equal(2, await _db.JobContainers.CountAsync(c => c.JobId == jobId && c.Status == JobContainerStatus.ONBOARD));

        await Engine().ResumeAsync(jobId, _fleet.RobotId, actor: operatorId);

        var job = await _db.Jobs.SingleAsync(j => j.Id == jobId);
        Assert.Equal(JobStatus.RUNNING, job.Status);
        Assert.Equal(_fleet.RobotId, (await _db.JobRobotAssignments.SingleAsync(a => a.JobId == jobId && a.EndedAt == null)).RobotId);
        Assert.DoesNotContain(await StepsAsync(jobId), s => s.Status is JobStepStatus.FAILED or JobStepStatus.CANCELLED);
    }

    [Fact]
    public async Task A_completed_job_cannot_be_resumed()
    {
        var jobId = await ProvisionAsync();
        await SetJobStatusAsync(jobId, JobStatus.COMPLETED);

        var refused = await Assert.ThrowsAsync<ConflictException>(() => Engine().ResumeAsync(jobId, null, isAdministrator: true));

        Assert.Equal("job_not_resumable", refused.Code);
        Assert.Equal(JobStatus.COMPLETED, (await _db.Jobs.SingleAsync(j => j.Id == jobId)).Status);
    }

    [Fact]
    public async Task Resuming_a_job_that_never_had_a_robot_asks_for_one()
    {
        var jobId = await ProvisionAsync();
        await SetJobStatusAsync(jobId, JobStatus.PAUSED);

        var refused = await Assert.ThrowsAsync<DomainValidationException>(() => Engine().ResumeAsync(jobId, null, isAdministrator: true));

        Assert.Equal("robot_required", refused.Code);
        Assert.Equal(JobStatus.PAUSED, (await _db.Jobs.SingleAsync(j => j.Id == jobId)).Status);
    }

    [Fact]
    public async Task Resuming_on_an_unknown_robot_is_not_found()
    {
        var jobId = await ProvisionAsync();
        await SetJobStatusAsync(jobId, JobStatus.PAUSED);

        var refused = await Assert.ThrowsAsync<NotFoundException>(() => Engine().ResumeAsync(jobId, Guid.NewGuid(), isAdministrator: true));

        Assert.Equal("robot_not_found", refused.Code);
    }

    // ------------------------------------------------------------------ WFE-04 start a Job

    [Fact]
    public async Task A_queued_job_started_on_a_named_free_robot_runs_on_it()
    {
        var jobId = await ProvisionAsync();
        await SetJobStatusAsync(jobId, JobStatus.QUEUED);

        var started = await Engine().StartAsync(jobId, _fleet.RobotId);

        Assert.Equal(JobStatus.RUNNING, started.Status);
        Assert.Equal(_fleet.RobotId, (await _db.JobRobotAssignments.SingleAsync(a => a.JobId == jobId && a.EndedAt == null)).RobotId);
        Assert.All(await _db.JobContainers.Where(c => c.JobId == jobId).ToListAsync(), c => Assert.Equal(JobContainerStatus.ASSIGNED, c.Status));
        Assert.Contains(_events.Of<JobStatusChanged>(), e => e.JobId == jobId && e.Status == "RUNNING" && e.RobotId == _fleet.RobotId);
    }

    [Fact]
    public async Task Starting_a_job_that_already_runs_returns_it_unchanged()
    {
        var jobId = await ProvisionAsync();
        await Engine().StartAsync(jobId, null);
        var commands = _fleet.Commands.Count;
        var changes = _events.Of<JobStatusChanged>().Count();

        var again = await Engine().StartAsync(jobId, null);

        Assert.Equal(JobStatus.RUNNING, again.Status);
        Assert.Equal(commands, _fleet.Commands.Count);
        Assert.Equal(changes, _events.Of<JobStatusChanged>().Count());
        Assert.Single(await _db.JobRobotAssignments.Where(a => a.JobId == jobId).ToListAsync());
    }

    [Fact]
    public async Task A_completed_job_cannot_be_started()
    {
        var jobId = await ProvisionAsync();
        await SetJobStatusAsync(jobId, JobStatus.COMPLETED);

        var refused = await Assert.ThrowsAsync<ConflictException>(() => Engine().StartAsync(jobId, null));

        Assert.Equal("job_not_startable", refused.Code);
    }

    [Fact]
    public async Task Starting_on_a_named_offline_robot_is_refused()
    {
        var jobId = await ProvisionAsync();
        var offline = _fleet.AddRobot(_mapVersionId);
        _fleet.Robots[offline] = _fleet.Robots[offline] with { IsOnline = false };

        var refused = await Assert.ThrowsAsync<ConflictException>(() => Engine().StartAsync(jobId, offline));

        Assert.Equal("robot_not_available", refused.Code);
        Assert.Equal(JobStatus.CREATED, (await _db.Jobs.SingleAsync(j => j.Id == jobId)).Status);
        Assert.Empty(await _db.JobRobotAssignments.ToListAsync());
    }

    /// <summary>
    /// A robot a person names while it runs another Job is waited for (DispatchPlanner 2026-11-30): the Job is queued for
    /// exactly that robot, nothing is taken from the Job that holds it, and no error is raised.
    /// </summary>
    [Fact]
    public async Task Starting_on_a_named_robot_that_runs_another_job_queues_the_job_for_that_robot()
    {
        var running = await ProvisionAsync();
        await Engine().StartAsync(running, null);
        var busyRobot = _fleet.RobotId;
        var second = await ProvisionAnotherAsync();

        var waiting = await Engine().StartAsync(second, busyRobot);

        Assert.Equal(JobStatus.QUEUED, waiting.Status);
        Assert.Equal(busyRobot, waiting.ReservedRobotId);
        Assert.Empty(await _db.JobRobotAssignments.Where(a => a.JobId == second).ToListAsync());
        Assert.Equal(busyRobot, (await _db.JobRobotAssignments.SingleAsync(a => a.JobId == running && a.EndedAt == null)).RobotId);
    }

    [Fact]
    public async Task Starting_on_an_unknown_robot_is_not_found()
    {
        var jobId = await ProvisionAsync();

        var refused = await Assert.ThrowsAsync<NotFoundException>(() => Engine().StartAsync(jobId, Guid.NewGuid()));

        Assert.Equal("robot_not_found", refused.Code);
    }
}
