using Microsoft.EntityFrameworkCore;
using WaroTrans.BuildingBlocks.Abstractions;
using WaroTrans.BuildingBlocks.Exceptions;
using WaroTrans.WorkflowExecution.Contracts;
using WaroTrans.WorkflowExecution.Entities;
using WaroTrans.WorkflowExecution.Enums;
using WaroTrans.WorkflowExecution.Execution;

namespace WaroTrans.UnitTests.WorkflowExecution.Execution;

/// <summary>Quality inspection unhappy cases of the lab list (2026-12-06) that had code but no test: QI-3 and QI-5.</summary>
public sealed partial class JobExecutionEngineTests
{
    /// <summary>
    /// QI-3: every container failed the inspection: nothing is left to deliver, so the Job ends FAILED
    /// (container_reported_failed), no step stays open and no robot command is sent after the inspection.
    /// </summary>
    [Fact]
    public async Task QI_3_every_container_failing_the_inspection_fails_the_job_and_sends_the_robot_nowhere()
    {
        var jobId = await ProvisionInboundWithInspectionAsync();
        var inspection = await AtInspectionAsync(jobId);
        var commandsBefore = _fleet.Commands.Count;
        var issues = new RecordingIssueReporter();
        var holds = new RecordingHolds();

        await EngineWith(issues, holds).ConfirmHumanStepAsync(inspection, C1, HumanConfirmationSource.StaffApp(_staff, "crushed", inspectionResult: "FAILED",
            defects: [ContainerProblemCodes.ContainerDamaged], removedFromRobot: true));
        Assert.Equal(JobStepStatus.WAITING, (await StepAsync(inspection)).Status); // C2 still has no result
        await EngineWith(issues, holds).ConfirmHumanStepAsync(inspection, C2, HumanConfirmationSource.StaffApp(_staff, "wet", inspectionResult: "FAILED",
            defects: [ContainerProblemCodes.ContentsDamaged], removedFromRobot: true));

        _db.ChangeTracker.Clear();
        var job = await _db.Jobs.Include(j => j.JobContainers).Include(j => j.JobTasks).ThenInclude(t => t.JobSteps).SingleAsync(j => j.Id == jobId);
        Assert.Equal(JobStatus.FAILED, job.Status);
        Assert.Equal(JobExecutionEngine.ContainerReportedFailedCode, job.FailureCode);
        Assert.NotNull(job.CompletedAt);
        Assert.All(job.JobContainers, c => Assert.Equal(JobContainerStatus.FAILED, c.Status));
        Assert.DoesNotContain(job.JobTasks.SelectMany(t => t.JobSteps),
            s => s.Status is JobStepStatus.PENDING or JobStepStatus.READY or JobStepStatus.WAITING or JobStepStatus.EXECUTING or JobStepStatus.PAUSED);
        Assert.Equal(commandsBefore, _fleet.Commands.Count);
        Assert.Contains(_events.Of<JobStatusChanged>(), e => e.JobId == jobId && e.Status == nameof(JobStatus.FAILED));
        // The TR lines follow: each container FAILED (Transportation maps it onto its detail line).
        // One CONTAINER issue and one HOLD at the inspection point per container.
        Assert.Equal(new[] { C1, C2 }.Order(), issues.ContainerDrafts.Select(d => d.ContainerId).Order());
        Assert.Equal(new[] { C1, C2 }.Order(), holds.Holds.Select(h => h.ContainerId).Order());
        Assert.All(holds.Holds, h => Assert.Equal(I, h.AtEndpointId));
        Assert.Equal(2, _events.Of<JobContainerStatusChanged>().Count(e => e.JobId == jobId && e.Status == nameof(JobContainerStatus.FAILED)));
    }

    /// <summary>QI-5: with two containers on board, a FAILED that names no container is refused; nothing changes.</summary>
    [Fact]
    public async Task QI_5_a_failed_inspection_without_a_container_is_refused_while_several_are_on_board()
    {
        var jobId = await ProvisionInboundWithInspectionAsync();
        var inspection = await AtInspectionAsync(jobId);

        var refused = await Assert.ThrowsAsync<DomainValidationException>(() => Engine().ConfirmHumanStepAsync(inspection, null,
            HumanConfirmationSource.StaffApp(_staff, "broken", inspectionResult: "FAILED",
                defects: [ContainerProblemCodes.ContainerDamaged], removedFromRobot: true)));

        Assert.Equal("inspection_container_required", refused.Code);
        Assert.Equal(JobStepStatus.WAITING, (await StepAsync(inspection)).Status);
        var job = await _db.Jobs.AsNoTracking().Include(j => j.JobContainers).SingleAsync(j => j.Id == jobId);
        Assert.All(job.JobContainers, c => Assert.Equal(JobContainerStatus.ONBOARD, c.Status));
    }
}
