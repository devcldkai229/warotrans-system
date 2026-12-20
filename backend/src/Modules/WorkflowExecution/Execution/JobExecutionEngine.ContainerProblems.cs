using System.Text.Json;
using Microsoft.EntityFrameworkCore.Storage;
using Microsoft.Extensions.Logging;
using WaroTrans.BuildingBlocks.Abstractions;
using WaroTrans.BuildingBlocks.Exceptions;
using WaroTrans.WorkflowExecution.Contracts;
using WaroTrans.WorkflowExecution.Entities;
using WaroTrans.WorkflowExecution.Enums;

namespace WaroTrans.WorkflowExecution.Execution;

/// <summary>
/// Container problems at a handover or at the quality inspection: "Container failed" and a FAILED inspection both take
/// the container off the Job, open a CONTAINER issue with its problem code, and have Warehouse hold the container where
/// it is. One list of codes (<see cref="ContainerProblemCodes"/>): what is seen from outside at any stop, what is inside
/// only where the container is opened (the inspection).
/// </summary>
public sealed partial class JobExecutionEngine
{
    private const string InspectionFailuresKey = "inspectionFailures";
    private const string InspectionPassedKey = "inspectionPassed";

    /// <summary>Containers that passed this inspection one by one (a Passed naming its container).</summary>
    private static HashSet<Guid> InspectionPassed(JobStep step) =>
        step.OutputValues.TryGetValue(InspectionPassedKey, out var passed) && passed.ValueKind == JsonValueKind.Array
            ? passed.EnumerateArray()
                .Select(e => e.ValueKind == JsonValueKind.Object && e.TryGetProperty("containerId", out var id) ? id.GetGuid() : Guid.Empty)
                .Where(id => id != Guid.Empty)
                .ToHashSet()
            : [];

    /// <summary>
    /// Records that one container on board passed. Returns how many containers on board still have no result: while
    /// any is left the inspection keeps waiting, so a Passed for one box never passes the others (a Passed without a
    /// container, from an older client, still passes every box at once).
    /// </summary>
    private static int RecordInspectionPass(Job job, JobStep step, Guid containerId, Guid? actorId, DateTimeOffset now)
    {
        var onBoard = job.JobContainers.Where(jc => jc.Status == JobContainerStatus.ONBOARD).Select(jc => jc.ContainerId).ToList();
        if (!onBoard.Contains(containerId))
            throw new DomainValidationException("That container is not on the robot.", "handover_container_mismatch");

        var passed = InspectionPassed(step);
        if (passed.Add(containerId))
        {
            var entries = step.OutputValues.TryGetValue(InspectionPassedKey, out var earlier) && earlier.ValueKind == JsonValueKind.Array
                ? earlier.EnumerateArray().Select(e => e.Clone()).ToList()
                : [];
            entries.Add(JsonSerializer.SerializeToElement(new { containerId, by = actorId, at = now }));
            step.OutputValues = new Dictionary<string, JsonElement>(step.OutputValues)
            {
                [InspectionPassedKey] = JsonSerializer.SerializeToElement(entries)
            };
        }

        return onBoard.Count(id => !passed.Contains(id));
    }

    /// <summary>The code of a container taken off its Job here; none (an older client) is OTHER.</summary>
    public static string ContainerProblemFor(string? problemCode, bool atInspection)
    {
        var code = string.IsNullOrWhiteSpace(problemCode) ? ContainerProblemCodes.Other : problemCode.Trim().ToUpperInvariant();
        if (ContainerProblemCodes.Find(code) is null)
            throw new DomainValidationException($"Unknown container problem '{problemCode}'.", "container_problem_code_invalid");
        if (!atInspection && !ContainerProblemCodes.SeenAtHandover(code))
            throw new DomainValidationException(
                $"{code} is only seen when the container is opened, at the quality inspection.",
                "container_problem_inspection_only");
        return code;
    }

    /// <summary>Every problem an inspection found, in the order given; none is OTHER.</summary>
    public static IReadOnlyList<string> InspectionDefectsFor(IReadOnlyList<string>? defects)
    {
        var codes = (defects ?? []).Where(d => !string.IsNullOrWhiteSpace(d)).Select(d => d.Trim().ToUpperInvariant()).Distinct().ToList();
        if (codes.Count == 0) return [ContainerProblemCodes.Other];
        var unknown = codes.FirstOrDefault(d => ContainerProblemCodes.Find(d) is null);
        if (unknown is not null)
            throw new DomainValidationException($"Unknown container problem '{unknown}'.", "container_problem_code_invalid");
        return codes;
    }

    /// <summary>
    /// A FAILED inspection: that container (the one given, or the only one on board) leaves the Job at the inspection
    /// point. The inspection waits for the containers still on board; with none left it is done (FAILED).
    /// </summary>
    private async Task<JobStep> FailAtInspectionAsync(
        Job job, JobTask task, JobStep step, WorkflowStep workflowStep, Guid? containerId, HumanConfirmationSource source,
        DateTimeOffset now, IDbContextTransaction? transaction, CancellationToken cancellationToken)
    {
        var onBoard = job.JobContainers.Where(jc => jc.Status == JobContainerStatus.ONBOARD).Select(jc => jc.ContainerId).ToList();
        var inspected = containerId ?? (onBoard.Count == 1 ? onBoard[0] : (Guid?)null)
            ?? throw new DomainValidationException("Say which container failed the inspection.", "inspection_container_required");
        if (!onBoard.Contains(inspected))
            throw new DomainValidationException("That container is not on the robot.", "handover_container_mismatch");

        var defects = InspectionDefectsFor(source.Defects);
        // QI-9 (2026-12-06): the failed container is held at the inspection, so it must be off the robot. Without this the
        // robot drove on with it while the system believed it was left behind (found only at the drop-off, if at all).
        if (!source.RemovedFromRobot)
            throw new DomainValidationException(
                "Take the failed container off the robot first, then confirm that it is off.", "inspection_removal_required");
        var reason = source.Note!.Trim();
        var failure = await FailContainerCoreAsync(job, step, inspected, defects[0], reason, now, cancellationToken,
            InspectionFailureOf(job, task, step, workflowStep, defects, reason, source.UserId));

        // The step keeps a record of each container that failed here, even while it waits for the others.
        var failures = step.OutputValues.TryGetValue(InspectionFailuresKey, out var earlier) && earlier.ValueKind == JsonValueKind.Array
            ? earlier.EnumerateArray().Select(e => e.Clone()).ToList()
            : [];
        failures.Add(JsonSerializer.SerializeToElement(new
        {
            containerId = inspected, defects, note = reason, by = source.UserId, at = now, removedFromRobot = true
        }));
        step.OutputValues = new Dictionary<string, JsonElement>(step.OutputValues)
        {
            [InspectionFailuresKey] = JsonSerializer.SerializeToElement(failures)
        };

        CloseInspectionWithNothingLeft(job, task, step, workflowStep, source.UserId, reason, now);
        await SaveAndPublishAsync(cancellationToken, transaction);
        logger.LogWarning("Job {JobNo}: container {ContainerId} failed inspection ({Defects}): {Reason}",
            job.JobNo, inspected, string.Join(",", defects), reason);

        await ReportFailedContainerAsync(job, task, step, workflowStep, failure, defects, source.UserId, cancellationToken, atInspection: true);
        await AdvanceAsync(job.Id, cancellationToken);
        return step;
    }

    /// <summary>
    /// An inspection where every container on board has a result is done: PASSED when some passed and go on, FAILED when
    /// none is left on board.
    /// </summary>
    private void CloseInspectionWithNothingLeft(
        Job job, JobTask task, JobStep step, WorkflowStep workflowStep, Guid? actorId, string reason, DateTimeOffset now)
    {
        var passed = InspectionPassed(step);
        if (workflowStep.Config.OperationCode != nameof(HumanActionCode.INSPECTION_CONFIRM)
            || step.Status != JobStepStatus.WAITING
            || job.JobContainers.Any(jc => jc.Status == JobContainerStatus.ONBOARD && !passed.Contains(jc.ContainerId)))
            return;

        var anyPassed = job.JobContainers.Any(jc => jc.Status == JobContainerStatus.ONBOARD);
        CompleteHumanStep(job, task, step, workflowStep,
            new HumanConfirmationSource(ConfirmationSource.STAFF_APP, UserId: actorId, Note: reason), now,
            inspectionResult: anyPassed ? "PASSED" : "FAILED");
    }

    /// <summary>
    /// After the failure is saved: a CONTAINER issue (who, what, where) and the container held where it is. A failure here
    /// does not undo the Job change: it is logged, and the issue can still be opened by hand.
    /// </summary>
    private async Task ReportFailedContainerAsync(
        Job job, JobTask task, JobStep step, WorkflowStep workflowStep, ContainerFailure failure, IReadOnlyList<string> defects,
        Guid? actorId, CancellationToken cancellationToken, bool atInspection = false)
    {
        if (issueReporter is null) return;
        var containerId = failure.Container.ContainerId;
        var at = StopEndpointOf(task, step);
        var where = failure.OnBoard
            ? "It was on the robot: set down at this stop and held here."
            : "It was not picked up: left where it is and held there.";
        try
        {
            var issueId = await issueReporter.ReportContainerProblemAsync(
                new ContainerProblemDraft(
                    ContainerProblemDraft.FailureKey(job.Id, containerId),
                    job.Id,
                    job.JobNo,
                    step.Id,
                    workflowStep.StepKey,
                    containerId,
                    failure.Container.TransportRequestId,
                    AssignedRobot(job),
                    actorId,
                    failure.Code,
                    defects,
                    $"{string.Join(", ", defects)}: {failure.Reason.TrimEnd('.', ' ')}. Taken off Job {job.JobNo} at \"{(string.IsNullOrWhiteSpace(workflowStep.Name) ? workflowStep.StepKey : workflowStep.Name)}\". {where}",
                    RemovedFromJob: true,
                    HeldAtEndpointId: at,
                    InspectionWarehouseId: atInspection ? WarehouseOf(job) : null),
                cancellationToken);
            if (containerHolds is not null)
            {
                await containerHolds.HoldAsync(
                    new ContainerHoldRequest(containerId, failure.Code, issueId, ContainerHoldMode.NOW, at, job.Id, actorId, failure.Reason),
                    cancellationToken);
            }

            // The app sends the photos of the problem right after this answer.
            if (atInspection) await events.PublishAsync(new InspectionIssueFiled(job.Id, containerId, issueId), cancellationToken);
        }
        catch (Exception exception) when (exception is not OperationCanceledException)
        {
            logger.LogError(exception, "Job {JobNo}: container {ContainerId} failed but its issue or hold could not be recorded", job.JobNo, containerId);
        }
    }

    /// <summary>Where the container of a failed inspection is held and why, for the request's inspection case.</summary>
    private static InspectionFailure InspectionFailureOf(
        Job job, JobTask task, JobStep step, WorkflowStep workflowStep, IReadOnlyList<string> defects, string reason, Guid? actorId) =>
        new(job.JobNo, step.Id, workflowStep.StepKey, AssignedRobot(job), StopEndpointOf(task, step), defects, reason, actorId);

    /// <summary>This Job carries containers on from the quality inspection point after their report.</summary>
    private static bool IsInspectionRedelivery(Job job) =>
        job.ContextValues.TryGetValue(InspectionRedelivery.ContextKey, out var value) && value.ValueKind == JsonValueKind.True;

    private static Guid? WarehouseOf(Job job) =>
        job.ContextValues.TryGetValue("warehouseId", out var value) && value.ValueKind == JsonValueKind.String && value.TryGetGuid(out var id)
            ? id
            : null;

    /// <summary>The point this step happens at: its endpoint input, else where its move went.</summary>
    private static Guid? StopEndpointOf(JobTask task, JobStep step)
    {
        if (step.ResolvedInputs.TryGetValue("endpointId", out var endpoint) && endpoint.ValueKind == JsonValueKind.String && endpoint.TryGetGuid(out var id))
            return id;
        return step.TargetEndpointId
            ?? task.JobSteps.Where(s => s.SequenceNo < step.SequenceNo && s.TargetEndpointId is not null)
                .OrderByDescending(s => s.SequenceNo).Select(s => s.TargetEndpointId).FirstOrDefault();
    }
}
