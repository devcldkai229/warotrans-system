using System.Collections.Immutable;
using System.Text.Json;
using Microsoft.EntityFrameworkCore;
using Microsoft.EntityFrameworkCore.Storage;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Options;
using Npgsql;
using WaroTrans.BuildingBlocks.Abstractions;
using WaroTrans.BuildingBlocks.Authorization;
using WaroTrans.BuildingBlocks.Exceptions;
using WaroTrans.BuildingBlocks.Mqtt.Messages;
using WaroTrans.Fleet.Contracts;
using WaroTrans.Fleet.Enums;
using WaroTrans.Fleet.IntegrationEvents;
using WaroTrans.Fleet.Traffic;
using WaroTrans.Fleet.Traffic.StationPolicies;
using WaroTrans.Navigation.Contracts;
using WaroTrans.Navigation.Traffic;
using WaroTrans.Warehouse.Contracts;
using WaroTrans.Warehouse.Enums;
using WaroTrans.WorkflowExecution.Contracts;
using WaroTrans.WorkflowExecution.Entities;
using WaroTrans.WorkflowExecution.Enums;
using WaroTrans.WorkflowExecution.Persistence;
using WaroTrans.WorkflowExecution.Persistence.Configurations;
using WaroTrans.WorkflowExecution.Runtime;

namespace WaroTrans.WorkflowExecution.Execution;

/// <summary>
/// Runs a provisioned Job: walks JobTasks / JobSteps in order and executes each step.
///
///   CHECK              evaluated immediately (Fleet / Navigation / Transportation / Warehouse contracts); when it does not
///                      pass and the step allows more attempts it waits (WAITING + waitUntil) and is evaluated again
///   MOVE               NAVIGATE_TO_POSE through Fleet → step EXECUTING; finished by the robot RESULT
///                      (RobotCommandLifecycleJobStepHandler → AdvanceAsync)
///   HUMAN_INTERACTION  step WAITING; finished by ConfirmHumanStepAsync (Staff App or robot button)
///   WAIT               DURATION: step WAITING with a waitUntil; WaitStepWakeupHostedService completes it once due
///                      (WFX-01). EVENT / ROBOT_STATE are refused at publish and fail at runtime.
///
/// The engine is event driven: it advances until it reaches a step that waits for something
/// external, then returns. It never assigns robots itself except in StartAsync.
/// JSON columns have no EF value comparer, so dictionaries are always replaced, never mutated.
/// After a PICKUP/DROPOFF WAITING step is committed, the engine arms the assigned robot via
/// <see cref="IFleetModule.RequestHumanInteractionAsync"/>.
/// </summary>
public sealed partial class JobExecutionEngine(
    WorkflowExecutionDbContext db,
    IFleetModule fleet,
    INavigationModule navigation,
    ITransportRequestActivityQuery requestActivity,
    StepInputResolver inputResolver,
    IIntegrationEventPublisher events,
    ILogger<JobExecutionEngine> logger,
    ITrafficCoordinator? trafficCoordinator = null,
    TrafficGraphCompileService? trafficCompile = null,
    IOptions<TrafficOptions>? trafficOptions = null,
    TrafficShadowObserver? trafficShadow = null,
    ShadowSingleMoverGuard? shadowMoverGuard = null,
    ISegmentedTrafficCoordinator? segmentedTraffic = null,
    ITrafficOpsLog? trafficOpsLog = null,
    IIssueReporter? issueReporter = null,
    IWarehouseModule? warehouse = null,
    IOptions<HumanTaskOptions>? humanTasks = null,
    IOptions<RecoveryOptions>? recoveryOptions = null,
    TimeProvider? clock = null,
    StockHandoverDispatcher? stockHandovers = null,
    WaroTrans.WorkflowExecution.Services.FreeEndpointSelector? freeEndpoints = null,
    IContainerHolds? containerHolds = null,
    WaroTrans.BuildingBlocks.Mqtt.LiveCostmapStore? liveCostmaps = null,
    WaroTrans.WorkflowExecution.Services.DispatchPathService? dispatchPaths = null,
    IAccountNameLookup? accounts = null,
    WaroTrans.BuildingBlocks.Persistence.CodeSequences.IBusinessCodeGenerator? codes = null,
    WaroTrans.BuildingBlocks.Mqtt.MqttLinkHealth? mqttLink = null,
    IOptions<WaroTrans.Fleet.Features.Dispatch.BatteryOptions>? batteryOptions = null,
    IDispatchFreeze? dispatchFreeze = null)
{
    public const string AssignedRobotKey = "assignedRobotId";

    private static readonly JobStatus[] ActiveJobStatuses =
        [JobStatus.ASSIGNED, JobStatus.RUNNING, JobStatus.PAUSED, JobStatus.REASSIGNING, JobStatus.RECOVERY_REQUIRED];

    private const string RobotCommandIdKey = "robotCommandId";
    private const string SupersededCommandIdsKey = "supersededRobotCommandIds";

    /// <summary>
    /// MOVE could not start because traffic quarantined / could not place the robot (unlocalized, quarantine, seed
    /// conflict). Recoverable once an operator reconciles the robot, so the Job pauses instead of failing.
    /// </summary>
    private const string TrafficRobotUnavailable = "traffic_robot_unavailable";
    private const string NavigationBlocked = "NAVIGATION_BLOCKED";
    private const string PendingTrafficKey = "pendingTraffic";

    /// <summary>Resume needs a pose this fresh: a robot that came back online may be somewhere else.</summary>
    private static readonly TimeSpan ResumeTelemetryMaxAge = TimeSpan.FromSeconds(15);

    private readonly List<IIntegrationEvent> _pendingEvents = [];

    /// <summary>Failed robots of a payload recovery that just ended: into maintenance once the change is committed.</summary>
    private readonly List<(Guid RobotId, string Reason, Guid JobId, string JobNo)> _maintenanceAfterSave = [];

    // ------------------------------------------------------------------ start

    /// <summary>Assigns a robot (given or best available on the Job's map) and starts executing.</summary>
    /// <summary>
    /// FL-02: choosing a robot and saving the assignment is one critical section, so two Jobs started at the same
    /// moment normally see each other. FL-04: across instances the unique index on JobRobotAssignment decides.
    /// </summary>
    private static readonly SemaphoreSlim DispatchGate = new(1, 1);

    public async Task<Job> StartAsync(
        Guid jobId,
        Guid? robotId,
        CancellationToken cancellationToken = default,
        DispatchOverride? dispatchOverride = null)
    {
        Job job;
        bool assigned;
        await DispatchGate.WaitAsync(cancellationToken);
        try
        {
            (job, assigned) = await AssignRobotAsync(jobId, robotId, dispatchOverride, cancellationToken);
        }
        finally
        {
            DispatchGate.Release();
        }

        if (assigned && dispatchOverride?.RobotCare != true && AssignedRobot(job) is Guid robotOfJob)
        {
            await CancelParkJobsOfAsync(robotOfJob, job, cancellationToken);
        }

        if (assigned)
        {
            await AdvanceAsync(job.Id, cancellationToken);
        }

        return job;
    }

    /// <summary>
    /// A robot's own way home (RobotCare ROBOT_RETURN_TO_PARK, no cargo) gives way to work: it is cancelled when the robot
    /// takes a Job. A park Job that had stopped (PAUSED, e.g. NAVIGATION_BLOCKED docking at EP-PARKING-A) kept the robot
    /// assigned, so RBT-001 stood idle at parking as "robot_busy" while two trips of a request waited in the queue
    /// (MAP-ONE-V013, 2026-11-22).
    /// </summary>
    private async Task CancelParkJobsOfAsync(Guid robotId, Job taking, CancellationToken cancellationToken)
    {
        foreach (var parkJobId in await ParkJobsOfAsync(robotId, taking.Id, cancellationToken))
        {
            try
            {
                await CancelJobAsync(parkJobId, $"robot taken by Job {taking.JobNo}", cancellationToken);
                logger.LogInformation("Park Job {ParkJob} of robot {Robot} cancelled: the robot takes Job {JobNo}", parkJobId, robotId, taking.JobNo);
            }
            catch (AppException ex)
            {
                logger.LogWarning("Park Job {ParkJob} of robot {Robot} could not be cancelled: {Code}", parkJobId, robotId, ex.Code);
            }
        }
    }

    /// <summary>The Job looks after its robot (return to park, go to the charger, maintenance), not cargo.</summary>
    private Task<bool> IsRobotCareJobAsync(Job job, CancellationToken cancellationToken) =>
        db.Workflows.AsNoTracking().AnyAsync(w => w.Id == job.WorkflowId
            && (w.Code == WaroTrans.WorkflowExecution.Features.RobotCare.RobotCareService.ParkWorkflow
                || w.Code == WaroTrans.WorkflowExecution.Features.RobotCare.RobotCareService.ChargeWorkflow
                || w.Code == WaroTrans.WorkflowExecution.Features.RobotCare.RobotCareService.MaintenanceWorkflow), cancellationToken);

    private async Task<List<Guid>> ParkJobsOfAsync(Guid? robotId, Guid exceptJobId, CancellationToken cancellationToken)
    {
        var parkWorkflowIds = db.Workflows.AsNoTracking()
            .Where(w => w.Code == WaroTrans.WorkflowExecution.Features.RobotCare.RobotCareService.ParkWorkflow)
            .Select(w => w.Id);
        return await db.JobRobotAssignments.AsNoTracking()
            .Where(a => a.EndedAt == null && a.JobId != exceptJobId && (robotId == null || a.RobotId == robotId)
                        && db.Jobs.Any(j => j.Id == a.JobId && parkWorkflowIds.Contains(j.WorkflowId)
                                            && !j.JobContainers.Any(c => c.Status == JobContainerStatus.ONBOARD)))
            .Select(a => a.JobId)
            .Distinct()
            .ToListAsync(cancellationToken);
    }

    private async Task<(Job Job, bool Assigned)> AssignRobotAsync(
        Guid jobId,
        Guid? robotId,
        DispatchOverride? dispatchOverride,
        CancellationToken cancellationToken)
    {
        var job = await LoadJobAsync(jobId, cancellationToken);

        if (job.Status == JobStatus.RUNNING)
        {
            return (job, false); // idempotent
        }

        if (JobActionPolicy.StateReason(JobActionPolicy.Start, job.Status) is { } notStartable)
        {
            throw new ConflictException($"Job {job.JobNo} cannot be started from status {job.Status}.", notStartable);
        }

        // Maintenance freeze (deploy guard): no robot takes new work. A queued Job just keeps waiting (the dispatcher
        // tries again after the freeze); starting anything else is refused. RobotCare (park, charge) still runs.
        if (dispatchOverride?.RobotCare != true && dispatchFreeze is not null
            && await dispatchFreeze.IsFrozenAsync(cancellationToken))
        {
            if (job.Status == JobStatus.QUEUED)
            {
                return (job, false);
            }

            throw new ConflictException(
                $"Job {job.JobNo} cannot start: the system is frozen for maintenance.",
                WaroTrans.WorkflowExecution.Contracts.DispatchFreezeFilter.Code);
        }

        var busyRobots = await RobotsBusyWithOtherJobsAsync(job.Id, cancellationToken);
        // FL-01 / FLT-01: every robot is evaluated (eligible or not, and why) and the decision is stored.
        var candidates = await EvaluateDispatchAsync(job, busyRobots, cancellationToken);
        var plan = dispatchOverride?.Plan;
        RobotSnapshot robot;
        string source;
        DispatchExplanation explanation;
        if (robotId is { } requested)
        {
            robot = await fleet.GetRobotAsync(requested, cancellationToken)
                ?? throw new NotFoundException($"Robot '{requested}' was not found.", "robot_not_found");
            var mine = candidates.FirstOrDefault(c => c.RobotId == requested);

            // A person names a robot that is only busy for now: the Job waits for it in the queue (no refusal).
            if (plan is null && dispatchOverride?.RobotCare != true
                && job.Status is JobStatus.CREATED or JobStatus.QUEUED
                && mine is { Eligible: false } && mine.Reasons.All(DispatchReasons.IsWaitable))
            {
                await ReserveRobotAsync(job, robot, dispatchOverride?.ActorId, mine, cancellationToken);
                return (job, false);
            }

            try
            {
                EnsureRobotCanTakeJob(robot, job, busyRobots,
                    (await fleet.GetPositioningRobotIdsAsync(cancellationToken)).Contains(robot.Id));
                EnsureCapacityAllows(mine, robot);
                EnsureRobotReportsReady(mine, robot);
                await EnsureLocalizationConfirmedAsync(mine, robot, job, dispatchOverride?.RobotCare == true, cancellationToken);
                if (dispatchOverride?.RobotCare != true)
                {
                    EnsureBatteryAllowsDispatch(mine, robot, dispatchOverride);
                }
            }
            catch (AppException refused)
            {
                // BOTH-03: an operator's choice that was refused is part of the Job's history. A choice of the
                // dispatcher that was refused is recorded by the dispatcher, which tries the next robot.
                if (plan is null)
                {
                    await fleet.RecordDispatchDecisionAsync(
                        new DispatchDecisionRecord(job.Id, requested, DispatchTriggers.Start, dispatchOverride?.ActorId, dispatchOverride?.Reason,
                            WithOutcomes(candidates, null, refused: (requested, refused.Code ?? "refused")))
                        {
                            RefusalCode = refused.Code ?? "refused",
                            Source = DispatchSources.Operator,
                            Explanation = OperatorExplanation(dispatchOverride?.ActorId, DispatchExplanations.Operator)
                        },
                        cancellationToken);
                }

                throw;
            }

            if (plan is not null)
            {
                (source, explanation) = (plan.Source, plan.Explanation);
            }
            else
            {
                source = DispatchSources.Operator;
                explanation = OperatorExplanation(dispatchOverride?.ActorId, DispatchExplanations.Operator);
            }
        }
        else
        {
            // A person asks the system to choose: a robot named earlier no longer holds this Job.
            if (job.ReservedRobotId is not null)
            {
                ClearReservation(job);
            }

            var best = candidates.FirstOrDefault(c => c.Eligible);
            if (best is null)
            {
                await fleet.RecordDispatchDecisionAsync(
                    new DispatchDecisionRecord(job.Id, null, DispatchTriggers.Start, dispatchOverride?.ActorId, null, WithOutcomes(candidates, null))
                    {
                        Source = DispatchSources.System
                    },
                    cancellationToken);
                throw new ConflictException(
                    "No robot on the Job's map version is eligible to take this Job" + DescribeRejections(candidates) + ".",
                    "no_robot_available");
            }

            robot = await fleet.GetRobotAsync(best.RobotId, cancellationToken)
                ?? throw new NotFoundException($"Robot '{best.RobotId}' was not found.", "robot_not_found");
            source = DispatchSources.System;
            explanation = new DispatchExplanation(DispatchExplanations.LowestScore);
        }

        var now = DateTimeOffset.UtcNow;
        var started = new Dictionary<string, JsonElement>(job.ContextValues)
        {
            [AssignedRobotKey] = JsonSerializer.SerializeToElement(robot.Id)
        };
        started.Remove(ReassignedFromKey); // it has its new robot: the exclusion of the old one is over
        job.ContextValues = started;
        job.Status = JobStatus.RUNNING;
        job.QueuedAt ??= now;
        job.StartedAt = now;
        job.BlockingReason = null;
        foreach (var container in job.JobContainers.Where(c => c.Status == JobContainerStatus.PENDING))
        {
            SetContainerStatus(job, container, JobContainerStatus.ASSIGNED, now);
        }

        _pendingEvents.Add(new JobStatusChanged(job.Id, job.JobNo, job.Status.ToString(), robot.Id, null));
        await SaveAndPublishAsync(cancellationToken);
        await fleet.RecordDispatchDecisionAsync(
            new DispatchDecisionRecord(job.Id, robot.Id, DispatchTriggers.Start, dispatchOverride?.ActorId, dispatchOverride?.Reason,
                plan?.Candidates ?? WithOutcomes(candidates, robot.Id))
            {
                Source = source,
                Explanation = explanation,
                Alternatives = plan?.Alternatives
            },
            cancellationToken);
        logger.LogInformation("Job {JobNo} started on robot {RobotCode}", job.JobNo, robot.Code);
        await fleet.YieldPositioningAsync(robot.Id, job.Id, cancellationToken);
        return (job, true);
    }

    /// <summary>
    /// FL-07: a person says this Job may go as soon as a robot is free. The queue starts it then. Nothing enters the
    /// queue by itself, except the next Job of a request someone already started.
    /// </summary>
    public async Task<Job> EnqueueAsync(Guid jobId, CancellationToken cancellationToken = default)
    {
        var job = await LoadJobAsync(jobId, cancellationToken);
        if (job.Status == JobStatus.QUEUED)
        {
            return job;
        }

        if (job.Status != JobStatus.CREATED)
        {
            throw new ConflictException($"Job {job.JobNo} cannot be queued from status {job.Status}.", "job_not_startable");
        }

        job.Status = JobStatus.QUEUED;
        job.QueuedAt = DateTimeOffset.UtcNow;
        _pendingEvents.Add(new JobStatusChanged(job.Id, job.JobNo, job.Status.ToString(), null, null));
        await SaveAndPublishAsync(cancellationToken);
        return job;
    }

    // ------------------------------------------------------------------ resume

    /// <summary>
    /// Continues a PAUSED / REASSIGNING Job from the step that stopped it, on the same robot (default) or another one.
    /// Completed steps are kept. The robot must be localized with fresh telemetry: it may have come back somewhere
    /// else (rebooted, pushed by hand), so a stop it already reached is driven to again before Staff confirm there.
    /// </summary>
    public async Task<Job> ResumeAsync(
        Guid jobId, Guid? robotId, CancellationToken cancellationToken = default,
        Guid? actor = null, bool isAdministrator = false, bool deliverAfterCancel = false)
    {
        var job = await LoadJobAsync(jobId, cancellationToken);
        if (JobActionPolicy.StateReason(JobActionPolicy.Resume, job.Status) is { } notResumable)
        {
            throw new ConflictException(
                $"Job {job.JobNo} cannot be resumed from status {job.Status} (only PAUSED or REASSIGNING).",
                notResumable);
        }

        if (JobActionPolicy.ResumeOwnershipReason(job, actor, isAdministrator) is { } ownershipDenial)
        {
            throw new AppException("Only the operator who paused this Job or an Administrator can resume it.", 403, ownershipDenial);
        }

        if (JobActionPolicy.RobotFaultReason(job, isAdministrator) is { } faultDenial)
        {
            throw new AppException(
                $"Job {job.JobNo} stopped because its robot failed ({job.FailureCode ?? job.Status.ToString()}): only an Administrator can let it go on. Report the fault instead.",
                403, faultDenial);
        }

        // The cancellation's "deliver anyway" is that review (sim 2026-11-30 C10-TH5: cargo moved to the rescue robot, request
        // cancelled, "deliver" refused "review the cargo before resuming" for good).
        if (!deliverAfterCancel && await TransferredRecoveryResumeDenialAsync(job, cancellationToken) is { } recoveryDenial)
            throw new ConflictException("The transport request has stopped. Review the cargo before resuming.", recoveryDenial);

        var previousRobot = AssignedRobot(job);
        var targetRobotId = robotId ?? previousRobot
            ?? throw new DomainValidationException($"Job {job.JobNo} has no robot; pass robotId.", "robot_required");
        var robot = await fleet.GetRobotAsync(targetRobotId, cancellationToken)
            ?? throw new NotFoundException($"Robot '{targetRobotId}' was not found.", "robot_not_found");

        // The Job's own STOP PAUSE is released with a RESUME before anything is sent. Also while the robot has not
        // reported the hold yet (telemetry ~1 s behind the STOP): resumed right after the STOP, the NAVIGATE otherwise
        // reached a robot still holding and was refused (ACK_REJECTED), the Job paused again. RESUME of a robot that
        // holds nothing is harmless, and the command topic keeps STOP, RESUME, NAVIGATE in order.
        var releaseJobHold = job.FailureCode is OperatorPausedCode or CargoOnboardCancelCode && robot.Id == previousRobot;
        var busyForResume = await RobotsBusyWithOtherJobsAsync(job.Id, cancellationToken);
        var returningToPark = (await fleet.GetPositioningRobotIdsAsync(cancellationToken)).Contains(robot.Id);
        // Its own robot stays EXECUTING while the Job is paused (it is still held by this Job, not by other work): that
        // is no reason to refuse the resume (lab V030 2026-11-30: NAVIGATION_BLOCKED auto-resume refused 3 times).
        var heldByThisJob = robot.Id == previousRobot && robot.Status == RobotStatus.EXECUTING && !busyForResume.Contains(robot.Id);
        RobotSnapshot AsFree(RobotSnapshot r) => heldByThisJob && r.Status == RobotStatus.EXECUTING ? r with { Status = RobotStatus.AVAILABLE } : r;
        EnsureRobotCanTakeJob(AsFree(releaseJobHold ? robot with { MotionHeld = false } : robot), job, busyForResume, returningToPark);
        EnsureRobotLocalized(robot, DateTimeOffset.UtcNow);
        // A robot whose battery is known to be low takes no more work; an unknown battery does not block a resume
        // (the robot was already on this job), it is recorded in the decision. A Job that looks after the robot itself
        // (to the charger, to park, maintenance) is exempt, as when it starts: lab 2026-12-14 J141226001, RBT-002 at 24 %
        // sent to charge, NAVIGATION_BLOCKED 0.33 m before EP-CHARGE, then every auto-resume refused "battery low".
        var resumeCandidates = await EvaluateDispatchAsync(job, busyForResume, cancellationToken);
        if (resumeCandidates.FirstOrDefault(c => c.RobotId == robot.Id) is { } resumeCandidate
            && resumeCandidate.Reasons.Contains(DispatchReasons.BatteryLow)
            && !await IsRobotCareJobAsync(job, cancellationToken))
        {
            throw new ConflictException($"Robot {robot.Code} battery is below the dispatch minimum.", DispatchReasons.BatteryLow);
        }

        EnsureCapacityAllows(resumeCandidates.FirstOrDefault(c => c.RobotId == robot.Id), robot);
        EnsureRobotReportsReady(resumeCandidates.FirstOrDefault(c => c.RobotId == robot.Id), robot);

        if (previousRobot is { } previous && previous != robot.Id
            && job.JobContainers.Any(c => c.Status == JobContainerStatus.ONBOARD))
        {
            // BOTH-03: recorded as refused, never as a robot that was selected.
            await fleet.RecordDispatchDecisionAsync(
                new DispatchDecisionRecord(job.Id, robot.Id, DispatchTriggers.Resume, null, null, resumeCandidates)
                {
                    RefusalCode = "payload_recovery_required"
                },
                cancellationToken);
            throw new ConflictException(
                $"Job {job.JobNo} has containers on its previous robot; transfer them first (payload recovery).",
                "payload_recovery_required");
        }

        if (releaseJobHold)
        {
            await fleet.ResumeRobotAsync(robot.Id, cancellationToken);
            robot = await fleet.GetRobotAsync(targetRobotId, cancellationToken) ?? robot;
            EnsureRobotCanTakeJob(AsFree(robot), job, busyForResume, returningToPark);
            EnsureRobotLocalized(robot, DateTimeOffset.UtcNow);
        }

        await fleet.RecordDispatchDecisionAsync(
            new DispatchDecisionRecord(job.Id, robot.Id, DispatchTriggers.Resume, null, null, resumeCandidates), cancellationToken);

        var workflowSteps = await db.WorkflowSteps.AsNoTracking()
            .Where(s => s.WorkflowTask.WorkflowId == job.WorkflowId)
            .ToDictionaryAsync(s => s.Id, cancellationToken);
        var now = DateTimeOffset.UtcNow;

        foreach (var (task, step) in OrderedSteps(job).Where(x => x.Step.Status is JobStepStatus.FAILED or JobStepStatus.CANCELLED))
        {
            // A payload-recovery drive (the failed robot to safety, a rescue robot to the cargo) is one-off: once called
            // back, replaced or done with, it is never driven again by a resume. Lab 2026-11-29: the rescue robot was
            // sent again (its first drive CANCELLED); Resume after the transfer re-opened that drive and the Job paused
            // at once with current_movement_unresolved.
            if (IsRecoveryTask(task))
            {
                step.Status = JobStepStatus.SKIPPED;
                step.CompletedAt ??= now;
                if (task.JobSteps.All(s => s.Status is JobStepStatus.COMPLETED or JobStepStatus.SKIPPED))
                {
                    task.Status = JobTaskStatus.SKIPPED;
                    task.CompletedAt ??= now;
                    task.FailureCode = null;
                }

                continue;
            }

            ReopenStep(job, task, step, workflowSteps[step.WorkflowStepId].StepKey, now);
        }

        await ReturnToStopIfMovedAsync(job, robot, workflowSteps, now, cancellationToken);

        foreach (var task in job.JobTasks.Where(t => t.Status == JobTaskStatus.FAILED))
        {
            task.Status = task.JobSteps.Any(s => s.Status == JobStepStatus.COMPLETED) ? JobTaskStatus.RUNNING : JobTaskStatus.PENDING;
            task.CompletedAt = null;
            task.FailureCode = null;
        }

        job.ContextValues = new Dictionary<string, JsonElement>(job.ContextValues)
        {
            [AssignedRobotKey] = JsonSerializer.SerializeToElement(robot.Id)
        };
        job.Status = JobStatus.RUNNING;
        job.FailureCode = null;
        job.FailureMessage = null;
        job.OperatorPausedBy = null;
        job.OperatorPausedAt = null;
        _pendingEvents.Add(new JobStatusChanged(job.Id, job.JobNo, job.Status.ToString(), robot.Id, null));
        await SaveAndPublishAsync(cancellationToken);
        logger.LogInformation("Job {JobNo} resumed on robot {RobotCode}", job.JobNo, robot.Code);

        await AdvanceAsync(job.Id, cancellationToken);
        return job;
    }

    /// <summary>
    /// The current stop's MOVE already finished but the robot is no longer there (it came back online elsewhere):
    /// drive to the stop again, and ask Staff again once it is there.
    /// </summary>
    private async Task ReturnToStopIfMovedAsync(
        Job job,
        RobotSnapshot robot,
        IReadOnlyDictionary<Guid, WorkflowStep> workflowSteps,
        DateTimeOffset now,
        CancellationToken cancellationToken)
    {
        // A stop is one ONCE_PER_STOP task (CHECK + MOVE) followed by PER_CONTAINER_AT_STOP tasks (confirmations),
        // all carrying the same stopSequenceNo / stopEndpointId.
        var current = job.JobTasks.OrderBy(t => t.SequenceNo)
            .FirstOrDefault(t => t.JobSteps.Any(s => s.Status is not (JobStepStatus.COMPLETED or JobStepStatus.SKIPPED)));
        if (current is null
            || !current.ContextValues.TryGetValue("stopSequenceNo", out var stopNo)
            || !current.ContextValues.TryGetValue("stopEndpointId", out var stop) || stop.ValueKind != JsonValueKind.String)
        {
            return;
        }

        var stopTasks = job.JobTasks.OrderBy(t => t.SequenceNo)
            .Where(t => t.ContextValues.TryGetValue("stopSequenceNo", out var n) && n.GetRawText() == stopNo.GetRawText())
            .ToList();
        var move = stopTasks.SelectMany(t => t.JobSteps.Select(s => (Task: t, Step: s)))
            .LastOrDefault(x => x.Step.StepType == StepType.MOVE && x.Step.Status == JobStepStatus.COMPLETED);
        if (move.Step is null)
        {
            return; // the stop has not been reached yet: the pending MOVE drives there anyway
        }

        var pose = await navigation.GetEndpointPoseAsync(stop.GetGuid(), cancellationToken);
        var distance = pose is null ? 0 : Math.Sqrt(Math.Pow(robot.PoseX - pose.X, 2) + Math.Pow(robot.PoseY - pose.Y, 2));
        if (pose is null || distance <= pose.PositionTolerance)
        {
            return;
        }

        logger.LogInformation(
            "Job {JobNo}: robot {RobotCode} is {Distance:F2} m from stop {Stop}; driving back before continuing",
            job.JobNo, robot.Code, distance, pose.Code);
        // The MOVE + what is still open at this stop (confirmations already given there stay done).
        ReopenStep(job, move.Task, move.Step, workflowSteps[move.Step.WorkflowStepId].StepKey, now);
        foreach (var task in stopTasks)
        {
            foreach (var step in task.JobSteps.Where(s => s.Status is JobStepStatus.WAITING or JobStepStatus.EXECUTING))
            {
                ReopenStep(job, task, step, workflowSteps[step.WorkflowStepId].StepKey, now);
            }
        }

        foreach (var task in stopTasks.Where(t => t.JobSteps.Any(s => s.Status is not (JobStepStatus.COMPLETED or JobStepStatus.SKIPPED))))
        {
            task.Status = JobTaskStatus.RUNNING;
            task.CompletedAt = null;
        }
    }

    /// <summary>Back to PENDING. A command id the step issued is kept as superseded: its late lifecycle events are ignored.</summary>
    private void ReopenStep(Job job, JobTask task, JobStep step, string stepKey, DateTimeOffset now)
    {
        var superseded = SupersededCommandIds(step.OutputValues);
        if (step.OutputValues.TryGetValue(RobotCommandIdKey, out var commandId) && commandId.ValueKind == JsonValueKind.String)
        {
            superseded.Add(commandId.GetGuid());
        }

        step.OutputValues = superseded.Count == 0
            ? new Dictionary<string, JsonElement>()
            : new Dictionary<string, JsonElement> { [SupersededCommandIdsKey] = JsonSerializer.SerializeToElement(superseded) };
        step.ErrorCode = null;
        step.ErrorMessage = null;
        step.StartedAt = null;
        step.CompletedAt = null;
        SetStepStatus(job, task, step, stepKey, JobStepStatus.PENDING, now);
    }

    /// <summary>A lifecycle event belongs to the step only when it is for the step's current robot command.</summary>
    public static bool IsCurrentCommand(JobStep step, Guid commandId)
    {
        if (SupersededCommandIds(step.OutputValues).Contains(commandId))
        {
            return false;
        }

        return !step.OutputValues.TryGetValue(RobotCommandIdKey, out var current)
               || current.ValueKind != JsonValueKind.String
               || current.GetGuid() == commandId;
    }

    private static List<Guid> SupersededCommandIds(IReadOnlyDictionary<string, JsonElement> outputs) =>
        outputs.TryGetValue(SupersededCommandIdsKey, out var value) && value.ValueKind == JsonValueKind.Array
            ? value.EnumerateArray().Where(e => e.ValueKind == JsonValueKind.String).Select(e => e.GetGuid()).ToList()
            : [];

    private static void EnsureRobotLocalized(RobotSnapshot robot, DateTimeOffset now)
    {
        if (robot.LocalizationStatus != LocalizationStatus.LOCALIZED)
        {
            throw new ConflictException(
                $"Robot {robot.Code} is not localized ({robot.LocalizationStatus?.ToString() ?? "unknown"}). Set its pose on the map first.",
                "robot_not_localized");
        }

        if (robot.LastTelemetryAt is not { } at || now - at > ResumeTelemetryMaxAge)
        {
            throw new ConflictException(
                $"Robot {robot.Code} has no telemetry in the last {ResumeTelemetryMaxAge.TotalSeconds:F0} s; its position is unknown.",
                "robot_telemetry_stale");
        }
    }

    // ------------------------------------------------------------------ advance

    /// <summary>Executes steps in order until one has to wait for the robot or a person.</summary>
    public async Task AdvanceAsync(Guid jobId, CancellationToken cancellationToken = default)
    {
        var job = await LoadJobAsync(jobId, cancellationToken);
        await AdvanceCoreAsync(job, cancellationToken);
    }

    private async Task ContinueUnderJobLockAsync(Job job, CancellationToken cancellationToken)
    {
        await using var transaction = await JobWriteLock.AcquireAsync(db, job.Id, cancellationToken);
        if (transaction is not null)
            await db.Entry(job).ReloadAsync(cancellationToken);
        await AdvanceCoreAsync(job, cancellationToken, transaction);
    }

    private async Task AdvanceCoreAsync(Job job, CancellationToken cancellationToken, IDbContextTransaction? transaction = null)
    {
        if (job.Status == JobStatus.RECOVERY_REQUIRED)
        {
            await SyncRecoveryAsync(job, cancellationToken, transaction);
            return;
        }

        if (job.Status != JobStatus.RUNNING)
        {
            return;
        }

        var workflowSteps = await db.WorkflowSteps
            .AsNoTracking()
            .Where(s => s.WorkflowTask.WorkflowId == job.WorkflowId)
            .ToDictionaryAsync(s => s.Id, cancellationToken);

        foreach (var (task, step) in OrderedSteps(job))
        {
            switch (step.Status)
            {
                case JobStepStatus.COMPLETED or JobStepStatus.SKIPPED:
                    // A MOVE is completed by its robot RESULT outside this loop, so its task is closed here.
                    CompleteTaskIfDone(task);
                    continue;
                case JobStepStatus.EXECUTING or JobStepStatus.WAITING or JobStepStatus.PAUSED:
                    if (transaction is not null)
                        await SaveAndPublishAsync(cancellationToken, transaction);
                    return; // waiting for robot RESULT or Staff confirmation
                case JobStepStatus.FAILED or JobStepStatus.CANCELLED:
                    await FailJobAsync(job, task, step, workflowSteps[step.WorkflowStepId], cancellationToken, transaction);
                    return;
            }

            var finished = await ExecuteStepAsync(job, task, step, workflowSteps, cancellationToken);
            if (transaction is null || !finished)
                await SaveAndPublishAsync(cancellationToken, transaction);
            if (!finished)
            {
                // Arm only after commit so a button press cannot race a not-yet-persisted WAITING step.
                await TryArmHumanInteractionAsync(job, step, workflowSteps[step.WorkflowStepId], cancellationToken);
                return;
            }

            if (step.Status == JobStepStatus.FAILED)
            {
                await FailJobAsync(job, task, step, workflowSteps[step.WorkflowStepId], cancellationToken, transaction);
                return;
            }

            CompleteTaskIfDone(task);
        }

        await CompleteJobAsync(job, cancellationToken, transaction);
    }

    // ------------------------------------------------------------------ human confirmation

    /// <summary>
    /// Confirms a waiting HUMAN_INTERACTION step (Staff App or robot button).
    /// For PICKUP/DROPOFF the container must match ResolvedInputs (V1: identity, not quantities).
    /// </summary>
    public async Task<JobStep> ConfirmHumanStepAsync(
        Guid jobStepId,
        Guid? containerId,
        HumanConfirmationSource source,
        CancellationToken cancellationToken = default,
        bool requireStop = false,
        bool adminOverride = false)
    {
        var jobId = await FindStepJobIdAsync(jobStepId, cancellationToken);
        await using var transaction = await JobWriteLock.AcquireAsync(db, jobId, cancellationToken);
        var job = await LoadJobAsync(jobId, cancellationToken);
        var (task, step) = OrderedSteps(job).First(x => x.Step.Id == jobStepId);
        var workflowStep = await db.WorkflowSteps.AsNoTracking().SingleAsync(s => s.Id == step.WorkflowStepId, cancellationToken);
        var operation = workflowStep.Config.OperationCode;

        if (job.Status != JobStatus.RUNNING)
        {
            throw new ConflictException($"Job {job.JobNo} is {job.Status}, not RUNNING.", "job_not_running");
        }

        if (step.StepType != StepType.HUMAN_INTERACTION || step.Status != JobStepStatus.WAITING)
        {
            throw new ConflictException(
                $"Step '{workflowStep.StepKey}' is {step.StepType}/{step.Status}; only a WAITING HUMAN_INTERACTION step can be confirmed.",
                "job_step_not_waiting");
        }

        if (source.Channel == ConfirmationSource.STAFF_APP && source.UserId is null)
        {
            throw new AppException("Staff confirmation requires an account id.", 401, "unauthenticated");
        }

        if (source.Channel == ConfirmationSource.ROBOT_BUTTON && (source.RobotId is null || source.MessageId is null))
        {
            throw new DomainValidationException(
                "Robot button confirmation requires robotId and messageId.",
                "interaction_source_incomplete");
        }

        var now = DateTimeOffset.UtcNow;
        // An Administrator confirms from the Job detail without a scan, whoever holds the step or its handover stop on a
        // phone (2026-12-17: the demo stalled when the phone holding the stop was put away). Recorded as such.
        StopHandover? overriddenStop = null;
        if (adminOverride && source.Channel == ConfirmationSource.STAFF_APP && source.UserId is not null)
        {
            var stop = await ReadActiveHandoverStopAsync(job, cancellationToken);
            if (stop is not null && stop.Containers.Any(item => item.Step.Id == step.Id))
                overriddenStop = stop;
            var heldBy = ClaimIsLive(step, now) && step.ClaimedBy != source.UserId ? step.ClaimedBy : null;
            var stopHeldBy = overriddenStop?.OwnerAt(now, StopSettings) is { } stopOwner && stopOwner != source.UserId ? stopOwner : (Guid?)null;
            var why = "Confirmed by an Administrator from the web, without a scan"
                      + (heldBy is not null || stopHeldBy is not null ? ", over the person who held it" : string.Empty) + ".";
            source = source with { Note = string.IsNullOrWhiteSpace(source.Note) ? why : $"{why} {source.Note!.Trim()}" };
            step.ClaimedBy = null;
        }
        else
        {
            await EnsureLegacyHandoverAllowedAsync(job, step, now, requireStop || source.Channel == ConfirmationSource.ROBOT_BUTTON, cancellationToken);
            EnsureNotClaimedByAnother(step, source.UserId, now);
        }

        if (source.UserId is { } confirmer && step.ClaimedBy != confirmer)
        {
            // Confirming a step nobody holds claims it in the same write: two people at once, one wins.
            step.ClaimedBy = confirmer;
            step.ClaimedAt = now;
            step.ClaimVersion++;
        }

        var note = source.Note;
        var inspectionResult = InspectionResultFor(operation, source.InspectionResult, note);
        if (inspectionResult == "FAILED")
        {
            // A failed inspection takes that container off the Job and leaves it at the inspection point.
            return await FailAtInspectionAsync(job, task, step, workflowStep, containerId, source, now, transaction, cancellationToken);
        }

        if (inspectionResult == "PASSED" && containerId is { } passedId
            && RecordInspectionPass(job, step, passedId, source.UserId, now) > 0)
        {
            // Other containers on board still wait for their result: the step stays WAITING.
            await SaveAndPublishAsync(cancellationToken, transaction);
            return step;
        }
        var handoverType = operation switch
        {
            nameof(HumanActionCode.PICKUP_CONFIRM) => HandoverType.PICKUP,
            nameof(HumanActionCode.DROPOFF_CONFIRM) => HandoverType.DROPOFF,
            _ => (HandoverType?)null
        };

        PutawayDecision? putaway = null;
        JobContainer? putawayContainer = null;
        if (handoverType is { } type)
        {
            var expected = step.ResolvedInputs.TryGetValue("containerId", out var c) ? c.GetGuid() : Guid.Empty;
            if (containerId is null || containerId.Value != expected)
            {
                throw new DomainValidationException(
                    $"Confirmed container '{containerId}' is not the container of this step ('{expected}').",
                    "handover_container_mismatch");
            }

            await EnsureNoBlockingHandoverIssuesAsync(job.Id, [expected], cancellationToken);
            await EnsureScannedBarcodeMatchesAsync(source.ScannedBarcode, expected, cancellationToken, job, step.Id);
            if (type == HandoverType.PICKUP)
            {
                await EnsureRobotHasRoomAsync(job, cancellationToken);
                if (!string.IsNullOrWhiteSpace(source.LocationCode) || source.LevelNo is not null || !string.IsNullOrWhiteSpace(source.PutawayReason))
                {
                    throw new DomainValidationException("A shelf is scanned where a container is put away, not at a pickup.", "putaway_only_at_dropoff");
                }
            }

            // N7: the shelf it really went on (wrong shelf refused; a full shelf: the one used, with the reason).
            putaway = type == HandoverType.DROPOFF ? await CheckPutawayAsync(job, expected, source, cancellationToken) : null;
            var jobContainer = job.JobContainers.First(jc => jc.ContainerId == expected);
            putawayContainer = jobContainer;
            RecordHandover(job, step, jobContainer, type, source, now, putaway);
        }

        // WFX-05: REPORT_ISSUE has a real side effect. The issue is opened before the step completes; if that fails the
        // step stays WAITING and the caller gets the error. Idempotent on the step, so a retry reuses the same issue.
        Guid? issueId = null;
        if (operation == nameof(HumanActionCode.REPORT_ISSUE))
        {
            if (issueReporter is null)
            {
                throw new AppException("Issue reporting is not available.", 503, "issue_reporting_unavailable");
            }

            var stepContainer = step.ResolvedInputs.TryGetValue("containerId", out var sc) && sc.ValueKind == JsonValueKind.String
                ? sc.GetGuid()
                : (Guid?)null;
            issueId = await issueReporter.ReportFromStepAsync(
                new StepIssueDraft(
                    step.Id,
                    job.Id,
                    job.JobNo,
                    workflowStep.StepKey,
                    source.UserId,
                    AssignedRobot(job),
                    stepContainer,
                    string.IsNullOrWhiteSpace(note)
                        ? $"Reported at step \"{workflowStep.StepKey}\" of job {job.JobNo}."
                        : note.Trim()),
                cancellationToken);
        }

        CompleteHumanStep(job, task, step, workflowStep, source, now, issueId, inspectionResult);
        // The Administrator confirmed the last container of a stop a phone was holding: the stop is done (its claim and the
        // robot button armed for it no longer match anything).
        if (overriddenStop is not null && overriddenStop.Containers.All(item => item.Step.Status is JobStepStatus.COMPLETED or JobStepStatus.SKIPPED))
        {
            overriddenStop.StopTask.HandoverConfirmedAt ??= now;
            overriddenStop.StopTask.HandoverVersion++;
        }

        await SaveAndPublishAsync(cancellationToken, transaction);
        if (putaway is { Elsewhere: true } && putawayContainer is not null)
        {
            await ReportPutawayElsewhereAsync(job, putawayContainer, putaway, source.UserId, CancellationToken.None);
        }

        if (operation == nameof(HumanActionCode.CHARGE_CONNECT_CONFIRM) && AssignedRobot(job) is { } chargingRobot)
        {
            await StartChargingAsync(chargingRobot, job, cancellationToken);
        }

        if (handoverType.HasValue)
            await ContinueUnderJobLockAsync(job, CancellationToken.None);
        else
            await AdvanceAsync(job.Id, cancellationToken);
        return step;
    }

    private void RecordHandover(
        Job job, JobStep step, JobContainer container, HandoverType type, HumanConfirmationSource source, DateTimeOffset now,
        PutawayDecision? putaway = null)
    {
        var confirmation = new HandoverConfirmation
        {
            Id = Guid.NewGuid(),
            JobStepId = step.Id,
            ContainerId = container.ContainerId,
            ConfirmedBy = source.UserId,
            ConfirmationSource = source.Channel,
            ConfirmedByRobotId = source.RobotId,
            SourceMessageId = source.MessageId,
            HandoverType = type,
            ConfirmedAt = now,
            Note = string.IsNullOrWhiteSpace(source.Note) ? null : source.Note.Trim(),
            Evidence = string.IsNullOrWhiteSpace(source.ScannedBarcode) ? null : new()
            {
                ["scannedBarcode"] = JsonSerializer.SerializeToElement(source.ScannedBarcode.Trim())
            }
        };
        if (putaway is not null)
        {
            AddPutawayEvidence(confirmation, putaway);
        }

        db.HandoverConfirmations.Add(confirmation);

        SetContainerStatus(job, container, type == HandoverType.PICKUP ? JobContainerStatus.ONBOARD : JobContainerStatus.DELIVERED,
            now, confirmation);
    }

    private void CompleteHumanStep(
        Job job, JobTask task, JobStep step, WorkflowStep workflowStep, HumanConfirmationSource source,
        DateTimeOffset now, Guid? issueId = null, string? inspectionResult = null)
    {
        var kept = step.OutputValues
            .Where(kv => kv.Key is InspectionFailuresKey or InspectionPassedKey)
            .ToList();
        step.OutputValues = new Dictionary<string, JsonElement>
        {
            ["confirmed"] = JsonSerializer.SerializeToElement(true),
            ["issueId"] = issueId is { } openedIssue
                ? JsonSerializer.SerializeToElement(openedIssue)
                : JsonSerializer.SerializeToElement((object?)null),
            ["confirmedBy"] = source.UserId is { } uid
                ? JsonSerializer.SerializeToElement(uid)
                : JsonSerializer.SerializeToElement((object?)null),
            ["confirmationSource"] = JsonSerializer.SerializeToElement(source.Channel.ToString()),
            ["confirmedByRobotId"] = source.RobotId is { } rid
                ? JsonSerializer.SerializeToElement(rid)
                : JsonSerializer.SerializeToElement((object?)null),
            ["confirmedAt"] = JsonSerializer.SerializeToElement(now),
            ["note"] = JsonSerializer.SerializeToElement(source.Note ?? string.Empty)
        };
        if (!string.IsNullOrWhiteSpace(source.ScannedBarcode))
            step.OutputValues["scannedBarcode"] = JsonSerializer.SerializeToElement(source.ScannedBarcode.Trim());
        // INSPECTION_CONFIRM declares the output inspectionResult (PASSED / FAILED) in the step registry.
        if (inspectionResult is not null)
            step.OutputValues["inspectionResult"] = JsonSerializer.SerializeToElement(inspectionResult);
        foreach (var (key, value) in kept)
            step.OutputValues[key] = value;
        SetStepStatus(job, task, step, workflowStep.StepKey, JobStepStatus.COMPLETED, now);
        CompleteTaskIfDone(task);
    }

    // ------------------------------------------------------------------ recovery (WFX-04, FL-06)

    public const string PayloadTransferredCode = "payload_transferred";

    /// <summary>
    /// Holds the Job for a person. Cargo stays ONBOARD and the robot keeps what it occupies in traffic: nothing here
    /// releases a zone, because the robot may still be standing in it.
    /// </summary>
    /// <param name="faultCode">What stopped the robot when that is not <paramref name="code"/> (a person asked after a fault).</param>
    private async Task OpenRecoveryAsync(Job job, string code, string? message, DateTimeOffset now, CancellationToken cancellationToken,
        IDbContextTransaction? transaction = null, string? faultCode = null)
    {
        var fault = string.IsNullOrWhiteSpace(faultCode) ? code : faultCode;
        var workflowSteps = await db.WorkflowSteps.AsNoTracking()
            .Where(s => s.WorkflowTask.WorkflowId == job.WorkflowId)
            .ToDictionaryAsync(s => s.Id, cancellationToken);
        foreach (var (task, step) in OrderedSteps(job).Where(x => x.Step.StepType == StepType.MOVE && x.Step.Status == JobStepStatus.EXECUTING))
        {
            ReopenStep(job, task, step, workflowSteps[step.WorkflowStepId].StepKey, now);
        }

        job.Status = JobStatus.RUNNING; // the entity only enters recovery from a live state
        job.MarkRecoveryRequired(code, message);
        var robotId = AssignedRobot(job);
        var onBoard = job.JobContainers.Where(c => c.Status == JobContainerStatus.ONBOARD).Select(c => c.ContainerId).ToList();
        var opened = new JobRecoveryCase
        {
            Id = Guid.NewGuid(),
            JobId = job.Id,
            FromRobotId = robotId,
            Status = JobRecoveryStatuses.Open,
            Reason = code,
            ContainerIds = onBoard,
            CreatedAt = now,
            FaultErrorCode = fault.Length <= 100 ? fault : fault[..100]
        };
        await RecordFaultSnapshotAsync(opened, robotId, cancellationToken);
        db.JobRecoveryCases.Add(opened);
        RecordRecovery(job, opened, RecoveryEventKinds.Opened, detail: message ?? code);
        _pendingEvents.Add(new JobStatusChanged(job.Id, job.JobNo, job.Status.ToString(), robotId, code, job.MapVersionId));
        await SaveAndPublishAsync(cancellationToken, transaction);
        logger.LogWarning("Job {JobNo}: robot failed with {Count} container(s) on board; recovery required", job.JobNo, onBoard.Count);

        if (issueReporter is not null)
        {
            await issueReporter.ReportAsync(
                new SystemIssueDraft(
                    // One issue per case: a Job that fails twice gets two.
                    $"payload-recovery:{job.Id}:{opened.Id}",
                    job.Id,
                    job.JobNo,
                    null,
                    robotId,
                    onBoard.Count == 1 ? onBoard[0] : null,
                    $"The robot of job {job.JobNo} failed with {onBoard.Count} container(s) on board ({code}). "
                    + "Someone has to confirm where they are and transfer them.",
                    High: true),
                cancellationToken);
        }
    }

    /// <summary>
    /// A robot silent for longer than the grace period with its Job still live. With cargo: recovery. Without: the Job
    /// waits to be resumed on it or another robot (rules/02). Nothing here touches traffic.
    /// </summary>
    public async Task<int> HandleOfflineRobotsAsync(CancellationToken cancellationToken = default)
    {
        var grace = TimeSpan.FromSeconds(Math.Max(1, recoveryOptions?.Value.OfflineGraceSeconds ?? 120));
        var now = DateTimeOffset.UtcNow;
        if (mqttLink is { } link && !link.Steady(now))
        {
            return 0; // the Host may not hear the broker: an "offline" robot may be back already
        }
        var rows = await db.JobRobotAssignments.AsNoTracking()
            .Where(a => a.EndedAt == null)
            .Select(a => new { a.JobId, a.RobotId })
            .ToListAsync(cancellationToken);

        var handled = 0;
        FleetOutage? outage = null;
        foreach (var row in rows)
        {
            var robot = await fleet.GetRobotAsync(row.RobotId, cancellationToken);
            // Silent since its last message, but not before the Host could hear again (an outage of the Host's own link
            // is not time the robot was gone).
            var lastHeard = mqttLink is { } heardLink ? heardLink.SilentSince(robot?.LastTelemetryAt) : robot?.LastTelemetryAt;
            if (robot is null || robot.IsOnline || (lastHeard is { } last && now - last < grace))
            {
                continue;
            }

            var job = await LoadJobAsync(row.JobId, cancellationToken);
            var onBoard = job.JobContainers.Any(c => c.Status == JobContainerStatus.ONBOARD);
            if (job.Status is not (JobStatus.RUNNING or JobStatus.PAUSED) || (job.Status == JobStatus.PAUSED && !onBoard))
            {
                continue;
            }

            // N3: the whole fleet went off the network together: the network is down, not this robot. Nothing can rescue
            // anything, so no case and no hand-over: the trip stays paused and goes on when the robot is back.
            outage ??= await FleetOutageAsync(now, cancellationToken);
            if (outage is { } down)
            {
                await ReportFleetOutageAsync(job, robot, down, now, cancellationToken);
                continue;
            }

            if (onBoard)
            {
                await OpenRecoveryAsync(job, "robot_offline", $"Robot {robot.Code} has been offline for over {grace.TotalSeconds:F0} s.", now, cancellationToken);
            }
            else
            {
                var workflowSteps = await db.WorkflowSteps.AsNoTracking()
                    .Where(s => s.WorkflowTask.WorkflowId == job.WorkflowId)
                    .ToDictionaryAsync(s => s.Id, cancellationToken);
                foreach (var (task, step) in OrderedSteps(job).Where(x => x.Step.StepType == StepType.MOVE && x.Step.Status == JobStepStatus.EXECUTING))
                {
                    ReopenStep(job, task, step, workflowSteps[step.WorkflowStepId].StepKey, now);
                }

                job.Status = JobStatus.REASSIGNING;
                job.FailureCode = "robot_offline";
                job.FailureMessage = $"Robot {robot.Code} has been offline for over {grace.TotalSeconds:F0} s. Nothing is on board.";
                _pendingEvents.Add(new JobStatusChanged(job.Id, job.JobNo, job.Status.ToString(), robot.Id, job.FailureCode));
                await SaveAndPublishAsync(cancellationToken);
            }

            handled++;
        }

        return handled;
    }

    /// <summary>N3: every working robot went silent at about the same time (<see cref="Since"/>: the first of them).</summary>
    private sealed record FleetOutage(DateTimeOffset Since, IReadOnlyList<string> Robots);

    /// <summary>
    /// N3: the whole fleet (every enabled robot heard from in the last half hour, not in maintenance, at least two) is
    /// offline, and they went silent within <c>FleetOutageWindowSeconds</c> of each other. Null: robots fail one by one.
    /// </summary>
    private async Task<FleetOutage?> FleetOutageAsync(DateTimeOffset now, CancellationToken cancellationToken)
    {
        var window = recoveryOptions?.Value.FleetOutageWindowSeconds ?? 60;
        if (window <= 0) return null;
        var working = (await fleet.GetEnabledRobotsAsync(cancellationToken))
            .Where(r => r.Status != RobotStatus.MAINTENANCE && r.LastTelemetryAt is { } seen && now - seen < TimeSpan.FromMinutes(30))
            .ToList();
        if (working.Count < 2 || working.Any(r => r.IsOnline)) return null;
        var first = working.Min(r => r.LastTelemetryAt!.Value);
        var last = working.Max(r => r.LastTelemetryAt!.Value);
        return (last - first).TotalSeconds <= window ? new FleetOutage(first, working.Select(r => r.Code).OrderBy(c => c).ToList()) : null;
    }

    /// <summary>One alert per Job and outage, and one more if it lasts past <c>FleetOutageEscalateAfterSeconds</c>.</summary>
    private async Task ReportFleetOutageAsync(Job job, RobotSnapshot robot, FleetOutage outage, DateTimeOffset now, CancellationToken cancellationToken)
    {
        if (issueReporter is null) return;
        var lasted = now - outage.Since;
        var escalateAfter = recoveryOptions?.Value.FleetOutageEscalateAfterSeconds ?? 600;
        var key = $"fleet-outage:{job.Id}:{outage.Since.ToUnixTimeSeconds() / 60}";
        var robots = string.Join(", ", outage.Robots);
        await issueReporter.ReportAsync(new SystemIssueDraft(key, job.Id, job.JobNo, null, robot.Id, null,
            $"All robots ({robots}) lost the network together at {outage.Since:HH:mm:ss} UTC: Wi-Fi or the broker is down. "
            + $"Robot {robot.Code} stands still with the cargo of job {job.JobNo}; no payload recovery is opened during a fleet outage. "
            + "The trip goes on by itself when the robot is back online and localized. Check the Wi-Fi access point and the MQTT broker.",
            High: true), cancellationToken);
        if (escalateAfter > 0 && lasted.TotalSeconds >= escalateAfter)
        {
            await issueReporter.ReportAsync(new SystemIssueDraft(key + ":long", job.Id, job.JobNo, null, robot.Id, null,
                $"The fleet has been off the network for {lasted.TotalMinutes:F0} min ({robots}). Job {job.JobNo} still waits with its cargo on "
                + $"{robot.Code}. If the network cannot come back soon, an Administrator may open a payload recovery by hand.",
                High: true), cancellationToken);
        }

        logger.LogWarning("Fleet outage since {Since:O} ({Robots}): job {JobNo} on {Robot} waits, no recovery opened",
            outage.Since, robots, job.JobNo, robot.Code);
    }

    /// <summary>A robot back online this long (fresh telemetry) takes its paused trip with cargo up again by itself.</summary>
    public const double ReconnectSettleSeconds = 3;

    /// <summary>
    /// A robot that dropped off the network with cargo on board and is back (online, localized, not held, fresh
    /// telemetry): its Job, PAUSED by the lost command, resumes on it by itself. A robot that stays silent past the grace
    /// period gets a payload recovery instead (<see cref="HandleOfflineRobotsAsync"/>).
    /// </summary>
    /// <returns>How many Jobs were resumed.</returns>
    public async Task<int> ResumeJobsOfReconnectedRobotsAsync(CancellationToken cancellationToken = default)
    {
        var ids = await db.Jobs.AsNoTracking()
            .Where(j => j.Status == JobStatus.PAUSED && j.FailureCode != null
                        && ((RobotLostCodes.Contains(j.FailureCode) && j.JobContainers.Any(c => c.Status == JobContainerStatus.ONBOARD))
                            // N10: the Host restarted and missed the RESULT; the robot is fine, the trip stays with it.
                            || j.FailureCode == ResultLostCode))
            .Where(j => !db.JobRecoveryCases.Any(c => c.JobId == j.Id && c.ResolvedAt == null))
            .Select(j => j.Id)
            .ToListAsync(cancellationToken);
        var resumed = 0;
        var now = DateTimeOffset.UtcNow;
        foreach (var id in ids)
        {
            var job = await LoadJobAsync(id, cancellationToken);
            // N4: a robot that rebooted mid-trip comes back without a pose (NOT_LOCALIZED) and waits; people are told what
            // to do instead of watching a trip that silently stands still until the recovery give-up time.
            if (AssignedRobot(job) is { } lostId && await fleet.GetRobotAsync(lostId, cancellationToken) is { IsOnline: true } back
                && back.LocalizationStatus != LocalizationStatus.LOCALIZED
                && back.LastTelemetryAt is { } heard && (now - heard).TotalSeconds <= 5
                && issueReporter is not null)
            {
                await issueReporter.ReportAsync(new SystemIssueDraft($"relocalize-after-loss:{job.Id}:{lostId}", job.Id, job.JobNo, null, lostId, null,
                    $"Robot {back.Code} is back online ({job.FailureCode}) with the cargo of job {job.JobNo}, but it does not know where it "
                    + "is (not localized). Set its pose where it really stands (Localize on the map, never anywhere else); the trip "
                    + "goes on by itself once it is localized. If it cannot be localized, open a payload recovery.", High: true), cancellationToken);
            }

            if (AssignedRobot(job) is not { } robotId || await fleet.GetRobotAsync(robotId, cancellationToken) is not { } robot
                || !robot.IsOnline || robot.MotionHeld || robot.LocalizationStatus != LocalizationStatus.LOCALIZED
                || robot.LastTelemetryAt is not { } seen || (now - seen).TotalSeconds > 5
                || OrderedSteps(job).Select(x => x.Step).Where(st => st.ErrorCode is { } e && (RobotLostCodes.Contains(e) || e == ResultLostCode))
                    .Max(st => st.CompletedAt) is { } lostAt && (now - lostAt).TotalSeconds < ReconnectSettleSeconds)
            {
                continue;
            }

            try
            {
                // The system's own retry (robot back with its cargo): not a person resuming a robot fault, which only an
                // Administrator may (JobActionPolicy.RobotFaultReason); refused, the trip stood still for good.
                await ResumeAsync(job.Id, robotId, cancellationToken, actor: null, isAdministrator: true);
                resumed++;
                logger.LogWarning("Job {JobNo}: robot {Robot} is back online with its cargo; the trip goes on", job.JobNo, robot.Code);
            }
            catch (Exception refused) when (refused is AppException)
            {
                logger.LogInformation("Job {JobNo}: robot {Robot} back online, not resumed yet: {Reason}", job.JobNo, robot.Code, refused.Message);
            }
        }

        return resumed;
    }

    /// <summary>Codes a Job stops with when its robot dropped off the network while a command was out.</summary>
    private static readonly string[] RobotLostCodes = ["ROBOT_OFFLINE", "robot_offline", "ROBOT_RESTARTED"];

    /// <summary>N10: a NAVIGATE whose RESULT was lost while the Host was down (Fleet RobotCommandTimeoutMonitor).</summary>
    public const string ResultLostCode = "COMMAND_RESULT_LOST";

    public const string RequeuedAfterRobotLost = "requeued_after_robot_lost";

    /// <summary>
    /// Multi-robot dispatch: a trip whose robot was lost goes back to the queue, so any free robot (or the same one
    /// once it is back) takes it. Only trips with nothing on board: cargo on a lost robot is a recovery for a person.
    /// Candidates: REASSIGNING Jobs, and PAUSED Jobs stopped by ROBOT_OFFLINE. The steps of the current stop start
    /// again (the next robot drives there first); confirmations already given stay done.
    /// </summary>
    /// <returns>How many Jobs went back to the queue.</returns>
    public async Task<int> RequeueTripsOfLostRobotsAsync(CancellationToken cancellationToken = default)
    {
        if (recoveryOptions?.Value.AutoRequeueWithoutCargo == false)
        {
            return 0;
        }

        var ids = await db.Jobs.AsNoTracking()
            .Where(j => j.Status == JobStatus.REASSIGNING
                        || (j.Status == JobStatus.PAUSED && j.FailureCode != null && RobotLostCodes.Contains(j.FailureCode)))
            .Where(j => !j.JobContainers.Any(c => c.Status == JobContainerStatus.ONBOARD))
            .Where(j => !db.JobRecoveryCases.Any(c => c.JobId == j.Id && c.ResolvedAt == null))
            .OrderBy(j => j.JobNo)
            .Select(j => j.Id)
            .ToListAsync(cancellationToken);

        var requeued = 0;
        foreach (var id in ids)
        {
            var job = await LoadJobAsync(id, cancellationToken);
            if (job.JobContainers.Any(c => c.Status == JobContainerStatus.ONBOARD))
            {
                continue;
            }

            var lostRobot = AssignedRobot(job);
            var lostCode = lostRobot is { } rid ? (await fleet.GetRobotAsync(rid, cancellationToken))?.Code : null;
            var why = job.FailureCode;
            await RequeueJobAsync(job, $"{RequeuedAfterRobotLost}: robot {lostCode ?? "?"} was lost ({why ?? "reassign"}); waiting for a free robot.",
                null, cancellationToken);
            logger.LogWarning(
                "Job {JobNo}: robot {RobotCode} lost ({Reason}) with nothing on board; back in the queue for the next free robot",
                job.JobNo, lostCode, why);
            requeued++;
        }

        return requeued;
    }

    /// <summary>
    /// The Job (nothing on board) goes back to the queue for the next robot: its open steps start again (the current
    /// stop's MOVE too: the next robot stands somewhere else), confirmations already given stay done, its robot lets go.
    /// <paramref name="excludeRobotId"/>: the robot it is taken from is not chosen for it again by the system.
    /// </summary>
    private async Task RequeueJobAsync(Job job, string blockingReason, Guid? excludeRobotId, CancellationToken cancellationToken)
    {
        var lostRobot = AssignedRobot(job);
        var now = DateTimeOffset.UtcNow;
        var workflowSteps = await db.WorkflowSteps.AsNoTracking()
            .Where(s => s.WorkflowTask.WorkflowId == job.WorkflowId)
            .ToDictionaryAsync(s => s.Id, cancellationToken);

        foreach (var (task, step) in OrderedSteps(job)
                     .Where(x => x.Step.Status is JobStepStatus.FAILED or JobStepStatus.CANCELLED
                                 or JobStepStatus.EXECUTING or JobStepStatus.WAITING or JobStepStatus.PAUSED))
        {
            ReopenStep(job, task, step, workflowSteps[step.WorkflowStepId].StepKey, now);
        }

        ReopenCurrentStopMove(job, workflowSteps, now);

        foreach (var task in job.JobTasks.Where(t => t.Status == JobTaskStatus.FAILED
                                                    || (t.Status == JobTaskStatus.RUNNING && t.JobSteps.All(s => s.Status == JobStepStatus.PENDING))))
        {
            task.Status = task.JobSteps.Any(s => s.Status == JobStepStatus.COMPLETED) ? JobTaskStatus.RUNNING : JobTaskStatus.PENDING;
            task.CompletedAt = null;
            task.FailureCode = null;
        }

        foreach (var container in job.JobContainers.Where(c => c.Status == JobContainerStatus.ASSIGNED))
        {
            SetContainerStatus(job, container, JobContainerStatus.PENDING, now);
        }

        var context = new Dictionary<string, JsonElement>(job.ContextValues);
        context.Remove(AssignedRobotKey);
        if (excludeRobotId is { } excluded) context[ReassignedFromKey] = JsonSerializer.SerializeToElement(excluded);
        job.ContextValues = context;
        job.Status = JobStatus.QUEUED;
        job.QueuedAt ??= now;
        job.FailureCode = null;
        job.FailureMessage = null;
        job.BlockingReason = blockingReason;
        _pendingEvents.Add(new JobStatusChanged(job.Id, job.JobNo, job.Status.ToString(), lostRobot, RequeuedAfterRobotLost));
        await SaveAndPublishAsync(cancellationToken);
    }

    /// <summary>
    /// The current stop was reached by the lost robot: the next robot is somewhere else, so its MOVE runs again.
    /// Confirmations already given at that stop stay done.
    /// </summary>
    private void ReopenCurrentStopMove(Job job, IReadOnlyDictionary<Guid, WorkflowStep> workflowSteps, DateTimeOffset now)
    {
        var current = job.JobTasks.OrderBy(t => t.SequenceNo)
            .FirstOrDefault(t => t.JobSteps.Any(s => s.Status is not (JobStepStatus.COMPLETED or JobStepStatus.SKIPPED)));
        if (current is null || !current.ContextValues.TryGetValue("stopSequenceNo", out var stopNo))
        {
            return;
        }

        var stopTasks = job.JobTasks.OrderBy(t => t.SequenceNo)
            .Where(t => t.ContextValues.TryGetValue("stopSequenceNo", out var n) && n.GetRawText() == stopNo.GetRawText())
            .ToList();
        var move = stopTasks.SelectMany(t => t.JobSteps.Select(s => (Task: t, Step: s)))
            .LastOrDefault(x => x.Step.StepType == StepType.MOVE && x.Step.Status == JobStepStatus.COMPLETED);
        if (move.Step is null)
        {
            return;
        }

        ReopenStep(job, move.Task, move.Step, workflowSteps[move.Step.WorkflowStepId].StepKey, now);
        move.Task.Status = JobTaskStatus.RUNNING;
        move.Task.CompletedAt = null;
    }

    private async Task<(Job Job, JobRecoveryCase Case)> LoadRecoveryAsync(Guid jobId, CancellationToken cancellationToken)
    {
        var job = await LoadJobAsync(jobId, cancellationToken);
        if (job.Status != JobStatus.RECOVERY_REQUIRED)
        {
            throw new ConflictException($"Job {job.JobNo} is {job.Status}, not RECOVERY_REQUIRED.", "job_not_in_recovery");
        }

        var recovery = await db.JobRecoveryCases.FirstOrDefaultAsync(c => c.JobId == jobId && c.ResolvedAt == null, cancellationToken)
            ?? throw new ConflictException($"Job {job.JobNo} has no open recovery.", "job_not_in_recovery");
        return (job, recovery);
    }

    /// <summary>
    /// Sends a second robot to a safe endpoint. It goes through traffic like any MOVE, as a step of this Job: its result
    /// comes back the usual way. It holds no assignment yet: the Job stays with the first robot until a person says the
    /// cargo moved. It counts as busy meanwhile.
    /// </summary>
    /// <param name="robotId">
    /// The robot a person names; null: the system chooses (the dispatcher sends one as soon as one is free). A named robot
    /// that is only busy for now is waited for.
    /// </param>
    /// <param name="endpointId">The transfer point; null: the best free queue / parking point, chosen when the robot is sent.</param>
    /// <param name="plan">The dispatcher's decision when it sends the robot (access is null then).</param>
    public async Task<JobRecoveryCase> AssignRecoveryRobotAsync(
        Guid jobId, Guid? robotId, Guid? endpointId, CancellationToken cancellationToken = default, RecoveryCaseAccess? access = null,
        PlannedDispatch? plan = null)
    {
        await DispatchGate.WaitAsync(cancellationToken);
        try
        {
            return await AssignRecoveryRobotCoreAsync(jobId, robotId, endpointId, access, plan, cancellationToken);
        }
        finally
        {
            DispatchGate.Release();
        }
    }

    private async Task<JobRecoveryCase> AssignRecoveryRobotCoreAsync(
        Guid jobId, Guid? requestedRobotId, Guid? requestedEndpointId, RecoveryCaseAccess? access, PlannedDispatch? plan,
        CancellationToken cancellationToken)
    {
        await using var transaction = await JobWriteLock.AcquireAsync(db, jobId, cancellationToken);
        var (job, recovery) = await LoadRecoveryAsync(jobId, cancellationToken);
        // The dispatcher acts on the system's (or an Administrator's) request: it does not hold the case itself.
        if (plan is null) EnsureRecoveryOwner(recovery, access);
        // Endpoints always say the role; a caller inside the system (no role) keeps the claim rule above.
        if (plan is null && access is { Role: not null, ByAdmin: false })
            throw new AppException("The system chooses the rescue robot; only an administrator may name one.", 403, "recovery_robot_by_system");
        if (access is not null || plan is not null) await EnsureRecoveryRequestsActiveAsync(job, cancellationToken);
        if (recovery.Status != JobRecoveryStatuses.Open)
        {
            throw new ConflictException("A robot is already on its way for this recovery.", "recovery_target_assigned");
        }

        if (plan is not null && recovery.RescueMode is null)
        {
            throw new ConflictException("Nobody asked for a second robot (any more).", "recovery_not_requested");
        }

        if (requestedRobotId == recovery.FromRobotId)
        {
            throw new DomainValidationException("That is the robot that failed: send another robot.", "recovery_same_robot");
        }

        // The second robot comes only once a technician secured the failed one (cases opened before phases: as before).
        if (RecoveryRequiresSourceSecured && recovery.Phase is not null && recovery.SourceSecuredAt is null)
        {
            throw new ConflictException("A technician has to assess the failed robot and confirm it is secured first.",
                "recovery_source_not_secured");
        }

        if (requestedEndpointId is { } chosenPoint && chosenPoint == recovery.SourceEndpointId)
        {
            throw new DomainValidationException("The failed robot stands there: choose another place.", "recovery_point_unsuitable");
        }

        // A person asks for the second robot: the system chooses it, or the named one is waited for while it is busy.
        if (access is not null)
        {
            if (requestedRobotId is null)
            {
                RequestRescue(recovery, RescueModes.System, null, requestedEndpointId, access.Actor);
                await SaveAndPublishAsync(cancellationToken, transaction);
                logger.LogInformation("Job {JobNo}: recovery robot to be chosen by the system", job.JobNo);
                return recovery;
            }

            var (named, _) = await EvaluateRescueAsync(job, recovery, requestedEndpointId, cancellationToken);
            if (named.FirstOrDefault(c => c.RobotId == requestedRobotId) is { Eligible: false } waiting
                && waiting.Reasons.All(DispatchReasons.IsWaitable))
            {
                RequestRescue(recovery, RescueModes.Robot, requestedRobotId, requestedEndpointId, access.Actor);
                RecordRecovery(job, recovery, RecoveryEventKinds.RobotOverridden, access,
                    $"{waiting.RobotCode}: waited for ({string.Join(", ", waiting.Reasons)})");
                await SaveAndPublishAsync(cancellationToken, transaction);
                logger.LogInformation("Job {JobNo}: recovery waits for robot {Robot} ({Reasons})", job.JobNo, waiting.RobotCode,
                    string.Join(", ", waiting.Reasons));
                return recovery;
            }

        }

        var robotId = requestedRobotId ?? throw new DomainValidationException("Name the robot to send.", "robot_required");
        var endpointId = requestedEndpointId ?? recovery.RescueEndpointId
            ?? (await RecoveryEndpointCandidatesAsync(job, recovery, forSource: false, cancellationToken)).FirstOrDefault(c => c.Unsuitable is null)?.EndpointId
            ?? throw new ConflictException("No free queue or parking point to bring the cargo to.", "recovery_no_free_point");

        var robot = await fleet.GetRobotAsync(robotId, cancellationToken)
            ?? throw new NotFoundException($"Robot '{robotId}' was not found.", "robot_not_found");
        var busy = await RobotsBusyWithOtherJobsAsync(job.Id, cancellationToken);
        // FL-08: a robot only on its way to parking takes the rescue like any Job (lab 2026-11-29: RBT-001, sent home after
        // being called back, was refused "not available EXECUTING" until it stood at PARKING-A). StartMoveAsync waits for
        // its return to end before the recovery NAVIGATE goes out.
        var returningToPark = (await fleet.GetPositioningRobotIdsAsync(cancellationToken)).Contains(robot.Id);
        EnsureRobotCanTakeJob(robot, job, busy, returningToPark);
        EnsureRobotLocalized(robot, DateTimeOffset.UtcNow);
        await EnsureRecoveryRobotReadyAsync(job, robot, busy, strict: access is not null, cancellationToken, recovery.TripContainerIds);
        var pose = await navigation.GetEndpointPoseAsync(endpointId, cancellationToken);
        if (pose is not { IsEnabled: true } || pose.MapVersionId != job.MapVersionId)
        {
            throw new DomainValidationException("That endpoint is disabled or on another map.", "recovery_endpoint_invalid");
        }

        var moveDefinition = await db.WorkflowSteps.AsNoTracking()
            .Where(s => s.WorkflowTask.WorkflowId == job.WorkflowId && s.StepType == StepType.MOVE)
            .OrderBy(s => s.SequenceNo)
            .FirstOrDefaultAsync(cancellationToken)
            ?? throw new ConflictException("This workflow has no MOVE to send a robot with.", "recovery_no_move_step");

        var now = DateTimeOffset.UtcNow;
        var task = new JobTask
        {
            Id = Guid.NewGuid(),
            JobId = job.Id,
            WorkflowTaskId = moveDefinition.WorkflowTaskId,
            SequenceNo = job.JobTasks.Min(t => t.SequenceNo) - 1,
            Status = JobTaskStatus.RUNNING,
            StartedAt = now,
            ContextValues = new Dictionary<string, JsonElement>
            {
                ["executionScope"] = JsonSerializer.SerializeToElement("RECOVERY"),
                ["stopEndpointId"] = JsonSerializer.SerializeToElement(endpointId)
            }
        };
        var step = new JobStep
        {
            Id = Guid.NewGuid(),
            JobTaskId = task.Id,
            WorkflowStepId = moveDefinition.Id,
            SequenceNo = 1,
            StepType = StepType.MOVE,
            Status = JobStepStatus.PENDING,
            TargetEndpointId = endpointId,
            ResolvedInputs = new Dictionary<string, JsonElement>
            {
                ["robotId"] = JsonSerializer.SerializeToElement(robotId),
                ["targetEndpointId"] = JsonSerializer.SerializeToElement(endpointId)
            },
            StartedAt = now
        };
        task.JobSteps.Add(step);
        db.JobTasks.Add(task);
        RescuersCalledBack.TryRemove(robotId, out _);
        if (access is not null)
        {
            // A person named this robot and it was free: recorded as named (a failed trip is theirs to choose again).
            recovery.RescueMode = RescueModes.Robot;
            recovery.RescueRobotId = robotId;
            recovery.RescueEndpointId = requestedEndpointId;
            recovery.RescueRequestedBy = access.Actor;
            recovery.RescueRequestedAt = now;
        }

        recovery.Status = JobRecoveryStatuses.TargetAssigned;
        recovery.ToRobotId = robotId;
        recovery.RecoveryEndpointId = endpointId;
        recovery.MoveStepId = step.Id;
        if (recovery.Phase is not null) recovery.Phase = RecoveryPhases.TargetEnRoute;
        // A robot is on its way: nothing waits any more, and a "no robot / no point" exception is over.
        recovery.WaitingReason = null;
        recovery.WaitingSince = null;
        if (recovery.ExceptionKind is RecoveryExceptions.NoRobot or RecoveryExceptions.NoPoint or RecoveryExceptions.Capacity)
        {
            recovery.ExceptionKind = null;
            recovery.EscalatedAt = null;
        }
        if (access is not null)
            RecordRecovery(job, recovery, RecoveryEventKinds.RobotOverridden, access, $"{robot.Code} sent now");
        RecordRecovery(job, recovery, RecoveryEventKinds.RescuerDispatched, access?.ByAdmin == true ? access : null,
            $"{robot.Code} to the transfer point");
        recovery.Version++;
        await SaveAndPublishAsync(cancellationToken, transaction);

        // The assignment and MOVE step are durable. Complete the dispatch even if the caller loses the response.
        cancellationToken = CancellationToken.None;
        await StartMoveAsync(job, task, step, moveDefinition.StepKey, cancellationToken);
        if (step.Status == JobStepStatus.FAILED)
        {
            var problem = step.ErrorMessage;
            step.Status = JobStepStatus.SKIPPED;
            task.Status = JobTaskStatus.SKIPPED;
            recovery.Status = JobRecoveryStatuses.Open;
            recovery.ToRobotId = null;
            recovery.RecoveryEndpointId = null;
            recovery.MoveStepId = null;
            if (recovery.Phase is not null) recovery.Phase = RecoveryPhases.SourceSecured;
            // The Administrator who named it hears the refusal; the system chooses again meanwhile.
            if (access is not null) RequestRescue(recovery, RescueModes.System, null, null, null);
            RecordRecovery(job, recovery, RecoveryEventKinds.RescuerFailed, detail: $"{robot.Code} could not be sent: {problem}");
            await StopAfterTooManyRescueFailuresAsync(job, recovery, cancellationToken);
            recovery.Version++;
            await SaveAndPublishAsync(cancellationToken);
            throw new ConflictException($"Robot {robot.Code} could not be sent: {problem}", "recovery_move_failed");
        }

        await SaveAndPublishAsync(cancellationToken);
        var (candidates, _) = plan is null ? await EvaluateRescueAsync(job, recovery, endpointId, cancellationToken) : (plan.Candidates, (Guid?)endpointId);
        await fleet.RecordDispatchDecisionAsync(
            new DispatchDecisionRecord(job.Id, robot.Id, DispatchTriggers.Recovery, access?.Actor ?? recovery.RescueRequestedBy, null,
                plan?.Candidates ?? WithOutcomes(candidates, robot.Id))
            {
                Source = plan?.Source ?? DispatchSources.Operator,
                Explanation = plan?.Explanation ?? OperatorExplanation(access?.Actor, DispatchExplanations.Operator),
                Alternatives = plan?.Alternatives
            },
            cancellationToken);
        return recovery;
    }

    /// <param name="actor">The person who asked; null: the system.</param>
    private static void RequestRescue(JobRecoveryCase recovery, string mode, Guid? robotId, Guid? endpointId, Guid? actor)
    {
        recovery.RescueMode = mode;
        recovery.RescueRobotId = robotId;
        recovery.RescueEndpointId = endpointId;
        recovery.RescueRequestedBy = actor;
        recovery.RescueRequestedAt = DateTimeOffset.UtcNow;
        recovery.Version++;
    }

    /// <summary>
    /// The robots for the second trip of a recovery, scored to the transfer point (the one asked for, else the best free
    /// queue / parking point), without the failed robot; and that point.
    /// </summary>
    public async Task<(IReadOnlyList<DispatchCandidate> Candidates, Guid? EndpointId)> EvaluateRescueAsync(
        Job job, JobRecoveryCase recovery, Guid? endpointId, CancellationToken cancellationToken)
    {
        var point = endpointId ?? recovery.RescueEndpointId
            ?? (await RecoveryEndpointCandidatesAsync(job, recovery, forSource: false, cancellationToken)).FirstOrDefault(c => c.Unsuitable is null)?.EndpointId;
        var pose = point is { } id ? await navigation.GetEndpointPoseAsync(id, cancellationToken) : null;
        var busy = await RobotsBusyWithOtherJobsAsync(job.Id, cancellationToken);
        var candidates = await EvaluateRecoveryDispatchAsync(job, busy, cancellationToken, pose?.X, pose?.Y, recovery.TripContainerIds);
        return (candidates.Where(c => c.RobotId != recovery.FromRobotId).ToList(), point);
    }

    /// <summary>Calls back the robot that was on its way, so another can be sent or the first resumed.</summary>
    public async Task<JobRecoveryCase> UnassignRecoveryRobotAsync(
        Guid jobId, CancellationToken cancellationToken = default, RecoveryCaseAccess? access = null)
    {
        await DispatchGate.WaitAsync(cancellationToken);
        try
        {
            return await UnassignRecoveryRobotCoreAsync(jobId, access, cancellationToken);
        }
        finally
        {
            DispatchGate.Release();
        }
    }

    private async Task<JobRecoveryCase> UnassignRecoveryRobotCoreAsync(
        Guid jobId, RecoveryCaseAccess? access, CancellationToken cancellationToken)
    {
        await using var transaction = await JobWriteLock.AcquireAsync(db, jobId, cancellationToken);
        var (job, recovery) = await LoadRecoveryAsync(jobId, cancellationToken);
        EnsureRecoveryOwner(recovery, access);
        // Still waiting for a named busy robot: back to the system's choice.
        if (recovery.Status == JobRecoveryStatuses.Open && recovery.RescueMode is not null)
        {
            RequestRescue(recovery, RescueModes.System, null, null, null);
            RecordRecovery(job, recovery, RecoveryEventKinds.OverrideCleared, access);
            await SaveAndPublishAsync(cancellationToken, transaction);
            return recovery;
        }

        if (recovery.Status != JobRecoveryStatuses.TargetAssigned)
        {
            throw new ConflictException("No robot is on its way for this recovery.", "recovery_no_target");
        }

        if (recovery.ButtonArmId is not null)
            throw new ConflictException("Review the transfer in progress before calling the robot back.", "recovery_button_armed");

        await EndRecoveryMoveAsync(job, recovery, cancellationToken);
        // Called back, it stops where it is for a while instead of heading home at once: staff usually send it again,
        // to another point (lab 2026-11-29: RBT-001 went home, to the parking place the failed robot stood on).
        if (recovery.ToRobotId is { } calledBack)
            RescuersCalledBack[calledBack] = DateTimeOffset.UtcNow.AddSeconds(RescuerCalledBackHoldSeconds);
        // The system chooses the next robot (an Administrator may name one again).
        RequestRescue(recovery, RescueModes.System, null, null, null);
        RecordRecovery(job, recovery, RecoveryEventKinds.RescuerRecalled, access);
        recovery.Status = JobRecoveryStatuses.Open;
        recovery.ToRobotId = null;
        recovery.RecoveryEndpointId = null;
        recovery.MoveStepId = null;
        if (recovery.Phase is not null)
            recovery.Phase = recovery.SourceSecuredAt is not null ? RecoveryPhases.SourceSecured : RecoveryPhases.Assessed;
        recovery.Version++;
        await SaveAndPublishAsync(cancellationToken, transaction);
        return recovery;
    }

    /// <summary>
    /// CA-19: the request was cancelled mid-recovery. No robot is sent for this cargo any more: the request for a rescue
    /// robot is dropped (the dispatcher planned a robot for it every tick, then was refused) and a robot on its way is
    /// called back (the transfer would be refused on arrival). An administrator decides; WAIT_FOR_ROBOT asks again when
    /// cargo of a request still running is on the case. A transfer staff already started (button armed) is left alone.
    /// </summary>
    private async Task StopRescueForCancelledRequestAsync(Job job, JobRecoveryCase recovery, CancellationToken cancellationToken)
    {
        if (recovery.Status == JobRecoveryStatuses.TargetAssigned && recovery.ButtonArmId is null)
        {
            await EndRecoveryMoveAsync(job, recovery, cancellationToken);
            if (recovery.ToRobotId is { } calledBack)
                RescuersCalledBack[calledBack] = DateTimeOffset.UtcNow.AddSeconds(RescuerCalledBackHoldSeconds);
            recovery.Status = JobRecoveryStatuses.Open;
            recovery.ToRobotId = null;
            recovery.RecoveryEndpointId = null;
            recovery.MoveStepId = null;
            if (recovery.Phase is not null)
                recovery.Phase = recovery.SourceSecuredAt is not null ? RecoveryPhases.SourceSecured : RecoveryPhases.Assessed;
            RecordRecovery(job, recovery, RecoveryEventKinds.RescuerRecalled, detail: "The transport request was cancelled");
        }

        if (recovery.Status == JobRecoveryStatuses.Open)
        {
            ClearRescueRequest(recovery);
            recovery.WaitingReason = null;
            recovery.WaitingSince = null;
        }
    }

    /// <summary>A finished recovery move stays as history; one still running is stopped; neither is run again on resume.</summary>
    private async Task EndRecoveryMoveAsync(Job job, JobRecoveryCase recovery, CancellationToken cancellationToken)
    {
        var entry = OrderedSteps(job).FirstOrDefault(x => x.Step.Id == recovery.MoveStepId);
        if (entry.Step is null || entry.Step.Status == JobStepStatus.COMPLETED)
        {
            return;
        }

        if (entry.Step.Status == JobStepStatus.EXECUTING
            && recovery.ToRobotId is { } robotId
            && entry.Step.OutputValues.TryGetValue(RobotCommandIdKey, out var command)
            && command.ValueKind == JsonValueKind.String)
        {
            await fleet.CancelNavigationAsync(robotId, command.GetGuid(), cancellationToken);
        }

        entry.Step.Status = JobStepStatus.SKIPPED;
        entry.Task.Status = JobTaskStatus.SKIPPED;
    }

    /// <summary>
    /// A person saw the cargo move to the second robot. In one transaction the Job changes robot and the case closes, so
    /// no Container ever has two robots. The Job then waits PAUSED: an operator resumes it, and it continues to its
    /// original destination. Refused until the second robot has arrived.
    /// </summary>
    public Task<JobRecoveryCase> ConfirmRecoveryTransferAsync(
        Guid jobId,
        IReadOnlyCollection<Guid> containerIds,
        Guid confirmedBy,
        string? note,
        CancellationToken cancellationToken = default,
        RecoveryCaseAccess? access = null,
        Guid? expectedRobotId = null,
        IReadOnlyList<HandoverStopScan>? scans = null) =>
        ConfirmRecoveryTransferCoreAsync(jobId, containerIds, confirmedBy, note, access, expectedRobotId, scans, null, cancellationToken);

    private async Task<JobRecoveryCase> ConfirmRecoveryTransferCoreAsync(
        Guid jobId, IReadOnlyCollection<Guid> containerIds, Guid? confirmedBy, string? note, RecoveryCaseAccess? access,
        Guid? expectedRobotId, IReadOnlyList<HandoverStopScan>? scans, RobotInteractionConfirmed? button, CancellationToken cancellationToken)
    {
        await using var transaction = await JobWriteLock.AcquireAsync(db, jobId, cancellationToken);
        if (access is not null && await FindConfirmedRecoveryAsync(jobId, access, expectedRobotId, cancellationToken) is { } confirmed)
            return confirmed;
        if (button?.RecoveryTransfer is { } repeat && await db.JobRecoveryCases.AsNoTracking().SingleOrDefaultAsync(item =>
            item.JobId == jobId && item.Id == repeat.Id && item.Status == JobRecoveryStatuses.Transferred
            && item.Version - 1 == repeat.Version && item.ButtonArmId == button.RequestMessageId
            && item.ConfirmedByRobotId == button.RobotId && item.ButtonConfirmationMessageId == button.MessageId, cancellationToken) is { } transferred)
            return transferred;

        var (job, recovery) = await LoadRecoveryAsync(jobId, cancellationToken);
        if (button is null)
            EnsureRecoveryOwner(recovery, access);
        else if (button.RecoveryTransfer is not { } attempt || recovery.Id != attempt.Id || recovery.Version != attempt.Version
            || recovery.ClaimedBy is null || recovery.ButtonArmId is null || recovery.ButtonArmId != button.RequestMessageId
            || recovery.ToRobotId != button.RobotId || recovery.MoveStepId != button.JobStepId
            || recovery.RecoveryEndpointId != button.EndpointId || recovery.ContainerIds.FirstOrDefault() != button.ContainerId
            || button.InteractionType != RobotRecoveryTransfer.InteractionType)
            throw new ConflictException("This button message does not match the armed recovery.", "interaction_arm_changed");

        if (recovery.Status != JobRecoveryStatuses.TargetAssigned || recovery.ToRobotId is not { } target)
        {
            throw new ConflictException("Send a robot first.", "recovery_no_target");
        }

        var arrived = OrderedSteps(job).Any(x => x.Step.Id == recovery.MoveStepId && x.Step.Status == JobStepStatus.COMPLETED);
        if (!arrived)
        {
            throw new ConflictException("The robot has not reached the recovery endpoint yet.", "recovery_robot_not_arrived");
        }

        if (await HasOpenDiscrepancyAsync(recovery.Id, cancellationToken))
            throw new ConflictException("A container is reported missing or damaged: wait for the administrator's decision.", "recovery_exception_open");
        var onBoard = job.JobContainers.Where(c => c.Status == JobContainerStatus.ONBOARD).Select(c => c.ContainerId).ToHashSet();
        if (!onBoard.SetEquals(recovery.ContainerIds) || (access is null && button is null && !onBoard.SetEquals(containerIds)))
        {
            throw new DomainValidationException("Name exactly the containers that were on the robot.", "recovery_containers_mismatch");
        }

        // A split trip loads only its own containers; the rest goes on in a continuation Job of the same request.
        var trip = recovery.TripContainerIds is { Count: > 0 } planned ? planned.ToHashSet() : onBoard;
        if (access is not null || button is not null)
            await VerifyRecoveryTransferAsync(job, recovery, target, expectedRobotId, trip, scans, cancellationToken, verifiedScans: button is not null);

        var now = DateTimeOffset.UtcNow;
        if (!ReferenceEquals(trip, onBoard))
            await SplitRemainderAsync(job, recovery, trip, await RecoveryCustodyAsync(recovery, cancellationToken), now, cancellationToken);
        await RecordLoadOnRecoveryRobotAsync(recovery, target, confirmedBy ?? button?.RobotId, now, cancellationToken);
        job.ContextValues = new Dictionary<string, JsonElement>(job.ContextValues)
        {
            [AssignedRobotKey] = JsonSerializer.SerializeToElement(target)
        };
        job.Status = JobStatus.PAUSED;
        job.FailureCode = PayloadTransferredCode;
        job.FailureMessage = "The cargo is on the new robot. Resume the Job to continue to its destination.";
        recovery.Status = JobRecoveryStatuses.Transferred;
        recovery.ConfirmedBy = confirmedBy;
        recovery.ConfirmedByRobotId = button?.RobotId;
        recovery.ButtonConfirmationMessageId = button?.MessageId;
        recovery.ConfirmedAt = now;
        recovery.Note = string.IsNullOrWhiteSpace(note) ? null : note.Trim();
        recovery.ResolvedAt = now;
        recovery.Version++;
        RecordRecovery(job, recovery, RecoveryEventKinds.Transferred, access, $"{recovery.ContainerIds.Count} container(s) on the rescue robot",
            actor: confirmedBy);
        _pendingEvents.Add(new JobStatusChanged(job.Id, job.JobNo, job.Status.ToString(), target, job.FailureCode));
        await SaveAndPublishAsync(cancellationToken, transaction);
        return recovery;
    }

    // ------------------------------------------------------------------ claims (WH-03)

    public const string HumanTaskClaimedCode = "human_task_claimed";

    private static bool ClaimIsLive(JobStep step, DateTimeOffset now) =>
        step.ClaimedBy is not null && step.ClaimExpiresAt > now;

    /// <summary>A person may act unless someone else holds a live claim. The robot button has no person behind it, so any live claim stops it.</summary>
    private static void EnsureNotClaimedByAnother(JobStep step, Guid? actor, DateTimeOffset now)
    {
        if (ClaimIsLive(step, now) && step.ClaimedBy != actor)
        {
            throw new ConflictException("Someone else is handling this step.", HumanTaskClaimedCode);
        }
    }

    /// <summary>
    /// The inspection result belongs to INSPECTION_CONFIRM only: required there (PASSED or FAILED, a failure with a
    /// reason), refused on every other step so a result is never recorded where nothing reads it.
    /// </summary>
    public static string? InspectionResultFor(string operation, string? result, string? note)
    {
        var value = string.IsNullOrWhiteSpace(result) ? null : result.Trim().ToUpperInvariant();
        if (operation != nameof(HumanActionCode.INSPECTION_CONFIRM))
        {
            return value is null ? null : throw new DomainValidationException(
                "An inspection result can only be given on an inspection step.", "inspection_result_not_allowed");
        }
        if (value is not ("PASSED" or "FAILED"))
            throw new DomainValidationException("Choose PASSED or FAILED for the inspection.", "inspection_result_required");
        if (value == "FAILED" && string.IsNullOrWhiteSpace(note))
            throw new DomainValidationException("Say why the inspection failed.", "inspection_failure_reason_required");
        return value;
    }

    private async Task EnsureScannedBarcodeMatchesAsync(
        string? scanned, Guid expected, CancellationToken cancellationToken, Job? job = null, Guid? stepId = null)
    {
        if (string.IsNullOrWhiteSpace(scanned))
        {
            return;
        }

        var container = warehouse is null ? null : (await warehouse.GetContainersAsync([expected], cancellationToken)).FirstOrDefault();
        if (container is null || !string.Equals(container.Barcode, scanned.Trim(), StringComparison.OrdinalIgnoreCase))
        {
            if (job is not null && stepId is { } sid)
            {
                // Evidence of the wrong scan: the refusal below rolls the confirmation back, the event stays.
                try
                {
                    await events.PublishAsync(new HandoverScanRejected(job.Id, sid, AssignedRobot(job), expected,
                        container?.Barcode, scanned.Trim()), cancellationToken);
                }
                catch (Exception ex) when (ex is not OperationCanceledException)
                {
                    logger.LogWarning(ex, "Could not publish the rejected scan of job {JobNo}", job.JobNo);
                }
            }

            throw new DomainValidationException(
                $"Scanned '{scanned.Trim()}' is not the container of this step.",
                "handover_barcode_mismatch");
        }
    }

    private async Task<Guid> FindStepJobIdAsync(Guid jobStepId, CancellationToken cancellationToken) =>
        await db.JobSteps.AsNoTracking()
            .Where(s => s.Id == jobStepId)
            .Select(s => (Guid?)s.JobTask.JobId)
            .FirstOrDefaultAsync(cancellationToken)
            ?? throw new NotFoundException($"JobStep '{jobStepId}' was not found.", "job_step_not_found");

    private async Task<(Job Job, JobStep Step)> LoadWaitingHumanStepAsync(Guid jobId, Guid jobStepId, CancellationToken cancellationToken)
    {
        var job = await LoadJobAsync(jobId, cancellationToken);
        var step = OrderedSteps(job).First(x => x.Step.Id == jobStepId).Step;
        if (job.Status != JobStatus.RUNNING)
        {
            throw new ConflictException($"Job {job.JobNo} is {job.Status}, not RUNNING.", "job_not_running");
        }

        if (step.StepType != StepType.HUMAN_INTERACTION || step.Status != JobStepStatus.WAITING)
        {
            throw new ConflictException("Only a waiting human step can be claimed.", "job_step_not_waiting");
        }

        return (job, step);
    }

    private TimeSpan ClaimLease => TimeSpan.FromSeconds(Math.Max(1, humanTasks?.Value.ClaimLeaseSeconds ?? 300));

    /// <summary>Takes a free or expired step, or extends one's own claim. Two people at once: one wins, the other gets 409.</summary>
    public async Task<JobStep> ClaimHumanStepAsync(
        Guid jobStepId, Guid accountId, CancellationToken cancellationToken = default, bool requireStop = false)
    {
        var jobId = await FindStepJobIdAsync(jobStepId, cancellationToken);
        await using var transaction = await JobWriteLock.AcquireAsync(db, jobId, cancellationToken);
        var (job, step) = await LoadWaitingHumanStepAsync(jobId, jobStepId, cancellationToken);
        var now = DateTimeOffset.UtcNow;
        await EnsureLegacyHandoverAllowedAsync(job, step, now, requireStop, cancellationToken);
        EnsureNotClaimedByAnother(step, accountId, now);
        SetClaim(step, accountId, now);
        await SaveAndPublishAsync(cancellationToken, transaction);
        return step;
    }

    public async Task<JobStep> ReleaseHumanStepAsync(Guid jobStepId, Guid accountId, CancellationToken cancellationToken = default)
    {
        var jobId = await FindStepJobIdAsync(jobStepId, cancellationToken);
        await using var transaction = await JobWriteLock.AcquireAsync(db, jobId, cancellationToken);
        var (job, step) = await LoadWaitingHumanStepAsync(jobId, jobStepId, cancellationToken);
        if (step.ClaimedBy != accountId || !ClaimIsLive(step, DateTimeOffset.UtcNow))
        {
            throw new ConflictException("This step is not claimed by you.", "human_task_not_yours");
        }

        ClearClaim(step);
        await OfferAgainAsync(job, step, accountId, cancellationToken);
        await SaveAndPublishAsync(cancellationToken, transaction);
        return step;
    }

    /// <summary>An Admin takes over from someone who does not answer. The endpoint checks the permission and records the reason.</summary>
    public async Task<JobStep> TakeOverHumanStepAsync(Guid jobStepId, Guid accountId, CancellationToken cancellationToken = default)
    {
        var jobId = await FindStepJobIdAsync(jobStepId, cancellationToken);
        await using var transaction = await JobWriteLock.AcquireAsync(db, jobId, cancellationToken);
        var (job, step) = await LoadWaitingHumanStepAsync(jobId, jobStepId, cancellationToken);
        var now = DateTimeOffset.UtcNow;
        await EnsureLegacyHandoverAllowedAsync(job, step, now, requireStop: false, cancellationToken);
        SetClaim(step, accountId, now);
        await SaveAndPublishAsync(cancellationToken, transaction);
        return step;
    }

    private void SetClaim(JobStep step, Guid accountId, DateTimeOffset now)
    {
        step.ClaimedBy = accountId;
        step.ClaimedAt = now;
        step.ClaimExpiresAt = now + ClaimLease;
        step.ClaimVersion++;
    }

    private static void ClearClaim(JobStep step)
    {
        step.ClaimedBy = null;
        step.ClaimedAt = null;
        step.ClaimExpiresAt = null;
        step.ClaimVersion++;
    }

    private async Task OfferAgainAsync(Job job, JobStep step, Guid? previous, CancellationToken cancellationToken)
    {
        var name = await db.WorkflowSteps.AsNoTracking()
            .Where(s => s.Id == step.WorkflowStepId)
            .Select(s => s.Name)
            .FirstAsync(cancellationToken);
        _pendingEvents.Add(new HumanTaskOffered(job.Id, job.JobNo, step.Id, name, previous));
    }

    // ------------------------------------------------------------------ confirm all (APP-OPS-02)

    /// <summary>
    /// Confirms the handovers of several Containers. Partial by design: each one is its own confirmation with its own
    /// result, so a wrong Container changes nothing for the others, and sending the same list again changes nothing.
    /// Steps run in order, so a Container whose turn never came (after one that was refused) is <c>not_reached</c>.
    /// </summary>
    public async Task<IReadOnlyList<HandoverBatchResult>> ConfirmHandoverBatchAsync(
        Guid jobId,
        HandoverType type,
        IReadOnlyList<Guid> containerIds,
        Guid accountId,
        string? note,
        CancellationToken cancellationToken = default,
        bool requireStop = false,
        bool adminOverride = false)
    {
        var job = await LoadJobAsync(jobId, cancellationToken);
        if (job.Status != JobStatus.RUNNING)
        {
            throw new ConflictException($"Job {job.JobNo} is {job.Status}, not RUNNING.", "job_not_running");
        }

        var operation = type == HandoverType.PICKUP ? nameof(HumanActionCode.PICKUP_CONFIRM) : nameof(HumanActionCode.DROPOFF_CONFIRM);
        var definitions = await db.WorkflowSteps.AsNoTracking()
            .Where(s => s.WorkflowTask.WorkflowId == job.WorkflowId)
            .ToDictionaryAsync(s => s.Id, s => s.Config.OperationCode, cancellationToken);

        var results = new Dictionary<Guid, HandoverBatchResult>();
        var pending = containerIds.Distinct().ToList();
        bool progressed;
        do
        {
            progressed = false;
            job = await LoadJobAsync(jobId, cancellationToken);
            foreach (var containerId in pending.ToList())
            {
                var match = OrderedSteps(job).FirstOrDefault(x =>
                    definitions.GetValueOrDefault(x.Step.WorkflowStepId) == operation
                    && CurrentMovementContextFactory.FromJobTaskContext(x.Task.ContextValues).ContainerId == containerId);
                if (match.Step is null)
                {
                    results[containerId] = new(containerId, null, HandoverBatchOutcomes.Mismatch, "handover_container_mismatch");
                    pending.Remove(containerId);
                    continue;
                }

                switch (match.Step.Status)
                {
                    case JobStepStatus.COMPLETED:
                        results[containerId] = new(containerId, match.Step.Id, HandoverBatchOutcomes.AlreadyConfirmed, null);
                        pending.Remove(containerId);
                        continue;
                    case JobStepStatus.SKIPPED or JobStepStatus.CANCELLED or JobStepStatus.FAILED:
                        results[containerId] = new(containerId, match.Step.Id, HandoverBatchOutcomes.Refused, "job_step_not_waiting");
                        pending.Remove(containerId);
                        continue;
                    case not JobStepStatus.WAITING:
                        continue;
                }

                pending.Remove(containerId);
                try
                {
                    await ConfirmHumanStepAsync(match.Step.Id, containerId, HumanConfirmationSource.StaffApp(accountId, note), cancellationToken, requireStop, adminOverride);
                    results[containerId] = new(containerId, match.Step.Id, HandoverBatchOutcomes.Confirmed, null);
                    progressed = true;
                }
                catch (AppException ex)
                {
                    db.ChangeTracker.Clear();
                    var confirmed = await db.JobSteps.AsNoTracking()
                        .AnyAsync(s => s.Id == match.Step.Id && s.Status == JobStepStatus.COMPLETED, cancellationToken);
                    results[containerId] = confirmed
                        ? new(containerId, match.Step.Id, HandoverBatchOutcomes.Confirmed, null)
                        : new(containerId, match.Step.Id, HandoverBatchOutcomes.Refused, ex.Code);
                    progressed = confirmed;
                }

                break;
            }
        }
        while (progressed && pending.Count > 0);

        foreach (var containerId in pending)
        {
            results[containerId] = new(containerId, null, HandoverBatchOutcomes.NotReached, null);
        }

        return containerIds.Distinct().Select(id => results[id]).ToList();
    }

    /// <summary>FailureCode of a Container a person reported failed at its handover (WH-10).</summary>
    public const string ContainerReportedFailedCode = "container_reported_failed";

    /// <summary>
    /// WH-10: this Container cannot go on, the others can. At its waiting handover step (or at the inspection) the
    /// Container is FAILED with its problem code, what only served it is skipped, and the Job goes on: what was delivered
    /// stays delivered. A CONTAINER issue always says so (who, what, where), and Warehouse holds the container where it
    /// is: on its shelf or at the gate when it was not picked up yet, set down at this stop when it was on the robot.
    /// With no Container delivered and none left to carry, the Job itself has failed.
    /// </summary>
    /// <param name="problemCode">A <see cref="ContainerProblemCodes"/> code; none is OTHER (older clients send a reason only).</param>
    public async Task FailContainerAtStepAsync(
        Guid jobStepId,
        Guid containerId,
        string reason,
        CancellationToken cancellationToken = default,
        Guid? actorId = null,
        string? problemCode = null)
    {
        var jobId = await FindStepJobIdAsync(jobStepId, cancellationToken);
        await using var transaction = await JobWriteLock.AcquireAsync(db, jobId, cancellationToken);
        var job = await LoadJobAsync(jobId, cancellationToken);
        var (task, step) = OrderedSteps(job).First(x => x.Step.Id == jobStepId);
        if (job.Status != JobStatus.RUNNING)
        {
            throw new ConflictException($"Job {job.JobNo} is {job.Status}, not RUNNING.", "job_not_running");
        }

        if (step.StepType != StepType.HUMAN_INTERACTION || step.Status != JobStepStatus.WAITING)
        {
            throw new ConflictException("Only a waiting handover step can report its container.", "job_step_not_waiting");
        }

        EnsureNotClaimedByAnother(step, actorId, DateTimeOffset.UtcNow);
        var workflowStep = await db.WorkflowSteps.AsNoTracking().SingleAsync(s => s.Id == step.WorkflowStepId, cancellationToken);
        var inspection = workflowStep.Config.OperationCode == nameof(HumanActionCode.INSPECTION_CONFIRM);
        var code = ContainerProblemFor(problemCode, inspection);

        var expected = step.ResolvedInputs.TryGetValue("containerId", out var c) && c.ValueKind == JsonValueKind.String
            ? c.GetGuid()
            : (Guid?)null;
        // The inspection looks at every container on board; a handover only at its own.
        var mine = inspection
            ? job.JobContainers.Any(jc => jc.ContainerId == containerId && jc.Status == JobContainerStatus.ONBOARD)
            : expected == containerId;
        if (!mine)
        {
            throw new DomainValidationException(
                $"Container '{containerId}' is not the container of this step.",
                "handover_container_mismatch");
        }

        var now = DateTimeOffset.UtcNow;
        // Still at the inspection point: failed at the inspection, or when a robot came to carry it on from there.
        var atInspection = inspection || (IsInspectionRedelivery(job)
            && job.JobContainers.Any(jc => jc.ContainerId == containerId && jc.Status != JobContainerStatus.ONBOARD));
        var failure = await FailContainerCoreAsync(job, step, containerId, code, reason, now, cancellationToken,
            atInspection ? InspectionFailureOf(job, task, step, workflowStep, [code], reason, actorId) : null);
        if (inspection) CloseInspectionWithNothingLeft(job, task, step, workflowStep, actorId, reason, now);
        await SaveAndPublishAsync(cancellationToken, transaction);
        logger.LogWarning("Job {JobNo}: container {ContainerId} reported failed ({Code}): {Reason}", job.JobNo, containerId, code, reason);

        await ReportFailedContainerAsync(job, task, step, workflowStep, failure, [code], actorId, cancellationToken, atInspection);
        await AdvanceAsync(job.Id, cancellationToken);
    }

    /// <summary>What a failed container leaves behind for its issue and its hold.</summary>
    private sealed record ContainerFailure(JobContainer Container, string Code, string Reason, bool OnBoard);

    /// <summary>
    /// Fails the container in memory: FAILED with its code, what only served it skipped, and the Job FAILED when nothing
    /// is left to carry and nothing was delivered. The caller saves.
    /// </summary>
    private async Task<ContainerFailure> FailContainerCoreAsync(
        Job job, JobStep step, Guid containerId, string code, string reason, DateTimeOffset now, CancellationToken cancellationToken,
        InspectionFailure? inspection = null)
    {
        var keys = await db.WorkflowSteps.AsNoTracking()
            .Where(s => s.WorkflowTask.WorkflowId == job.WorkflowId)
            .ToDictionaryAsync(s => s.Id, s => s.StepKey, cancellationToken);
        var jobContainer = job.JobContainers.First(jc => jc.ContainerId == containerId);
        var onBoard = jobContainer.Status == JobContainerStatus.ONBOARD;

        jobContainer.FailureCode = code;
        jobContainer.FailureMessage = reason.Length > 500 ? reason[..500] : reason;
        jobContainer.FailedAt = now;
        SetContainerStatus(job, jobContainer, JobContainerStatus.FAILED, now, inspection: inspection);

        var served = job.JobContainers.Where(jc => jc.Status is not (JobContainerStatus.FAILED or JobContainerStatus.CANCELLED))
            .Select(jc => jc.ContainerId)
            .ToHashSet();
        foreach (var task in job.JobTasks.Where(t => ServesOnlyFailedContainers(t, containerId, served)))
        {
            foreach (var open in task.JobSteps.Where(s => s.Status is JobStepStatus.PENDING or JobStepStatus.READY or JobStepStatus.WAITING))
            {
                SetStepStatus(job, task, open, keys.GetValueOrDefault(open.WorkflowStepId, open.Id.ToString("N")), JobStepStatus.SKIPPED, now);
            }

            CompleteTaskIfDone(task);
        }

        var nothingDelivered = job.JobContainers.All(jc => jc.Status != JobContainerStatus.DELIVERED);
        if (served.Count == 0 && nothingDelivered)
        {
            foreach (var (task, open) in OrderedSteps(job).Where(x => x.Step.Status is JobStepStatus.PENDING or JobStepStatus.READY or JobStepStatus.WAITING))
            {
                SetStepStatus(job, task, open, keys.GetValueOrDefault(open.WorkflowStepId, open.Id.ToString("N")), JobStepStatus.CANCELLED, now);
                task.Status = JobTaskStatus.CANCELLED;
                task.CompletedAt ??= now;
            }

            job.Status = JobStatus.FAILED;
            job.CompletedAt = now;
            job.FailureCode = ContainerReportedFailedCode;
            job.FailureMessage = $"Every container failed: {jobContainer.FailureMessage}";
            _pendingEvents.Add(new JobStatusChanged(job.Id, job.JobNo, job.Status.ToString(), AssignedRobot(job), job.FailureCode));
        }

        return new ContainerFailure(jobContainer, code, jobContainer.FailureMessage, onBoard);
    }

    /// <summary>
    /// A confirmation task of the failed Container, or a stop that has nothing left to carry and has not started.
    /// Job-wide tasks (a stop list is absent) always stay.
    /// </summary>
    private static bool ServesOnlyFailedContainers(JobTask task, Guid failed, IReadOnlySet<Guid> served)
    {
        if (task.ContextValues.TryGetValue("containerId", out var single) && single.ValueKind == JsonValueKind.String)
        {
            return single.GetGuid() == failed;
        }

        if (!task.ContextValues.TryGetValue("containerIds", out var many) || many.ValueKind != JsonValueKind.Array)
        {
            return false;
        }

        return task.JobSteps.All(s => s.Status is JobStepStatus.PENDING or JobStepStatus.READY)
            && !many.EnumerateArray().Any(id => served.Contains(id.GetGuid()));
    }

    /// <summary>
    /// Publishes interaction_request for a WAITING PICKUP/DROPOFF step on the assigned robot.
    /// </summary>
    public async Task TryArmHumanInteractionAsync(
        Job job,
        JobStep step,
        WorkflowStep workflowStep,
        CancellationToken cancellationToken = default)
    {
        if (step.Status != JobStepStatus.WAITING || step.StepType != StepType.HUMAN_INTERACTION)
        {
            return;
        }

        var operation = workflowStep.Config.OperationCode;
        if (operation is not (nameof(HumanActionCode.PICKUP_CONFIRM) or nameof(HumanActionCode.DROPOFF_CONFIRM)))
        {
            return;
        }

        var groupedStop = await ReadActiveHandoverStopAsync(job, cancellationToken);
        if (groupedStop?.Containers.Any(item => item.Step.Id == step.Id) == true)
        {
            await TryArmBegunHandoverStopAsync(job.Id, cancellationToken);
            return;
        }

        var robotId = AssignedRobot(job);
        if (robotId is null)
        {
            logger.LogWarning("Job {JobNo} WAITING handover but has no assignedRobotId; cannot arm button", job.JobNo);
            return;
        }

        if (!step.ResolvedInputs.TryGetValue("containerId", out var containerEl)
            || !step.ResolvedInputs.TryGetValue("endpointId", out var endpointEl))
        {
            logger.LogWarning(
                "Job {JobNo} step {StepKey} missing containerId/endpointId; cannot arm button",
                job.JobNo,
                workflowStep.StepKey);
            return;
        }

        try
        {
            await fleet.RequestHumanInteractionAsync(
                robotId.Value,
                job.Id,
                step.Id,
                operation,
                containerEl.GetGuid(),
                endpointEl.GetGuid(),
                cancellationToken);
        }
        catch (Exception ex)
        {
            // Arming failure must not fail the Job; Staff App can still confirm, and reconnect re-arms.
            logger.LogError(ex, "Failed to arm HUMAN_INTERACTION on robot for Job {JobNo} step {StepKey}", job.JobNo, workflowStep.StepKey);
        }
    }

    // ------------------------------------------------------------------ step execution

    /// <returns>true when the step finished now (COMPLETED or FAILED); false when it waits.</returns>
    private async Task<bool> ExecuteStepAsync(
        Job job,
        JobTask task,
        JobStep step,
        IReadOnlyDictionary<Guid, WorkflowStep> workflowSteps,
        CancellationToken cancellationToken)
    {
        var now = DateTimeOffset.UtcNow;
        var workflowStep = workflowSteps[step.WorkflowStepId];
        var operation = workflowStep.Config.OperationCode;

        if (task.Status == JobTaskStatus.PENDING)
        {
            task.Status = JobTaskStatus.RUNNING;
            task.StartedAt = now;
        }

        try
        {
            step.ResolvedInputs = inputResolver.Resolve(
                step.StepType,
                operation,
                workflowStep.InputBindings,
                VariableContext(job),
                CurrentMovementContextFactory.FromJobTaskContext(task.ContextValues),
                EarlierOutputs(job, workflowSteps));
        }
        catch (AppException ex)
        {
            Fail(job, task, step, workflowStep.StepKey, ex.Code ?? "input_resolution_failed", ex.Message, now);
            return true;
        }

        step.StartedAt = now;
        switch (step.StepType)
        {
            case StepType.CHECK:
                var (passed, outputs, reason) = await EvaluateCheckAsync(job, task, operation, step.ResolvedInputs, cancellationToken);
                var attempt = (step.OutputValues.TryGetValue(CheckAttemptKey, out var previous) && previous.TryGetInt32(out var count) ? count : 0) + 1;
                var firstAttempt = step.OutputValues.TryGetValue(CheckFirstAttemptKey, out var first) ? first.GetDateTimeOffset() : now;
                outputs[CheckAttemptKey] = JsonSerializer.SerializeToElement(attempt);
                outputs[CheckFirstAttemptKey] = JsonSerializer.SerializeToElement(firstAttempt);
                step.OutputValues = outputs;
                if (passed)
                {
                    SetStepStatus(job, task, step, workflowStep.StepKey, JobStepStatus.COMPLETED, now);
                    return true;
                }

                // WH-05: the condition may still become true (stock being put back, a robot freeing up). The attempt
                // count and deadline live on the step, so a restart loses nothing and no thread waits for it.
                var timedOut = workflowStep.TimeoutSeconds > 0 && (now - firstAttempt).TotalSeconds >= workflowStep.TimeoutSeconds;
                if (attempt < workflowStep.MaxAttempts && !timedOut)
                {
                    outputs[WaitUntilKey] = JsonSerializer.SerializeToElement(now.AddSeconds(Math.Max(0, workflowStep.RetryBackoffSeconds)));
                    step.OutputValues = outputs;
                    SetStepStatus(job, task, step, workflowStep.StepKey, JobStepStatus.WAITING, now);
                    return false;
                }

                Fail(
                    job,
                    task,
                    step,
                    workflowStep.StepKey,
                    timedOut ? "check_timeout" : $"check_failed_{operation.ToLowerInvariant()}",
                    attempt > 1 ? $"{reason} (after {attempt} attempts)" : reason,
                    now);
                return true;

            case StepType.MOVE:
                return await StartMoveAsync(job, task, step, workflowStep.StepKey, cancellationToken);

            case StepType.HUMAN_INTERACTION:
                await HoldStationForHumanAsync(job, task, step, workflowStep, now, cancellationToken);
                SetStepStatus(job, task, step, workflowStep.StepKey, JobStepStatus.WAITING, now);
                // Arm timeout clock — keep hold on miss (no release).
                step.DeadlineAt = now.AddSeconds(trafficOptions?.Value.HumanConfirmTimeoutSec ?? 300);
                step.EscalatedAt = null;
                return false;

            case StepType.WAIT when operation == nameof(WaitMode.DURATION):
            {
                var seconds = step.ResolvedInputs.TryGetValue("durationSeconds", out var d) && d.ValueKind == JsonValueKind.Number
                    ? d.GetInt32()
                    : -1;
                if (seconds is < 0 or > MaxWaitSeconds)
                {
                    Fail(job, task, step, workflowStep.StepKey, "wait_duration_invalid",
                        $"durationSeconds must be between 0 and {MaxWaitSeconds}.", now);
                    return true;
                }

                // Durable: the deadline is stored on the step; no thread or resource is held while waiting.
                step.OutputValues = new Dictionary<string, JsonElement>(step.OutputValues)
                {
                    [WaitUntilKey] = JsonSerializer.SerializeToElement(now.AddSeconds(seconds)),
                    ["waitStartedAt"] = JsonSerializer.SerializeToElement(now)
                };
                SetStepStatus(job, task, step, workflowStep.StepKey, JobStepStatus.WAITING, now);
                return false;
            }

            case StepType.NOTIFY:
                return await ExecuteNotifyAsync(job, task, step, workflowStep.StepKey, operation, now, cancellationToken);

            default:
                Fail(job, task, step, workflowStep.StepKey, "step_type_not_supported",
                    $"{step.StepType}.{operation} is not executable in V1.", now);
                return true;
        }
    }

    public const string WaitUntilKey = "waitUntil";
    public const string PositioningWaitSinceKey = "positioningWaitSince";

    /// <summary>One robot per area: when this MOVE started waiting for its area (also its place in the area's queue).</summary>
    public const string AreaWaitSinceKey = "areaWaitSince";

    /// <summary>The single-occupancy area this MOVE waits for.</summary>
    public const string AreaQueueZoneKey = "areaQueueZone";

    /// <summary>Set while the robot drives to the area's queue point: that RESULT means "arrived to wait", not "arrived".</summary>
    public const string AreaQueueLegKey = "areaQueueLeg";

    /// <summary>Pseudo area of a MOVE that backed off from a wait-for cycle (it waits at the retreat point, then goes on).</summary>
    public const string DeadlockRetreatZone = "DEADLOCK";

    /// <summary>Endpoint a MOVE backs off to; set when its NAVIGATE was cancelled, the retreat leaves once that has ended.</summary>
    public const string RetreatToKey = "retreatToEndpointId";

    /// <summary>A free spot (not an endpoint) a MOVE steps aside to: {"x","y","yaw"}; see <see cref="YieldSpots"/>.</summary>
    public const string RetreatToPoseKey = "retreatToPose";

    /// <summary>How far a robot looks for a free spot to step aside to before it backs off to an endpoint.</summary>
    public const double YieldSpotMaxMeters = 1.2;

    /// <summary>When a MOVE first hit a transient refusal (robot busy, a write race, a retreat handover) it retries.</summary>
    public const string RetryWaitSinceKey = "retryWaitSince";

    /// <summary>A transient refusal lasting longer than this is not transient: the MOVE fails instead of retrying forever.</summary>
    public const int TransientRetryLimitSeconds = 60;

    /// <summary>A MOVE whose robot is still online but silent waits this long for the heartbeat timeout to decide.</summary>
    public const int StaleTelemetryWaitSeconds = 30;

    /// <summary>
    /// Traffic refusals a retreat may meet right after its NAVIGATE was cancelled, while that route's authority or the
    /// cancel's quarantine is still being cleared (<c>QUARANTINED:NAVIGATE:NAVIGATION_CANCELED</c>).
    /// </summary>
    public static bool IsRetreatHandoverReason(string? reason) =>
        reason is not null
        && (reason.StartsWith("AUTHORITY_ALREADY_HELD", StringComparison.Ordinal)
            || (reason.StartsWith("QUARANTINED:", StringComparison.Ordinal)
                && reason.EndsWith(":NAVIGATION_CANCELED", StringComparison.Ordinal)));

    /// <summary>Arrival tolerance of a deadlock retreat: more than a bay's 0.25 m run-in, so it never docks.</summary>
    public const double RetreatArrivalToleranceMeters = 0.35;

    /// <summary>
    /// A back-off place within the retreat's arrival tolerance is "reached" without moving (the gateway only turns on the
    /// spot): it counts as staying where the robot stands, which gives way only when that spot is already clear of the
    /// other robot (<paramref name="awayWhereItStands"/>). Lab V030 2026-12-01 H3: RBT-001 parked 0.34 m from EP-QUEUE-A
    /// (tolerance 0.35) "backed off" there 14 times, SUCCEEDED in 1 s each, never moved; the other robot was held
    /// YIELDING after each one and both stood still for 50 s.
    /// </summary>
    public static bool RetreatPlaceGivesWay(double distanceToPlace, double placeTolerance, double awayWhereItStands) =>
        distanceToPlace > Math.Max(placeTolerance, RetreatArrivalToleranceMeters) + 0.02
        || awayWhereItStands >= WaitClearanceMeters;

    /// <summary>A wait-for cycle this old is broken: one of the two robots backs off.</summary>
    public const double DeadlockAfterSeconds = 2; // lab 2026-11-29: give way faster (was 5)

    /// <summary>
    /// After a STEP_BACK the other robot may ask again this soon (was <see cref="DeadlockHoldSeconds"/>): it gets what the
    /// one stepping back leaves as soon as that body is out of it, so it drives on while the other still turns away.
    /// </summary>
    public const double StepBackHoldSeconds = 1.5;

    /// <summary>A robot in a wait-for cycle that has stood still this long is parted at once (no further wait).</summary>
    public const double CycleStillSeconds = 1.0;

    /// <summary>
    /// A MOVE waiting for an area, a queue point, a retreat hold or a step back looks again after this long (the wake loop
    /// runs at the same pace). Was 1 s with a 2 s wake loop: a robot noticed a freed bay 1-3 s late (2026-12-01).
    /// </summary>
    public const double WaitRecheckSeconds = 0.5;

    /// <summary>
    /// A robot with work and the idle robot it waits for, both this still: the breaker parts them (RobotCare's make-way,
    /// every 2 s, has had a few tries).
    /// </summary>
    public const double IdleBlockerStillSeconds = 3.0;

    /// <summary>
    /// Stood still this long behind a robot that cannot move (no Job MOVE, not free to be sent away): the robot with work
    /// goes around it (longer than <see cref="IdleBlockerStillSeconds"/>: one waiting at a stop may still leave).
    /// </summary>
    public const double ImmovableBlockerSeconds = 6.0;

    /// <summary>How long a robot that backed off waits at the retreat point before it drives to its goal again.</summary>
    public const double DeadlockHoldSeconds = 4; // was 8

    /// <summary>A robot that backed off is not chosen again for this long.</summary>
    public const double DeadlockCooldownSeconds = 12; // was 30

    private static readonly Dictionary<Guid, DateTimeOffset> DeadlockSince = [];
    private static readonly Dictionary<Guid, DateTimeOffset> LastRetreat = [];

    /// <summary>Who backed off last for a pair of robots: if they lock again soon after, the other one backs off.</summary>
    private static readonly Dictionary<(Guid, Guid), (Guid Loser, DateTimeOffset At)> LastLoserOfPair = [];

    /// <summary>
    /// When a pair was last parted by a STEP_BACK (robot that stepped back). Locked again soon after: a step back does
    /// not part them; the same robot then backs off to a place clear of the other one instead of the two taking turns
    /// stepping back (sim V030 2026-11-29, P4: 15 minutes of R1 / R2 alternate 0.3 m step backs in the parking column).
    /// </summary>
    private static readonly Dictionary<(Guid, Guid), (Guid Backer, DateTimeOffset At)> LastStepBackOfPair = [];

    /// <summary>Step backs again for a pair with no place to back off to (within <see cref="DeadlockSwapWithinSeconds"/>).</summary>
    private static readonly Dictionary<(Guid, Guid), (int Count, DateTimeOffset Since)> PairStepBacks = [];

    /// <summary>
    /// At most this many extra step backs for one pair with no free place to back off to: more only rocks them back and
    /// forth (sim V030 P4, 15 minutes); past it the technician report and the manual rescue (drive one robot by hand) apply.
    /// </summary>
    public const int MaxStepBacksPerPair = 3;

    /// <summary>How often a pair locked again after a back-off, since when (within <see cref="DeadlockSwapWithinSeconds"/>).</summary>
    private static readonly Dictionary<(Guid, Guid), (int Count, DateTimeOffset Since)> PairRelocks = [];

    /// <summary>
    /// From this many back-offs of the same pair (within <see cref="DeadlockSwapWithinSeconds"/>) a step aside close by has
    /// not freed them: the one that gives way goes to a queue point / parking place instead. Two robots swapping through the
    /// INBOUND/OUTBOUND junction (MAP-ONE-V015 sim, 2026-11-23) stepped aside in turn for minutes: each spot was clear of
    /// the other robot's path at that moment, and its next plan took another way round.
    /// </summary>
    public const int SpotBackOffsPerPair = 2;

    /// <summary>A pair that locks again within this time swaps who backs off (the first retreat did not free them).</summary>
    public const double DeadlockSwapWithinSeconds = 120;

    /// <summary>
    /// A robot this close to the target of its MOVE never backs off in a deadlock: it is docking at (or waiting to be
    /// confirmed at) its stop, and sending it away left the drop-off half done and cost two long trips (MAP-ONE-V013,
    /// 2026-11-22: RBT-001 at EP-SHELF-C-1 was sent to EP-SHELF-B-2 and back for the other robot).
    /// </summary>
    public const double AtOwnGoalMeters = 0.6;

    /// <summary>A free endpoint that is not a parking place / wait point is only borrowed to back off when this close.</summary>
    public const double LentEndpointMaxMeters = 1.5;

    /// <summary>Who decides "who goes into an area" is one critical section, so two robots never both see it free.</summary>
    private static readonly SemaphoreSlim AreaGate = new(1, 1);

    /// <summary>How long a MOVE waits for a robot to stop returning to parking before the step fails (then its OnFailure applies).</summary>
    public const int PositioningYieldTimeoutSeconds = 60;
    public const string CheckAttemptKey = "checkAttempt";
    public const string CheckFirstAttemptKey = "checkFirstAttemptAt";

    /// <summary>A WAIT longer than a day is a scheduling problem, not a step.</summary>
    private const int MaxWaitSeconds = 86_400;

    /// <summary>
    /// WFX-01: completes WAIT.DURATION steps whose deadline passed and continues their Jobs. Only RUNNING Jobs are
    /// woken (a paused Job continues after Resume; the deadline is wall-clock, a pause does not extend it). A step is
    /// woken exactly once: it must still be WAITING when re-read, and the save is followed by AdvanceAsync.
    /// WH-05: a CHECK waiting for its next attempt goes back to READY, so it is evaluated again.
    /// </summary>
    public async Task<int> WakeDueWaitStepsAsync(CancellationToken cancellationToken = default)
    {
        var now = DateTimeOffset.UtcNow;
        var jobIds = await db.Jobs.AsNoTracking()
            .Where(j => (j.Status == JobStatus.RUNNING || j.Status == JobStatus.RECOVERY_REQUIRED)
                        && j.JobTasks.Any(t => t.JobSteps.Any(s => (s.StepType == StepType.WAIT || s.StepType == StepType.CHECK || s.StepType == StepType.MOVE || s.StepType == StepType.NOTIFY) && s.Status == JobStepStatus.WAITING)))
            .Select(j => j.Id)
            .ToListAsync(cancellationToken);

        var woken = 0;
        foreach (var jobId in jobIds)
        {
            var job = await LoadJobAsync(jobId, cancellationToken);
            if (job.Status != JobStatus.RUNNING && job.Status != JobStatus.RECOVERY_REQUIRED)
            {
                continue;
            }

            // In a recovery only its own MOVEs (executionScope RECOVERY) wait and are woken.
            var recoveryOnly = job.Status == JobStatus.RECOVERY_REQUIRED;
            var due = OrderedSteps(job)
                .Where(x => !recoveryOnly || IsRecoveryTask(x.Task))
                .Where(x => x.Step.Status == JobStepStatus.WAITING
                            && (x.Step.StepType is StepType.WAIT or StepType.CHECK or StepType.NOTIFY
                                || (x.Step.StepType == StepType.MOVE
                                    && (x.Step.OutputValues.ContainsKey(PositioningWaitSinceKey)
                                        || x.Step.OutputValues.ContainsKey(AreaWaitSinceKey)
                                        || x.Step.OutputValues.ContainsKey(RetryWaitSinceKey))))
                            && x.Step.OutputValues.TryGetValue(WaitUntilKey, out var until)
                            && until.GetDateTimeOffset() <= now)
                .ToList();
            if (due.Count == 0)
            {
                continue;
            }

            var keys = await db.WorkflowSteps.AsNoTracking()
                .Where(s => s.WorkflowTask.WorkflowId == job.WorkflowId)
                .ToDictionaryAsync(s => s.Id, s => s.StepKey, cancellationToken);
            foreach (var (task, step) in due)
            {
                if (step.StepType == StepType.NOTIFY)
                {
                    // Looks at its command's answer again, staying WAITING (no status event every half second).
                    var purpose = step.OutputValues.TryGetValue(NotifyPurposeKey, out var p) && p.ValueKind == JsonValueKind.String
                        ? p.GetString()!
                        : string.Empty;
                    if (await ExecuteNotifyAsync(job, task, step, keys.GetValueOrDefault(step.WorkflowStepId, step.Id.ToString("N")), purpose, now, cancellationToken))
                    {
                        woken++;
                    }

                    continue;
                }

                if (step.StepType is StepType.CHECK or StepType.MOVE)
                {
                    // CHECK: next attempt. MOVE: ask again whether the robot stopped returning to parking.
                    var kept = new Dictionary<string, JsonElement>(step.OutputValues);
                    kept.Remove(WaitUntilKey);
                    step.OutputValues = kept;
                    SetStepStatus(job, task, step, keys.GetValueOrDefault(step.WorkflowStepId, step.Id.ToString("N")), JobStepStatus.READY, now);
                    woken++;
                    continue;
                }

                var started = step.OutputValues.TryGetValue("waitStartedAt", out var s) ? s.GetDateTimeOffset() : step.StartedAt ?? now;
                step.OutputValues = new Dictionary<string, JsonElement>(step.OutputValues)
                {
                    ["resumeReason"] = JsonSerializer.SerializeToElement("DURATION_ELAPSED"),
                    ["resumedAt"] = JsonSerializer.SerializeToElement(now),
                    ["actualWaitSeconds"] = JsonSerializer.SerializeToElement((int)Math.Round((now - started).TotalSeconds))
                };
                SetStepStatus(job, task, step, keys.GetValueOrDefault(step.WorkflowStepId, step.Id.ToString("N")), JobStepStatus.COMPLETED, now);
                woken++;
            }

            await SaveAndPublishAsync(cancellationToken);
            await AdvanceAsync(job.Id, cancellationToken);
        }

        return woken;
    }

    /// <summary>
    /// Two robots that both have work wait for each other (traffic refuses one with DEADLOCK_RISK, the other waits on it):
    /// nothing ends that by itself. After <see cref="DeadlockAfterSeconds"/> one of them backs off to the free queue
    /// point or parking place farthest from the other, waits there <see cref="DeadlockHoldSeconds"/>, then drives to its
    /// goal again. The one that backs off: the one with nothing on board, else the one whose leg started later.
    /// </summary>
    /// <returns>How many robots backed off.</returns>
    public async Task<int> ResolveDeadlocksAsync(CancellationToken cancellationToken = default)
    {
        if (segmentedTraffic is null)
        {
            return 0;
        }

        var now = DateTimeOffset.UtcNow;
        await AdvanceIdleStepBacksAsync(now, cancellationToken);
        var snapshot = await segmentedTraffic.GetTrafficSnapshotAsync(cancellationToken);
        // Zones traffic: also two robots each queued on what the other holds (A waits for B, B waits for A). A robot
        // whose window ends short of a zone is still granted the part before it, so the pair never showed DEADLOCK_RISK
        // and stood still for good (sim V029 2026-11-29: leaving PARKING-B past a robot that just got work at PARKING-A).
        var byId = snapshot.Robots.ToDictionary(r => r.RobotId);
        bool Mutual(WaroTrans.Fleet.Traffic.RobotTrafficView r) =>
            trafficOptions?.Value.ZonesOnlyRequested == true
            && r.WaitingReason != WaroTrans.Fleet.Traffic.TrafficWaitingReason.None
            && r.BlockingOwner is Guid b && byId.TryGetValue(b, out var o)
            && o.WaitingReason != WaroTrans.Fleet.Traffic.TrafficWaitingReason.None && o.BlockingOwner == r.RobotId;
        var stuck = snapshot.Robots
            .Where(r => r.WaitingReason == WaroTrans.Fleet.Traffic.TrafficWaitingReason.DeadlockRisk || Mutual(r))
            .Select(r => r.RobotId)
            .ToHashSet();
        // Granted, not moving, the other robot right in front: Nav2 will not drive into it, traffic sees no wait.
        var physical = await PhysicallyBlockedAsync(snapshot, now, cancellationToken);
        foreach (var (blockedRobot, inFront) in physical)
        {
            if (stuck.Add(blockedRobot) && LogDeadlockNow($"behind:{blockedRobot}:{inFront}", now))
            {
                logger.LogInformation("Deadlock: robot {Robot} stands still behind robot {Other} with its way granted (physically blocked)",
                    blockedRobot, inFront);
            }
        }

        // Look ahead (thesis review 2026-12-10): two robots with work about to meet head on are parted now, while one of
        // them can still back off, instead of once they stand nose to nose.
        var faceOffAhead = await FaceOffsAheadAsync(snapshot, now, cancellationToken);
        foreach (var (robot, _) in faceOffAhead)
        {
            stuck.Add(robot);
        }

        // A robot with work waits for an idle robot (no grant, no NAVIGATE) and both stand still: the idle one was left
        // in a dead-end bay and the waiting one stands across its only way out, so RobotCare finds no place to send it
        // (sim 2026-12-01 S2: idle R2 in OUTBOUND, R1 waiting at its mouth in NORTH for 120 s). RobotCare tries first
        // (every 2 s); after IdleBlockerStillSeconds the breaker takes it: the idle robot elsewhere, else the other backs off.
        var trappedBy = new Dictionary<Guid, Guid>();
        foreach (var r in snapshot.Robots)
        {
            // The owner has no Job MOVE out (idle, or on its own way to park / out of the way and stuck there too: sim S2
            // took 33 s to be seen while only an idle robot with no grant counted).
            if (trafficOptions?.Value.ZonesOnlyRequested == true
                && r.WaitingReason != WaroTrans.Fleet.Traffic.TrafficWaitingReason.None
                && r.BlockingOwner is Guid owner && byId.ContainsKey(owner)
                && StillForSeconds(r.RobotId, now) >= IdleBlockerStillSeconds && StillForSeconds(owner, now) >= IdleBlockerStillSeconds
                && await OpenMoveAsync(owner, cancellationToken) is null
                && await OpenMoveAsync(r.RobotId, cancellationToken) is not null
                && stuck.Add(r.RobotId))
            {
                trappedBy[r.RobotId] = owner;
                if (LogDeadlockNow($"idle:{r.RobotId}:{owner}", now))
                {
                    logger.LogInformation("Deadlock: robot {Robot} waits for idle robot {Other}, both still {Seconds:F0} s",
                        r.RobotId, owner, StillForSeconds(r.RobotId, now));
                }
            }
        }
        List<Guid> due;
        lock (DeadlockSince)
        {
            foreach (var gone in DeadlockSince.Keys.Except(stuck).ToList())
            {
                DeadlockSince.Remove(gone);
            }

            foreach (var robot in stuck)
            {
                DeadlockSince.TryAdd(robot, now);
            }

            // Decide at once when it is certain (lab 2026-11-30): a robot physically blocked has already stood still long
            // enough; one in a wait-for cycle (or refused with DEADLOCK_RISK) that stands still is not going to get free
            // by itself. Otherwise (still rolling up to the edge of its grant) the short wait.
            due = stuck.Where(r => physical.ContainsKey(r) || trappedBy.ContainsKey(r) || faceOffAhead.ContainsKey(r)
                                   || (now - DeadlockSince[r]).TotalSeconds >= DeadlockAfterSeconds
                                   || (StillSince.TryGetValue(r, out var st) && (now - st.Since).TotalSeconds >= CycleStillSeconds))
                .ToList();
        }

        ForgetEndedLocks(now);
        var retreats = 0;
        // A robot a person drives by hand (manual rescue) is theirs: neither it nor the robot it meets is moved meanwhile.
        due.RemoveAll(InManualRescue);
        foreach (var robotId in due)
        {
            var partner = (faceOffAhead.TryGetValue(robotId, out var meets) ? meets : (Guid?)null)
                          ?? (physical.TryGetValue(robotId, out var ahead) ? ahead : (Guid?)null)
                          ?? (trappedBy.TryGetValue(robotId, out var idleOwner) ? idleOwner : (Guid?)null)
                          ?? snapshot.Robots.FirstOrDefault(o => o.RobotId != robotId && o.BlockingOwner == robotId)?.RobotId
                          ?? snapshot.Robots.FirstOrDefault(o => o.RobotId != robotId
                                                                 && o.WaitingReason != WaroTrans.Fleet.Traffic.TrafficWaitingReason.None)?.RobotId;
            if (partner is not { } partnerId || InManualRescue(partnerId))
            {
                continue;
            }

            var mine = await OpenMoveAsync(robotId, cancellationToken);
            var theirs = await OpenMoveAsync(partnerId, cancellationToken);
            if (mine is null != theirs is null)
            {
                // An idle robot sent out of the way (RobotCareService) is itself refused: the robot with work it makes
                // way for stands across its only way out (a robot left in a dead-end bay). That one backs off first.
                var idleId = mine is null ? robotId : partnerId;
                var working = (mine ?? theirs)!.Value;
                // Stuck behind a robot with no drive out (paused, offline, held, waiting for people, idle and not sent
                // away): an episode per pair while that robot stays put; reported once, going round it capped (audit
                // 2026-12-15, JobExecutionEngine.BlockedBehind.cs).
                var blockerView = byId.GetValueOrDefault(idleId);
                var behind = NoteBlockedBehind(working.RobotId, idleId, blockerView?.X, blockerView?.Y, now);
                if ((now - behind.Since).TotalSeconds >= BlockedBehindReportSeconds && MarkBlockedBehindReported(working.RobotId, idleId))
                {
                    await ReportBlockedBehindAsync(working, idleId, (now - behind.Since).TotalSeconds, behind.GoArounds, cancellationToken);
                }

                // An idle robot parked right in front of a robot with work (physically blocked) is moved too.
                var movable = (await fleet.GetPositioningRobotIdsAsync(cancellationToken)).Contains(idleId)
                              || ((physical.ContainsKey(working.RobotId) || trappedBy.ContainsKey(working.RobotId))
                                  && await IsFreeIdleRobotAsync(idleId, cancellationToken));
                // Too close for either to turn or drive off (Nav2 refuses every NAVIGATE there): one of them backs straight out
                // of it, the idle one first. Also when the robot with work was already told to drive back: it cannot either
                // (sim 2026-12-23: sent to EP-QUEUE-A nose to nose, and "backing off" kept every other way out from being
                // tried). Being backed out already: let it finish.
                var workingView = byId.GetValueOrDefault(working.RobotId);
                if (movable && (physical.ContainsKey(working.RobotId) || trappedBy.ContainsKey(working.RobotId)
                                || workingView is { WaitingReason: not WaroTrans.Fleet.Traffic.TrafficWaitingReason.None }))
                {
                    if (IdleStepBacks.ContainsKey(idleId))
                    {
                        continue;
                    }

                    if (await StepBackWithIdleAsync(idleId, working, now, (now - behind.Since).TotalSeconds, cancellationToken))
                    {
                        lock (DeadlockSince)
                        {
                            DeadlockSince.Remove(robotId);
                        }

                        retreats++;
                        continue;
                    }

                    // Nose to nose and its turn has not come yet: no drive is tried before it.
                    if (blockerView is { X: double ix, Y: double iy } && workingView is { X: double wx, Y: double wy }
                        && Dist(ix, iy, wx, wy) <= StepBackTriggerMeters
                        && Math.Min(StillForSeconds(working.RobotId, now), StillForSeconds(idleId, now)) < IdleStepBackStillSeconds)
                    {
                        continue;
                    }
                }

                if (movable && !(working.Retreating && RetreatStillFresh(working.RobotId, now)))
                {
                    lock (DeadlockSince)
                    {
                        if (LastRetreat.TryGetValue(working.RobotId, out var lastBackOff)
                            && (now - lastBackOff).TotalSeconds < DeadlockCooldownSeconds)
                        {
                            continue;
                        }
                    }

                    // The idle robot stands on the goal itself (left in the bay after its own Job): the robot with work starts
                    // its MOVE over, which sends it to that goal's queue point; the idle robot then leaves (RobotCare).
                    if (!behind.StartedOver && trappedBy.ContainsKey(working.RobotId) && working.Target is { } goalId
                        && await IdleOnGoalAsync(idleId, goalId, cancellationToken)
                        && await RestartMoveAsync(working.JobId, working.StepId, working.RobotId, "an idle robot stands on its goal", cancellationToken))
                    {
                        MarkStartedOver(working.RobotId, idleId);
                        lock (DeadlockSince)
                        {
                            LastRetreat[working.RobotId] = now;
                            DeadlockSince.Remove(robotId);
                        }

                        retreats++;
                        continue;
                    }

                    // Zones: the idle robot gives way first (another free parking / queue point, a way clear of the
                    // other robot's zones); the robot with work backs off only when there is none (sim V030 K6).
                    if (await RerouteIdleRobotAsync(idleId, working, cancellationToken))
                    {
                        lock (DeadlockSince)
                        {
                            DeadlockSince.Remove(robotId);
                        }

                        retreats++;
                        continue;
                    }

                    // Zone chain / Zones: never to a free-floor spot (a spot knows no zones; sim V029 2026-11-29 sent a robot
                    // into EAST-S, the way the other robot needed out of PARKING-B). A recovery drive never backs off.
                    if (!working.Recovery && await RetreatAsync(working.JobId, working.StepId, working.RobotId, working.Target, idleId, Guid.Empty, null,
                            cancellationToken, allowSpot: trafficOptions?.Value.ZoneChainRequested != true))
                    {
                        lock (DeadlockSince)
                        {
                            LastRetreat[working.RobotId] = now;
                            DeadlockSince.Remove(robotId);
                        }

                        retreats++;
                    }
                }
                else if (trappedBy.ContainsKey(working.RobotId) && await HeldMoveAsync(idleId, cancellationToken) is { } held)
                {
                    // The robot waited for stepped back and now holds for this one to pass, still in its way (sim 2026-12-01
                    // H3: 86 s). It backs off for real to a free queue / parking place; when there is none, this one does.
                    // Not again when it backed off within the cooldown and has not moved since: that back-off moved
                    // nothing, so the next one will not either (lab V030 2026-12-01 H3: 14 in 50 s, each one holding
                    // the other robot YIELDING).
                    bool movedNothing;
                    lock (DeadlockSince)
                    {
                        movedNothing = LastRetreat.TryGetValue(idleId, out var heldLast)
                                       && (now - heldLast).TotalSeconds < DeadlockCooldownSeconds
                                       && StillSince.TryGetValue(idleId, out var heldStill) && heldStill.Since <= heldLast;
                    }

                    // Held at the queue point of its own bay and that bay is free: it drives on into the bay, out of the
                    // way, instead of holding there while the other robot backs off again and again (lab V032 2026-12-04).
                    if (await HeldAtFreeBayQueueAsync(held, cancellationToken)
                        && await EndRetreatHoldAsync(held.JobId, held.StepId, working.RobotId, cancellationToken))
                    {
                        logger.LogWarning("Deadlock: robot {Robot} held at the queue point of its free bay, in the way of robot {Other}: it drives on into the bay",
                            idleId, working.RobotId);
                        lock (DeadlockSince)
                        {
                            DeadlockSince.Remove(robotId);
                        }

                        retreats++;
                        continue;
                    }

                    var parted = !movedNothing && await RetreatAsync(held.JobId, held.StepId, idleId, held.Target, working.RobotId, working.StepId,
                        working.Target, cancellationToken, allowSpot: trafficOptions?.Value.ZoneChainRequested != true, winnerReleasesUnentered: true);
                    var heldBacker = parted ? idleId : working.RobotId;
                    if (!parted && !working.Recovery)
                    {
                        parted = await RetreatAsync(working.JobId, working.StepId, working.RobotId, working.Target, idleId, held.StepId,
                            held.Target, cancellationToken, allowSpot: trafficOptions?.Value.ZoneChainRequested != true, winnerReleasesUnentered: true);
                    }

                    if (!parted)
                    {
                        // No free place for either: holding there only waits out RetreatMaxHoldSeconds (sim 2026-12-01 H3,
                        // 82 s, then it drove on and they parted). It drives on now; a new lock is broken as a pair.
                        await EndRetreatHoldAsync(held.JobId, held.StepId, working.RobotId, cancellationToken);
                        continue;
                    }

                    if (parted)
                    {
                        await segmentedTraffic.ReleaseUnenteredReservationAsync(heldBacker == idleId ? working.RobotId : idleId,
                            DeadlockHoldSeconds, "DEADLOCK_HELD_RETREAT", cancellationToken);
                        lock (DeadlockSince)
                        {
                            LastRetreat[heldBacker] = now;
                            DeadlockSince.Remove(robotId);
                        }

                        retreats++;
                    }
                }
                else if ((physical.ContainsKey(working.RobotId) || trappedBy.ContainsKey(working.RobotId)) && !working.Recovery
                         && StillForSeconds(working.RobotId, now) >= ImmovableBlockerSeconds
                         && await HeldMoveAsync(idleId, cancellationToken) is null)
                {
                    // The robot in the way will not move at all (a failed robot of a payload recovery, one held by a STOP,
                    // one waiting for people at a stop): nothing parts them but going around it. Nav2's global costmap does
                    // not see robots, so the same plan comes back: the robot with work backs off to a free queue / parking
                    // point clear of it and drives on from there by another way (sim PR1 2026-12-01: the failed robot was
                    // carried to PARKING-A, the other robot's way north from PARKING-B ran past it, it stood there for good).
                    lock (DeadlockSince)
                    {
                        if (LastRetreat.TryGetValue(working.RobotId, out var lastBackOff)
                            && (now - lastBackOff).TotalSeconds < DeadlockCooldownSeconds)
                        {
                            continue;
                        }
                    }

                    // Went round it already and came back behind it (one corridor, no other way): going round again only
                    // drives back and forth while it stands there. Wait behind it; the technician is told (above).
                    if (behind.GoArounds >= MaxGoAroundsPerBlocker)
                    {
                        continue;
                    }

                    if (await RetreatAsync(working.JobId, working.StepId, working.RobotId, working.Target, idleId, Guid.Empty, null,
                            cancellationToken, allowSpot: trafficOptions?.Value.ZoneChainRequested != true))
                    {
                        logger.LogWarning("Deadlock: robot {Robot} goes around robot {Other}, which cannot move", working.RobotId, idleId);
                        NoteGoAround(working.RobotId, idleId);
                        lock (DeadlockSince)
                        {
                            LastRetreat[working.RobotId] = now;
                            DeadlockSince.Remove(robotId);
                        }

                        retreats++;
                    }
                }

                continue;
            }

            if (mine is null || theirs is null)
            {
                // An idle robot in the way is moved by RobotCareService instead; when that does not part them, someone is told.
                var other = byId.GetValueOrDefault(partnerId);
                await NoteNeitherDrivesAsync(robotId, partnerId, other?.X, other?.Y, now, cancellationToken);
                continue;
            }

            // One of them is already backing off: give that retreat time to finish. Only for a while — a retreat that
            // is itself held by the other robot never finishes, and skipping it forever left both waiting until the
            // NAVIGATE timed out.
            var pair = robotId.CompareTo(partnerId) < 0 ? (robotId, partnerId) : (partnerId, robotId);
            var episodeAge = NotePairLocked(pair, now);
            if (((mine.Value.Retreating && RetreatStillFresh(mine.Value.RobotId, now))
                 || (theirs.Value.Retreating && RetreatStillFresh(theirs.Value.RobotId, now)))
                && episodeAge < DeadlockHardLimitSeconds)
            {
                continue;
            }

            var mineAtGoal = await AtOwnGoalAsync(mine.Value, cancellationToken);
            var theirsAtGoal = await AtOwnGoalAsync(theirs.Value, cancellationToken);
            // Who gives way, one fixed order (lab 2026-11-30): the robot at its own stop never; then the one with nothing on
            // board; then the one farther from its goal; then the later Job (the smaller Job number goes first).
            var mineLeft = await GoalDistanceAsync(mine.Value, cancellationToken);
            var theirsLeft = await GoalDistanceAsync(theirs.Value, cancellationToken);
            var loser = mineAtGoal != theirsAtGoal
                ? (mineAtGoal ? theirs.Value : mine.Value)
                : mine.Value.Cargo != theirs.Value.Cargo
                    ? (mine.Value.Cargo ? theirs.Value : mine.Value)
                    : Math.Abs(mineLeft - theirsLeft) > GoalDistanceTieMeters
                        ? (mineLeft > theirsLeft ? mine.Value : theirs.Value)
                        : (await LaterJobAsync(mine.Value, theirs.Value, cancellationToken));
            (Guid Backer, DateTimeOffset At) steppedBack = default;
            bool afterStepBack;
            lock (DeadlockSince)
            {
                afterStepBack = LastStepBackOfPair.TryGetValue(pair, out steppedBack)
                                && (now - steppedBack.At).TotalSeconds < DeadlockSwapWithinSeconds;
            }

            if (afterStepBack)
            {
                // The robot that stepped back backs off properly now (no turn-taking).
                loser = steppedBack.Backer == robotId ? mine.Value : theirs.Value;
            }

            lock (DeadlockSince)
            {
                // Locked again soon after one of them backed off: that retreat did not free them, so the other backs off
                // (never a robot that stands at its own stop).
                if (!afterStepBack && mineAtGoal == theirsAtGoal
                    && LastLoserOfPair.TryGetValue(pair, out var previous) && previous.Loser == loser.RobotId
                    && (now - previous.At).TotalSeconds < DeadlockSwapWithinSeconds)
                {
                    loser = loser.RobotId == robotId ? theirs.Value : mine.Value;
                }
            }

            // A payload-recovery drive never backs off (its robot failed, or it goes for that cargo): the other one does,
            // with a proper retreat (no straight step back into the recovery robot's way). Two recovery drives: people decide.
            var recoveryPair = mine.Value.Recovery || theirs.Value.Recovery;
            if (mine.Value.Recovery && theirs.Value.Recovery)
            {
                // People decide, so they must be told (audit 2026-12-15: this pair was skipped before the report below).
                if (episodeAge >= DeadlockReportSeconds && MarkPairReported(pair))
                {
                    await ReportStuckPairAsync(mine.Value, partnerId, episodeAge, cancellationToken);
                }

                continue;
            }

            if (recoveryPair)
            {
                loser = mine.Value.Recovery ? theirs.Value : mine.Value;
            }

            var winnerId = loser.RobotId == robotId ? partnerId : robotId;
            var winnerMove = loser.RobotId == robotId ? theirs.Value : mine.Value;

            // Hard bound (lab 2026-11-30): a pair that is still locked after DeadlockHardLimitSeconds, whatever was tried,
            // is parted for sure: the one that gives way goes to a free parking / queue place (no cooldown, no step back);
            // still locked after DeadlockReportSeconds, a technician is told where the two stand.
            if (episodeAge >= DeadlockReportSeconds && MarkPairReported(pair))
            {
                await ReportStuckPairAsync(loser, winnerId, episodeAge, cancellationToken);
            }
            else if (PairKeepsLocking(pair, now, out var partings))
            {
                await ReportStuckPairAsync(loser, winnerId, episodeAge, cancellationToken, partings);
            }

            if (episodeAge >= DeadlockHardLimitSeconds && MarkPairForced(pair))
            {
                var forcedLoser = loser;
                var forced = await RetreatAsync(loser.JobId, loser.StepId, loser.RobotId, loser.Target, winnerId, winnerMove.StepId,
                    winnerMove.Target, cancellationToken, allowSpot: false, winnerReleasesUnentered: true);
                if (!forced && !recoveryPair)
                {
                    var other = loser.RobotId == robotId ? theirs.Value : mine.Value;
                    if (!(other.RobotId == robotId ? mineAtGoal : theirsAtGoal))
                    {
                        forced = await RetreatAsync(other.JobId, other.StepId, other.RobotId, other.Target, loser.RobotId, loser.StepId,
                            loser.Target, cancellationToken, allowSpot: false, winnerReleasesUnentered: true);
                        forcedLoser = forced ? other : loser;
                    }
                }

                logger.LogWarning("Deadlock: robots {A} and {B} still locked after {Seconds:F0} s: {Robot} {Outcome}",
                    robotId, partnerId, episodeAge, forcedLoser.RobotId,
                    forced ? "sent to a free parking / queue place" : "has no free place to go");
                if (forced)
                {
                    var forcedWinner = forcedLoser.RobotId == robotId ? partnerId : robotId;
                    await segmentedTraffic.ReleaseUnenteredReservationAsync(forcedWinner, DeadlockHoldSeconds, "DEADLOCK_FORCED_RETREAT", cancellationToken);
                    lock (DeadlockSince)
                    {
                        LastRetreat[forcedLoser.RobotId] = now;
                        LastLoserOfPair[pair] = (forcedLoser.RobotId, now);
                        NotePairPartedLocked(pair, now);
                        DeadlockSince.Remove(robotId);
                    }

                    retreats++;
                    continue;
                }
            }

            lock (DeadlockSince)
            {
                if (LastRetreat.TryGetValue(loser.RobotId, out var last) && (now - last).TotalSeconds < DeadlockCooldownSeconds)
                {
                    continue;
                }
            }

            // Zones traffic: standing too close to drive past or turn away, one of them backs straight off first.
            if (trafficOptions?.Value.ZonesOnlyRequested == true && !afterStepBack && !recoveryPair
                && await EscapeChoiceAsync(loser, winnerMove, cancellationToken) is { } escape)
            {
                var backer = escape.Backer;
                var other = backer.RobotId == loser.RobotId ? winnerMove : loser;
                if (await StepBackAsync(backer, other.RobotId, other.StepId, cancellationToken, escape.Maneuver))
                {
                    var freedForStep = await segmentedTraffic.ReleaseUnenteredReservationAsync(
                        other.RobotId, StepBackHoldSeconds, "DEADLOCK_STEP_BACK", cancellationToken);
                    if (!freedForStep.Ok)
                    {
                        logger.LogWarning("Deadlock: could not free what robot {Robot} was granted: {Reason}", other.RobotId, freedForStep.Reason);
                    }

                    lock (DeadlockSince)
                    {
                        LastRetreat[backer.RobotId] = now;
                        LastLoserOfPair[pair] = (backer.RobotId, now);
                        NotePairPartedLocked(pair, now);
                        LastStepBackOfPair[pair] = (backer.RobotId, now);
                        DeadlockSince.Remove(robotId);
                    }

                    retreats++;
                    continue;
                }
            }

            // Each time the same pair locks again soon after a back-off, look for free floor farther away (1.2 → 2 → 3 m)
            // instead of sending the robot across the floor to an endpoint whose way crosses the other robot.
            double spotRadius;
            lock (DeadlockSince)
            {
                var relockCount = PairRelocks.TryGetValue(pair, out var relocks)
                                  && (now - relocks.Since).TotalSeconds < DeadlockSwapWithinSeconds ? relocks.Count : 0;
                spotRadius = relockCount switch { 0 => YieldSpotMaxMeters, 1 => 2.0, _ => 3.0 };
            }

            // Zone chain: never to a free-floor spot. A spot knows no zones: sim V022 2026-11-24 backed a robot off onto
            // lane LTR inside the INBOUND/OUTBOUND column, where it then held the column and blocked the other robot.
            var allowSpot = trafficOptions?.Value.ZoneChainRequested != true;
            var backedOff = await RetreatAsync(loser.JobId, loser.StepId, loser.RobotId, loser.Target, winnerId, winnerMove.StepId,
                winnerMove.Target, cancellationToken, allowSpot, spotRadius, winnerReleasesUnentered: true);
            if (!backedOff)
            {
                var altLoser = loser.RobotId == robotId ? theirs.Value : mine.Value;
                var altWinnerId = altLoser.RobotId == robotId ? partnerId : robotId;
                var altWinnerGoal = loser.Target;
                if (!(altLoser.RobotId == robotId ? mineAtGoal : theirsAtGoal)
                    && (!LastRetreat.TryGetValue(altLoser.RobotId, out var altLast) || (now - altLast).TotalSeconds >= DeadlockCooldownSeconds))
                {
                    if (await RetreatAsync(altLoser.JobId, altLoser.StepId, altLoser.RobotId, altLoser.Target, altWinnerId, loser.StepId,
                            altWinnerGoal, cancellationToken, allowSpot, spotRadius, winnerReleasesUnentered: true))
                    {
                        loser = altLoser;
                        winnerId = altWinnerId;
                        backedOff = true;
                    }
                }
            }

            int stepBacksOfPair;
            lock (DeadlockSince)
            {
                stepBacksOfPair = PairStepBacks.TryGetValue(pair, out var sb) && (now - sb.Since).TotalSeconds < DeadlockSwapWithinSeconds ? sb.Count : 0;
            }

            if (!backedOff && afterStepBack && !recoveryPair && trafficOptions?.Value.ZonesOnlyRequested == true
                && stepBacksOfPair < MaxStepBacksPerPair
                && await EscapeChoiceAsync(loser, winnerMove, cancellationToken) is { } again)
            {
                // Neither robot has a free place to back off to, right after a step back: step back once more instead of
                // waiting for the step-back memory to expire. Lab 2026-12-08 (J081226001/002): "a retreat only" after
                // RBT-001's step back found no place for either robot, and the pair stood face to face for 100 s until
                // the 120 s memory ran out; the next step back (0.5 m straight) parted them at once.
                var backer = again.Backer;
                var other = backer.RobotId == loser.RobotId ? winnerMove : loser;
                if (await StepBackAsync(backer, other.RobotId, other.StepId, cancellationToken, again.Maneuver))
                {
                    var freedAgain = await segmentedTraffic.ReleaseUnenteredReservationAsync(
                        other.RobotId, StepBackHoldSeconds, "DEADLOCK_STEP_BACK", cancellationToken);
                    if (!freedAgain.Ok)
                    {
                        logger.LogWarning("Deadlock: could not free what robot {Robot} was granted: {Reason}", other.RobotId, freedAgain.Reason);
                    }

                    lock (DeadlockSince)
                    {
                        LastRetreat[backer.RobotId] = now;
                        LastLoserOfPair[pair] = (backer.RobotId, now);
                        NotePairPartedLocked(pair, now);
                        LastStepBackOfPair[pair] = (backer.RobotId, now);
                        PairStepBacks[pair] = (stepBacksOfPair + 1, stepBacksOfPair == 0 ? now : PairStepBacks[pair].Since);
                        DeadlockSince.Remove(robotId);
                    }

                    logger.LogWarning("Deadlock: no free place to back off to for either robot after a step back: {Robot} steps back again",
                        backer.RobotId);
                    retreats++;
                    continue;
                }
            }

            if (backedOff)
            {
                // What the other robot was granted but never entered lies around the one that backs off: free it, and
                // let the other robot wait a moment, so the retreat can get through.
                var freed = await segmentedTraffic.ReleaseUnenteredReservationAsync(
                    winnerId, DeadlockHoldSeconds, "DEADLOCK_RETREAT", cancellationToken);
                if (!freed.Ok)
                {
                    logger.LogWarning("Deadlock: could not free what robot {Robot} was granted: {Reason}", winnerId, freed.Reason);
                }

                lock (DeadlockSince)
                {
                    LastRetreat[loser.RobotId] = now;
                    LastLoserOfPair[pair] = (loser.RobotId, now);
                    NotePairPartedLocked(pair, now);
                    PairRelocks[pair] = PairRelocks.TryGetValue(pair, out var seen) && (now - seen.Since).TotalSeconds < DeadlockSwapWithinSeconds
                        ? (seen.Count + 1, seen.Since)
                        : (1, now);
                    DeadlockSince.Remove(robotId);
                }

                retreats++;
            }
        }

        return retreats;
    }

    private string Key(JobStep step) =>
        db.WorkflowSteps.AsNoTracking().Where(w => w.Id == step.WorkflowStepId).Select(w => w.StepKey).FirstOrDefault()
        ?? step.Id.ToString("N");

    private static double SegmentDistance(double px, double py, double ax, double ay, double bx, double by)
    {
        var vx = bx - ax;
        var vy = by - ay;
        var len = vx * vx + vy * vy;
        var t = len <= 0 ? 0 : Math.Clamp(((px - ax) * vx + (py - ay) * vy) / len, 0, 1);
        return Math.Sqrt(Math.Pow(px - (ax + t * vx), 2) + Math.Pow(py - (ay + t * vy), 2));
    }

    /// <summary>
    /// The robot started its deadlock retreat less than two cooldowns ago. Unknown start (host restarted mid-retreat):
    /// not fresh, so the pair is resolved again instead of waited on forever.
    /// </summary>
    private static bool RetreatStillFresh(Guid robotId, DateTimeOffset now)
    {
        lock (DeadlockSince)
        {
            return LastRetreat.TryGetValue(robotId, out var started) && (now - started).TotalSeconds < 2 * DeadlockCooldownSeconds;
        }
    }

    /// <param name="Recovery">A payload-recovery drive (the failed robot evacuating with its cargo, or the second robot going
    /// for it) of a RECOVERY_REQUIRED Job: it never backs off, the other robot of a deadlock does.</param>
    private readonly record struct OpenMove(
        Guid RobotId, Guid JobId, Guid StepId, DateTimeOffset StartedAt, bool Cargo, Guid? Target, bool Retreating = false, bool Recovery = false);

    /// <summary>The robot stands within <see cref="AtOwnGoalMeters"/> of the target of its open MOVE.</summary>
    private async Task<bool> AtOwnGoalAsync(OpenMove move, CancellationToken cancellationToken)
    {
        if (move.Retreating || move.Target is not { } target
            || await fleet.GetRobotAsync(move.RobotId, cancellationToken) is not { } robot
            || await navigation.GetEndpointPoseAsync(target, cancellationToken) is not { } goal)
        {
            return false;
        }

        return Math.Sqrt(Math.Pow(robot.PoseX - goal.X, 2) + Math.Pow(robot.PoseY - goal.Y, 2)) <= AtOwnGoalMeters;
    }

    /// <summary>A pair still locked this long (from the first look, whatever was tried) is parted for sure.</summary>
    public const double DeadlockHardLimitSeconds = 20;

    /// <summary>A pair still locked this long: a technician is told (once per lock).</summary>
    public const double DeadlockReportSeconds = 45;

    /// <summary>A lock not seen for this long has ended (a retreat in progress leaves the pair unlocked for a while).</summary>
    private const double LockEndedAfterSeconds = 8;

    private sealed class PairLock
    {
        public DateTimeOffset Since { get; init; }
        public DateTimeOffset LastSeen { get; set; }
        public bool Forced { get; set; }
        public bool Reported { get; set; }
    }

    /// <summary>Pairs locked now: since when (first look), and whether the hard bound / the report already acted.</summary>
    private static readonly Dictionary<(Guid, Guid), PairLock> PairLocks = [];

    private static double NotePairLocked((Guid, Guid) pair, DateTimeOffset now)
    {
        lock (DeadlockSince)
        {
            if (!PairLocks.TryGetValue(pair, out var l))
            {
                PairLocks[pair] = l = new PairLock { Since = now };
            }

            l.LastSeen = now;
            return (now - l.Since).TotalSeconds;
        }
    }

    private static bool MarkPairForced((Guid, Guid) pair)
    {
        lock (DeadlockSince)
        {
            if (!PairLocks.TryGetValue(pair, out var l) || l.Forced)
            {
                return false;
            }

            l.Forced = true;
            return true;
        }
    }

    private static bool MarkPairReported((Guid, Guid) pair)
    {
        lock (DeadlockSince)
        {
            if (!PairLocks.TryGetValue(pair, out var l) || l.Reported)
            {
                return false;
            }

            l.Reported = true;
            return true;
        }
    }

    private static void ForgetEndedLocks(DateTimeOffset now)
    {
        lock (DeadlockSince)
        {
            foreach (var key in PairLocks.Where(kv => (now - kv.Value.LastSeen).TotalSeconds > LockEndedAfterSeconds)
                         .Select(kv => kv.Key).ToList())
            {
                PairLocks.Remove(key);
            }
        }
    }

    /// <param name="partings">Non-zero: the pair was parted this often lately and locked again each time.</param>
    private async Task ReportStuckPairAsync(OpenMove loser, Guid otherRobotId, double ageSeconds, CancellationToken cancellationToken, int partings = 0)
    {
        var a = await fleet.GetRobotAsync(loser.RobotId, cancellationToken);
        var b = await fleet.GetRobotAsync(otherRobotId, cancellationToken);
        var jobNo = await db.Jobs.AsNoTracking().Where(j => j.Id == loser.JobId).Select(j => j.JobNo).FirstOrDefaultAsync(cancellationToken) ?? "";
        var where = $"{a?.Code ?? loser.RobotId.ToString()} at ({a?.PoseX:F2}, {a?.PoseY:F2}), "
                    + $"{b?.Code ?? otherRobotId.ToString()} at ({b?.PoseX:F2}, {b?.PoseY:F2})";
        logger.LogError("Deadlock: robots still locked after {Seconds:F0} s ({Partings} partings lately), a technician is needed: {Where}",
            ageSeconds, partings, where);
        if (issueReporter is null)
        {
            return;
        }

        try
        {
            await issueReporter.ReportAsync(new SystemIssueDraft(
                $"deadlock:{loser.RobotId:N}:{otherRobotId:N}:{DateTimeOffset.UtcNow:yyyyMMddHHmm}",
                loser.JobId, jobNo, null, loser.RobotId, null,
                (partings > 0
                    ? $"Two robots keep locking each other: the fleet parted them {partings} times in the last {DeadlockSwapWithinSeconds:F0} s and they met again each time: {where}. "
                    : $"Two robots have been waiting for each other for {ageSeconds:F0} s and the fleet could not part them: {where}. ")
                + "Look at the floor between them, then start a manual rescue on one of them (Robots > Manual drive > "
                + "\"Manual rescue\": its Job holds, you drive it clear by hand, then end the rescue and the Job drives on).",
                High: true), cancellationToken);
        }
        catch (Exception ex) when (ex is not OperationCanceledException)
        {
            logger.LogWarning(ex, "Deadlock: the technician issue could not be opened");
        }
    }

    /// <summary>Goal distances closer than this are a tie (the Job number decides).</summary>
    public const double GoalDistanceTieMeters = 0.5;

    /// <summary>Straight-line distance from the robot to the target of its MOVE; +inf when unknown.</summary>
    private async Task<double> GoalDistanceAsync(OpenMove move, CancellationToken cancellationToken)
    {
        if (move.Target is not { } target
            || await fleet.GetRobotAsync(move.RobotId, cancellationToken) is not { } robot
            || await navigation.GetEndpointPoseAsync(target, cancellationToken) is not { } goal)
        {
            return double.PositiveInfinity;
        }

        return Math.Sqrt(Math.Pow(robot.PoseX - goal.X, 2) + Math.Pow(robot.PoseY - goal.Y, 2));
    }

    /// <summary>The move of the later Job (bigger Job number); the leg that started later when the numbers are equal.</summary>
    private async Task<OpenMove> LaterJobAsync(OpenMove a, OpenMove b, CancellationToken cancellationToken)
    {
        var numbers = await db.Jobs.AsNoTracking().Where(j => j.Id == a.JobId || j.Id == b.JobId)
            .Select(j => new { j.Id, j.JobNo }).ToDictionaryAsync(j => j.Id, j => j.JobNo, cancellationToken);
        var cmp = string.CompareOrdinal(numbers.GetValueOrDefault(a.JobId), numbers.GetValueOrDefault(b.JobId));
        return cmp != 0 ? (cmp > 0 ? a : b) : (a.StartedAt >= b.StartedAt ? a : b);
    }

    /// <summary>The robot's MOVE that has a NAVIGATE out, if any.</summary>
    private async Task<OpenMove?> OpenMoveAsync(Guid robotId, CancellationToken cancellationToken)
    {
        // Lab 2026-11-29 (real V030): a failed robot evacuating with its cargo (RECOVERY_REQUIRED Job, RECOVERY task) and a
        // robot with work waited for each other for minutes: only RUNNING Jobs were looked at, so nothing broke the deadlock.
        var steps = await db.JobSteps.AsNoTracking()
            .Where(s => s.StepType == StepType.MOVE && s.Status == JobStepStatus.EXECUTING
                        && (s.JobTask.Job.Status == JobStatus.RUNNING || s.JobTask.Job.Status == JobStatus.RECOVERY_REQUIRED))
            .Select(s => new
            {
                s.Id, s.JobTask.JobId, s.StartedAt, s.ResolvedInputs, s.OutputValues, s.TargetEndpointId,
                JobStatus = s.JobTask.Job.Status, s.JobTask.ContextValues
            })
            .ToListAsync(cancellationToken);
        var step = steps.FirstOrDefault(s =>
            s.ResolvedInputs.TryGetValue("robotId", out var r) && r.ValueKind == JsonValueKind.String && r.GetGuid() == robotId
            && s.OutputValues.ContainsKey(RobotCommandIdKey)
            && (s.JobStatus == JobStatus.RUNNING
                || (s.ContextValues.TryGetValue("executionScope", out var scope) && scope.ValueKind == JsonValueKind.String
                    && scope.GetString() == "RECOVERY")));
        if (step is null)
        {
            return null;
        }

        var retreating = step.OutputValues.TryGetValue(AreaQueueZoneKey, out var z)
                         && z.ValueKind == JsonValueKind.String
                         && z.GetString() == DeadlockRetreatZone;
        var cargo = await db.JobContainers.AsNoTracking()
            .AnyAsync(c => c.JobId == step.JobId && c.Status == JobContainerStatus.ONBOARD, cancellationToken);
        var recovery = step.JobStatus == JobStatus.RECOVERY_REQUIRED;
        cargo |= recovery && await db.JobRecoveryCases.AsNoTracking()
            .AnyAsync(c => c.JobId == step.JobId && c.ResolvedAt == null && c.FromRobotId == robotId, cancellationToken);
        return new OpenMove(robotId, step.JobId, step.Id, step.StartedAt ?? DateTimeOffset.MinValue, cargo, step.TargetEndpointId,
            retreating, recovery);
    }

    /// <summary>
    /// A MOVE that backed off (or stepped back) and now holds where it stands for the other robot to pass: no NAVIGATE out,
    /// no retreat leg left to drive (<see cref="RetreatHoldReasonAsync"/>).
    /// </summary>
    private static bool IsRetreatHold(IReadOnlyDictionary<string, JsonElement> outputs) =>
        outputs.ContainsKey(RetreatFromStepKey) && !outputs.ContainsKey(RobotCommandIdKey)
        && !outputs.ContainsKey(RetreatToKey) && !outputs.ContainsKey(RetreatToPoseKey) && !outputs.ContainsKey(StepBackKey);

    /// <summary>The idle robot stands on (within <see cref="IdleOnGoalMeters"/> of) the endpoint.</summary>
    private async Task<bool> IdleOnGoalAsync(Guid idleId, Guid goalId, CancellationToken cancellationToken)
    {
        var idle = await fleet.GetRobotAsync(idleId, cancellationToken);
        var goal = await navigation.GetEndpointPoseAsync(goalId, cancellationToken);
        return idle is not null && goal is not null
               && Math.Sqrt(Math.Pow(idle.PoseX - goal.X, 2) + Math.Pow(idle.PoseY - goal.Y, 2)) <= IdleOnGoalMeters;
    }

    private const double IdleOnGoalMeters = 0.6;

    /// <summary>
    /// Cancels the robot's NAVIGATE and lets its MOVE start over at the next wake: the area / goal checks run again, so a
    /// goal another robot stands on sends it to that goal's queue point. For a robot waiting at the mouth of a bay an idle
    /// robot was left in (sim 2026-12-01 S2: that only happened once its NAVIGATE timed out as blocked, 50 s later).
    /// </summary>
    private async Task<bool> RestartMoveAsync(Guid jobId, Guid stepId, Guid robotId, string why, CancellationToken cancellationToken)
    {
        await AreaGate.WaitAsync(cancellationToken);
        try
        {
            var job = await LoadJobAsync(jobId, cancellationToken);
            var (task, step) = OrderedSteps(job).First(x => x.Step.Id == stepId);
            if (job.Status != JobStatus.RUNNING || step.Status != JobStepStatus.EXECUTING
                || !step.OutputValues.TryGetValue(RobotCommandIdKey, out var oldEl) || oldEl.ValueKind != JsonValueKind.String)
            {
                return false;
            }

            var old = oldEl.GetGuid();
            var superseded = SupersededCommandIds(step.OutputValues);
            superseded.Add(old);
            var now = DateTimeOffset.UtcNow;
            step.OutputValues = new Dictionary<string, JsonElement>
            {
                [SupersededCommandIdsKey] = JsonSerializer.SerializeToElement(superseded),
                [AreaWaitSinceKey] = JsonSerializer.SerializeToElement(now),
                [WaitUntilKey] = JsonSerializer.SerializeToElement(now.AddSeconds(WaitRecheckSeconds)),
                ["waitingFor"] = JsonSerializer.SerializeToElement($"starting over ({why})")
            };
            SetStepStatus(job, task, step, Key(step), JobStepStatus.WAITING, now);
            await SaveAndPublishAsync(cancellationToken);
            await fleet.CancelNavigationAsync(robotId, old, cancellationToken);
            logger.LogWarning("Deadlock: job {JobNo} starts its MOVE over ({Why})", job.JobNo, why);
            return true;
        }
        finally
        {
            AreaGate.Release();
        }
    }

    /// <summary>
    /// Ends the hold of a MOVE that backed off: it drives on to its own goal at the next wake (traffic still decides what it
    /// may enter). For a hold that only blocks the robot it waits for, with no free place for either to back off to.
    /// </summary>
    private async Task<bool> EndRetreatHoldAsync(Guid jobId, Guid stepId, Guid waitingRobotId, CancellationToken cancellationToken)
    {
        await AreaGate.WaitAsync(cancellationToken);
        try
        {
            var job = await LoadJobAsync(jobId, cancellationToken);
            var (_, step) = OrderedSteps(job).First(x => x.Step.Id == stepId);
            if (job.Status != JobStatus.RUNNING || step.Status != JobStepStatus.WAITING || !IsRetreatHold(step.OutputValues))
            {
                return false;
            }

            var now = DateTimeOffset.UtcNow;
            var outputs = new Dictionary<string, JsonElement>(step.OutputValues);
            outputs.Remove(RetreatFromStepKey);
            outputs.Remove(RetreatFromRobotKey);
            // Kept (as now): the wake loop wakes a waiting MOVE only while it carries it.
            outputs[AreaWaitSinceKey] = JsonSerializer.SerializeToElement(now);
            if (outputs.TryGetValue(AreaQueueZoneKey, out var zone) && zone.ValueKind == JsonValueKind.String
                && zone.GetString() == DeadlockRetreatZone)
            {
                outputs.Remove(AreaQueueZoneKey);
            }

            outputs[WaitUntilKey] = JsonSerializer.SerializeToElement(now);
            outputs["waitingFor"] = JsonSerializer.SerializeToElement("driving on (nowhere to back off to)");
            step.OutputValues = outputs;
            await SaveAndPublishAsync(cancellationToken);
            logger.LogWarning("Deadlock: job {JobNo} stops holding for robot {Robot} (it stood in its way, no free place to back off to); it drives on",
                job.JobNo, waitingRobotId);
            return true;
        }
        finally
        {
            AreaGate.Release();
        }
    }

    /// <summary>The robot's MOVE that holds after backing off (RUNNING Job), as an <see cref="OpenMove"/>; null when none.</summary>
    private async Task<OpenMove?> HeldMoveAsync(Guid robotId, CancellationToken cancellationToken)
    {
        var steps = await db.JobSteps.AsNoTracking()
            .Where(s => s.StepType == StepType.MOVE && s.Status == JobStepStatus.WAITING && s.JobTask.Job.Status == JobStatus.RUNNING)
            .Select(s => new { s.Id, s.JobTask.JobId, s.StartedAt, s.ResolvedInputs, s.OutputValues, s.TargetEndpointId })
            .ToListAsync(cancellationToken);
        var step = steps.FirstOrDefault(s =>
            s.ResolvedInputs.TryGetValue("robotId", out var r) && r.ValueKind == JsonValueKind.String && r.GetGuid() == robotId
            && IsRetreatHold(s.OutputValues));
        if (step is null)
        {
            return null;
        }

        var cargo = await db.JobContainers.AsNoTracking()
            .AnyAsync(c => c.JobId == step.JobId && c.Status == JobContainerStatus.ONBOARD, cancellationToken);
        return new OpenMove(robotId, step.JobId, step.Id, step.StartedAt ?? DateTimeOffset.MinValue, cargo, step.TargetEndpointId, Retreating: true);
    }

    /// <summary>
    /// Cancels the robot's NAVIGATE and sends it to a free parking place or wait point (<see cref="WaitPoints"/>) clear of
    /// the other robot: of its body, of the way it planned (its proposed traffic path; the straight line to its goal when
    /// none is known) and of its goal. Of those, the one that costs this robot the least detour to its own goal. It
    /// then waits there until the other robot's MOVE is over (<see cref="RetreatHoldReasonAsync"/>).
    /// </summary>
    /// <param name="winnerReleasesUnentered">The caller frees what the other robot was granted but never entered right after
    /// this retreat is chosen (ReleaseUnenteredReservationAsync): only the zones its body stands in then block the way back.
    /// Lab 2026-12-08 (J081226001/002, face to face at EP-QUEUE-A): each robot's granted zones ahead blocked every way back of
    /// the other, "no free place to back off to" 644 times in 100 s, while those zones would have been freed by the retreat.</param>
    private async Task<bool> RetreatAsync(
        Guid jobId, Guid stepId, Guid robotId, Guid? ownGoalId, Guid winnerId, Guid winnerStepId, Guid? winnerGoalId,
        CancellationToken cancellationToken, bool allowSpot = true, double spotRadius = YieldSpotMaxMeters,
        bool winnerReleasesUnentered = false)
    {
        var robot = await fleet.GetRobotAsync(robotId, cancellationToken);
        var winner = await fleet.GetRobotAsync(winnerId, cancellationToken);
        if (robot is null || winner is null)
        {
            return false;
        }

        // Never into the fence of a charger another robot takes (ChargerGuard, lab 2026-12-14): nothing backs off in there.
        var endpoints = Services.ChargerGuard.Usable(
            await navigation.GetEndpointsOnMapAsync(robot.CurrentMapVersionId, cancellationToken),
            await Services.ChargerGuard.OccupiedAsync(db, fleet, navigation, robot.CurrentMapVersionId, cancellationToken), robotId);
        var others = (await fleet.GetDispatchCandidatesAsync(robot.CurrentMapVersionId, cancellationToken))
            .Where(r => r.Id != robotId && r.LocalizationStatus == LocalizationStatus.LOCALIZED)
            .ToList();
        static double Dist(double ax, double ay, double bx, double by) => Math.Sqrt(Math.Pow(ax - bx, 2) + Math.Pow(ay - by, 2));
        var winnerGoal = winnerGoalId is { } g ? await navigation.GetEndpointPoseAsync(g, cancellationToken) : null;
        // The straight way there may not come closer to the other robot than it stands now (>= 0.6 m when farther). The
        // way starts where the robot stands: 0.6 m flat refused every place to two robots 0.57 m apart, the very case a
        // back-off is for (lab V030 2026-12-01 H5: "no free place to back off to" for both, PARKING-A/B free).
        var startGap = Dist(winner.PoseX, winner.PoseY, robot.PoseX, robot.PoseY);
        // Away from the other robot, its goal and the straight line between them: not into the way it is about to go.
        double Away(double x, double y)
        {
            var d = Dist(x, y, winner.PoseX, winner.PoseY);
            if (winnerGoal is null)
            {
                return d;
            }

            var vx = winnerGoal.X - winner.PoseX;
            var vy = winnerGoal.Y - winner.PoseY;
            var len = vx * vx + vy * vy;
            var t = len <= 0 ? 0 : Math.Clamp(((x - winner.PoseX) * vx + (y - winner.PoseY) * vy) / len, 0, 1);
            var line = Dist(x, y, winner.PoseX + t * vx, winner.PoseY + t * vy);
            return Math.Min(d, Math.Min(Dist(x, y, winnerGoal.X, winnerGoal.Y), line));
        }

        var waitPointCodes = WaitPointCodes();
        var winnerPath = await ProposedPathAsync(winnerId, cancellationToken);
        var ownGoal = ownGoalId is { } og ? await navigation.GetEndpointPoseAsync(og, cancellationToken) : null;
        // Clear of the way the other robot is going to drive: the path it proposed (beyond the point it stands at).
        bool OffItsPath(double x, double y) =>
            winnerPath.Count == 0 || winnerPath.All(p => Dist(x, y, p.X, p.Y) >= PathClearanceMeters);
        double Detour(EndpointPoseWithType e) =>
            Dist(robot.PoseX, robot.PoseY, e.X, e.Y) + (ownGoal is null ? 0 : Dist(e.X, e.Y, ownGoal.X, ownGoal.Y));
        // Never onto the way the other robot is going to drive: that only locks the pair again, longer. Parking places
        // and wait points first; a map with too few of them (MAP-ONE V013) also lends any free endpoint no live Job is
        // headed to (a charger never).
        var headedTo = await LiveMoveTargetsAsync(cancellationToken);
        // Zones traffic: the way there may not run through a zone the other robot holds (a robot inside a dead-end bay
        // cannot back off through the corridor the other one holds: sim V029 2026-11-29, both waited for good).
        var reachable = await RetreatReachableAsync(robot, winnerId, cancellationToken, winnerReleasesUnentered ? winner : null);
        var inTheWaitedZone = await InTheWaitedZoneAsync(robot, winnerId, cancellationToken);
        var standAside = endpoints.Where(e => Services.WaitPoints.IsStandAside(e, waitPointCodes)).ToList();
        // Borrowed endpoints only close by: a far one (another shelf row) turns giving way into a long round trip.
        var lent = endpoints
            .Where(e => e.IsEnabled && e.EndpointType != WaroTrans.Navigation.Enums.EndpointType.CHARGER
                        && !standAside.Contains(e) && !headedTo.Contains(e.Id)
                        && Dist(robot.PoseX, robot.PoseY, e.X, e.Y) <= LentEndpointMaxMeters)
            .ToList();
        // Best: step aside right here, out of the other robot's way (user, 2026-11-23: a robot at the end of the shelf B
        // lane drove all the way to a queue point to let the other one pass). Endpoints only when no spot close by is free.
        var spot = allowSpot ? await YieldSpotAsync(robot, winner, winnerGoal, others, cancellationToken, spotRadius) : null;
        // The other robot already holds after backing off itself: it asks traffic for nothing, so "staying put" here looks
        // clear of its way while it is not, and the two would hold for each other until the hold limit (lab V032 2026-12-07
        // H4: RBT-002 held on PARKING-B, then RBT-001 "backed off" to EP-QUEUE-B where it stood; 75 s, nobody moved).
        // This robot then really leaves, and the other one drives on.
        var winnerHeld = await HeldMoveAsync(winnerId, cancellationToken);
        // Zone chain: only places a robot may park or queue at (by type), never a borrowed work endpoint.
        var zoneChainRetreat = trafficOptions?.Value.ZoneChainRequested == true;
        var target = spot is null ? Pick(standAside.Where(e => e.EndpointType == WaroTrans.Navigation.Enums.EndpointType.QUEUE))
                                    ?? Pick(standAside.Where(e => !zoneChainRetreat || e.EndpointType == WaroTrans.Navigation.Enums.EndpointType.PARK))
                                    ?? (zoneChainRetreat ? null : Pick(lent)) : null;
        EndpointPoseWithType? Pick(IEnumerable<EndpointPoseWithType> pool)
        {
            var candidates = pool
            .Where(e => OffItsPath(e.X, e.Y) && reachable(e.X, e.Y) && !inTheWaitedZone(e.X, e.Y)
                        && (winnerHeld is null
                            || Dist(e.X, e.Y, robot.PoseX, robot.PoseY) > Math.Max(e.PositionTolerance, RetreatArrivalToleranceMeters) + 0.02)
                        && RetreatPlaceGivesWay(Dist(e.X, e.Y, robot.PoseX, robot.PoseY), e.PositionTolerance, Away(robot.PoseX, robot.PoseY))
                        // not through the other robot: the straight way there passes >= 0.6 m from its body
                        && SegmentDistance(winner.PoseX, winner.PoseY, robot.PoseX, robot.PoseY, e.X, e.Y) >= Math.Min(0.6, startGap - 0.02)
                        && others.All(o => Dist(e.X, e.Y, o.PoseX, o.PoseY) > Math.Max(0.30, e.PositionTolerance)))
            .ToList();
            // Best: clear of the other robot and of where it is going, least detour for this robot (staying put is
            // least). Else the place farthest from the other robot, its goal and the line between them.
            return candidates.Where(e => Away(e.X, e.Y) >= WaitClearanceMeters).OrderBy(Detour).FirstOrDefault()
                   ?? candidates.OrderByDescending(e => Away(e.X, e.Y)).FirstOrDefault();
        }

        EndpointPoseSnapshot? pose = null;
        if (spot is { } free)
        {
            pose = new EndpointPoseSnapshot(Guid.Empty, robot.CurrentMapVersionId,
                FormattableString.Invariant($"spot ({free.X:F2}, {free.Y:F2})"), free.X, free.Y, free.Yaw, true, RetreatArrivalToleranceMeters);
        }
        else if (target is not null)
        {
            pose = await navigation.GetEndpointPoseAsync(target.Id, cancellationToken);
        }

        if (pose is null)
        {
            if (LogDeadlockNow($"no-place:{robot.Code}", DateTimeOffset.UtcNow))
            {
                logger.LogWarning("Deadlock: robot {Robot} has no free place to back off to", robot.Code);
            }

            return false;
        }

        await AreaGate.WaitAsync(cancellationToken);
        try
        {
            var job = await LoadJobAsync(jobId, cancellationToken);
            var (task, step) = OrderedSteps(job).First(x => x.Step.Id == stepId);
            // Also a MOVE that stepped back and now holds where it stands (no NAVIGATE out): the step back did not free
            // the other robot, so it backs off for real (sim 2026-12-01 H3: held 86 s across the other one's way).
            var holding = step.Status == JobStepStatus.WAITING && IsRetreatHold(step.OutputValues);
            Guid? old = null;
            if (step.OutputValues.TryGetValue(RobotCommandIdKey, out var oldEl) && oldEl.ValueKind == JsonValueKind.String)
            {
                old = oldEl.GetGuid();
            }

            if (job.Status != JobStatus.RUNNING || !(holding || (step.Status == JobStepStatus.EXECUTING && old is not null)))
            {
                return false;
            }

            // Already driving back to this very place: sending it again only cancels and restarts the same drive (lab V030
            // 2026-12-01 H3: 100 NAVIGATEs to EP-QUEUE-B, each cancelled 12 s later; the robot never got there).
            if (step.Status == JobStepStatus.EXECUTING
                && step.OutputValues.TryGetValue(AreaQueueZoneKey, out var leg) && leg.ValueKind == JsonValueKind.String
                && leg.GetString() == DeadlockRetreatZone
                && ((spot is null && step.OutputValues.TryGetValue(RetreatToKey, out var to) && to.ValueKind == JsonValueKind.String
                     && to.GetGuid() == pose.Id)
                    || (spot is { } again && step.OutputValues.TryGetValue(RetreatToPoseKey, out var sp) && sp.ValueKind == JsonValueKind.Object
                        && Dist(sp.GetProperty("x").GetDouble(), sp.GetProperty("y").GetDouble(), again.X, again.Y) <= 0.15)))
            {
                logger.LogInformation("Deadlock: robot {Robot} (job {JobNo}) is already backing off to {Endpoint}", robot.Code, job.JobNo, pose.Code);
                return true;
            }

            var superseded = SupersededCommandIds(step.OutputValues);
            if (old is { } cancelled)
            {
                superseded.Add(cancelled);
            }
            var now = DateTimeOffset.UtcNow;
            // First the old NAVIGATE stops counting (its CANCELED must not fail the MOVE), then it is cancelled. The
            // retreat NAVIGATE leaves from StartMoveAsync once the robot has no command in flight any more.
            step.OutputValues = new Dictionary<string, JsonElement>
            {
                [SupersededCommandIdsKey] = JsonSerializer.SerializeToElement(superseded),
                [AreaWaitSinceKey] = JsonSerializer.SerializeToElement(now),
                [AreaQueueZoneKey] = JsonSerializer.SerializeToElement(DeadlockRetreatZone),
                [RetreatFromStepKey] = JsonSerializer.SerializeToElement(winnerStepId), // Guid.Empty: an idle robot
                [RetreatFromRobotKey] = JsonSerializer.SerializeToElement(winnerId),
                [WaitUntilKey] = JsonSerializer.SerializeToElement(now.AddSeconds(WaitRecheckSeconds)),
                ["waitingFor"] = JsonSerializer.SerializeToElement($"area_queue:{DeadlockRetreatZone} (backing off to {pose.Code})")
            };
            if (spot is { } at)
            {
                step.OutputValues[RetreatToPoseKey] = JsonSerializer.SerializeToElement(new { x = at.X, y = at.Y, yaw = at.Yaw });
            }
            else
            {
                step.OutputValues[RetreatToKey] = JsonSerializer.SerializeToElement(pose.Id);
            }

            SetStepStatus(job, task, step, Key(step), JobStepStatus.WAITING, now);
            await SaveAndPublishAsync(cancellationToken);
            if (old is { } navigateToCancel)
            {
                await fleet.CancelNavigationAsync(robotId, navigateToCancel, cancellationToken);
            }
            logger.LogWarning(
                "Deadlock: robot {Robot} (job {JobNo}) and robot {Winner} waited for each other; {Robot} backs off to {Endpoint}",
                robot.Code, job.JobNo, winner.Code, robot.Code, pose.Code);
            await RecordTrafficDecisionAsync(robotId, "deadlock-retreat",
                $"job={job.JobNo}:waited-for={winner.Code}:to={pose.Code}", cancellationToken);
        }
        finally
        {
            AreaGate.Release();
        }

        if (winnerHeld is { } held && await EndRetreatHoldAsync(held.JobId, held.StepId, robotId, cancellationToken))
        {
            logger.LogWarning("Deadlock: robot {Winner} stops holding, robot {Robot} backs off for it", winner.Code, robot.Code);
        }

        return true;
    }

    /// <summary>Outputs of a MOVE that waits at its area's queue point (woken every second to look again).</summary>
    public static Dictionary<string, JsonElement> AreaWaitOutputs(
        IReadOnlyDictionary<string, JsonElement> current, DateTimeOffset since, string zone, string busy, DateTimeOffset now)
    {
        var outputs = new Dictionary<string, JsonElement>(current);
        outputs.Remove(AreaQueueLegKey);
        outputs.Remove(GoalBlockerKey);
        outputs.Remove(RobotCommandIdKey);
        outputs.Remove(RetryWaitSinceKey); // waiting for the area is not a transient refusal: its clock starts over
        outputs[AreaWaitSinceKey] = JsonSerializer.SerializeToElement(since);
        outputs[AreaQueueZoneKey] = JsonSerializer.SerializeToElement(zone);
        outputs[WaitUntilKey] = JsonSerializer.SerializeToElement(now.AddSeconds(zone == DeadlockRetreatZone ? DeadlockHoldSeconds : WaitRecheckSeconds));
        outputs["waitingFor"] = JsonSerializer.SerializeToElement($"area_queue:{zone} ({busy})");
        return outputs;
    }

    /// <summary>
    /// Why another robot has the area, or null when this MOVE may go in: an earlier waiter for the same area, a robot
    /// holding the area in traffic, a robot standing in it, or another Job's MOVE already on its way to an endpoint in it.
    /// </summary>
    private async Task<string?> AreaBusyByAsync(
        Job job, JobStep step, Guid robotId, SemanticZonePoly area, SemanticTrafficPolicy policy, CancellationToken cancellationToken)
    {
        DateTimeOffset? mySince = step.OutputValues.TryGetValue(AreaWaitSinceKey, out var ms) ? ms.GetDateTimeOffset() : null;
        var others = await db.JobSteps.AsNoTracking()
            .Where(s => s.StepType == StepType.MOVE
                        && (s.Status == JobStepStatus.EXECUTING || s.Status == JobStepStatus.WAITING)
                        && s.JobTask.JobId != job.Id
                        && s.JobTask.Job.Status == JobStatus.RUNNING)
            .Select(s => new { s.JobTask.Job.JobNo, s.JobTask.Job.ContextValues, s.Status, s.TargetEndpointId, s.OutputValues })
            .ToListAsync(cancellationToken);
        foreach (var other in others)
        {
            var waitsHere = other.OutputValues.TryGetValue(AreaQueueZoneKey, out var z) && z.GetString() == area.Code
                            && other.OutputValues.TryGetValue(AreaWaitSinceKey, out var since);
            if (waitsHere)
            {
                var theirs = other.OutputValues[AreaWaitSinceKey].GetDateTimeOffset();
                if (mySince is null || theirs < mySince)
                {
                    return $"{other.JobNo} waits for it first";
                }

                continue;
            }

            if (other.Status == JobStepStatus.EXECUTING && other.TargetEndpointId is { } target
                && await navigation.GetEndpointPoseAsync(target, cancellationToken) is { } t
                && SemanticReservation.PointInRing(t.X, t.Y, area.Ring))
            {
                return $"{other.JobNo} is on its way in";
            }
        }

        if (segmentedTraffic is not null)
        {
            var snapshot = await segmentedTraffic.GetTrafficSnapshotAsync(cancellationToken);
            var holder = snapshot.Resources
                .Where(r => r.ResourceId == $"zone:{area.Code}")
                .SelectMany(r => r.Holders)
                .FirstOrDefault(h => h != robotId);
            if (holder != Guid.Empty)
            {
                return $"{(await fleet.GetRobotAsync(holder, cancellationToken))?.Code ?? holder.ToString()} holds it";
            }
        }

        foreach (var robot in await fleet.GetDispatchCandidatesAsync(job.MapVersionId, cancellationToken))
        {
            if (robot.Id != robotId && robot.LocalizationStatus == LocalizationStatus.LOCALIZED
                && SemanticReservation.DiscHitsZone(robot.PoseX, robot.PoseY, policy.FootprintRadiusMeters, area.Ring))
            {
                return $"{robot.Code} is in it";
            }
        }

        return null;
    }

    /// <summary>
    /// Parks the MOVE as WAITING for a second after a transient refusal. Counted from the first refusal
    /// (<see cref="RetryWaitSinceKey"/>, cleared when the NAVIGATE goes out); past <see cref="TransientRetryLimitSeconds"/>
    /// the MOVE fails, so a refusal that does not clear is reported instead of hidden.
    /// </summary>
    /// <returns>As the step executors: true when the step reached a final state (here: failed).</returns>
    private async Task<bool> RetryLaterAsync(
        Job job, JobTask task, JobStep step, string stepKey, DateTimeOffset now, string reason, CancellationToken cancellationToken)
    {
        var since = step.OutputValues.TryGetValue(RetryWaitSinceKey, out var s) ? s.GetDateTimeOffset() : now;
        if ((now - since).TotalSeconds >= TransientRetryLimitSeconds)
        {
            Fail(job, task, step, stepKey, "transient_retry_timeout",
                $"The MOVE could not be sent for {TransientRetryLimitSeconds} s ({reason}).", now);
            return true;
        }

        step.OutputValues = new Dictionary<string, JsonElement>(step.OutputValues)
        {
            [RetryWaitSinceKey] = JsonSerializer.SerializeToElement(since),
            [WaitUntilKey] = JsonSerializer.SerializeToElement(now.AddSeconds(WaitRecheckSeconds))
        };
        SetStepStatus(job, task, step, stepKey, JobStepStatus.WAITING, now);
        await SaveAndPublishAsync(cancellationToken);
        return false;
    }

    /// <summary>How often a MOVE held by the Host's lost broker link looks again.</summary>
    public const double HostLinkRecheckSeconds = 2;

    /// <summary>
    /// Parks the MOVE as WAITING while the Host's broker link is not steady. Unlike <see cref="RetryLaterAsync"/> it has no
    /// limit and restarts the transient-retry clock: the outage is nobody's fault, and how long it lasts says nothing
    /// about the robot. One WAITING event only, not one per recheck.
    /// </summary>
    private async Task<bool> WaitForHostLinkAsync(
        Job job, JobTask task, JobStep step, string stepKey, DateTimeOffset now, CancellationToken cancellationToken)
    {
        var outputs = new Dictionary<string, JsonElement>(step.OutputValues)
        {
            [WaitUntilKey] = JsonSerializer.SerializeToElement(now.AddSeconds(HostLinkRecheckSeconds))
        };
        outputs.Remove(RetryWaitSinceKey);
        step.OutputValues = outputs;
        if (step.Status != JobStepStatus.WAITING)
        {
            SetStepStatus(job, task, step, stepKey, JobStepStatus.WAITING, now);
        }

        await SaveAndPublishAsync(cancellationToken);
        return false;
    }

    public const string EndpointGroupKey = "endpointGroupId";
    public const string SelectedEndpointKey = "selectedEndpointId";
    private const string GroupWaitSinceKey = "endpointGroupWaitSince";

    /// <summary>
    /// A MOVE whose target is an EndpointGroup goes to a free member (FreeEndpointSelector: the group's policy, places no
    /// robot stands on and no other Job is headed to). The choice is kept on the step, so a retry drives to the same place.
    /// With every member taken the step waits and says why; it never fails for that.
    /// </summary>
    /// <returns>Done = null and the Endpoint to drive to; or Done = the executor result when the step waits / failed.</returns>
    private async Task<(bool? Done, Guid EndpointId)> ResolveEndpointGroupAsync(
        Job job, JobTask task, JobStep step, string stepKey, Guid robotId, Guid targetId, DateTimeOffset now, CancellationToken cancellationToken)
    {
        if (step.OutputValues.TryGetValue(EndpointGroupKey, out var keptGroup) && keptGroup.GetGuid() == targetId
            && step.OutputValues.TryGetValue(SelectedEndpointKey, out var kept))
        {
            return (null, kept.GetGuid());
        }

        var group = await navigation.GetEndpointGroupAsync(targetId, cancellationToken);
        if (group is null)
        {
            return (null, targetId);
        }

        if (!group.IsActive || group.MapVersionId != job.MapVersionId || freeEndpoints is null)
        {
            Fail(job, task, step, stepKey, "endpoint_group_unavailable",
                $"Endpoint group '{group.Code}' is inactive or not on the Job's map.", now);
            return (true, targetId);
        }

        var robot = await fleet.GetRobotAsync(robotId, cancellationToken);
        var choice = robot is null
            ? null
            : await freeEndpoints.ChooseAsync(robot, group.Members, group.SelectionPolicy, job.Id, cancellationToken);
        var outputs = new Dictionary<string, JsonElement>(step.OutputValues);
        if (choice is not { } endpointId)
        {
            var since = outputs.TryGetValue(GroupWaitSinceKey, out var s) ? s.GetDateTimeOffset() : now;
            outputs[GroupWaitSinceKey] = JsonSerializer.SerializeToElement(since);
            outputs[WaitUntilKey] = JsonSerializer.SerializeToElement(now.AddSeconds(2));
            outputs["waitingFor"] = JsonSerializer.SerializeToElement($"a free place in {group.Code}");
            step.OutputValues = outputs;
            SetStepStatus(job, task, step, stepKey, JobStepStatus.WAITING, now);
            return (false, targetId);
        }

        outputs.Remove(GroupWaitSinceKey);
        outputs.Remove(WaitUntilKey);
        outputs.Remove("waitingFor");
        outputs[EndpointGroupKey] = JsonSerializer.SerializeToElement(group.Id);
        outputs[SelectedEndpointKey] = JsonSerializer.SerializeToElement(endpointId);
        step.OutputValues = outputs;
        logger.LogInformation("Job {JobNo} step {StepKey}: group {Group} → {Endpoint}", job.JobNo, stepKey, group.Code,
            group.Members.First(m => m.Id == endpointId).Code);
        return (null, endpointId);
    }

    private async Task<bool> StartMoveAsync(Job job, JobTask task, JobStep step, string stepKey, CancellationToken cancellationToken)
    {
        var now = DateTimeOffset.UtcNow;
        var robotId = step.ResolvedInputs["robotId"].GetGuid();

        // Parted from a robot it stood too close to: it backs straight off first, then goes on as a robot that backed off.
        if (step.OutputValues.ContainsKey(StepBackKey)
            && await StepBackPhaseAsync(job, task, step, stepKey, robotId, now, cancellationToken) is { } stepping)
        {
            return stepping;
        }

        // FL-08: the robot may still be on its own way to parking. No NAVIGATE for the Job goes out until that one has
        // ended and traffic was reconciled from the robot's pose (a cancelled NAVIGATE leaves it quarantined).
        var positioning = await fleet.YieldPositioningAsync(robotId, job.Id, cancellationToken);
        if (!positioning.IsReady)
        {
            var since = step.OutputValues.TryGetValue(PositioningWaitSinceKey, out var s) ? s.GetDateTimeOffset() : now;
            if ((now - since).TotalSeconds >= PositioningYieldTimeoutSeconds)
            {
                Fail(job, task, step, stepKey, "positioning_yield_timeout",
                    $"The robot did not finish handing over from its return to parking within {PositioningYieldTimeoutSeconds} s ({positioning.WaitingFor}).",
                    now);
                return true;
            }

            step.OutputValues = new Dictionary<string, JsonElement>(step.OutputValues)
            {
                [PositioningWaitSinceKey] = JsonSerializer.SerializeToElement(since),
                [WaitUntilKey] = JsonSerializer.SerializeToElement(now.AddSeconds(WaitRecheckSeconds)),
                ["waitingFor"] = JsonSerializer.SerializeToElement(positioning.WaitingFor)
            };
            SetStepStatus(job, task, step, stepKey, JobStepStatus.WAITING, now);
            return false;
        }

        if (step.OutputValues.ContainsKey(PositioningWaitSinceKey))
        {
            var kept = new Dictionary<string, JsonElement>(step.OutputValues);
            kept.Remove(PositioningWaitSinceKey);
            kept.Remove(WaitUntilKey);
            kept.Remove("waitingFor");
            step.OutputValues = kept;
        }

        var endpointId = step.ResolvedInputs["targetEndpointId"].GetGuid();
        // A workflow configured while another map was published names that map's endpoint or group: the place with the
        // same code on the Job's map is meant (maps are re-published, workflows are not re-configured each time).
        var place = await navigation.ResolvePlaceOnMapAsync(endpointId, job.MapVersionId, cancellationToken);
        if (place is { Found: false })
        {
            Fail(job, task, step, stepKey, "workflow_place_not_on_map",
                $"'{place.Code}' is not on the Job's map. Add it to the map (same name) or choose another place in the workflow.", now);
            return true;
        }

        if (place?.TargetId is { } onJobMap)
        {
            endpointId = onJobMap;
        }

        // TRN-03: a cancelled Job's robot takes its cargo to a recovery point instead of the step's own target. That
        // place was chosen by the operator (a real endpoint), so it wins over the step's endpoint group, if any.
        var recoveryTo = RecoveryTarget(step);
        if (recoveryTo is { } recoveryEndpoint)
        {
            if (step.OutputValues.ContainsKey(CancelRecoveryArrivedKey))
            {
                return false; // there already; HoldAtRecoveryAsync holds the Job
            }

            endpointId = recoveryEndpoint;
        }
        else
        {
            // A target that is an EndpointGroup becomes a free member; a plain endpoint stays as it is.
            var chosen = await ResolveEndpointGroupAsync(job, task, step, stepKey, robotId, endpointId, now, cancellationToken);
            if (chosen.Done is { } finished)
            {
                return finished;
            }

            endpointId = chosen.EndpointId;
        }

        var pose = await navigation.GetEndpointPoseAsync(endpointId, cancellationToken);
        if (pose is null || !pose.IsEnabled || pose.MapVersionId != job.MapVersionId)
        {
            Fail(job, task, step, stepKey, "endpoint_unavailable",
                $"Endpoint '{endpointId}' is missing, disabled or not on the Job's map.", now);
            return true;
        }

        step.TargetEndpointId = endpointId;
        SetStepStatus(job, task, step, stepKey, JobStepStatus.EXECUTING, now);
        // Persist EXECUTING before the command leaves: a fast ACK/RESULT must find the step.
        await SaveAndPublishAsync(cancellationToken);

        try
        {
            RouteGrantSnapshot? routeGrant = null;
            var mode = trafficOptions?.Value.Mode ?? TrafficCoordinatorMode.Shadow;

            // Stage-3 Semantic Mode: Backend authorizes spatial resources; Nav2 proposes the path (no RouteGraph A*).
            if (mode == TrafficCoordinatorMode.Semantic && segmentedTraffic is not null)
            {
                var robot = await fleet.GetRobotAsync(robotId, cancellationToken);
                if (robot is null)
                {
                    Fail(job, task, step, stepKey, "robot_not_found", "Robot missing for Semantic MOVE.", DateTimeOffset.UtcNow);
                    return true;
                }

                var mapDir = trafficOptions?.Value.SemanticMapDirectory?.Trim() ?? "";
                if (string.IsNullOrWhiteSpace(mapDir) || !Directory.Exists(mapDir))
                {
                    Fail(job, task, step, stepKey, "semantic_map_unavailable",
                        "Traffic:Semantic MapDirectory missing for Semantic MOVE.", DateTimeOffset.UtcNow);
                    return true;
                }

                // The bundle is one directory on disk, not per map: a job on another map version must not
                // be reserved against it (its fingerprint, zones and endpoints describe a different floor).
                var bundleMapId = SemanticReservation.TryReadManifestMapVersionId(mapDir);
                if (bundleMapId != job.MapVersionId)
                {
                    Fail(job, task, step, stepKey, "semantic_map_mismatch",
                        $"SemanticMapDirectory is for map version '{bundleMapId?.ToString() ?? "unknown"}', the Job runs on '{job.MapVersionId}'.",
                        DateTimeOffset.UtcNow);
                    return true;
                }

                var policy = SemanticReservation.TryLoadFromDirectory(mapDir, job.MapVersionId, "");
                if (policy is null)
                {
                    Fail(job, task, step, stepKey, "semantic_policy_unavailable",
                        "Could not load semantic_manifest / single_occupancy from SemanticMapDirectory.", DateTimeOffset.UtcNow);
                    return true;
                }

                // Same overrides as SemanticPolicyBootstrapHostedService, so both binds describe the same robot.
                policy = trafficOptions!.Value.ApplySemanticOverrides(policy);

                var bind = await segmentedTraffic.BindSemanticPolicyAsync(policy, cancellationToken);
                if (!bind.Ok)
                {
                    Fail(job, task, step, stepKey, "semantic_policy_in_use",
                        $"Cannot bind semantic policy: {bind.Reason}", DateTimeOffset.UtcNow);
                    return true;
                }

                // A stored pose is evidence only while fresh: stale telemetry means we do not know where it is.
                var poseAge = DateTimeOffset.UtcNow - (robot.LastTelemetryAt ?? DateTimeOffset.MinValue);
                if (poseAge > TimeSpan.FromSeconds(Math.Max(0.5, trafficOptions.Value.PoseMaxAgeSec)))
                {
                    // Sim PR5 2026-11-30: the robot dropped off the network and the next leg started before the heartbeat
                    // timeout marked it offline; the empty trip was PAUSED for an operator instead of going back to the
                    // queue. Offline: same outcome as ROBOT_OFFLINE (requeue when empty, wait for it with cargo). Still
                    // "online" with a short gap: wait for the fleet to decide. Online but silent for long: safety pause.
                    // The Host's own broker link not steady: nobody is heard, the silence says nothing about this robot
                    // (a safety pause here became a robot fault and, with cargo, a payload recovery). Wait for the link.
                    if (mqttLink is { } link && !link.Steady(now))
                    {
                        return await WaitForHostLinkAsync(job, task, step, stepKey, now, cancellationToken);
                    }

                    if (!robot.IsOnline)
                    {
                        Fail(job, task, step, stepKey, "robot_offline",
                            $"Semantic Mode cannot move the robot: it is offline (no telemetry for {poseAge.TotalSeconds:F0} s).",
                            DateTimeOffset.UtcNow);
                        return true;
                    }

                    if (poseAge < TimeSpan.FromSeconds(StaleTelemetryWaitSeconds))
                    {
                        return await RetryLaterAsync(job, task, step, stepKey, now,
                            $"no telemetry for {poseAge.TotalSeconds:F0} s", cancellationToken);
                    }

                    Fail(job, task, step, stepKey, TrafficRobotUnavailable,
                        $"Semantic Mode cannot move the robot: no telemetry for {poseAge.TotalSeconds:F0} s.", DateTimeOffset.UtcNow);
                    return true;
                }

                var locOk = robot.LocalizationStatus == LocalizationStatus.LOCALIZED;
                var tracked = await segmentedTraffic.EnsureTrackedAsync(
                    robotId, robot.PoseX, robot.PoseY, locOk, cancellationToken, robot.PoseYaw);
                if (!tracked.Ok)
                {
                    // A retreat starts right after its NAVIGATE was cancelled: traffic may still hold that route's
                    // authority, or the quarantine of the cancel, for a moment. Retry, within a bound.
                    if ((step.OutputValues.ContainsKey(RetreatToKey) || step.OutputValues.ContainsKey(RetreatToPoseKey))
                        && IsRetreatHandoverReason(tracked.Reason))
                    {
                        return await RetryLaterAsync(job, task, step, stepKey, now, $"traffic: {tracked.Reason}", cancellationToken);
                    }

                    Fail(job, task, step, stepKey, TrafficRobotUnavailable,
                        $"Semantic Mode cannot move the robot: {tracked.Reason}", DateTimeOffset.UtcNow);
                    return true;
                }

                // One robot per area (INBOUND, OUTBOUND, ...): an endpoint inside a single-occupancy area with a queue
                // point is entered only while no other robot is in, or on its way into, that area. Otherwise the robot
                // drives to the queue point and waits there (MOVE stays open), first come first served.
                var goal = pose;
                string? queueZone = null;
                DateTimeOffset? queueSince = null;
                await AreaGate.WaitAsync(cancellationToken);
                try
                {
                    // Backing off from a wait-for cycle: the retreat leg first (once the cancelled NAVIGATE has ended).
                    if (step.OutputValues.TryGetValue(RetreatToKey, out var retreatEl) && retreatEl.ValueKind == JsonValueKind.String
                        && await navigation.GetEndpointPoseAsync(retreatEl.GetGuid(), cancellationToken) is { } retreat)
                    {
                        goal = retreat;
                        queueZone = DeadlockRetreatZone;
                        queueSince = step.OutputValues.TryGetValue(AreaWaitSinceKey, out var rs) ? rs.GetDateTimeOffset() : now;
                    }
                    else if (step.OutputValues.TryGetValue(RetreatToPoseKey, out var spotEl) && spotEl.ValueKind == JsonValueKind.Object)
                    {
                        var (sx, sy, syaw) = (spotEl.GetProperty("x").GetDouble(), spotEl.GetProperty("y").GetDouble(), spotEl.GetProperty("yaw").GetDouble());
                        goal = new EndpointPoseSnapshot(Guid.Empty, job.MapVersionId,
                            FormattableString.Invariant($"spot ({sx:F2}, {sy:F2})"), sx, sy, syaw, true, RetreatArrivalToleranceMeters);
                        queueZone = DeadlockRetreatZone;
                        queueSince = step.OutputValues.TryGetValue(AreaWaitSinceKey, out var ss) ? ss.GetDateTimeOffset() : now;
                    }

                    // Backed off to the queue point of the bay its own goal is in, and that bay is free: it drives on into the
                    // bay now, out of the other robot's way, instead of holding until the other robot's whole MOVE is over
                    // (lab V032 2026-12-07 H1: RBT-001 held 90 s at EP-QUEUE-A of a free INBOUND while RBT-002 stood at
                    // QUALITY-INSPECTION; RBT-002's way to SHELF-A-1 ran past it, so RBT-002 backed off too and both waited).
                    // Within the short hold right after reaching the retreat point only once the other robot's MOVE is over.
                    if (queueZone is null && IsRetreatHold(step.OutputValues)
                        && (!InRetreatArrivalHold(step.OutputValues, now) || await RetreatHoldReasonAsync(step, now, cancellationToken) is null)
                        && await HeldAtFreeBayQueueAsync(new OpenMove(robotId, job.Id, step.Id, step.StartedAt ?? now, false,
                            step.TargetEndpointId, Retreating: true), cancellationToken))
                    {
                        var released = new Dictionary<string, JsonElement>(step.OutputValues);
                        released.Remove(RetreatFromStepKey);
                        released.Remove(RetreatFromRobotKey);
                        if (released.TryGetValue(AreaQueueZoneKey, out var heldZone) && heldZone.ValueKind == JsonValueKind.String
                            && heldZone.GetString() == DeadlockRetreatZone)
                        {
                            released.Remove(AreaQueueZoneKey);
                        }

                        released["waitingFor"] = JsonSerializer.SerializeToElement("driving on into its free bay");
                        step.OutputValues = released;
                        logger.LogInformation("Job {JobNo} {StepKey}: held at the queue point of its free goal bay, it drives on into the bay",
                            job.JobNo, stepKey);
                    }

                    // Backed off and standing at the retreat point: wait there until the other robot's MOVE is over.
                    if (queueZone is null && await RetreatHoldReasonAsync(step, now, cancellationToken) is { } holdFor)
                    {
                        step.OutputValues = RetreatHoldOutputs(step.OutputValues, holdFor, now);
                        SetStepStatus(job, task, step, stepKey, JobStepStatus.WAITING, now);
                        await SaveAndPublishAsync(cancellationToken);
                        return false;
                    }

                    // The other robot's MOVE is over but the goal bay is not free to drive into from here: the usual short
                    // hold at the retreat point (DeadlockHoldSeconds from arrival), as before.
                    if (queueZone is null && IsRetreatHold(step.OutputValues) && InRetreatArrivalHold(step.OutputValues, now))
                    {
                        step.OutputValues = RetreatHoldOutputs(step.OutputValues, "the short hold at the retreat point", now);
                        SetStepStatus(job, task, step, stepKey, JobStepStatus.WAITING, now);
                        await SaveAndPublishAsync(cancellationToken);
                        return false;
                    }

                    // Zone chain: a goal inside a bay is entered only while the bay is free; otherwise the robot waits
                    // at the bay's queue point (or where it stands when that is a stop). Replaces the distance-based
                    // goal queue for bays: the zones say who is in the way, not radii.
                    var zoneApproach = queueZone is null && recoveryTo is null
                        ? await ZoneApproachAsync(job, step, robot, pose, policy, now, cancellationToken)
                        : null;
                    if (zoneApproach is { DriveTo: null, QueueZone: { } waitZone })
                    {
                        var waitingAlready = step.OutputValues.TryGetValue(AreaQueueZoneKey, out var wz) && wz.GetString() == waitZone;
                        if (!waitingAlready)
                        {
                            logger.LogInformation("Job {JobNo} {StepKey}: {Zone} is busy ({Reason}); the robot waits where it stands",
                                job.JobNo, stepKey, waitZone, zoneApproach.Reason);
                        }

                        step.OutputValues = AreaWaitOutputs(step.OutputValues, zoneApproach.Since!.Value, waitZone, zoneApproach.Reason, now);
                        if (zoneApproach.BlockedBy is { } blockedBy)
                        {
                            step.OutputValues[GoalBlockerKey] = JsonSerializer.SerializeToElement(blockedBy);
                        }

                        SetStepStatus(job, task, step, stepKey, JobStepStatus.WAITING, now);
                        await SaveAndPublishAsync(cancellationToken);
                        return false;
                    }

                    if (zoneApproach is { DriveTo: { } driveTo })
                    {
                        goal = driveTo;
                        queueZone = zoneApproach.QueueZone;
                        queueSince = zoneApproach.Since;
                        if (queueZone is not null)
                        {
                            if (zoneApproach.BlockedBy is { } waitsFor)
                            {
                                step.OutputValues[GoalBlockerKey] = JsonSerializer.SerializeToElement(waitsFor);
                            }

                            logger.LogInformation("Job {JobNo} {StepKey}: {Zone} is busy ({Reason}); the robot goes to {Queue} to wait",
                                job.JobNo, stepKey, queueZone, zoneApproach.Reason, driveTo.Code);
                        }
                    }

                    var area = queueZone is not null || recoveryTo is not null || zoneApproach is not null ? null : policy.SingleOccupancyZones.FirstOrDefault(z =>
                        z.QueueEndpointCode is not null && SemanticReservation.PointInRing(pose.X, pose.Y, z.Ring));
                    var busy = area is null ? null : await AreaBusyByAsync(job, step, robotId, area, policy, cancellationToken);
                    if (area is not null && busy is not null)
                    {
                        var queue = await navigation.GetEndpointPoseByCodeAsync(job.MapVersionId, area.QueueEndpointCode!, cancellationToken);
                        queueSince = step.OutputValues.TryGetValue(AreaWaitSinceKey, out var ws) ? ws.GetDateTimeOffset() : now;
                        queueZone = area.Code;
                        var atQueue = queue is null
                                      || Math.Sqrt(Math.Pow(robot.PoseX - queue.X, 2) + Math.Pow(robot.PoseY - queue.Y, 2))
                                      <= Math.Max(0.25, queue.PositionTolerance);
                        if (atQueue)
                        {
                            if (queue is null)
                            {
                                logger.LogWarning("Area {Zone}: queue endpoint {Code} is not on the map; waiting where the robot is",
                                    area.Code, area.QueueEndpointCode);
                            }

                            step.OutputValues = AreaWaitOutputs(step.OutputValues, queueSince.Value, area.Code, busy, now);
                            SetStepStatus(job, task, step, stepKey, JobStepStatus.WAITING, now);
                            await SaveAndPublishAsync(cancellationToken);
                            return false;
                        }

                        goal = queue!;
                        logger.LogInformation(
                            "Job {JobNo} {StepKey}: area {Zone} is taken ({Busy}); robot goes to queue point {Queue} first",
                            job.JobNo, stepKey, area.Code, busy, queue!.Code);
                    }
                    else if (queueZone is null && recoveryTo is null && zoneApproach is null
                             && await GoalBusyByAsync(job, step, robotId, pose, cancellationToken) is { } goalBusy)
                    {
                        // Goal queue: another robot with work is at (or on its way to) this endpoint. Wait clear of it.
                        var zone = GoalZone(pose.Code);
                        var waitingAlready = step.OutputValues.TryGetValue(AreaQueueZoneKey, out var gz) && gz.GetString() == zone;
                        queueSince = waitingAlready && step.OutputValues.TryGetValue(AreaWaitSinceKey, out var gs) ? gs.GetDateTimeOffset() : now;
                        var waitAt = await GoalWaitPlaceAsync(job, robot, pose, goalBusy.Robot, policy, cancellationToken);
                        // A yield spot (no endpoint) is reached at its own tolerance: it was chosen because where the
                        // robot stands is in the way, so "close enough" must not mean "stay".
                        var reachedWithin = waitAt is { Id: var spotId } && spotId == Guid.Empty
                            ? waitAt.PositionTolerance
                            : Math.Max(0.25, waitAt?.PositionTolerance ?? 0);
                        // Nowhere to stand aside, and the robot that has the goal is held by traffic behind THIS one
                        // (it is still on its way): this one goes first. Lab 2026-11-23 (two INBOUND at once): RBT-002,
                        // already ahead on the way, waited "where it stands" on RBT-001's path and RBT-001 waited for it.
                        var goesFirst = waitAt is null && goalBusy.Robot is { } holder
                                        && goalBusy.Reason.Contains("on its way", StringComparison.Ordinal)
                                        && await BlocksTrafficOfAsync(robot.Id, holder, cancellationToken);
                        if (goesFirst)
                        {
                            logger.LogInformation(
                                "Job {JobNo} {StepKey}: {Busy}, but that robot waits behind this one and there is no place to stand aside: this one goes first",
                                job.JobNo, stepKey, goalBusy.Reason);
                        }
                        else if (waitAt is null
                            || Dist(robot.PoseX, robot.PoseY, waitAt.X, waitAt.Y) <= reachedWithin)
                        {
                            if (!waitingAlready)
                            {
                                await LogGoalQueueAsync(job, robotId, stepKey, pose, goalBusy.Reason, waitAt, cancellationToken);
                            }

                            step.OutputValues = AreaWaitOutputs(step.OutputValues, queueSince.Value, zone, goalBusy.Reason, now);
                            if (goalBusy.Robot is { } blockedBy)
                            {
                                step.OutputValues[GoalBlockerKey] = JsonSerializer.SerializeToElement(blockedBy);
                            }

                            SetStepStatus(job, task, step, stepKey, JobStepStatus.WAITING, now);
                            await SaveAndPublishAsync(cancellationToken);
                            return false;
                        }
                        else
                        {
                            queueZone = zone;
                            goal = waitAt;
                            await LogGoalQueueAsync(job, robotId, stepKey, pose, goalBusy.Reason, waitAt, cancellationToken);
                        }
                    }

                    // Goal only — robot Nav2 plans; grant arrives after traffic_plan uplink.
                    Guid semanticCommandId;
                    try
                    {
                        // A retreat only has to clear the way, not dock: with this tolerance the gateway skips the
                        // reverse run-in into a bay (a pivot that slid off the bay axis left that run-in outside the
                        // grant, so the robot never finished backing off and the other one waited behind it).
                        var tolerance = queueZone == DeadlockRetreatZone
                            ? Math.Max(goal.PositionTolerance, RetreatArrivalToleranceMeters)
                            : goal.PositionTolerance;
                        if (goal.Id == Guid.Empty)
                        {
                            // A spot on free floor (no bay, no run-in): the tolerance must stay well below how far it
                            // is, or the gateway counts the robot as already there. Lab 2026-11-23 (R231126007): a
                            // deadlock retreat to a spot 0.31 m away with 0.35 m "arrived" in 0.1 s and nothing moved.
                            var away = Dist(robot.PoseX, robot.PoseY, goal.X, goal.Y);
                            tolerance = Math.Min(tolerance, Math.Max(GoalYieldSpotToleranceMeters, away / 2));
                        }
                        semanticCommandId = await fleet.NavigateAsync(
                            robotId, goal.X, goal.Y, goal.Yaw, job.Id, step.Id, cancellationToken, route: null,
                            timeoutSeconds: CommandTimeoutSeconds(step), positionTolerance: tolerance);
                    }
                    catch (AppException robotBusy) when (robotBusy.Code == "robot_busy")
                    {
                        // The previous command (a cancelled NAVIGATE, a positioning leg) has not fully closed yet.
                        // Nothing tracked here is stale: retry a second later, within a bound.
                        return await RetryLaterAsync(job, task, step, stepKey, now, "robot_busy", cancellationToken);
                    }
                    catch (DbUpdateConcurrencyException)
                    {
                        // The job was written meanwhile (the command's events, a hosted service): what this context
                        // tracks is stale and cannot be saved. Start again from the stored job, then retry.
                        db.ChangeTracker.Clear();
                        var freshJob = await LoadJobAsync(job.Id, cancellationToken);
                        var (freshTask, freshStep) = OrderedSteps(freshJob).First(x => x.Step.Id == step.Id);
                        return await RetryLaterAsync(freshJob, freshTask, freshStep, stepKey, now, "concurrent update", cancellationToken);
                    }
                    catch (Exception ex)
                    {
                        Fail(job, task, step, stepKey, "navigate_rejected", ex.Message, DateTimeOffset.UtcNow);
                        return true;
                    }

                    var issued = new Dictionary<string, JsonElement>
                    {
                        ["startedAt"] = JsonSerializer.SerializeToElement(now),
                        [RobotCommandIdKey] = JsonSerializer.SerializeToElement(semanticCommandId),
                        ["trafficMode"] = JsonSerializer.SerializeToElement("Semantic"),
                        ["semanticMapFingerprint"] = JsonSerializer.SerializeToElement(policy.SemanticMapFingerprint)
                    };
                    if (queueZone is not null)
                    {
                        issued[AreaWaitSinceKey] = JsonSerializer.SerializeToElement(queueSince!.Value);
                        issued[AreaQueueZoneKey] = JsonSerializer.SerializeToElement(queueZone);
                        issued[AreaQueueLegKey] = JsonSerializer.SerializeToElement(goal.Code);
                        // Who it waits for goes with it to the waiting place: the robot it waits for then does not see
                        // "it waited first" and give way too (lab V032 2026-12-02 H7: J015 drove to PARKING-B to wait for
                        // J016 heading into ROOM-B, the blocker was dropped here, J016 was told "J015 waits for ROOM-B
                        // first" and drove to PARKING-A to wait: both crossed in the east yard and locked for 3 minutes).
                        if (step.OutputValues.TryGetValue(GoalBlockerKey, out var waitsForRobot))
                        {
                            issued[GoalBlockerKey] = waitsForRobot;
                        }

                        if (queueZone == DeadlockRetreatZone)
                        {
                            // Who it gave way to: at the retreat point it waits for that robot's MOVE to end.
                            foreach (var key in new[] { RetreatFromStepKey, RetreatFromRobotKey })
                            {
                                if (step.OutputValues.TryGetValue(key, out var value))
                                {
                                    issued[key] = value;
                                }
                            }
                        }
                    }

                    if (step.OutputValues.TryGetValue(SupersededCommandIdsKey, out var supersededSemantic))
                    {
                        issued[SupersededCommandIdsKey] = supersededSemantic;
                    }

                    if (recoveryTo is { } semanticRecovery)
                    {
                        issued[CancelRecoveryToKey] = JsonSerializer.SerializeToElement(semanticRecovery);
                    }

                    step.OutputValues = issued;
                    await SaveAndPublishAsync(cancellationToken);
                    logger.LogInformation(
                        "Job {JobNo} {StepKey} Semantic MOVE issued navigate cmd={CommandId} goal={Code} fingerprint={Fp}",
                        job.JobNo, stepKey, semanticCommandId, goal.Code, policy.SemanticMapFingerprint);
                    return false;
                }
                finally
                {
                    AreaGate.Release();
                }

            }

            // Active Mode: segmented coordinator is sole motion authority (publisher issues MQTT).
            if (mode == TrafficCoordinatorMode.Active && segmentedTraffic is not null && recoveryTo is not null)
            {
                Fail(job, task, step, stepKey, "recovery_not_supported_in_traffic_mode",
                    "Active Mode cannot drive to a recovery point.", DateTimeOffset.UtcNow);
                return true;
            }

            if (mode == TrafficCoordinatorMode.Active && segmentedTraffic is not null)
            {
                var graph = await TryResolveTrafficGraphAsync(job.MapVersionId, cancellationToken);
                if (graph is null)
                {
                    Fail(job, task, step, stepKey, "traffic_graph_unavailable",
                        "Active Mode requires a compiled traffic graph.", DateTimeOffset.UtcNow);
                    return true;
                }

                var robot = await fleet.GetRobotAsync(robotId, cancellationToken);
                if (robot is null)
                {
                    Fail(job, task, step, stepKey, "robot_not_found", "Robot missing for Active MOVE.", DateTimeOffset.UtcNow);
                    return true;
                }

                var bind = await segmentedTraffic.BindGraphAsync(job.MapVersionId, graph, cancellationToken);
                if (!bind.Ok)
                {
                    Fail(job, task, step, stepKey, "traffic_graph_in_use",
                        $"Active Mode cannot switch traffic graph while robots hold resources: {bind.Reason}",
                        DateTimeOffset.UtcNow);
                    return true;
                }

                // Track the robot without touching what it already holds (station hold, the lane it stands on).
                // Quarantines are lifted only by a verified robot state or an operator, never by starting a MOVE.
                var locOk = robot.LocalizationStatus == LocalizationStatus.LOCALIZED;
                var tracked = await segmentedTraffic.EnsureTrackedAsync(
                    robotId, robot.PoseX, robot.PoseY, locOk, cancellationToken, robot.PoseYaw);
                if (!tracked.Ok)
                {
                    Fail(job, task, step, stepKey, TrafficRobotUnavailable,
                        $"Active Mode cannot move the robot: {tracked.Reason}", DateTimeOffset.UtcNow);
                    return true;
                }

                var purpose = step.ResolvedInputs.TryGetValue("purpose", out var purposeEl)
                    ? purposeEl.GetString()
                    : "TRANSIT";
                var policy = StationPolicyResolver.Resolve(graph, pose.Code, purpose);
                // N4: before taking the next bay, drop previous service holds the robot has physically left.
                // Keep only the holds required for this MOVE destination. T11 still protects holds during
                // safe-stop / CompleteRoute — this path runs only when starting a new MOVE with a known pose.
                if (robot.PoseX is double holdX && robot.PoseY is double holdY && locOk)
                {
                    var keep = policy.Intent?.HoldResourceIds ?? ImmutableArray<string>.Empty;
                    var stale = await segmentedTraffic.ReleaseStaleServiceHoldsAsync(
                        robotId, keep, holdX, holdY, locOk, cancellationToken);
                    if (!stale.Ok && stale.Reason is not null
                        && !stale.Reason.StartsWith("QUARANTINED", StringComparison.Ordinal))
                    {
                        logger.LogWarning(
                            "Job {JobNo} {StepKey} stale station-hold release: {Reason}",
                            job.JobNo, stepKey, stale.Reason);
                    }
                }

                if (policy.Intent is { HoldResourceIds.Length: > 0 } intent)
                {
                    foreach (var rid in intent.HoldResourceIds)
                    {
                        var hold = await segmentedTraffic.HoldServiceResourceAsync(robotId, rid, cancellationToken);
                        if (!hold.Ok)
                        {
                            trafficOpsLog?.Write(new TrafficOpsEvent(
                                Guid.NewGuid(), TrafficOpsEventType.Wait, DateTimeOffset.UtcNow,
                                robotId, job.Id, step.Id, job.MapVersionId, null, rid, null, null,
                                segmentedTraffic.Epoch, null, hold.Reason ?? "STATION_BUSY"));
                            // StationBay wait has no wake/promote path yet — surface the hold reason
                            // instead of parking the MOVE as pendingTraffic forever.
                            Fail(
                                job,
                                task,
                                step,
                                stepKey,
                                "station_bay_unavailable",
                                $"Active Mode could not hold {rid}: {hold.Reason ?? "STATION_BUSY"}",
                                DateTimeOffset.UtcNow);
                            logger.LogWarning(
                                "Job {JobNo} {StepKey} station hold failed resource={ResourceId} reason={Reason}",
                                job.JobNo, stepKey, rid, hold.Reason);
                            return true;
                        }

                        trafficOpsLog?.Write(new TrafficOpsEvent(
                            Guid.NewGuid(), TrafficOpsEventType.Service, DateTimeOffset.UtcNow,
                            robotId, job.Id, step.Id, job.MapVersionId, null, rid, null, null,
                            segmentedTraffic.Epoch, null, intent.PolicyKind.ToString()));
                    }
                }

                trafficOpsLog?.Write(new TrafficOpsEvent(
                    Guid.NewGuid(), TrafficOpsEventType.Request, DateTimeOffset.UtcNow,
                    robotId, job.Id, step.Id, job.MapVersionId, null, policy.Intent?.BayResourceId,
                    null, null, segmentedTraffic.Epoch, null, purpose));

                // Full route: the coordinator grants segment 1 now and EXTENDs the rest at each safe stop.
                var plan = await segmentedTraffic.RequestRouteAsync(new RoutePlanRequest(
                    Guid.NewGuid(),
                    robotId,
                    job.MapVersionId,
                    graph,
                    robot.PoseX,
                    robot.PoseY,
                    pose.Code,
                    null,
                    Priority: 0,
                    JobStepId: step.Id,
                    JobId: job.Id), cancellationToken);

                if (!plan.Ok || plan.Segments.Length == 0)
                {
                    Fail(job, task, step, stepKey, "traffic_path_unavailable",
                        plan.Reason ?? "No traffic path for Active MOVE.", DateTimeOffset.UtcNow);
                    return true;
                }

                // Already at the destination safe-stop (zero-length path): complete MOVE without MQTT.
                if (plan.FullEdgeIds.Length == 0 || plan.Segments[0].EdgeIds.Length == 0)
                {
                    step.OutputValues = new Dictionary<string, JsonElement>
                    {
                        ["startedAt"] = JsonSerializer.SerializeToElement(now),
                        ["completedAt"] = JsonSerializer.SerializeToElement(DateTimeOffset.UtcNow),
                        ["trafficMode"] = JsonSerializer.SerializeToElement("Active"),
                        ["trafficAlreadyAtGoal"] = JsonSerializer.SerializeToElement(true),
                        ["stationPolicy"] = JsonSerializer.SerializeToElement(
                            policy.Intent?.PolicyKind.ToString() ?? "Transit")
                    };
                    SetStepStatus(job, task, step, stepKey, JobStepStatus.COMPLETED, DateTimeOffset.UtcNow);
                    logger.LogInformation(
                        "Job {JobNo} {StepKey} Active Mode already at goal; MOVE completed without NAVIGATE",
                        job.JobNo, stepKey);
                    return true;
                }

                var acquire = await segmentedTraffic.AcquireRouteAsync(
                    plan.Segments,
                    new TrafficRouteGoal(pose.X, pose.Y, pose.Yaw),
                    segmentedTraffic.Epoch,
                    cancellationToken);
                if (acquire.Queued)
                {
                    trafficOpsLog?.Write(new TrafficOpsEvent(
                        Guid.NewGuid(), TrafficOpsEventType.Wait, DateTimeOffset.UtcNow,
                        robotId, job.Id, step.Id, job.MapVersionId, null, null,
                        plan.Segments[0].EdgeIds.ToArray(), null, segmentedTraffic.Epoch, null,
                        acquire.WaitingReason.ToString()));
                    step.OutputValues = new Dictionary<string, JsonElement>
                    {
                        ["startedAt"] = JsonSerializer.SerializeToElement(now),
                        [PendingTrafficKey] = JsonSerializer.SerializeToElement(true),
                        ["trafficMode"] = JsonSerializer.SerializeToElement("Active"),
                        ["trafficWaitingReason"] = JsonSerializer.SerializeToElement(acquire.WaitingReason.ToString()),
                        ["stationPolicy"] = JsonSerializer.SerializeToElement(policy.Intent?.PolicyKind.ToString() ?? "Transit")
                    };
                    logger.LogInformation(
                        "Job {JobNo} {StepKey} Active Mode waiting for segment grant (robot {RobotId})",
                        job.JobNo, stepKey, robotId);
                    return false;
                }

                if (!acquire.Granted || acquire.Authority is null)
                {
                    Fail(job, task, step, stepKey, "traffic_grant_rejected",
                        acquire.Reason ?? "Segment grant rejected.", DateTimeOffset.UtcNow);
                    return true;
                }

                trafficOpsLog?.Write(new TrafficOpsEvent(
                    Guid.NewGuid(), TrafficOpsEventType.Grant, DateTimeOffset.UtcNow,
                    robotId, job.Id, step.Id, job.MapVersionId, acquire.Authority.AuthorityId,
                    policy.Intent?.BayResourceId, acquire.Authority.EdgeIds.ToArray(), null,
                    acquire.Authority.Epoch, acquire.Authority.Seq, null));

                // AuthorityPublisher emits NAVIGATE+authority; do not call fleet.NavigateAsync here.
                step.OutputValues = new Dictionary<string, JsonElement>
                {
                    ["startedAt"] = JsonSerializer.SerializeToElement(now),
                    ["trafficMode"] = JsonSerializer.SerializeToElement("Active"),
                    ["trafficAuthorityId"] = JsonSerializer.SerializeToElement(acquire.Authority.AuthorityId),
                    ["trafficGraphHash"] = JsonSerializer.SerializeToElement(acquire.Authority.GraphHash),
                    ["trafficEdgeIds"] = JsonSerializer.SerializeToElement(acquire.Authority.EdgeIds),
                    ["stationPolicy"] = JsonSerializer.SerializeToElement(policy.Intent?.PolicyKind.ToString() ?? "Transit"),
                    ["stationResourceIds"] = JsonSerializer.SerializeToElement(
                        policy.Intent?.HoldResourceIds.ToArray() ?? [])
                };
                logger.LogInformation(
                    "Job {JobNo} {StepKey} Active Mode segment granted auth={AuthorityId} edges={Count}",
                    job.JobNo, stepKey, acquire.Authority.AuthorityId, acquire.Authority.EdgeIds.Length);
                return false;
            }

            if (mode == TrafficCoordinatorMode.Shadow && shadowMoverGuard is not null)
            {
                if (!shadowMoverGuard.TryEnter(job.MapVersionId, robotId, out var blocker))
                {
                    Fail(job, task, step, stepKey, "shadow_single_mover",
                        $"Shadow Mode allows only one moving robot per map; blocked by {blocker}.", DateTimeOffset.UtcNow);
                    return true;
                }
            }

            if (trafficCoordinator is not null)
            {
                var graph = await TryResolveTrafficGraphAsync(job.MapVersionId, cancellationToken);
                if (graph is not null)
                {
                    var robot = await fleet.GetRobotAsync(robotId, cancellationToken);
                    var startNode = robot is null
                        ? null
                        : TrafficGraphQueries.FindNearestNodeId(graph, robot.PoseX, robot.PoseY);
                    var goalNode = TrafficGraphQueries.ResolveEndpointNodeId(graph, pose.Code, pose.X, pose.Y);
                    if (startNode is null || goalNode is null)
                    {
                        shadowMoverGuard?.Exit(job.MapVersionId, robotId);
                        Fail(job, task, step, stepKey, "traffic_nodes_unresolved",
                            "Could not resolve start/goal traffic nodes for MOVE.", DateTimeOffset.UtcNow);
                        return true;
                    }

                    var grant = trafficCoordinator.TryAcquireRouteGrant(
                        robotId,
                        job.MapVersionId,
                        graph,
                        startNode.Value,
                        goalNode.Value,
                        step.Id,
                        new PendingNavigateContext(job.Id, pose.X, pose.Y, pose.Yaw));

                    if (trafficShadow is not null && robot is not null)
                    {
                        try
                        {
                            await trafficShadow.OnMoveRequestedAsync(
                                robotId,
                                job.MapVersionId,
                                graph,
                                robot.PoseX,
                                robot.PoseY,
                                startNode.Value,
                                goalNode.Value,
                                step.Id,
                                job.Id,
                                grant,
                                cancellationToken);
                        }
                        catch (Exception shadowEx)
                        {
                            logger.LogDebug(shadowEx, "Traffic shadow observe failed for job {JobNo}", job.JobNo);
                        }
                    }

                    if (grant.WaitQueued)
                    {
                        var pendingOutputs = new Dictionary<string, JsonElement>
                        {
                            ["startedAt"] = JsonSerializer.SerializeToElement(now),
                            [PendingTrafficKey] = JsonSerializer.SerializeToElement(true),
                            ["trafficGraphHash"] = JsonSerializer.SerializeToElement(grant.GraphHash ?? graph.GraphHash),
                            ["trafficEdgeIds"] = JsonSerializer.SerializeToElement(grant.EdgeIds)
                        };
                        if (step.OutputValues.TryGetValue(SupersededCommandIdsKey, out var supersededPending))
                        {
                            pendingOutputs[SupersededCommandIdsKey] = supersededPending;
                        }

                        step.OutputValues = pendingOutputs;
                        logger.LogInformation(
                            "Job {JobNo} {StepKey} waiting for traffic grant (robot {RobotId})",
                            job.JobNo,
                            stepKey,
                            robotId);
                        return false;
                    }

                    if (!grant.Granted || grant.GraphHash is null)
                    {
                        shadowMoverGuard?.Exit(job.MapVersionId, robotId);
                        Fail(job, task, step, stepKey, "traffic_path_unavailable",
                            "No traffic path between robot pose and target endpoint.", DateTimeOffset.UtcNow);
                        return true;
                    }

                    routeGrant = new RouteGrantSnapshot(grant.GraphHash, grant.EdgeIds);
                }
            }

            var commandId = await fleet.NavigateAsync(
                robotId, pose.X, pose.Y, pose.Yaw, job.Id, step.Id, cancellationToken, routeGrant,
                CommandTimeoutSeconds(step), pose.PositionTolerance);
            var outputs = new Dictionary<string, JsonElement>
            {
                ["startedAt"] = JsonSerializer.SerializeToElement(now),
                [RobotCommandIdKey] = JsonSerializer.SerializeToElement(commandId)
            };
            if (routeGrant is not null)
            {
                outputs["trafficGraphHash"] = JsonSerializer.SerializeToElement(routeGrant.GraphHash);
                outputs["trafficEdgeIds"] = JsonSerializer.SerializeToElement(routeGrant.EdgeIds);
            }

            if (step.OutputValues.TryGetValue(SupersededCommandIdsKey, out var superseded))
            {
                outputs[SupersededCommandIdsKey] = superseded; // commands of earlier attempts (resume)
            }

            if (recoveryTo is { } legacyRecovery)
            {
                outputs[CancelRecoveryToKey] = JsonSerializer.SerializeToElement(legacyRecovery);
            }

            step.OutputValues = outputs;
            logger.LogInformation("Job {JobNo} {StepKey} → robot command {CommandId} to {Endpoint}", job.JobNo, stepKey, commandId, pose.Code);
            return false;
        }
        catch (AppException ex)
        {
            trafficCoordinator?.ReleaseByJobStep(step.Id);
            shadowMoverGuard?.Exit(job.MapVersionId, robotId);
            Fail(job, task, step, stepKey, ex.Code ?? "navigate_rejected", ex.Message, DateTimeOffset.UtcNow);
            return true;
        }
    }

    private async Task<CompiledTrafficGraph?> TryResolveTrafficGraphAsync(
        Guid mapVersionId,
        CancellationToken cancellationToken)
    {
        // Do not use CompiledTrafficGraphCache.TryGetForMap: validation/debug compile with
        // occupancy (different graphHash) and would be returned here. Binding that hash while
        // reconciliation already holds the runtime (no-occupancy) graph → GRAPH_IN_USE / failed MOVE.
        if (trafficCompile is null)
        {
            return null;
        }

        try
        {
            var graphMap = trafficOptions?.Value.GraphMapFor(mapVersionId) ?? mapVersionId;
            var bundle = await trafficCompile.CompileAsync(graphMap, TrafficGraphCompileService.RuntimeIncludesOccupancy, cancellationToken);
            if (bundle.Result.HasErrors)
            {
                // Map editor validation can flag clearance/corridor issues while the compiled graph
                // is still usable for Active segment grants. Hard-fail only when compile throws.
                logger.LogWarning(
                    "Traffic graph for map {MapVersionId} has validation errors ({Count}); Active/Shadow MOVE will still use it",
                    mapVersionId,
                    bundle.Result.Issues.Count(i => i.Severity == TrafficIssueSeverity.Error));
            }

            return bundle.Result.Graph;
        }
        catch (Exception ex)
        {
            logger.LogDebug(ex, "Traffic graph unavailable for map {MapVersionId}; MOVE without route grant", mapVersionId);
            return null;
        }
    }

    private async Task<(bool Passed, Dictionary<string, JsonElement> Outputs, string Reason)> EvaluateCheckAsync(
        Job job,
        JobTask task,
        string operation,
        IReadOnlyDictionary<string, JsonElement> inputs,
        CancellationToken cancellationToken)
    {
        var outputs = new Dictionary<string, JsonElement>
        {
            ["checkedAt"] = JsonSerializer.SerializeToElement(DateTimeOffset.UtcNow)
        };
        bool passed;
        string reason;

        switch (operation)
        {
            case nameof(CheckConditionCode.ROBOT_READY):
            {
                var robot = await fleet.GetRobotAsync(inputs["robotId"].GetGuid(), cancellationToken);
                passed = robot is { IsEnabled: true, IsOnline: true, LocalizationStatus: LocalizationStatus.LOCALIZED }
                         && robot.Status is RobotStatus.AVAILABLE or RobotStatus.RESERVED or RobotStatus.EXECUTING;
                reason = robot is null ? "robot_not_found"
                    : passed ? "ready"
                    : $"online={robot.IsOnline} enabled={robot.IsEnabled} localization={robot.LocalizationStatus} status={robot.Status}";
                outputs["robotStatus"] = JsonSerializer.SerializeToElement(robot?.Status.ToString() ?? "UNKNOWN");
                break;
            }

            case nameof(CheckConditionCode.BATTERY_MIN):
            {
                var robot = await fleet.GetRobotAsync(inputs["robotId"].GetGuid(), cancellationToken);
                var required = inputs["minimumBatteryPercent"].GetDecimal();
                // HW-04: an unknown battery fails the check; it is never read as 0 % or as full.
                var actual = robot?.BatteryPercent;
                passed = actual is { } known && known >= required;
                reason = passed ? "battery_ok"
                    : robot is null ? "robot_not_found"
                    : actual is null ? "battery_unknown"
                    : $"battery {actual}% < required {required}%";
                outputs["actualBatteryPercent"] = JsonSerializer.SerializeToElement(actual);
                outputs["requiredBatteryPercent"] = JsonSerializer.SerializeToElement(required);
                break;
            }

            case nameof(CheckConditionCode.ENDPOINT_AVAILABLE):
            {
                var checkedId = inputs["endpointId"].GetGuid();
                if (await navigation.ResolvePlaceOnMapAsync(checkedId, job.MapVersionId, cancellationToken) is { TargetId: { } onMap })
                {
                    checkedId = onMap;
                }

                var pose = await navigation.GetEndpointPoseAsync(checkedId, cancellationToken);
                passed = pose is { IsEnabled: true } && pose.MapVersionId == job.MapVersionId;
                reason = pose is null ? "endpoint_not_found" : passed ? "available" : "endpoint_disabled_or_other_map";
                outputs["endpointStatus"] = JsonSerializer.SerializeToElement(passed ? "AVAILABLE" : "UNAVAILABLE");
                break;
            }

            case nameof(CheckConditionCode.REQUEST_ACTIVE):
            {
                var status = await requestActivity.GetStatusAsync(inputs["transportRequestId"].GetGuid(), cancellationToken);
                passed = ITransportRequestActivityQuery.IsActive(status);
                reason = status is null ? "request_not_found" : passed ? "active" : $"request {status}";
                outputs["requestStatus"] = JsonSerializer.SerializeToElement(status ?? "NOT_FOUND");
                break;
            }

            case nameof(CheckConditionCode.LOAD_STATE):
                (passed, reason) = await EvaluateLoadStateAsync(job, inputs, outputs, cancellationToken);
                break;

            case nameof(CheckConditionCode.INVENTORY_AVAILABLE):
                (passed, reason) = await EvaluateInventoryAvailableAsync(job, task, inputs, cancellationToken);
                break;

            case nameof(CheckConditionCode.ROUTE_CLEAR):
                (passed, reason) = await EvaluateRouteClearAsync(job, inputs, outputs, cancellationToken);
                break;

            // Publish refuses any other operation (CheckOperations.Executable), so this only guards old definitions.
            default:
                passed = false;
                reason = $"{operation} is not evaluated in V1";
                break;
        }

        outputs["passed"] = JsonSerializer.SerializeToElement(passed);
        outputs["reason"] = JsonSerializer.SerializeToElement(reason);
        return (passed, outputs, reason);
    }

    /// <summary>
    /// WFX-02: what the robot carries according to the handovers people confirmed (JobContainer ONBOARD). The robot has
    /// no load sensor, so this is custody as the software knows it, not a physical measurement: outputs say so.
    /// </summary>
    private async Task<(bool Passed, string Reason)> EvaluateLoadStateAsync(
        Job job,
        IReadOnlyDictionary<string, JsonElement> inputs,
        Dictionary<string, JsonElement> outputs,
        CancellationToken cancellationToken)
    {
        var robotId = inputs["robotId"].GetGuid();
        var expected = inputs["expectedLoadState"].GetString();
        Guid? containerId = inputs.TryGetValue("containerId", out var c) && c.ValueKind == JsonValueKind.String ? c.GetGuid() : null;

        IReadOnlyList<Guid> onBoard;
        if (AssignedRobot(job) == robotId)
        {
            onBoard = job.JobContainers.Where(x => x.Status == JobContainerStatus.ONBOARD).Select(x => x.ContainerId).ToList();
        }
        else
        {
            var heldJob = await db.JobRobotAssignments.AsNoTracking()
                .Where(a => a.RobotId == robotId && a.EndedAt == null)
                .Select(a => (Guid?)a.JobId)
                .FirstOrDefaultAsync(cancellationToken);
            onBoard = heldJob is { } id
                ? await db.JobContainers.AsNoTracking()
                    .Where(x => x.JobId == id && x.Status == JobContainerStatus.ONBOARD)
                    .Select(x => x.ContainerId)
                    .ToListAsync(cancellationToken)
                : [];
        }

        var loaded = containerId is { } container ? onBoard.Contains(container) : onBoard.Count > 0;
        var actual = loaded ? "LOADED" : "EMPTY";
        outputs["actualLoadState"] = JsonSerializer.SerializeToElement(actual);
        outputs["loadStateSource"] = JsonSerializer.SerializeToElement("CONFIRMED_HANDOVER");
        return actual == expected
            ? (true, "load_state_matches")
            : (false, containerId is null
                ? $"load_state_mismatch: robot is {actual}, expected {expected}"
                : $"load_state_mismatch: container is {(loaded ? "on" : "not on")} the robot, expected {expected}");
    }

    /// <summary>
    /// WFX-02: read when the step runs, not when the request was made, because a Container can change in between. In V1
    /// this is about the Container, never item quantities (rules/12). A Container not stored yet (inbound) has no
    /// location to compare; once STORED it must be where this movement expects to pick it up.
    /// </summary>
    private async Task<(bool Passed, string Reason)> EvaluateInventoryAvailableAsync(
        Job job,
        JobTask task,
        IReadOnlyDictionary<string, JsonElement> inputs,
        CancellationToken cancellationToken)
    {
        if (warehouse is null)
        {
            return (false, "warehouse_unavailable");
        }

        var containerId = inputs["containerId"].GetGuid();
        var container = (await warehouse.GetContainersAsync([containerId], cancellationToken)).FirstOrDefault();
        if (container is null)
        {
            return (false, "container_not_found");
        }

        if (container.Status is ContainerStatus.IN_TRANSIT or ContainerStatus.HOLD or ContainerStatus.EMPTY
            or ContainerStatus.OUT_OF_SERVICE or ContainerStatus.ISSUED)
        {
            return (false, $"container_{container.Status.ToString().ToLowerInvariant()}");
        }

        var movement = CurrentMovementContextFactory.FromJobTaskContext(task.ContextValues);
        if (container.Status == ContainerStatus.STORED
            && movement.SourceStorageLocationId is { } source
            && (container.CurrentStorageLocationId != source
                || (movement.SourceLevelNo is { } level && container.CurrentLevelNo != level)))
        {
            return (false, "container_not_at_source");
        }

        var onAnotherJob = await db.JobContainers.AsNoTracking()
            .AnyAsync(
                x => x.ContainerId == containerId
                     && x.JobId != job.Id
                     && ActiveJobStatuses.Contains(x.Job.Status)
                     && (x.Status == JobContainerStatus.ASSIGNED || x.Status == JobContainerStatus.ONBOARD),
                cancellationToken);
        return onAnotherJob ? (false, "container_on_another_job") : (true, "available");
    }

    // ------------------------------------------------------------------ job / task outcome

    private async Task FailJobAsync(Job job, JobTask task, JobStep step, WorkflowStep workflowStep, CancellationToken cancellationToken,
        IDbContextTransaction? transaction)
    {
        var now = DateTimeOffset.UtcNow;
        task.Status = JobTaskStatus.FAILED;
        task.CompletedAt ??= now;
        task.FailureCode = step.ErrorCode;

        // OnFailure policy. No automatic reassignment: the Job stops in that state until an operator resumes it
        // (POST /jobs/{id}/resume → ResumeAsync) or it is cancelled.
        // A safety wait (traffic quarantine) is not a failure of the work: hold the Job for the operator whatever the
        // step's OnFailure says; containers stay as they are. POST /jobs/{id}/resume continues after a reconcile.
        // Safety waits (traffic quarantine, obstacle blocked ≥60s): PAUSE for resume — not a permanent failure.
        var pauseForSafety = step.ErrorCode is TrafficRobotUnavailable or NavigationBlocked;
        // A person pressed STOP (the robot holds motion): its NAVIGATE came back CANCELED. Not a fault of the robot: the
        // Job pauses as stopped by a person and whoever operates it resumes it after the robot is released (lab V032
        // 2026-12-02: staff STOP from the phone left the Job "failed by its robot", only an Administrator could resume).
        // The CANCELED result comes back before the robot reports its hold (telemetry), so a STOP issued just before counts
        // too (lab V032 2026-12-02 M4: STOP published, CANCELED 0.1 s later, MotionHeld still false).
        var stoppedByPerson = false;
        if (step.ErrorCode == "NAVIGATION_CANCELED"
            && job.ContextValues.TryGetValue(AssignedRobotKey, out var heldEl) && heldEl.ValueKind == JsonValueKind.String)
        {
            var heldId = heldEl.GetGuid();
            stoppedByPerson = await fleet.GetRobotAsync(heldId, cancellationToken) is { MotionHeld: true }
                              || await fleet.GetLastStopIssuedAtAsync(heldId, cancellationToken) is { } stopAt
                              && now - stopAt is { TotalSeconds: >= -5 and <= 30 }
                              // A CANCEL of the live NAVIGATE: the system replaces or stops its own MOVE before it cancels
                              // the old NAVIGATE (that result no longer reaches here), so this one a person sent (lab
                              // V032 2026-12-04: an Administrator's cancel to free a jam opened a payload recovery and put
                              // a healthy robot in maintenance).
                              || step.OutputValues.TryGetValue(RobotCommandIdKey, out var liveEl)
                              && liveEl.ValueKind == JsonValueKind.String
                              && await fleet.WasNavigationCancelSentAsync(heldId, liveEl.GetGuid(), cancellationToken);
        }
        // The robot dropped off the network: the work has not failed. With nothing on board the trip goes to another
        // robot (RequeueTripsOfLostRobotsAsync) whatever the step's OnFailure says; with cargo, recovery below.
        var robotLost = step.ErrorCode is { } lostCode && RobotLostCodes.Contains(lostCode)
                        && recoveryOptions?.Value.AutoRequeueWithoutCargo != false;
        // With cargo: the robot dropped off the network, it did not break. The Job waits PAUSED for it: back online it goes
        // on by itself (ResumeJobsOfReconnectedRobotsAsync); still silent after the grace period, a payload recovery is
        // opened (HandleOfflineRobotsAsync). Sim 2026-11-30: a 5 s heartbeat gap opened a recovery at once.
        var lostWithCargo = step.ErrorCode is { } cargoLostCode && RobotLostCodes.Contains(cargoLostCode)
                            && job.JobContainers.Any(c => c.Status == JobContainerStatus.ONBOARD);
        // N10: the Host restarted and missed the NAVIGATE RESULT: neither robot nor work failed. The Job waits PAUSED on
        // its robot and ResumeJobsOfReconnectedRobotsAsync drives the MOVE again, with or without cargo.
        var resultLost = step.ErrorCode == ResultLostCode;
        job.Status = lostWithCargo || resultLost ? JobStatus.PAUSED
            : robotLost ? JobStatus.REASSIGNING
            : pauseForSafety || stoppedByPerson ? JobStatus.PAUSED
            : workflowStep.OnFailure switch
            {
                StepFailurePolicy.PAUSE_FOR_OPERATOR => JobStatus.PAUSED,
                StepFailurePolicy.REQUEST_REASSIGN => JobStatus.REASSIGNING,
                _ => JobStatus.FAILED
            };
        job.FailureCode = stoppedByPerson ? RobotStoppedByOperatorCode : step.ErrorCode;
        job.FailureMessage = stoppedByPerson
            ? $"{workflowStep.StepKey}: the robot was stopped by a person (STOP); release it, then resume the Job"
            : $"{workflowStep.StepKey}: {step.ErrorMessage}";

        // WFX-04: cargo on a failed robot has not failed, it is somewhere and someone has to fetch it. Marking it FAILED
        // or handing the Job to another robot would both misstate who holds it.
        if (job.Status is JobStatus.FAILED or JobStatus.REASSIGNING
            && job.JobContainers.Any(c => c.Status == JobContainerStatus.ONBOARD))
        {
            await OpenRecoveryAsync(job, job.FailureCode ?? "robot_failed", job.FailureMessage, now, cancellationToken, transaction);
            return;
        }

        if (job.Status == JobStatus.FAILED)
        {
            job.CompletedAt = now;
            foreach (var container in job.JobContainers.Where(c => c.Status is not (JobContainerStatus.DELIVERED or JobContainerStatus.FAILED)))
            {
                SetContainerStatus(job, container, JobContainerStatus.FAILED, now);
            }
        }

        _pendingEvents.Add(new JobStatusChanged(job.Id, job.JobNo, job.Status.ToString(), AssignedRobot(job), job.FailureCode));
        await SaveAndPublishAsync(cancellationToken, transaction);
        logger.LogWarning("Job {JobNo} → {Status} at {StepKey}: {Error}", job.JobNo, job.Status, workflowStep.StepKey, step.ErrorMessage);
    }

    private async Task CompleteJobAsync(Job job, CancellationToken cancellationToken, IDbContextTransaction? transaction)
    {
        if (job.Status == JobStatus.COMPLETED)
        {
            return;
        }

        // N4: job finished — release every service hold the robot has physically cleared (keep none).
        if (segmentedTraffic is not null && AssignedRobot(job) is Guid finishedRobotId)
        {
            var robot = await fleet.GetRobotAsync(finishedRobotId, cancellationToken);
            if (robot is { PoseX: double x, PoseY: double y }
                && robot.LocalizationStatus == LocalizationStatus.LOCALIZED)
            {
                var release = await segmentedTraffic.ReleaseStaleServiceHoldsAsync(
                    finishedRobotId, ImmutableArray<string>.Empty, x, y, true, cancellationToken);
                if (!release.Ok)
                {
                    logger.LogWarning(
                        "Job {JobNo} completed but station holds not fully released: {Reason}",
                        job.JobNo, release.Reason);
                }
            }
        }

        job.Status = JobStatus.COMPLETED;
        job.CompletedAt = DateTimeOffset.UtcNow;
        _pendingEvents.Add(new JobStatusChanged(job.Id, job.JobNo, job.Status.ToString(), AssignedRobot(job), null));
        await SaveAndPublishAsync(cancellationToken, transaction);
        logger.LogInformation("Job {JobNo} COMPLETED", job.JobNo);
    }

    private static void CompleteTaskIfDone(JobTask task)
    {
        var allDone = task.JobSteps.All(s => s.Status is JobStepStatus.COMPLETED or JobStepStatus.SKIPPED);
        if (task.Status is not (JobTaskStatus.COMPLETED or JobTaskStatus.SKIPPED) && allDone)
        {
            task.Status = task.JobSteps.All(s => s.Status == JobStepStatus.SKIPPED) ? JobTaskStatus.SKIPPED : JobTaskStatus.COMPLETED;
            task.CompletedAt = DateTimeOffset.UtcNow;
        }
    }

    // ------------------------------------------------------------------ helpers

    private void Fail(Job job, JobTask task, JobStep step, string stepKey, string code, string message, DateTimeOffset now)
    {
        step.ErrorCode = code;
        step.ErrorMessage = message;
        SetStepStatus(job, task, step, stepKey, JobStepStatus.FAILED, now);
    }

    private void SetStepStatus(Job job, JobTask task, JobStep step, string stepKey, JobStepStatus status, DateTimeOffset now)
    {
        step.Status = status;
        if (status is JobStepStatus.COMPLETED or JobStepStatus.FAILED or JobStepStatus.CANCELLED or JobStepStatus.SKIPPED)
        {
            step.CompletedAt = now;
        }

        _pendingEvents.Add(new JobStepStatusChanged(job.Id, task.Id, step.Id, stepKey, status.ToString(), step.ErrorCode));
    }

    private void SetContainerStatus(Job job, JobContainer container, JobContainerStatus status, DateTimeOffset now,
        HandoverConfirmation? confirmation = null, InspectionFailure? inspection = null)
    {
        container.Status = status;
        container.UpdatedAt = now;
        if (status == JobContainerStatus.ONBOARD)
        {
            container.LoadedAt = now;
        }
        else if (status == JobContainerStatus.DELIVERED)
        {
            container.DeliveredAt = now;
        }

        if (db.Database.IsNpgsql() && confirmation is not null)
        {
            db.StockHandovers.Add(new StockHandover
            {
                Id = confirmation.Id,
                JobId = job.Id,
                TransportRequestId = container.TransportRequestId,
                ContainerId = container.ContainerId,
                Type = confirmation.HandoverType,
                ConfirmedBy = confirmation.ConfirmedBy,
                ConfirmedAt = now,
                NextAttemptAt = now
            });
        }
        else
        {
            var putaway = PutawayFromEvidence(confirmation?.Evidence);
            _pendingEvents.Add(new JobContainerStatusChanged(job.Id, container.TransportRequestId, container.ContainerId, status.ToString())
            {
                FailureCode = container.FailureCode,
                PutawayStorageLocationId = putaway?.Location,
                PutawayLevelNo = putaway?.Level,
                PutawayReason = putaway?.Reason,
                Inspection = inspection,
                Loaded = container.LoadedAt is not null
            });
        }
    }

    private async Task SaveAndPublishAsync(CancellationToken cancellationToken, IDbContextTransaction? transaction = null)
    {
        var handoverJobId = db.ChangeTracker.Entries<StockHandover>().FirstOrDefault(entry => entry.State == EntityState.Added)?.Entity.JobId;
        try
        {
            await SaveWithAssignmentsAsync(cancellationToken);
            if (transaction is not null)
            {
                // Finish the durable transition and publish its events even if the caller leaves after the write.
                cancellationToken = CancellationToken.None;
                await transaction.CommitAsync(cancellationToken);
            }
        }
        catch (DbUpdateException ex) when (ex.InnerException is PostgresException
        {
            SqlState: PostgresErrorCodes.UniqueViolation,
            ConstraintName: JobRobotAssignmentConfiguration.ActivePerRobotIndex or JobRobotAssignmentConfiguration.ActivePerJobIndex
        })
        {
            throw new ConflictException("This robot was just given to another Job.", "robot_assigned_to_other_job");
        }
        catch (DbUpdateConcurrencyException ex)
        {
            _pendingEvents.Clear();
            if (ex.Entries.Any(entry => entry.Entity is Job))
                throw new ConflictException("This Job's operator pause has changed. Refresh it and try again.", "job_operator_pause_changed");
            if (ex.Entries.Any(entry => entry.Entity is JobTask))
                throw new ConflictException("The handover stop changed. Refresh the queue.", "handover_stop_changed");
            if (ex.Entries.Any(entry => entry.Entity is JobRecoveryCase))
                throw new ConflictException("This recovery case changed. Refresh it and try again.", "recovery_case_changed");
            throw new ConflictException("Someone else is handling this step.", HumanTaskClaimedCode);
        }

        var toPublish = _pendingEvents.ToList();
        _pendingEvents.Clear();
        if (handoverJobId is { } jobId && stockHandovers is not null)
            await stockHandovers.DispatchAvailableAsync(jobId, CancellationToken.None);
        foreach (var integrationEvent in toPublish)
        {
            switch (integrationEvent)
            {
                case JobContainerStatusChanged e: await events.PublishAsync(e, cancellationToken); break;
                case JobStatusChanged e: await events.PublishAsync(e, cancellationToken); break;
                case JobStepStatusChanged e: await events.PublishAsync(e, cancellationToken); break;
                case HumanTaskOffered e: await events.PublishAsync(e, cancellationToken); break;
                case HumanStepOverdue e: await events.PublishAsync(e, cancellationToken); break;
                case JobRobotAssignmentChanged e: await events.PublishAsync(e, cancellationToken); break;
                case DispatchReservationDropped e: await events.PublishAsync(e, cancellationToken); break;
                case RecoveryCaseChanged e: await events.PublishAsync(e, cancellationToken); break;
            }
        }

        // Only once committed: Fleet checks the robot no longer holds a Job (another connection).
        if (_maintenanceAfterSave.Count > 0 && db.Database.CurrentTransaction is null)
        {
            var due = _maintenanceAfterSave.ToList();
            _maintenanceAfterSave.Clear();
            foreach (var (robotId, reason, failedJobId, failedJobNo) in due)
            {
                try
                {
                    await fleet.StartRecoveryMaintenanceAsync(robotId, reason, CancellationToken.None);
                }
                catch (Exception ex) when (ex is not OperationCanceledException)
                {
                    // It stays held (STOP) so it does not drive, but a person must know it is not in maintenance.
                    logger.LogWarning(ex, "Robot {RobotId} not put in maintenance after its payload recovery", robotId);
                    if (issueReporter is null) continue;
                    try
                    {
                        await issueReporter.ReportAsync(new SystemIssueDraft(
                            $"recovery-maintenance:{robotId:N}:{failedJobId:N}", failedJobId, failedJobNo, null, robotId, null,
                            $"The robot that failed in job {failedJobNo} could not be put in maintenance ({(ex as AppException)?.Code ?? ex.Message}). "
                            + "It is held (STOP). Technician: start its maintenance by hand before anyone resumes it.",
                            High: true), CancellationToken.None);
                    }
                    catch (Exception report) when (report is not OperationCanceledException)
                    {
                        logger.LogError(report, "Robot {RobotId}: maintenance failure not reported", robotId);
                    }
                }
            }
        }
    }

    private async Task<Job> LoadJobAsync(Guid jobId, CancellationToken cancellationToken) =>
        await db.Jobs
            .Include(j => j.JobContainers)
            .Include(j => j.JobTasks).ThenInclude(t => t.JobSteps)
            .AsSplitQuery()
            .FirstOrDefaultAsync(j => j.Id == jobId, cancellationToken)
        ?? throw new NotFoundException($"Job '{jobId}' was not found.", "job_not_found");

    private static IEnumerable<(JobTask Task, JobStep Step)> OrderedSteps(Job job) =>
        job.JobTasks
            .OrderBy(t => t.SequenceNo)
            .SelectMany(t => t.JobSteps.OrderBy(s => s.SequenceNo).Select(s => (t, s)));

    /// <summary>MOVE input <c>commandTimeoutSeconds</c>, sent to the robot as payload.timeoutSeconds (it cancels the Nav2 goal).</summary>
    private static double? CommandTimeoutSeconds(JobStep step) =>
        step.ResolvedInputs.TryGetValue("commandTimeoutSeconds", out var value)
        && value.ValueKind == JsonValueKind.Number
        && value.GetDouble() is > 0 and var seconds
            ? seconds
            : null;

    private static Dictionary<string, JsonElement> VariableContext(Job job)
    {
        var context = new Dictionary<string, JsonElement>(job.ContextValues, StringComparer.Ordinal);
        context.TryAdd("jobId", JsonSerializer.SerializeToElement(job.Id));
        return context;
    }

    /// <summary>Outputs of completed steps by StepKey; later steps win (closest stop / container).</summary>
    private static IReadOnlyDictionary<string, IReadOnlyDictionary<string, JsonElement>> EarlierOutputs(
        Job job,
        IReadOnlyDictionary<Guid, WorkflowStep> workflowSteps)
    {
        var outputs = new Dictionary<string, IReadOnlyDictionary<string, JsonElement>>(StringComparer.Ordinal);
        foreach (var (_, step) in OrderedSteps(job).Where(x => x.Step.Status == JobStepStatus.COMPLETED))
        {
            outputs[workflowSteps[step.WorkflowStepId].StepKey] = step.OutputValues;
        }

        return outputs;
    }

    /// <summary>
    /// FL-04: every save makes JobRobotAssignment agree with the Jobs it changes, whichever path changed them. The old
    /// row must be closed before the new one is written (EF does not order writes around a filtered index), so a
    /// hand-over is two saves in one transaction: nothing is seen half done.
    /// </summary>
    private async Task SaveWithAssignmentsAsync(CancellationToken cancellationToken)
    {
        var now = DateTimeOffset.UtcNow;
        var toAdd = new List<JobRobotAssignment>();
        var changes = new List<JobRobotAssignmentChanged>();
        var closedOne = false;
        foreach (var job in db.ChangeTracker.Entries<Job>()
                     .Where(e => e.State is EntityState.Added or EntityState.Modified)
                     .Select(e => e.Entity)
                     .ToList())
        {
            if (!ActiveJobStatuses.Contains(job.Status))
            {
                var openCase = await db.JobRecoveryCases.FirstOrDefaultAsync(c => c.JobId == job.Id && c.ResolvedAt == null, cancellationToken);
                if (openCase is not null && openCase.ResolvedAt is null) // one just closed in this unit of work keeps its status
                {
                    openCase.Status = JobRecoveryStatuses.Cancelled;
                    openCase.ResolvedAt = now;
                }
            }

            var wanted = ActiveJobStatuses.Contains(job.Status) ? AssignedRobot(job) : null;
            var current = await db.JobRobotAssignments.FirstOrDefaultAsync(a => a.JobId == job.Id && a.EndedAt == null, cancellationToken);
            if (current?.RobotId == wanted)
            {
                continue;
            }

            if (current is not null)
            {
                current.EndedAt = now;
                current.EndReason = wanted is null ? job.Status.ToString() : JobRobotAssignmentReasons.Reassigned;
                closedOne = true;
                changes.Add(new JobRobotAssignmentChanged(
                    current.Id, job.Id, job.JobNo, current.RobotId, JobRobotAssignmentChanged.Closed,
                    current.StartReason, current.StartedAt, now, current.EndReason));
            }

            if (wanted is { } robotId)
            {
                var opened = new JobRobotAssignment
                {
                    Id = Guid.NewGuid(),
                    JobId = job.Id,
                    RobotId = robotId,
                    StartReason = current is null ? JobRobotAssignmentReasons.Start : JobRobotAssignmentReasons.Reassign,
                    StartedAt = now
                };
                toAdd.Add(opened);
                changes.Add(new JobRobotAssignmentChanged(
                    opened.Id, job.Id, job.JobNo, robotId, JobRobotAssignmentChanged.Opened,
                    opened.StartReason, now, null, null));
            }
        }

        if (!closedOne || toAdd.Count == 0)
        {
            db.JobRobotAssignments.AddRange(toAdd);
            await db.SaveChangesAsync(cancellationToken);
            _pendingEvents.AddRange(changes);
            return;
        }

        await using var transaction = db.Database.IsRelational() && db.Database.CurrentTransaction is null
            ? await db.Database.BeginTransactionAsync(cancellationToken)
            : null;
        await db.SaveChangesAsync(cancellationToken);
        db.JobRobotAssignments.AddRange(toAdd);
        await db.SaveChangesAsync(cancellationToken);
        if (transaction is not null)
        {
            await transaction.CommitAsync(cancellationToken);
        }

        _pendingEvents.AddRange(changes);
    }

    /// <summary>An operator who dispatches a robot the policy would not pick automatically (FL-02).</summary>
    /// <param name="RobotCare">The Job looks after the robot itself (park, charger, maintenance): a low battery must not stop it going.</param>
    /// <param name="Plan">
    /// The dispatcher chose this robot (or started a Job a person named a robot for): the decision as it was made, stored
    /// as such. Null: a person called Start.
    /// </param>
    public sealed record DispatchOverride(Guid? ActorId, string? Reason, bool RobotCare = false, PlannedDispatch? Plan = null);

    /// <summary>What the dispatcher decided for one Job: who chose, why, on which candidates, against which pairings.</summary>
    public sealed record PlannedDispatch(
        string Source,
        DispatchExplanation Explanation,
        IReadOnlyList<DispatchCandidate> Candidates,
        IReadOnlyList<DispatchAlternative>? Alternatives = null);

    /// <summary>FL-01 evaluation for this Job: pickup = the stop of its first task, busy = robots on other active Jobs.</summary>
    public async Task<IReadOnlyList<DispatchCandidate>> EvaluateDispatchAsync(Job job, IReadOnlySet<Guid> busyRobots, CancellationToken cancellationToken)
    {
        double? px = null, py = null;
        var firstStop = job.JobTasks.OrderBy(t => t.SequenceNo)
            .Select(t => t.ContextValues.TryGetValue("stopEndpointId", out var v) && v.ValueKind == JsonValueKind.String ? v.GetGuid() : (Guid?)null)
            .FirstOrDefault(id => id is not null);
        if (firstStop is { } stopId && await navigation.GetEndpointPoseAsync(stopId, cancellationToken) is { } pose)
        {
            px = pose.X;
            py = pose.Y;
        }

        // FL-03: what is still to be carried. One Container with no weight on record means the total is not known.
        var open = job.JobContainers
            .Where(c => c.Status is not (JobContainerStatus.DELIVERED or JobContainerStatus.FAILED or JobContainerStatus.CANCELLED))
            .Select(c => c.ContainerId)
            .ToList();
        var weights = warehouse is null || open.Count == 0 ? [] : await warehouse.GetContainersAsync(open, cancellationToken);
        var total = weights.Count == open.Count && weights.All(w => w.WeightKg is not null) ? weights.Sum(w => w.WeightKg) : null;

        var mapCode = (await navigation.GetMapVersionAsync(job.MapVersionId, cancellationToken))?.Code;
        var context = await DispatchContextAsync(job.Id, cancellationToken);
        var candidates = await fleet.EvaluateDispatchAsync(
            new DispatchQuery(job.MapVersionId, px, py, busyRobots)
            {
                ContainerCount = open.Count,
                TotalWeightKg = total,
                MapVersionCode = string.IsNullOrWhiteSpace(mapCode) ? null : mapCode,
                PathMeters = px is { } x && py is { } y ? await MeasurePathsAsync(job.MapVersionId, x, y, cancellationToken) : null,
                LastJobEndedAt = context.LastJobEndedAt,
                HeldFor = context.HeldFor
            },
            cancellationToken);

        // Reassigned by a person: the robot it was taken from is not given it back by the system, while another robot
        // can take it. With no other robot able to (lab V030 2026-11-30: one robot online), the Job does not wait for
        // ever: its old robot may take it again.
        if (job.ContextValues.TryGetValue(ReassignedFromKey, out var from) && from.ValueKind == JsonValueKind.String
            && Guid.TryParse(from.GetString(), out var reassignedFrom)
            && candidates.Any(c => c.Eligible && c.RobotId != reassignedFrom))
        {
            candidates = candidates
                .Select(c => c.RobotId == reassignedFrom
                    ? c with { Eligible = false, Reasons = [.. c.Reasons, DispatchReasons.ReassignedFrom] }
                    : c)
                .OrderByDescending(c => c.Eligible)
                .ToList();
        }

        return candidates;
    }

    public async Task<IReadOnlyList<DispatchCandidate>> EvaluateDispatchAsync(Guid jobId, CancellationToken cancellationToken)
    {
        var job = await LoadJobAsync(jobId, cancellationToken);
        return await EvaluateDispatchAsync(job, await RobotsBusyWithOtherJobsAsync(job.Id, cancellationToken), cancellationToken);
    }

    /// <summary>
    /// HW-04: a known low battery always blocks. An unknown or stale battery blocks unless an operator overrides it
    /// with a reason (the endpoint checks dispatch.override).
    /// </summary>
    private static void EnsureBatteryAllowsDispatch(DispatchCandidate? candidate, RobotSnapshot robot, DispatchOverride? dispatchOverride)
    {
        var battery = candidate?.Reasons
            .Where(r => r is DispatchReasons.BatteryLow or DispatchReasons.BatteryUnknown or DispatchReasons.BatteryStale)
            .ToList() ?? [];
        if (battery.Count == 0)
        {
            return;
        }

        if (battery.Contains(DispatchReasons.BatteryLow))
        {
            throw new ConflictException($"Robot {robot.Code} battery is below the dispatch minimum.", DispatchReasons.BatteryLow);
        }

        if (string.IsNullOrWhiteSpace(dispatchOverride?.Reason))
        {
            throw new ConflictException(
                $"Robot {robot.Code} has no {(battery[0] == DispatchReasons.BatteryStale ? "recent " : "")}battery reading. "
                + "Dispatch it with an override and a reason if you know it is charged.",
                battery[0]);
        }
    }

    /// <summary>FL-03: too much for this robot. Nobody can override it: an operator's reason does not make a robot stronger.</summary>
    /// <summary>The robot says it runs another map, or reports a fault: never sent, even when named by an operator.</summary>
    private static void EnsureRobotReportsReady(DispatchCandidate? candidate, RobotSnapshot robot)
    {
        if (candidate?.Reasons.FirstOrDefault(DispatchReasons.IsRobotReported) is { } reason)
        {
            throw new ConflictException(
                reason == DispatchReasons.ReportedMapMismatch
                    ? $"Robot {robot.Code} reports it runs another map than the Job's; restart it on the Job's map first."
                    : $"Robot {robot.Code} reports a fault; clear it first.",
                reason);
        }
    }

    private static void EnsureCapacityAllows(DispatchCandidate? candidate, RobotSnapshot robot)
    {
        if (candidate?.Reasons.FirstOrDefault(DispatchReasons.IsCapacity) is { } reason)
        {
            throw new ConflictException($"Robot {robot.Code} cannot take this load ({reason}).", reason);
        }
    }

    private static string DescribeRejections(IReadOnlyList<DispatchCandidate> candidates) =>
        candidates.Count == 0 ? " (no robot on this map)"
        : ": " + string.Join("; ", candidates.Take(5).Select(c => $"{c.RobotCode} {string.Join(", ", c.Reasons)}"));

    /// <summary>
    /// The charger is plugged in (manual charging): the robot is CHARGING, given no work, until a person confirms it is
    /// unplugged. The step is confirmed either way; a robot that cannot be marked is left as it is, and logged.
    /// </summary>
    private async Task StartChargingAsync(Guid robotId, Job job, CancellationToken cancellationToken)
    {
        try
        {
            await fleet.StartChargingAsync(robotId, job.Id, cancellationToken);
        }
        catch (Exception ex) when (ex is AppException or NotSupportedException)
        {
            logger.LogWarning(ex, "Job {JobNo}: robot {Robot} was plugged in but could not be marked CHARGING", job.JobNo, robotId);
        }
    }

    private static Guid? AssignedRobot(Job job) =>
        job.ContextValues.TryGetValue(AssignedRobotKey, out var value) && value.ValueKind == JsonValueKind.String
            ? value.GetGuid()
            : null;

    private async Task<HashSet<Guid>> RobotsBusyWithOtherJobsAsync(Guid jobId, CancellationToken cancellationToken)
    {
        // A robot only on its way home (park Job, nothing on board) is free for work: CancelParkJobsOfAsync ends that Job.
        var parkJobs = await ParkJobsOfAsync(null, jobId, cancellationToken);
        var busy = await db.JobRobotAssignments.AsNoTracking()
            .Where(a => a.EndedAt == null && a.JobId != jobId && !parkJobs.Contains(a.JobId))
            .Select(a => a.RobotId)
            .ToListAsync(cancellationToken);
        var fetching = await db.JobRecoveryCases.AsNoTracking()
            .Where(c => c.ResolvedAt == null && c.JobId != jobId && c.ToRobotId != null)
            .Select(c => c.ToRobotId!.Value)
            .ToListAsync(cancellationToken);
        return busy.Concat(fetching).ToHashSet();
    }

    /// <summary>
    /// A robot does not count its load, so a pickup that would put more on it than it carries is refused here
    /// (<see cref="WaroTrans.BuildingBlocks.RobotLoad"/>). A robot runs one Job at a time, so its load is the Job's ONBOARD.
    /// </summary>
    private async Task EnsureRobotHasRoomAsync(Job job, CancellationToken cancellationToken, int pickups = 1)
    {
        int? own = null;
        if (AssignedRobot(job) is Guid robotId)
        {
            own = (await fleet.GetRobotAsync(robotId, cancellationToken))?.MaxContainers;
        }

        var most = WaroTrans.BuildingBlocks.RobotLoad.EffectiveMaxContainers(own);
        var onboard = job.JobContainers.Count(c => c.Status == JobContainerStatus.ONBOARD);
        if (onboard + pickups > most)
        {
            throw new ConflictException(
                $"The robot of Job {job.JobNo} carries {onboard} container(s) and cannot take {pickups} more; its limit is {most}.",
                "robot_capacity_full");
        }
    }

    /// <param name="returningToPark">FL-08: the robot is only on its own way to parking; it stops for this Job.</param>
    private static void EnsureRobotCanTakeJob(RobotSnapshot robot, Job job, HashSet<Guid> busyRobots, bool returningToPark = false)
    {
        if (robot.CurrentMapVersionId != job.MapVersionId)
        {
            throw new DomainValidationException(
                $"Robot {robot.Code} is on another map version than the Job.", "robot_map_mismatch");
        }

        var free = robot.Status == RobotStatus.AVAILABLE
                   || (returningToPark && robot.Status is RobotStatus.RESERVED or RobotStatus.EXECUTING);
        if (!robot.IsEnabled || !robot.IsOnline || !free)
        {
            throw new ConflictException(
                $"Robot {robot.Code} is not available (online={robot.IsOnline}, enabled={robot.IsEnabled}, status={robot.Status}).",
                "robot_not_available");
        }

        if (busyRobots.Contains(robot.Id))
        {
            throw new ConflictException($"Robot {robot.Code} is already running another Job.", "robot_assigned_to_other_job");
        }

        if (robot.MotionHeld)
        {
            throw new ConflictException($"Robot {robot.Code} holds motion after a STOP; resume the robot first.", "robot_motion_held");
        }

        if (robot.InManualMode)
        {
            throw new ConflictException($"Robot {robot.Code} is being driven by hand.", "robot_in_manual_mode");
        }

        if (InManualRescue(robot.Id))
        {
            throw new ConflictException($"Robot {robot.Code} is being driven out of a deadlock by hand (manual rescue).", "robot_in_manual_rescue");
        }
    }

    /// <summary>FailureCode of a Job an operator paused (WFX-03); Resume also releases the robot's motion hold.</summary>
    public const string OperatorPausedCode = "operator_paused";

    /// <summary>A person stopped the robot (STOP) while it drove the Job: paused, not a fault of the robot.</summary>
    public const string RobotStoppedByOperatorCode = "robot_stopped_by_operator";

    /// <summary>Pause reason written by an emergency stop from the console (EmergencyStopService).</summary>
    public const string EmergencyStopReasonPrefix = "Emergency stop:";

    /// <summary>
    /// WFX-03: an operator pauses a RUNNING Job. The robot gets STOP mode PAUSE (cancel the goal, hold motion); the
    /// MOVE in progress is reopened and its command marked superseded, so the robot's CANCELED result is ignored and
    /// Resume sends a NEW move. Traffic reservations are kept: the robot is still where it stopped.
    /// The stop itself is followed through GET /api/fleet/robots/{id}/stop-state (requested / accepted / verified).
    /// </summary>
    public async Task<Job> PauseAsync(Guid jobId, string? reason, Guid actor, CancellationToken cancellationToken = default,
        RobotScope? robotScope = null)
    {
        await using var transaction = await JobWriteLock.AcquireAsync(db, jobId, cancellationToken);
        var job = await LoadJobAsync(jobId, cancellationToken);
        var robotId = AssignedRobot(job);
        if (JobActionPolicy.PauseRobotScopeReason(robotScope, robotId) is { } scopeDenial)
            throw new AppException("This Job's robot is not assigned to you.", 403, scopeDenial);
        if (JobActionPolicy.StateReason(JobActionPolicy.Pause, job.Status) is { } notPausable)
        {
            throw new ConflictException($"Job {job.JobNo} is {job.Status}; only a RUNNING job can be paused.", notPausable);
        }

        reason = reason?.Trim();
        if (string.IsNullOrEmpty(reason))
            throw new DomainValidationException("Enter a reason for pausing this Job.", "job_pause_reason_required");
        if (reason.Length > 500)
            throw new DomainValidationException("The pause reason must be 500 characters or fewer.", "job_pause_reason_too_long");

        var workflowSteps = await db.WorkflowSteps.AsNoTracking()
            .Where(s => s.WorkflowTask.WorkflowId == job.WorkflowId)
            .ToDictionaryAsync(s => s.Id, cancellationToken);
        var now = DateTimeOffset.UtcNow;

        foreach (var (task, step) in OrderedSteps(job).Where(x => x.Step.StepType == StepType.MOVE && x.Step.Status == JobStepStatus.EXECUTING))
        {
            ReopenStep(job, task, step, workflowSteps[step.WorkflowStepId].StepKey, now);
        }

        Guid? stopCommand = robotId is { } rid
            ? await fleet.StopRobotAsync(rid, "PAUSE", reason, cancellationToken)
            : null;

        job.Status = JobStatus.PAUSED;
        job.FailureCode = OperatorPausedCode;
        job.FailureMessage = reason;
        job.OperatorPausedBy = actor;
        job.OperatorPausedAt = now;
        _pendingEvents.Add(new JobStatusChanged(job.Id, job.JobNo, job.Status.ToString(), robotId, job.FailureCode));
        await SaveAndPublishAsync(cancellationToken, transaction);
        logger.LogInformation("Job {JobNo} paused by operator; STOP command {CommandId}", job.JobNo, stopCommand);
        return job;
    }

    /// <summary>
    /// Operator cancel: job → CANCELLED; traffic CancelRequest (quarantine if occupied — no silent release).
    /// Cancelling a Job that is already CANCELLED answers with it (idempotent); a COMPLETED / FAILED Job is refused.
    /// Serialized with handover confirmations on the Job's row lock, so a drop-off confirmed first stays DELIVERED.
    /// </summary>
    public async Task<Job> CancelJobAsync(Guid jobId, string? reason, CancellationToken cancellationToken = default)
    {
        await using var transaction = await JobWriteLock.AcquireAsync(db, jobId, cancellationToken);
        var job = await LoadJobAsync(jobId, cancellationToken);
        if (job.Status == JobStatus.CANCELLED)
        {
            return job;
        }

        return await CancelLoadedJobAsync(job, reason, transaction, cancellationToken);
    }

    private async Task<Job> CancelLoadedJobAsync(
        Job job, string? reason, IDbContextTransaction? transaction, CancellationToken cancellationToken)
    {
        if (JobActionPolicy.StateReason(JobActionPolicy.Cancel, job.Status) is { } terminal)
        {
            throw new ConflictException($"Job {job.JobNo} is already terminal ({job.Status}).", terminal);
        }

        // WH-04: cargo on the robot is not "returned" by cancelling. Whoever cancels says where it went.
        var onboard = job.JobContainers.Count(c => c.Status == JobContainerStatus.ONBOARD);
        if (onboard > 0 && string.IsNullOrWhiteSpace(reason))
        {
            throw new DomainValidationException(
                $"Job {job.JobNo} has {onboard} container(s) on the robot. Give a reason that says where they are now.",
                "cargo_onboard_reason_required");
        }

        // A Job an operator paused holds its robot (STOP mode PAUSE). Once the Job is cancelled and nothing is on the
        // robot, that hold has no owner left: release it, or the robot stands held and no Job can ever take it
        // (e2e P3, 2026-11-26). An emergency stop keeps its hold: the person who pressed it resumes the robot.
        var releaseHold = job.Status == JobStatus.PAUSED && job.FailureCode == OperatorPausedCode && onboard == 0
            && !(job.FailureMessage?.StartsWith(EmergencyStopReasonPrefix, StringComparison.Ordinal) ?? false);

        var openRecovery = await db.JobRecoveryCases.FirstOrDefaultAsync(c => c.JobId == job.Id && c.ResolvedAt == null, cancellationToken);
        // A recovery whose cargo is still with a robot, a person or a recovery point cannot be wiped by a cancel: an
        // Administrator decides what becomes of it, staff carry it out, and only then does the Job end (2026-12-03).
        if (openRecovery is not null && onboard > 0)
        {
            throw new ConflictException(
                $"Job {job.JobNo} has a payload recovery with {onboard} container(s) not yet accounted for. Decide what becomes of them first "
                + "(return to storage, deliver by hand, quarantine); the Job ends once each has a place.",
                "recovery_cargo_unreconciled");
        }

        if (openRecovery is not null)
        {
            await EndRecoveryMoveAsync(job, openRecovery, cancellationToken);
        }

        var now = DateTimeOffset.UtcNow;
        var robotId = AssignedRobot(job);
        if (robotId is Guid rid && segmentedTraffic is not null
            && (trafficOptions?.Value.Mode ?? TrafficCoordinatorMode.Shadow) == TrafficCoordinatorMode.Active)
        {
            await segmentedTraffic.CancelRequestAsync(rid, null, cancellationToken);
            trafficOpsLog?.Write(new TrafficOpsEvent(
                Guid.NewGuid(), TrafficOpsEventType.Cancel, now,
                rid, job.Id, null, job.MapVersionId, null, null, null, null,
                segmentedTraffic.Epoch, null, reason ?? "OPERATOR_CANCEL"));
        }

        // Every mode sends an explicit CANCEL of the running NAVIGATE, otherwise the robot keeps driving to the goal of
        // a cancelled Job. Active mode also lost its traffic authority above; the CANCEL makes the robot drop the goal
        // instead of waiting at the next stop point for an authority that never comes.
        if (robotId is Guid cancelRobotId)
        {
            foreach (var running in OrderedSteps(job).Select(x => x.Step)
                         .Where(s => s.StepType == StepType.MOVE && s.Status == JobStepStatus.EXECUTING))
            {
                if (running.OutputValues.TryGetValue(RobotCommandIdKey, out var commandValue)
                    && commandValue.ValueKind == JsonValueKind.String)
                {
                    await fleet.CancelNavigationAsync(cancelRobotId, commandValue.GetGuid(), cancellationToken);
                }
            }
        }

        var workflowSteps = await db.WorkflowSteps.AsNoTracking()
            .Where(s => s.WorkflowTask.WorkflowId == job.WorkflowId)
            .ToDictionaryAsync(s => s.Id, cancellationToken);

        // Only what has not finished: COMPLETED / SKIPPED / FAILED steps keep their result (history is not rewritten).
        foreach (var (task, step) in OrderedSteps(job)
                     .Where(x => x.Step.Status is JobStepStatus.PENDING or JobStepStatus.READY or JobStepStatus.EXECUTING
                         or JobStepStatus.WAITING or JobStepStatus.PAUSED))
        {
            step.ErrorCode = "job_cancelled";
            step.ErrorMessage = reason ?? "Cancelled by operator.";
            var stepKey = workflowSteps.TryGetValue(step.WorkflowStepId, out var ws) ? ws.StepKey : step.Id.ToString("N");
            SetStepStatus(job, task, step, stepKey, JobStepStatus.CANCELLED, now);
        }

        foreach (var task in job.JobTasks.Where(t => t.Status is JobTaskStatus.PENDING or JobTaskStatus.READY
                     or JobTaskStatus.RUNNING or JobTaskStatus.PAUSED))
        {
            task.Status = JobTaskStatus.CANCELLED;
            task.CompletedAt ??= now;
            task.FailureCode = "job_cancelled";
        }

        // Containers follow the Job so the Transport Request details leave IN_PROGRESS (JobContainerStatusChangedHandler).
        foreach (var container in job.JobContainers.Where(c => c.Status is not (JobContainerStatus.DELIVERED
                     or JobContainerStatus.FAILED or JobContainerStatus.CANCELLED)))
        {
            SetContainerStatus(job, container, JobContainerStatus.CANCELLED, now);
        }

        job.Status = JobStatus.CANCELLED;
        job.CompletedAt = now;
        job.FailureCode = "job_cancelled";
        job.FailureMessage = reason ?? "Cancelled by operator.";
        _pendingEvents.Add(new JobStatusChanged(job.Id, job.JobNo, job.Status.ToString(), robotId, job.FailureCode));
        await SaveAndPublishAsync(cancellationToken, transaction);
        if (releaseHold && robotId is { } heldRobot
            && await fleet.GetRobotAsync(heldRobot, CancellationToken.None) is { IsOnline: true, MotionHeld: true })
        {
            await fleet.ResumeRobotAsync(heldRobot, CancellationToken.None);
            logger.LogInformation("Job {JobNo} cancelled while paused: robot hold released", job.JobNo);
        }

        return job;
    }

    /// <summary>FailureCode of a Job paused because its request was cancelled while cargo was on the robot (WH-04).</summary>
    public const string CargoOnboardCancelCode = "request_cancelled_cargo_onboard";

    /// <summary>
    /// TRN-01 / WH-04: the request this Job carries was cancelled. Nothing picked up yet → the Job is cancelled and the
    /// warehouse is unchanged. Cargo ONBOARD → the Job is NOT cancelled (that would pretend the cargo was returned): the
    /// robot is stopped, the Job is PAUSED with <see cref="CargoOnboardCancelCode"/> and an issue asks someone to unload
    /// or deliver it; the operator then resumes (deliver) or cancels the Job with a reason. Idempotent.
    /// </summary>
    public async Task<IReadOnlyList<ContainerCancelOutcome>> CancelForTransportRequestAsync(
        Guid jobId,
        Guid transportRequestId,
        string reason,
        CancellationToken cancellationToken = default)
    {
        // Inspect cargo after any concurrently committed handover.
        await using var transaction = await JobWriteLock.AcquireAsync(db, jobId, cancellationToken);
        var job = await LoadJobAsync(jobId, cancellationToken);
        var mine = job.JobContainers.Where(c => c.TransportRequestId == transportRequestId).ToList();

        if (JobActionPolicy.StateReason(JobActionPolicy.Cancel, job.Status) is not null)
        {
            return Outcomes(mine, _ => ContainerCancelOutcome.AlreadyFinished);
        }

        var onboard = job.JobContainers.Where(c => c.Status == JobContainerStatus.ONBOARD).ToList();
        if (onboard.Count == 0)
        {
            // The robot stands at a pickup and its load is not confirmed yet: a container may be on it already (people put
            // it on, then scan). Cancelled straight away it would drive off with it to park. It is held instead, and a
            // person looks, takes off whatever was put on (nothing moved in stock) and releases it.
            var pickupRobot = AssignedRobot(job);
            var heldAtPickup = false;
            if (pickupRobot is { } pickupRobotId && job.Status == JobStatus.RUNNING)
            {
                var pickupSteps = await db.WorkflowSteps.AsNoTracking()
                    .Where(s => s.WorkflowTask.WorkflowId == job.WorkflowId)
                    .ToDictionaryAsync(s => s.Id, cancellationToken);
                if (PickupLoadPending(job, pickupSteps))
                {
                    await fleet.StopRobotAsync(pickupRobotId, "PAUSE",
                        $"Request cancelled at the pickup of Job {job.JobNo}: check the robot is empty, then release it", cancellationToken);
                    heldAtPickup = true;
                }
            }

            await CancelLoadedJobAsync(job, $"Transport request cancelled: {reason}", transaction, cancellationToken);
            if (heldAtPickup && issueReporter is not null)
            {
                var code = pickupRobot is { } r && await fleet.GetRobotAsync(r, CancellationToken.None) is { } held ? held.Code : "The robot";
                await issueReporter.ReportAsync(
                    new SystemIssueDraft(
                        $"cancel-at-pickup:{job.Id}",
                        job.Id,
                        job.JobNo,
                        null,
                        pickupRobot,
                        null,
                        $"Transport request cancelled while {code} stood at the pickup of Job {job.JobNo} waiting for its load to be "
                        + "confirmed. It is held still: if a container was put on it, put it back where it was picked from (nothing "
                        + "was moved in stock), then release the robot (STOP → Release) and it goes back to park.",
                        High: true,
                        TransportRequestId: transportRequestId),
                    CancellationToken.None);
            }

            logger.LogInformation("Job {JobNo} cancelled with its request{Held}", job.JobNo, heldAtPickup ? " (robot held at the pickup)" : string.Empty);
            return Outcomes(mine, c => c.Status == JobContainerStatus.CANCELLED
                ? ContainerCancelOutcome.Cancelled : ContainerCancelOutcome.AlreadyFinished);
        }

        var robotId = AssignedRobot(job);
        if (job.FailureCode != CargoOnboardCancelCode)
        {
            var now = DateTimeOffset.UtcNow;
            var workflowSteps = await db.WorkflowSteps.AsNoTracking()
                .Where(s => s.WorkflowTask.WorkflowId == job.WorkflowId)
                .ToDictionaryAsync(s => s.Id, cancellationToken);
            if (job.Status == JobStatus.RUNNING)
            {
                foreach (var (task, step) in OrderedSteps(job).Where(x => x.Step.StepType == StepType.MOVE && x.Step.Status == JobStepStatus.EXECUTING))
                {
                    ReopenStep(job, task, step, workflowSteps[step.WorkflowStepId].StepKey, now);
                }

                if (robotId is { } rid)
                {
                    await fleet.StopRobotAsync(rid, "PAUSE", $"Request cancelled; Job {job.JobNo} has cargo on board", cancellationToken);
                }

                job.Status = JobStatus.PAUSED;
            }

            // TRN-03: no new work after a cancel. Resuming this Job (deliver anyway) must only deliver what is on board.
            SkipNotPickedUp(job, workflowSteps.ToDictionary(x => x.Key, x => x.Value.StepKey), $"Transport request cancelled: {reason}", now);
            // Mid-recovery: what becomes of the cargo (deliver what is still allowed, back to storage, hold, quarantine) is an
            // Administrator's decision; staff carry it out.
            if (await db.JobRecoveryCases.FirstOrDefaultAsync(c => c.JobId == job.Id && c.ResolvedAt == null, cancellationToken) is { } recovery)
            {
                recovery.ExceptionKind = RecoveryExceptions.RequestCancelled;
                recovery.EscalatedAt = now;
                recovery.EscalationReason = $"The transport request was cancelled during the recovery: {reason}";
                if (recovery.EscalationReason.Length > 500) recovery.EscalationReason = recovery.EscalationReason[..500];
                recovery.Version++;
                // First: a recall recorded after the exception would resolve the Administrators' alert.
                await StopRescueForCancelledRequestAsync(job, recovery, cancellationToken);
                RecordRecovery(job, recovery, RecoveryEventKinds.ExceptionRaised, detail: recovery.EscalationReason);
            }
            job.FailureCode = CargoOnboardCancelCode;
            job.FailureMessage =
                $"The transport request was cancelled while {onboard.Count} container(s) were on the robot. "
                + "Resume it to deliver them, or unload them, cancel this Job and recover each container to the shelf it is on.";
            _pendingEvents.Add(new JobStatusChanged(job.Id, job.JobNo, job.Status.ToString(), robotId, job.FailureCode));
            await SaveAndPublishAsync(cancellationToken, transaction);
            logger.LogWarning("Job {JobNo}: request cancelled with {Count} container(s) on board; held for recovery", job.JobNo, onboard.Count);
        }
        else if (transaction is not null)
        {
            await transaction.CommitAsync(cancellationToken);
        }

        if (issueReporter is not null)
        {
            await issueReporter.ReportAsync(
                new SystemIssueDraft(
                    $"cargo-onboard:{job.Id}",
                    job.Id,
                    job.JobNo,
                    null,
                    robotId,
                    onboard.Count == 1 ? onboard[0].ContainerId : null,
                    $"Transport request cancelled while Job {job.JobNo} had {onboard.Count} container(s) on the robot. "
                    + $"Reason: {reason}. Deliver them and resume the Job, or unload them, cancel it and recover each container to its shelf.",
                    High: true,
                    TransportRequestId: transportRequestId),
                cancellationToken);
        }

        return Outcomes(mine, c => c.Status switch
        {
            JobContainerStatus.ONBOARD => ContainerCancelOutcome.RecoveryRequired,
            JobContainerStatus.CANCELLED when c.FailureCode == DetailCancelledCode => ContainerCancelOutcome.Cancelled,
            _ => ContainerCancelOutcome.AlreadyFinished
        });

        static IReadOnlyList<ContainerCancelOutcome> Outcomes(IEnumerable<JobContainer> containers, Func<JobContainer, string> outcome) =>
            containers.Select(c => new ContainerCancelOutcome(c.ContainerId, c.JobId, c.Status switch
            {
                JobContainerStatus.DELIVERED => ContainerCancelOutcome.AlreadyDelivered,
                JobContainerStatus.CANCELLED when c.FailureCode == CancelHandedOverCode => ContainerCancelOutcome.AlreadyHandedOver,
                _ => outcome(c)
            })).ToList();
    }

    /// <summary>
    /// Escalate HUMAN_INTERACTION waits past timeout. Keeps station hold; does not release occupancy.
    /// </summary>
    public async Task<int> EscalateHumanConfirmTimeoutsAsync(CancellationToken cancellationToken = default)
    {
        var now = DateTimeOffset.UtcNow;
        var jobIds = await db.Jobs.AsNoTracking()
            .Where(j => j.Status == JobStatus.RUNNING
                        && j.JobTasks.Any(t => t.JobSteps.Any(s => s.StepType == StepType.HUMAN_INTERACTION && s.Status == JobStepStatus.WAITING)))
            .Select(j => j.Id)
            .ToListAsync(cancellationToken);

        var handled = 0;
        foreach (var jobId in jobIds)
        {
            var job = await LoadJobAsync(jobId, cancellationToken);
            if (job.Status != JobStatus.RUNNING)
            {
                continue;
            }

            try
            {
            foreach (var (_, step) in OrderedSteps(job)
                         .Where(x => x.Step.StepType == StepType.HUMAN_INTERACTION && x.Step.Status == JobStepStatus.WAITING))
            {
                // A claim ran out: whoever had it did not finish. Offer it again; the robot keeps waiting where it is.
                if (step.ClaimedBy is { } previous && step.ClaimExpiresAt <= now)
                {
                    ClearClaim(step);
                    await OfferAgainAsync(job, step, previous, cancellationToken);
                    handled++;
                }

                step.DeadlineAt ??= (step.StartedAt ?? now).AddSeconds(trafficOptions?.Value.HumanConfirmTimeoutSec ?? 300);
                if (step.EscalatedAt is not null || step.DeadlineAt > now)
                {
                    continue;
                }

                await EscalateOverdueStepAsync(job, step, now, cancellationToken);
                handled++;
            }

            await SaveAndPublishAsync(cancellationToken);
            }
            catch (Exception ex) when (ex is not OperationCanceledException)
            {
                // One Job must not hold up the others; the next scan tries it again.
                logger.LogWarning(ex, "Human step scan failed for Job {JobNo}", job.JobNo);
                _pendingEvents.Clear();
                db.ChangeTracker.Clear();
            }
        }

        return handled;
    }

    /// <summary>
    /// SY-02: overdue never confirms anything and never releases the robot or its reservations: an owner is told, once.
    /// The issue is opened first, so if that fails the step is not marked and the next scan tries again (same source key).
    /// </summary>
    private async Task EscalateOverdueStepAsync(Job job, JobStep step, DateTimeOffset now, CancellationToken cancellationToken)
    {
        var name = await db.WorkflowSteps.AsNoTracking()
            .Where(s => s.Id == step.WorkflowStepId)
            .Select(s => s.Name)
            .FirstAsync(cancellationToken);
        Guid? containerId = step.ResolvedInputs.TryGetValue("containerId", out var c) && c.ValueKind == JsonValueKind.String ? c.GetGuid() : null;
        if (issueReporter is not null)
        {
            await issueReporter.ReportAsync(
                new SystemIssueDraft(
                    $"human-step-overdue:{step.Id}",
                    job.Id,
                    job.JobNo,
                    null,
                    AssignedRobot(job),
                    containerId,
                    $"Nobody finished \"{name}\" of job {job.JobNo} in time. The robot is still waiting there."),
                cancellationToken);
        }

        step.EscalatedAt = now;
        _pendingEvents.Add(new HumanStepOverdue(job.Id, job.JobNo, step.Id, name, step.ClaimedBy, step.DeadlineAt ?? now));
        trafficOpsLog?.Write(new TrafficOpsEvent(
            Guid.NewGuid(), TrafficOpsEventType.Timeout, now,
            AssignedRobot(job), job.Id, step.Id, job.MapVersionId, null, null, null, null,
            segmentedTraffic?.Epoch ?? 0, null, "HUMAN_CONFIRM_TIMEOUT"));
        logger.LogWarning("Job {JobNo}: human step {StepId} is overdue", job.JobNo, step.Id);
    }

    private async Task HoldStationForHumanAsync(
        Job job,
        JobTask task,
        JobStep step,
        WorkflowStep workflowStep,
        DateTimeOffset now,
        CancellationToken cancellationToken)
    {
        _ = task;
        if ((trafficOptions?.Value.Mode ?? TrafficCoordinatorMode.Shadow) != TrafficCoordinatorMode.Active
            || segmentedTraffic is null
            || !step.ResolvedInputs.TryGetValue("robotId", out var humanRobotEl))
        {
            return;
        }

        var humanRobotId = humanRobotEl.GetGuid();
        var graph = await TryResolveTrafficGraphAsync(job.MapVersionId, cancellationToken);
        string? endpointCode = null;
        if (step.TargetEndpointId is Guid epId)
        {
            var pose = await navigation.GetEndpointPoseAsync(epId, cancellationToken);
            endpointCode = pose?.Code;
        }

        endpointCode ??= step.ResolvedInputs.TryGetValue("endpointCode", out var codeEl)
            ? codeEl.GetString()
            : null;

        // Infer purpose from prior MOVE or action code.
        var purpose = "PICKUP";
        if (step.ResolvedInputs.TryGetValue("actionCode", out var actionEl))
        {
            var action = actionEl.GetString() ?? "";
            if (action.Contains("DROPOFF", StringComparison.OrdinalIgnoreCase))
            {
                purpose = "DROPOFF";
            }
            else if (action.Contains("INSPECTION", StringComparison.OrdinalIgnoreCase))
            {
                purpose = "TRANSIT";
            }
            else if (action.Contains("CHARGE", StringComparison.OrdinalIgnoreCase))
            {
                purpose = "CHARGE";
            }
        }

        if (graph is not null && !string.IsNullOrWhiteSpace(endpointCode))
        {
            var policy = StationPolicyResolver.Resolve(graph, endpointCode, purpose);
            if (policy.Intent is { HoldResourceIds.Length: > 0 } intent)
            {
                foreach (var rid in intent.HoldResourceIds)
                {
                    await segmentedTraffic.HoldServiceResourceAsync(humanRobotId, rid, cancellationToken);
                    trafficOpsLog?.Write(new TrafficOpsEvent(
                        Guid.NewGuid(), TrafficOpsEventType.Service, now,
                        humanRobotId, job.Id, step.Id, job.MapVersionId, null, rid, null, null,
                        segmentedTraffic.Epoch, null, $"HUMAN:{intent.PolicyKind}"));
                }

                var outs = new Dictionary<string, JsonElement>(step.OutputValues)
                {
                    ["stationPolicy"] = JsonSerializer.SerializeToElement(intent.PolicyKind.ToString()),
                    ["stationResourceIds"] = JsonSerializer.SerializeToElement(intent.HoldResourceIds.ToArray()),
                    ["stationResourceId"] = JsonSerializer.SerializeToElement(intent.BayResourceId ?? intent.HoldResourceIds[0])
                };
                step.OutputValues = outs;
                return;
            }
        }

        // Fallback: keep synthetic hold only when no compiled bay (legacy Active path).
        var fallback = $"service:{job.MapVersionId}:{workflowStep.StepKey}";
        await segmentedTraffic.HoldServiceResourceAsync(humanRobotId, fallback, cancellationToken);
        trafficOpsLog?.Write(new TrafficOpsEvent(
            Guid.NewGuid(), TrafficOpsEventType.Service, now,
            humanRobotId, job.Id, step.Id, job.MapVersionId, null, fallback, null, null,
            segmentedTraffic.Epoch, null, "HUMAN:FALLBACK"));
    }
}
