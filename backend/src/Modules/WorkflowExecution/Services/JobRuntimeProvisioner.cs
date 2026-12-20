using System.Text.Json;
using Microsoft.EntityFrameworkCore;
using Npgsql;
using WaroTrans.BuildingBlocks.Enums;
using WaroTrans.BuildingBlocks.Exceptions;
using WaroTrans.BuildingBlocks.Persistence.CodeSequences;
using WaroTrans.WorkflowExecution.Contracts;
using WaroTrans.WorkflowExecution.Entities;
using WaroTrans.WorkflowExecution.Enums;
using WaroTrans.WorkflowExecution.Persistence;
using WaroTrans.WorkflowExecution.Registry;
using WaroTrans.WorkflowExecution.Validation;
using WaroTrans.WorkflowExecution.ValueObjects;

namespace WaroTrans.WorkflowExecution.Services;

public sealed class JobRuntimeProvisioner(
    WorkflowExecutionDbContext db,
    IBusinessCodeGenerator codeGenerator) : IJobRuntimeProvisioner
{
    public async Task<ProvisionJobRuntimeResult> ProvisionAsync(
        TransportRequestExecutionSnapshot request,
        IReadOnlyList<JobBatchPlan> batches,
        CancellationToken cancellationToken = default)
    {
        if (request.MapVersionId == Guid.Empty)
        {
            throw new DomainValidationException("MapVersionId is required.", "map_version_id_required");
        }

        JobBatchPlanValidator.ValidateOrThrow(request, batches);

        var workflow = await db.Workflows
            .Include(w => w.Tasks)
            .ThenInclude(t => t.Steps)
            .FirstOrDefaultAsync(w => w.Id == request.WorkflowId, cancellationToken)
            ?? throw new NotFoundException($"Workflow '{request.WorkflowId}' was not found.", "workflow_not_found");

        // A request made on a version that a newer one has since replaced (ARCHIVED) still runs on it.
        if (workflow.Status is not (WorkflowStatus.PUBLISHED or WorkflowStatus.ARCHIVED))
        {
            throw new DomainValidationException(
                $"Workflow must be PUBLISHED (current: {workflow.Status}).",
                "workflow_not_published");
        }

        var orderedTasks = workflow.Tasks.OrderBy(t => t.SequenceNo).ToList();
        var detailsByContainer = request.Details.ToDictionary(d => d.ContainerId);
        var summaries = new List<ProvisionedJobSummary>();

        // WH-08: queueing again returns the Jobs it already made, even if the limit changed since: never a second set.
        var existing = await db.Jobs
            .Include(j => j.JobContainers)
            .Include(j => j.JobTasks)
            .ThenInclude(t => t.JobSteps)
            .AsNoTracking()
            .Where(j => j.JobContainers.Any(c => c.TransportRequestId == request.TransportRequestId))
            .ToListAsync(cancellationToken);
        var covered = existing.SelectMany(j => j.JobContainers).Select(c => c.ContainerId).ToHashSet();
        if (existing.Count > 0 && request.Details.All(d => covered.Contains(d.ContainerId)))
        {
            return new ProvisionJobRuntimeResult(
                request.TransportRequestId,
                existing.OrderBy(j => j.ProvisioningKey, StringComparer.Ordinal)
                    .Select(j => ToSummary(j, j.ProvisioningKey[(j.ProvisioningKey.LastIndexOf(':') + 1)..]))
                    .ToList());
        }

        foreach (var batch in batches.OrderBy(b => b.SequenceNo))
        {
            summaries.Add(await ProvisionBatchAsync(
                request,
                batch,
                orderedTasks,
                detailsByContainer,
                workflow.VariablesSchema,
                cancellationToken));
        }

        return new ProvisionJobRuntimeResult(request.TransportRequestId, summaries);
    }

    public async Task<ProvisionJobRuntimeResult> ProvisionInspectionRedeliveryAsync(
        TransportRequestExecutionSnapshot request,
        IReadOnlyList<JobBatchPlan> batches,
        CancellationToken cancellationToken = default)
    {
        var workflow = await db.Workflows
            .Include(w => w.Tasks)
            .ThenInclude(t => t.Steps)
            .Where(w => w.Code == InspectionRedelivery.WorkflowCode && w.Status == WorkflowStatus.PUBLISHED)
            .OrderByDescending(w => w.VersionNo)
            .FirstOrDefaultAsync(cancellationToken)
            ?? throw new ConflictException(
                $"Publish the {InspectionRedelivery.WorkflowCode} workflow first: a robot carries containers on from the inspection with it.",
                "inspection_redelivery_workflow_missing");

        var inputs = new Dictionary<string, JsonElement>(request.WorkflowInputs, StringComparer.Ordinal)
        {
            // It was inspected already: straight from the inspection point to where it goes.
            ["checkQuality"] = JsonSerializer.SerializeToElement(false),
            [InspectionRedelivery.ContextKey] = JsonSerializer.SerializeToElement(true)
        };
        var snapshot = request with { WorkflowId = workflow.Id, WorkflowInputs = inputs };
        JobBatchPlanValidator.ValidateOrThrow(snapshot, batches);

        var orderedTasks = workflow.Tasks.OrderBy(t => t.SequenceNo).ToList();
        var details = snapshot.Details.ToDictionary(d => d.ContainerId);
        var summaries = new List<ProvisionedJobSummary>();
        foreach (var batch in batches.OrderBy(b => b.SequenceNo))
        {
            summaries.Add(await ProvisionBatchAsync(snapshot, batch, orderedTasks, details, workflow.VariablesSchema, cancellationToken));
        }

        return new ProvisionJobRuntimeResult(request.TransportRequestId, summaries);
    }

    public async Task<Guid> ProvisionRobotJobAsync(RobotJobRequest request, CancellationToken cancellationToken = default)
    {
        var existing = await FindExistingJobAsync(request.ProvisioningKey, cancellationToken);
        if (existing is not null)
        {
            return existing.Id;
        }

        var workflow = await db.Workflows
            .Include(w => w.Tasks)
            .ThenInclude(t => t.Steps)
            .FirstOrDefaultAsync(w => w.Id == request.WorkflowId, cancellationToken)
            ?? throw new NotFoundException($"Workflow '{request.WorkflowId}' was not found.", "workflow_not_found");
        if (workflow.Status != WorkflowStatus.PUBLISHED)
        {
            throw new DomainValidationException($"Workflow must be PUBLISHED (current: {workflow.Status}).", "workflow_not_published");
        }

        if (workflow.Tasks.SelectMany(t => t.Steps).Any(s =>
                OperationExecutionScopeCatalog.Get(s.StepType, s.Config.OperationCode).Scope != ExecutionScope.ONCE_PER_JOB))
        {
            throw new DomainValidationException($"Workflow {workflow.Code} moves containers; it needs a transport request.", "workflow_not_robot_level");
        }

        var snapshot = new TransportRequestExecutionSnapshot(
            Guid.Empty, request.WarehouseId, request.MapVersionId, request.WorkflowId, 1, request.Inputs, []);
        var job = await CreateJobGraphAsync(
            snapshot,
            new JobBatchPlan("ROBOT", 1, [], []),
            request.ProvisioningKey,
            workflow.Tasks.OrderBy(t => t.SequenceNo).ToList(),
            new Dictionary<Guid, TransportRequestDetailSnapshot>(),
            workflow.VariablesSchema,
            cancellationToken);
        await db.SaveChangesAsync(cancellationToken);
        return job.Id;
    }

    public static string BuildProvisioningKey(Guid transportRequestId, string batchKey) =>
        $"{transportRequestId:N}:{batchKey.Trim()}";

    private async Task<ProvisionedJobSummary> ProvisionBatchAsync(
        TransportRequestExecutionSnapshot request,
        JobBatchPlan batch,
        IReadOnlyList<WorkflowTask> orderedTasks,
        IReadOnlyDictionary<Guid, TransportRequestDetailSnapshot> detailsByContainer,
        IReadOnlyList<WorkflowVariableDefinition> variables,
        CancellationToken cancellationToken)
    {
        var provisioningKey = BuildProvisioningKey(request.TransportRequestId, batch.BatchKey);

        var existing = await FindExistingJobAsync(provisioningKey, cancellationToken);
        if (existing is not null)
        {
            EnsureExistingMatchesBatch(existing, batch);
            return ToSummary(existing, batch.BatchKey);
        }

        var useTransaction = db.Database.IsRelational();
        await using var tx = useTransaction
            ? await db.Database.BeginTransactionAsync(cancellationToken)
            : null;

        try
        {
            var job = await CreateJobGraphAsync(
                request,
                batch,
                provisioningKey,
                orderedTasks,
                detailsByContainer,
                variables,
                cancellationToken);

            await db.SaveChangesAsync(cancellationToken);
            if (tx is not null)
            {
                await tx.CommitAsync(cancellationToken);
            }

            return ToSummary(job, batch.BatchKey);
        }
        catch (Exception ex) when (IsProvisioningKeyConflict(ex))
        {
            if (tx is not null)
            {
                await tx.RollbackAsync(cancellationToken);
            }

            db.ChangeTracker.Clear();

            var raced = await FindExistingJobAsync(provisioningKey, cancellationToken)
                ?? throw new ConflictException(
                    $"ProvisioningKey '{provisioningKey}' conflicted but existing Job was not found.",
                    "provisioning_key_conflict");
            EnsureExistingMatchesBatch(raced, batch);
            return ToSummary(raced, batch.BatchKey);
        }
    }

    private async Task<Job?> FindExistingJobAsync(string provisioningKey, CancellationToken cancellationToken) =>
        await db.Jobs
            .Include(j => j.JobContainers)
            .Include(j => j.JobTasks)
            .ThenInclude(t => t.JobSteps)
            .AsNoTracking()
            .FirstOrDefaultAsync(j => j.ProvisioningKey == provisioningKey, cancellationToken);

    private static void EnsureExistingMatchesBatch(Job existing, JobBatchPlan batch)
    {
        var existingContainers = existing.JobContainers.Select(c => c.ContainerId).ToHashSet();
        var batchContainers = batch.ContainerIds.ToHashSet();
        if (!existingContainers.SetEquals(batchContainers))
        {
            throw new ConflictException(
                $"Existing Job for ProvisioningKey '{existing.ProvisioningKey}' has a different container set.",
                "provisioning_key_conflict");
        }
    }

    private static bool IsProvisioningKeyConflict(Exception ex)
    {
        for (var current = ex; current is not null; current = current.InnerException)
        {
            if (current is PostgresException { SqlState: PostgresErrorCodes.UniqueViolation } pg
                && (pg.ConstraintName?.Contains("provisioning_key", StringComparison.OrdinalIgnoreCase) == true
                    || pg.MessageText.Contains("provisioning_key", StringComparison.OrdinalIgnoreCase)))
            {
                return true;
            }

            if (current is DbUpdateException
                && current.InnerException?.Message.Contains("ProvisioningKey", StringComparison.OrdinalIgnoreCase) == true)
            {
                return true;
            }
        }

        return false;
    }

    private async Task<Job> CreateJobGraphAsync(
        TransportRequestExecutionSnapshot request,
        JobBatchPlan batch,
        string provisioningKey,
        IReadOnlyList<WorkflowTask> orderedTasks,
        IReadOnlyDictionary<Guid, TransportRequestDetailSnapshot> detailsByContainer,
        IReadOnlyList<WorkflowVariableDefinition> variables,
        CancellationToken cancellationToken)
    {
        var now = DateTimeOffset.UtcNow;
        var jobId = Guid.NewGuid();
        var jobNo = await codeGenerator.NextJobCodeAsync(cancellationToken: cancellationToken);

        var job = new Job
        {
            Id = jobId,
            JobNo = jobNo,
            WorkflowId = request.WorkflowId,
            MapVersionId = request.MapVersionId,
            ProvisioningKey = provisioningKey,
            Status = JobStatus.CREATED,
            Priority = request.Priority,
            DeadlineAt = request.DeadlineAt,
            ContextValues = BuildJobContext(request, batch, variables),
            CreatedAt = now,
            QueuedAt = null,
            StartedAt = null,
            CompletedAt = null
        };

        var containerSequence = 0;
        var jobContainersByContainerId = new Dictionary<Guid, JobContainer>();
        foreach (var containerId in batch.ContainerIds)
        {
            var jc = new JobContainer
            {
                Id = Guid.NewGuid(),
                TransportRequestId = request.TransportRequestId,
                JobId = jobId,
                ContainerId = containerId,
                SequenceNo = ++containerSequence,
                Status = JobContainerStatus.PENDING,
                LoadedAt = null,
                DeliveredAt = null,
                CreatedAt = now,
                UpdatedAt = now
            };
            job.JobContainers.Add(jc);
            jobContainersByContainerId[containerId] = jc;
        }

        var jobTaskSequence = 0;
        foreach (var workflowTask in orderedTasks)
        {
            var skipped = !ShouldRunTask(workflowTask, job.ContextValues);
            var orderedSteps = workflowTask.Steps.OrderBy(s => s.SequenceNo).ToList();
            var affinity = OperationExecutionScopeCatalog.ResolveTaskAffinity(
                orderedSteps.Select(s => (s.StepType, s.Config.OperationCode)));

            var oncePerJobSteps = orderedSteps
                .Where(s => OperationExecutionScopeCatalog.Get(s.StepType, s.Config.OperationCode).Scope
                            == ExecutionScope.ONCE_PER_JOB)
                .ToList();

            if (oncePerJobSteps.Count > 0)
            {
                var jobTask = NewJobTask(jobId, workflowTask.Id, ++jobTaskSequence, JobTaskContextBuilder.BuildJobScope(), skipped);
                job.JobTasks.Add(jobTask);
                var stepSeq = 0;
                foreach (var step in oncePerJobSteps)
                {
                    jobTask.JobSteps.Add(NewJobStep(jobTask.Id, step, ++stepSeq, skipped));
                }
            }

            var stopScopedSteps = orderedSteps
                .Where(s =>
                {
                    var scope = OperationExecutionScopeCatalog.Get(s.StepType, s.Config.OperationCode);
                    return scope.Scope is ExecutionScope.ONCE_PER_STOP or ExecutionScope.PER_CONTAINER_AT_STOP;
                })
                .ToList();

            if (stopScopedSteps.Count == 0)
            {
                continue;
            }

            foreach (var stop in batch.Stops.OrderBy(s => s.SequenceNo))
            {
                var oncePerStop = stopScopedSteps
                    .Where(s =>
                    {
                        var def = OperationExecutionScopeCatalog.Get(s.StepType, s.Config.OperationCode);
                        if (def.Scope != ExecutionScope.ONCE_PER_STOP)
                        {
                            return false;
                        }

                        var filter = OperationExecutionScopeCatalog.TryResolveStopAction(def, affinity);
                        return filter is null || filter == stop.Action;
                    })
                    .ToList();

                if (oncePerStop.Count > 0)
                {
                    foreach (var step in oncePerStop)
                    {
                        var def = OperationExecutionScopeCatalog.Get(step.StepType, step.Config.OperationCode);
                        if (OperationExecutionScopeCatalog.TryResolveStopAction(def, affinity) is null)
                        {
                            throw new DomainValidationException(
                                $"Step '{step.StepKey}' ({step.StepType}.{step.Config.OperationCode}) requires a resolvable stop action.",
                                "stop_action_unresolved");
                        }
                    }

                    var jobContainerIds = stop.ContainerIds
                        .Select(id => jobContainersByContainerId[id].Id)
                        .ToList();
                    var ctx = JobTaskContextBuilder.BuildStopScope(stop, jobContainerIds);
                    var jobTask = NewJobTask(jobId, workflowTask.Id, ++jobTaskSequence, ctx, skipped);
                    job.JobTasks.Add(jobTask);
                    var stepSeq = 0;
                    foreach (var step in oncePerStop)
                    {
                        jobTask.JobSteps.Add(NewJobStep(jobTask.Id, step, ++stepSeq, skipped));
                    }
                }

                var perContainer = stopScopedSteps
                    .Where(s =>
                    {
                        var def = OperationExecutionScopeCatalog.Get(s.StepType, s.Config.OperationCode);
                        if (def.Scope != ExecutionScope.PER_CONTAINER_AT_STOP)
                        {
                            return false;
                        }

                        var filter = OperationExecutionScopeCatalog.TryResolveStopAction(def, affinity);
                        return filter is null || filter == stop.Action;
                    })
                    .ToList();

                if (perContainer.Count == 0)
                {
                    continue;
                }

                foreach (var containerId in stop.ContainerIds)
                {
                    var detail = detailsByContainer[containerId];
                    var jc = jobContainersByContainerId[containerId];
                    var ctx = JobTaskContextBuilder.BuildContainerAtStopScope(stop, detail, jc);
                    var jobTask = NewJobTask(jobId, workflowTask.Id, ++jobTaskSequence, ctx, skipped);
                    job.JobTasks.Add(jobTask);
                    var stepSeq = 0;
                    foreach (var step in perContainer)
                    {
                        jobTask.JobSteps.Add(NewJobStep(jobTask.Id, step, ++stepSeq, skipped));
                    }
                }
            }
        }

        db.Jobs.Add(job);
        return job;
    }

    private static Dictionary<string, JsonElement> BuildJobContext(
        TransportRequestExecutionSnapshot request,
        JobBatchPlan batch,
        IReadOnlyList<WorkflowVariableDefinition> variables)
    {
        var ctx = new Dictionary<string, JsonElement>(StringComparer.Ordinal)
        {
            ["transportRequestId"] = JsonSerializer.SerializeToElement(request.TransportRequestId),
            ["warehouseId"] = JsonSerializer.SerializeToElement(request.WarehouseId),
            ["planSchemaVersion"] = JsonSerializer.SerializeToElement(request.PlanSchemaVersion),
            ["batchKey"] = JsonSerializer.SerializeToElement(batch.BatchKey),
            ["batchSequenceNo"] = JsonSerializer.SerializeToElement(batch.SequenceNo)
        };

        foreach (var variable in variables)
        {
            if (variable.Source == WorkflowVariableSource.ADMIN_INPUT
                && variable.ConfiguredValue is { } configured
                && configured.ValueKind is not JsonValueKind.Null and not JsonValueKind.Undefined)
            {
                ctx[variable.Key] = configured;
            }
            else if (variable.Source == WorkflowVariableSource.STAFF_INPUT
                     && request.WorkflowInputs.TryGetValue(variable.Key, out var staff))
            {
                ctx[variable.Key] = staff;
            }
        }

        foreach (var (key, value) in request.WorkflowInputs)
        {
            ctx.TryAdd(key, value);
        }

        return ctx;
    }

    private static bool ShouldRunTask(WorkflowTask workflowTask, IReadOnlyDictionary<string, JsonElement> jobContext)
    {
        if (workflowTask.RunCondition is not { } cond || string.IsNullOrWhiteSpace(cond.VariableKey))
        {
            return true;
        }

        if (!jobContext.TryGetValue(cond.VariableKey, out var value))
        {
            return false;
        }

        bool actual;
        if (value.ValueKind == JsonValueKind.True)
        {
            actual = true;
        }
        else if (value.ValueKind == JsonValueKind.False)
        {
            actual = false;
        }
        else if (value.ValueKind == JsonValueKind.String
                 && bool.TryParse(value.GetString(), out var parsed))
        {
            actual = parsed;
        }
        else
        {
            return false;
        }

        return actual == cond.EqualsValue;
    }

    private static JobTask NewJobTask(
        Guid jobId,
        Guid workflowTaskId,
        int sequenceNo,
        Dictionary<string, JsonElement> contextValues,
        bool skipped = false) =>
        new()
        {
            Id = Guid.NewGuid(),
            JobId = jobId,
            WorkflowTaskId = workflowTaskId,
            SequenceNo = sequenceNo,
            ContextValues = contextValues,
            Status = skipped ? JobTaskStatus.SKIPPED : JobTaskStatus.PENDING,
            StartedAt = null,
            CompletedAt = null,
            FailureCode = null
        };

    private static JobStep NewJobStep(Guid jobTaskId, WorkflowStep step, int sequenceNo, bool skipped = false) =>
        new()
        {
            Id = Guid.NewGuid(),
            JobTaskId = jobTaskId,
            WorkflowStepId = step.Id,
            SequenceNo = sequenceNo,
            StepType = step.StepType,
            Status = skipped ? JobStepStatus.SKIPPED : JobStepStatus.PENDING,
            ResolvedInputs = new Dictionary<string, JsonElement>(),
            OutputValues = new Dictionary<string, JsonElement>(),
            TargetEndpointId = null,
            StartedAt = null,
            CompletedAt = null,
            ErrorCode = null,
            ErrorMessage = null
        };

    private static ProvisionedJobSummary ToSummary(Job job, string batchKey) =>
        new(
            job.Id,
            job.JobNo,
            batchKey,
            job.JobContainers.Count,
            job.JobTasks.Count,
            job.JobTasks.Sum(t => t.JobSteps.Count));
}
