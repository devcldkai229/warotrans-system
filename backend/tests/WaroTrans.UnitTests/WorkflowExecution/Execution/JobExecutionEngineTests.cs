using System.Text.Json;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.Logging.Abstractions;
using Microsoft.Extensions.Options;
using WaroTrans.BuildingBlocks.Abstractions;
using WaroTrans.BuildingBlocks.Exceptions;
using WaroTrans.BuildingBlocks.IntegrationEvents;
using WaroTrans.BuildingBlocks.Mqtt.Messages;
using WaroTrans.Fleet.Contracts;
using WaroTrans.Fleet.Enums;
using WaroTrans.Fleet.IntegrationEvents;
using WaroTrans.Navigation.Contracts;
using WaroTrans.Warehouse.Contracts;
using WaroTrans.Warehouse.Enums;
using WaroTrans.WorkflowExecution.Contracts;
using WaroTrans.WorkflowExecution.Entities;
using WaroTrans.WorkflowExecution.Enums;
using WaroTrans.WorkflowExecution.Execution;
using WaroTrans.WorkflowExecution.Features.Shared;
using WaroTrans.WorkflowExecution.Seeding;
using WaroTrans.WorkflowExecution.Features.RobotCare;
using WaroTrans.WorkflowExecution.IntegrationEventHandlers;
using WaroTrans.WorkflowExecution.Persistence;
using WaroTrans.WorkflowExecution.Planning;
using WaroTrans.WorkflowExecution.Runtime;
using WaroTrans.WorkflowExecution.Services;
using WaroTrans.UnitTests.WorkflowExecution.Fixtures;
using static WaroTrans.UnitTests.WorkflowExecution.Fixtures.JobRuntimeTestDb;

namespace WaroTrans.UnitTests.WorkflowExecution.Execution;

/// <summary>
/// Job engine end-to-end on InMemory DB with fake Fleet / Navigation / Transportation:
/// C1 Aâ†’D, C2 Aâ†’E (shared pickup A) using the INTERNAL_RELOCATION template.
/// </summary>
public sealed partial class JobExecutionEngineTests
{
    private static readonly Guid A = Guid.NewGuid(), D = Guid.NewGuid(), E = Guid.NewGuid();
    private static readonly Guid C1 = Guid.NewGuid(), C2 = Guid.NewGuid();

    private readonly FakeFleet _fleet = new();
    private readonly FakeNavigation _navigation = new();
    private readonly FakeRequestActivity _requests = new();
    private readonly RecordingEvents _events = new();
    private readonly Guid _staff = Guid.NewGuid();
    private readonly FakeWarehouse _warehouse = new();
    private WorkflowExecutionDbContext _db = null!;
    private Guid _mapVersionId;
    /// <summary>N7 tests: C1 goes to this shelf and level at D (null: D is no shelf).</summary>
    private (Guid Shelf, short Level)? _c1Shelf;

    /// <summary>
    /// Without options the earlier recovery flow (a second robot may be sent before any technician step): the tests of
    /// that flow keep testing it. The payload recovery tests pass RequireSourceSecured = true.
    /// </summary>
    private JobExecutionEngine Engine(RecoveryOptions? configuration = null) =>
        new(_db, _fleet, _navigation, _requests, new StepInputResolver(), _events, NullLogger<JobExecutionEngine>.Instance,
            warehouse: _warehouse, recoveryOptions: Options.Create(configuration ?? new RecoveryOptions { RequireSourceSecured = false }),
            accounts: _accounts);

    private RobotCommandLifecycleJobStepHandler ResultHandler() =>
        new(_db, Engine(), _events, NullLogger<RobotCommandLifecycleJobStepHandler>.Instance);

    private async Task<Guid> ProvisionAsync()
    {
        _db = CreateDb();
        var workflow = await SeedPublishedInternalRelocationAsync(_db);
        _mapVersionId = Guid.NewGuid();
        foreach (var (id, x) in new[] { (A, 1.0), (D, 9.0), (E, 9.5) })
        {
            _navigation.Poses[id] = new EndpointPoseSnapshot(id, _mapVersionId, $"EP-{x}", x, 2.0, 0.0, true);
        }

        var requestId = Guid.NewGuid();
        _requests.Status = "QUEUED";
        var snapshot = new TransportRequestExecutionSnapshot(
            requestId, Guid.NewGuid(), _mapVersionId, workflow.Id, 1, new Dictionary<string, JsonElement>(),
            [
                new TransportRequestDetailSnapshot(Guid.NewGuid(), 1, C1, null, A, null, _c1Shelf?.Shelf, D, _c1Shelf?.Level),
                new TransportRequestDetailSnapshot(Guid.NewGuid(), 2, C2, null, A, null, null, E, null)
            ]);
        var result = await new JobRuntimeProvisioner(_db, new FakeJobCodeGenerator())
            .ProvisionAsync(snapshot, new CollectThenDeliverJobBatchPlanner().Plan(snapshot));
        _fleet.AddRobot(_mapVersionId);
        return result.Jobs.Single().JobId;
    }

    private async Task<List<(string Key, JobStepStatus Status)>> StepsAsync(Guid jobId)
    {
        var keys = await _db.WorkflowSteps.ToDictionaryAsync(s => s.Id, s => s.StepKey);
        var job = await _db.Jobs.Include(j => j.JobTasks).ThenInclude(t => t.JobSteps).SingleAsync(j => j.Id == jobId);
        return job.JobTasks.OrderBy(t => t.SequenceNo)
            .SelectMany(t => t.JobSteps.OrderBy(s => s.SequenceNo))
            .Select(s => (keys[s.WorkflowStepId], s.Status))
            .ToList();
    }

    private async Task<Guid> CurrentStepIdAsync(Guid jobId)
    {
        var job = await _db.Jobs.Include(j => j.JobTasks).ThenInclude(t => t.JobSteps).SingleAsync(j => j.Id == jobId);
        return job.JobTasks.OrderBy(t => t.SequenceNo)
            .SelectMany(t => t.JobSteps.OrderBy(s => s.SequenceNo))
            .First(s => s.Status is not (JobStepStatus.COMPLETED or JobStepStatus.SKIPPED)).Id;
    }

    /// <summary>RESULT of a MOVE step's robot command (default: the latest command issued for that step).</summary>
    private Task RobotResultAsync(Guid stepId, string outcome = "SUCCEEDED", Guid? commandId = null) =>
        ResultHandler().HandleAsync(new RobotCommandLifecycleChanged(
            commandId ?? _fleet.Commands.Last(c => c.JobStepId == stepId).CommandId, _fleet.RobotId, "RBT-SIM-01",
            "NAVIGATE_TO_POSE", "COMPLETED", null, stepId, outcome, outcome == "SUCCEEDED" ? null : "NAV_FAILED",
            RobotCommandLifecycleChanged.Phases.Result));

    /// <summary>The robot drops offline during the latest MOVE (Fleet aborts the command).</summary>
    private Task RobotLostAsync() =>
        ResultHandler().HandleAsync(new RobotCommandLifecycleChanged(
            _fleet.Commands[^1].CommandId, _fleet.RobotId, "RBT-SIM-01", "NAVIGATE_TO_POSE", "FAILED",
            null, _fleet.Commands[^1].JobStepId, null, "robot_offline", RobotCommandLifecycleChanged.Phases.OfflineAbort));

    /// <summary>
    /// The robot drops offline during the latest MOVE and does not come back: a Job with cargo, PAUSED by the lost command,
    /// gets its payload recovery (here asked for by staff, as after the grace period).
    /// </summary>
    private async Task RobotOfflineAsync()
    {
        await RobotLostAsync();
        foreach (var paused in await _db.Jobs.AsNoTracking()
                     .Where(j => j.Status == JobStatus.PAUSED && j.FailureCode == "robot_offline"
                                 && j.JobContainers.Any(c => c.Status == JobContainerStatus.ONBOARD))
                     .Select(j => j.Id).ToListAsync())
        {
            await Engine().RequestRecoveryAsync(paused, "robot failed");
        }
    }

    /// <summary>The demo workflows use REQUEST_REASSIGN on MOVE: a lost robot leaves the Job REASSIGNING.</summary>
    private async Task MovesRequestReassignAsync()
    {
        foreach (var step in await _db.WorkflowSteps.Where(s => s.StepType == StepType.MOVE).ToListAsync())
        {
            step.OnFailure = StepFailurePolicy.REQUEST_REASSIGN;
        }

        await _db.SaveChangesAsync();
    }

    private void SetRobot(Func<RobotSnapshot, RobotSnapshot> change) =>
        _fleet.Robots[_fleet.RobotId] = change(_fleet.Robots[_fleet.RobotId]);

    [Fact]
    public async Task Start_runs_checks_and_sends_robot_to_the_pickup_stop()
    {
        var jobId = await ProvisionAsync();

        await Engine().StartAsync(jobId, null);

        var steps = await StepsAsync(jobId);
        Assert.Equal(JobStepStatus.COMPLETED, steps.Single(s => s.Key == "CHECK_READY").Status);
        Assert.Equal(JobStepStatus.COMPLETED, steps.Single(s => s.Key == "CHECK_BATTERY").Status);
        Assert.Equal(JobStepStatus.COMPLETED, steps.Single(s => s.Key == "CHECK_REQUEST").Status);
        Assert.Equal(JobStepStatus.COMPLETED, steps.First(s => s.Key == "CHECK_SOURCE_ENDPOINT").Status);
        Assert.Equal(JobStepStatus.EXECUTING, steps.First(s => s.Key == "MOVE_PICKUP").Status);

        var command = Assert.Single(_fleet.Commands);
        Assert.Equal((1.0, 2.0), (command.X, command.Y));      // endpoint A pose
        var job = await _db.Jobs.Include(j => j.JobContainers).SingleAsync(j => j.Id == jobId);
        Assert.Equal(JobStatus.RUNNING, job.Status);
        Assert.Equal(_fleet.RobotId, job.ContextValues[JobExecutionEngine.AssignedRobotKey].GetGuid());
        Assert.All(job.JobContainers, c => Assert.Equal(JobContainerStatus.ASSIGNED, c.Status));
    }

    [Fact]
    public async Task Navigate_carries_the_target_endpoints_position_tolerance()
    {
        var jobId = await ProvisionAsync();
        var pickup = _navigation.Poses.Values.Single(p => p.X == 1.0);
        _navigation.Poses[pickup.Id] = pickup with { PositionTolerance = 0.12 };

        await Engine().StartAsync(jobId, null);

        Assert.Equal(0.12, Assert.Single(_fleet.PositionTolerances));
    }

    [Fact]
    public async Task A_pickup_beyond_what_the_robot_carries_is_refused_and_the_step_keeps_waiting()
    {
        var jobId = await ProvisionAsync();
        await Engine().StartAsync(jobId, null);
        // The robot's capacity was lowered after dispatch: it may carry one Container only.
        _fleet.Robots[_fleet.RobotId] = _fleet.Robots[_fleet.RobotId] with { MaxContainers = 1 };

        await RobotResultAsync(_fleet.Commands[^1].JobStepId);
        await Engine().ConfirmHumanStepAsync(await CurrentStepIdAsync(jobId), C1, HumanConfirmationSource.StaffApp(_staff));
        var waiting = await CurrentStepIdAsync(jobId);

        var refused = await Assert.ThrowsAsync<ConflictException>(() =>
            Engine().ConfirmHumanStepAsync(waiting, C2, HumanConfirmationSource.StaffApp(_staff)));

        Assert.Equal("robot_capacity_full", refused.Code);
        _db.ChangeTracker.Clear();
        Assert.Equal(JobStepStatus.WAITING, (await _db.JobSteps.SingleAsync(s => s.Id == waiting)).Status);
        var job = await _db.Jobs.Include(j => j.JobContainers).SingleAsync(j => j.Id == jobId);
        Assert.Equal(JobContainerStatus.ASSIGNED, job.JobContainers.Single(c => c.ContainerId == C2).Status);
    }

    // ------------------------------------------------------------------ quality inspection, one container at a time

    private static readonly Guid I = Guid.NewGuid();

    /// <summary>The shipped INBOUND workflow with checkQuality: C1 and C2 from A, inspected at I, to D and E.</summary>
    private async Task<Guid> ProvisionInboundWithInspectionAsync()
    {
        _db = CreateDb();
        string? dir = null;
        for (var d = new DirectoryInfo(AppContext.BaseDirectory); d is not null && dir is null; d = d.Parent)
        {
            var candidate = Path.Combine(d.FullName, "seed", "workflows");
            if (Directory.Exists(candidate)) dir = candidate;
        }

        var file = Path.Combine(dir ?? throw new DirectoryNotFoundException("backend/seed/workflows"), "INBOUND.json");
        var model = WorkflowMapping.ToDefinitionModel(WorkflowSeedJson.Read(file, await File.ReadAllTextAsync(file)));
        model.Variables.Single(v => v.Key == "inboundEndpointId").ConfiguredValue = JsonSerializer.SerializeToElement(A);
        model.Variables.Single(v => v.Key == "inspectionEndpointId").ConfiguredValue = JsonSerializer.SerializeToElement(I);
        var workflow = await SeedPublishedAsync(_db, model);
        _mapVersionId = Guid.NewGuid();
        foreach (var (id, x) in new[] { (A, 1.0), (I, 5.0), (D, 9.0), (E, 9.5) })
        {
            _navigation.Poses[id] = new EndpointPoseSnapshot(id, _mapVersionId, $"EP-{x}", x, 2.0, 0.0, true);
        }

        _requests.Status = "QUEUED";
        var snapshot = new TransportRequestExecutionSnapshot(
            Guid.NewGuid(), Guid.NewGuid(), _mapVersionId, workflow.Id, 1,
            new Dictionary<string, JsonElement> { ["checkQuality"] = JsonSerializer.SerializeToElement(true) },
            [
                new TransportRequestDetailSnapshot(Guid.NewGuid(), 1, C1, null, A, null, null, D, null),
                new TransportRequestDetailSnapshot(Guid.NewGuid(), 2, C2, null, A, null, null, E, null)
            ]);
        var result = await new JobRuntimeProvisioner(_db, new FakeJobCodeGenerator())
            .ProvisionAsync(snapshot, new CollectThenDeliverJobBatchPlanner().Plan(snapshot));
        _fleet.AddRobot(_mapVersionId);
        return result.Jobs.Single().JobId;
    }

    /// <summary>Runs the Job up to the waiting inspection (robot at A, both picked up, robot at the inspection point).</summary>
    private async Task<Guid> AtInspectionAsync(Guid jobId)
    {
        await Engine().StartAsync(jobId, null);
        await RobotResultAsync(_fleet.Commands[^1].JobStepId);
        await Engine().ConfirmHumanStepAsync(await CurrentStepIdAsync(jobId), C1, HumanConfirmationSource.StaffApp(_staff));
        await Engine().ConfirmHumanStepAsync(await CurrentStepIdAsync(jobId), C2, HumanConfirmationSource.StaffApp(_staff));
        await RobotResultAsync(_fleet.Commands[^1].JobStepId);
        var stepId = await CurrentStepIdAsync(jobId);
        Assert.Equal("CONFIRM_QUALITY_INSPECTION", (await StepsAsync(jobId)).First(s => s.Status == JobStepStatus.WAITING).Key);
        return stepId;
    }

    private async Task<JobStep> StepAsync(Guid stepId)
    {
        _db.ChangeTracker.Clear();
        return await _db.JobSteps.SingleAsync(s => s.Id == stepId);
    }

    [Fact]
    public async Task Passing_one_container_keeps_the_inspection_waiting_for_the_other()
    {
        var jobId = await ProvisionInboundWithInspectionAsync();
        var inspection = await AtInspectionAsync(jobId);

        await Engine().ConfirmHumanStepAsync(inspection, C1, HumanConfirmationSource.StaffApp(_staff, "ok", inspectionResult: "PASSED"));

        Assert.Equal(JobStepStatus.WAITING, (await StepAsync(inspection)).Status);

        await Engine().ConfirmHumanStepAsync(inspection, C2, HumanConfirmationSource.StaffApp(_staff, "ok", inspectionResult: "PASSED"));

        var done = await StepAsync(inspection);
        Assert.Equal(JobStepStatus.COMPLETED, done.Status);
        Assert.Equal("PASSED", done.OutputValues["inspectionResult"].GetString());
        Assert.Equal(2, done.OutputValues["inspectionPassed"].GetArrayLength());
    }

    [Fact]
    public async Task A_failed_and_a_passed_container_close_the_inspection_and_only_the_failed_one_leaves()
    {
        var jobId = await ProvisionInboundWithInspectionAsync();
        var inspection = await AtInspectionAsync(jobId);

        await Engine().ConfirmHumanStepAsync(inspection, C1, HumanConfirmationSource.StaffApp(_staff, "ok", inspectionResult: "PASSED"));
        // QI-9: a failed container must be off the robot before it is held at the inspection.
        var stillOn = await Assert.ThrowsAsync<DomainValidationException>(() => Engine().ConfirmHumanStepAsync(inspection, C2,
            HumanConfirmationSource.StaffApp(_staff, "wet", inspectionResult: "FAILED", defects: [ContainerProblemCodes.ContentsDamaged])));
        Assert.Equal("inspection_removal_required", stillOn.Code);
        Assert.Equal(JobStepStatus.WAITING, (await StepAsync(inspection)).Status);
        await Engine().ConfirmHumanStepAsync(inspection, C2,
            HumanConfirmationSource.StaffApp(_staff, "wet", inspectionResult: "FAILED", defects: [ContainerProblemCodes.ContentsDamaged],
                removedFromRobot: true));

        var done = await StepAsync(inspection);
        Assert.Equal(JobStepStatus.COMPLETED, done.Status);
        Assert.Equal("PASSED", done.OutputValues["inspectionResult"].GetString());
        Assert.Equal(1, done.OutputValues["inspectionFailures"].GetArrayLength());
        Assert.Equal(1, done.OutputValues["inspectionPassed"].GetArrayLength());
        var job = await _db.Jobs.Include(j => j.JobContainers).SingleAsync(j => j.Id == jobId);
        Assert.Equal(JobContainerStatus.ONBOARD, job.JobContainers.Single(c => c.ContainerId == C1).Status);
        Assert.Equal(JobContainerStatus.FAILED, job.JobContainers.Single(c => c.ContainerId == C2).Status);
    }

    [Fact]
    public async Task A_container_failed_at_the_inspection_tells_its_request_where_and_why_then_which_issue_it_has()
    {
        var jobId = await ProvisionInboundWithInspectionAsync();
        var inspection = await AtInspectionAsync(jobId);
        var reporter = new RecordingIssueReporter();

        await EngineWith(reporter, new RecordingHolds()).ConfirmHumanStepAsync(inspection, C2,
            HumanConfirmationSource.StaffApp(_staff, "wet", inspectionResult: "FAILED", defects: [ContainerProblemCodes.ContentsDamaged],
                removedFromRobot: true));

        var failed = Assert.Single(_events.Of<JobContainerStatusChanged>(), e => e.Status == "FAILED");
        Assert.NotNull(failed.Inspection);
        Assert.True(failed.Loaded);
        Assert.Equal([ContainerProblemCodes.ContentsDamaged], failed.Inspection.Defects);
        Assert.Equal(_staff, failed.Inspection.ActorId);
        Assert.NotNull(failed.Inspection.EndpointId);
        var filed = Assert.Single(_events.Of<InspectionIssueFiled>());
        Assert.Equal((jobId, C2, reporter.IssueId), (filed.JobId, filed.ContainerId, filed.IssueId));
    }

    [Fact]
    public async Task Passed_without_a_container_still_passes_every_container_as_older_clients_send_it()
    {
        var jobId = await ProvisionInboundWithInspectionAsync();
        var inspection = await AtInspectionAsync(jobId);

        await Engine().ConfirmHumanStepAsync(inspection, null, HumanConfirmationSource.StaffApp(_staff, "all fine", inspectionResult: "PASSED"));

        Assert.Equal(JobStepStatus.COMPLETED, (await StepAsync(inspection)).Status);
    }

    [Fact]
    public async Task Full_job_runs_moves_and_staff_confirmations_to_completion()
    {
        var jobId = await ProvisionAsync();
        var engine = Engine();
        await engine.StartAsync(jobId, null);

        // Robot arrives at A â†’ two PICKUP_CONFIRM (C1, C2) wait for Staff.
        await RobotResultAsync(_fleet.Commands[^1].JobStepId);
        await Engine().ConfirmHumanStepAsync(await CurrentStepIdAsync(jobId), C1, HumanConfirmationSource.StaffApp(_staff, "scan C1"));
        await Engine().ConfirmHumanStepAsync(await CurrentStepIdAsync(jobId), C2, HumanConfirmationSource.StaffApp(_staff));

        // Both on board â†’ robot sent to D.
        Assert.Equal(2, _fleet.Commands.Count);
        Assert.Equal(9.0, _fleet.Commands[^1].X);
        await RobotResultAsync(_fleet.Commands[^1].JobStepId);
        await Engine().ConfirmHumanStepAsync(await CurrentStepIdAsync(jobId), C1, HumanConfirmationSource.StaffApp(_staff));

        // â†’ E
        Assert.Equal(3, _fleet.Commands.Count);
        Assert.Equal(9.5, _fleet.Commands[^1].X);
        await RobotResultAsync(_fleet.Commands[^1].JobStepId);
        await Engine().ConfirmHumanStepAsync(await CurrentStepIdAsync(jobId), C2, HumanConfirmationSource.StaffApp(_staff));

        var job = await _db.Jobs.Include(j => j.JobContainers).SingleAsync(j => j.Id == jobId);
        Assert.Equal(JobStatus.COMPLETED, job.Status);
        Assert.NotNull(job.CompletedAt);
        Assert.All(await StepsAsync(jobId), s => Assert.Equal(JobStepStatus.COMPLETED, s.Status));
        Assert.All(job.JobContainers, c => Assert.Equal(JobContainerStatus.DELIVERED, c.Status));
        Assert.All(await _db.JobTasks.Where(t => t.JobId == jobId).ToListAsync(),
            t => Assert.Equal(JobTaskStatus.COMPLETED, t.Status));
        Assert.Equal(4, await _db.HandoverConfirmations.CountAsync());

        // Transportation receives every container transition.
        var c1Events = _events.Of<JobContainerStatusChanged>().Where(e => e.ContainerId == C1).Select(e => e.Status);
        Assert.Equal(["ASSIGNED", "ONBOARD", "DELIVERED"], c1Events);
        Assert.Contains(_events.Of<JobStatusChanged>(), e => e.Status == "COMPLETED");

        // MOVE outputs filled from the robot result.
        var move = await _db.JobSteps.FirstAsync(s => s.Id == _fleet.Commands[0].JobStepId);
        Assert.Equal("SUCCEEDED", move.OutputValues["navigationResult"].GetString());
        Assert.Equal(A, move.OutputValues["arrivedEndpointId"].GetGuid());
    }

    [Fact]
    public async Task A_container_failing_before_pickup_leaves_the_other_to_finish_and_its_stop_is_skipped()
    {
        var jobId = await ProvisionAsync();
        await Engine().StartAsync(jobId, null);
        await RobotResultAsync(_fleet.Commands[^1].JobStepId);

        await Engine().ConfirmHumanStepAsync(await CurrentStepIdAsync(jobId), C1, HumanConfirmationSource.StaffApp(_staff));
        await Engine().FailContainerAtStepAsync(await CurrentStepIdAsync(jobId), C2, "damaged");

        // Only D is left: the robot never drives to E, which only served C2.
        Assert.Equal(9.0, _fleet.Commands[^1].X);
        await RobotResultAsync(_fleet.Commands[^1].JobStepId);
        await Engine().ConfirmHumanStepAsync(await CurrentStepIdAsync(jobId), C1, HumanConfirmationSource.StaffApp(_staff));

        var job = await _db.Jobs.Include(j => j.JobContainers).SingleAsync(j => j.Id == jobId);
        Assert.Equal(JobStatus.COMPLETED, job.Status);
        Assert.Equal(2, _fleet.Commands.Count);
        Assert.Equal(JobContainerStatus.DELIVERED, job.JobContainers.Single(c => c.ContainerId == C1).Status);
        var failed = job.JobContainers.Single(c => c.ContainerId == C2);
        Assert.Equal(JobContainerStatus.FAILED, failed.Status);
        Assert.Equal("damaged", failed.FailureMessage);
        Assert.NotNull(failed.FailedAt);
        Assert.Contains(_events.Of<JobContainerStatusChanged>(), e => e.ContainerId == C2 && e.Status == "FAILED");
        Assert.DoesNotContain(_events.Of<JobContainerStatusChanged>(), e => e.ContainerId == C1 && e.Status == "FAILED");
        Assert.Contains(await StepsAsync(jobId), s => s.Status == JobStepStatus.SKIPPED);
    }

    [Fact]
    public async Task A_container_failing_on_the_robot_keeps_what_was_delivered_and_raises_an_issue()
    {
        var jobId = await ProvisionAsync();
        var reporter = new RecordingIssueReporter();
        await Engine().StartAsync(jobId, null);
        await RobotResultAsync(_fleet.Commands[^1].JobStepId);
        await Engine().ConfirmHumanStepAsync(await CurrentStepIdAsync(jobId), C1, HumanConfirmationSource.StaffApp(_staff));
        await Engine().ConfirmHumanStepAsync(await CurrentStepIdAsync(jobId), C2, HumanConfirmationSource.StaffApp(_staff));
        await RobotResultAsync(_fleet.Commands[^1].JobStepId);
        await Engine().ConfirmHumanStepAsync(await CurrentStepIdAsync(jobId), C1, HumanConfirmationSource.StaffApp(_staff));
        await RobotResultAsync(_fleet.Commands[^1].JobStepId);

        var holds = new RecordingHolds();
        await EngineWith(reporter, holds).FailContainerAtStepAsync(await CurrentStepIdAsync(jobId), C2, "label torn", default, _staff,
            ContainerProblemCodes.BarcodeUnreadable);

        var job = await _db.Jobs.Include(j => j.JobContainers).SingleAsync(j => j.Id == jobId);
        Assert.Equal(JobStatus.COMPLETED, job.Status);
        Assert.Equal(JobContainerStatus.DELIVERED, job.JobContainers.Single(c => c.ContainerId == C1).Status);
        var failed = job.JobContainers.Single(c => c.ContainerId == C2);
        Assert.Equal(JobContainerStatus.FAILED, failed.Status);
        Assert.Equal(ContainerProblemCodes.BarcodeUnreadable, failed.FailureCode);

        // A CONTAINER issue with its code and reporter; it was on the robot, so it is set down at E and held there.
        var draft = Assert.Single(reporter.ContainerDrafts);
        Assert.Equal(C2, draft.ContainerId);
        Assert.Equal(_staff, draft.ReportedBy);
        Assert.Equal(ContainerProblemCodes.BarcodeUnreadable, draft.ProblemCode);
        Assert.True(draft.RemovedFromJob);
        Assert.Contains("set down at this stop", draft.Description);
        Assert.Empty(reporter.SystemDrafts);
        var hold = Assert.Single(holds.Holds);
        Assert.Equal((C2, ContainerHoldMode.NOW, reporter.IssueId, (Guid?)E), (hold.ContainerId, hold.Mode, hold.IssueId, hold.AtEndpointId));
    }

    [Fact]
    public async Task A_container_failing_before_pickup_is_held_where_it_is_under_a_container_issue()
    {
        var jobId = await ProvisionAsync();
        var reporter = new RecordingIssueReporter();
        var holds = new RecordingHolds();
        await Engine().StartAsync(jobId, null);
        await RobotResultAsync(_fleet.Commands[^1].JobStepId);

        await EngineWith(reporter, holds).FailContainerAtStepAsync(await CurrentStepIdAsync(jobId), C1, "cracked", default, _staff,
            ContainerProblemCodes.ContainerDamaged);

        var draft = Assert.Single(reporter.ContainerDrafts);
        Assert.Equal((C1, ContainerProblemCodes.ContainerDamaged), (draft.ContainerId, draft.ProblemCode));
        Assert.Contains("not picked up", draft.Description);
        var hold = Assert.Single(holds.Holds);
        Assert.Equal((C1, ContainerProblemCodes.ContainerDamaged, (Guid?)A), (hold.ContainerId, hold.ReasonCode, hold.AtEndpointId));
        var job = await _db.Jobs.Include(j => j.JobContainers).SingleAsync(j => j.Id == jobId);
        Assert.Equal(ContainerProblemCodes.ContainerDamaged, job.JobContainers.Single(c => c.ContainerId == C1).FailureCode);
    }

    [Fact]
    public async Task A_failure_without_a_code_is_other_as_older_clients_send_a_reason_only()
    {
        var jobId = await ProvisionAsync();
        await Engine().StartAsync(jobId, null);
        await RobotResultAsync(_fleet.Commands[^1].JobStepId);

        await Engine().FailContainerAtStepAsync(await CurrentStepIdAsync(jobId), C1, "something");

        var job = await _db.Jobs.Include(j => j.JobContainers).SingleAsync(j => j.Id == jobId);
        Assert.Equal(ContainerProblemCodes.Other, job.JobContainers.Single(c => c.ContainerId == C1).FailureCode);
    }

    [Theory]
    [InlineData("QUANTITY_MISMATCH", "container_problem_inspection_only")]
    [InlineData("PRODUCT_MISMATCH", "container_problem_inspection_only")]
    [InlineData("BROKEN", "container_problem_code_invalid")]
    public async Task What_is_inside_is_only_reported_at_the_inspection_and_unknown_codes_are_refused(string code, string error)
    {
        var jobId = await ProvisionAsync();
        await Engine().StartAsync(jobId, null);
        await RobotResultAsync(_fleet.Commands[^1].JobStepId);
        var stepId = await CurrentStepIdAsync(jobId);

        var refused = await Assert.ThrowsAsync<DomainValidationException>(
            () => Engine().FailContainerAtStepAsync(stepId, C1, "seen", default, _staff, code));

        Assert.Equal(error, refused.Code);
        _db.ChangeTracker.Clear();
        var job = await _db.Jobs.Include(j => j.JobContainers).SingleAsync(j => j.Id == jobId);
        Assert.Equal(JobContainerStatus.ASSIGNED, job.JobContainers.Single(c => c.ContainerId == C1).Status);
    }

    [Fact]
    public void An_inspection_lists_every_problem_found_and_none_is_other()
    {
        Assert.Equal([ContainerProblemCodes.Other], JobExecutionEngine.InspectionDefectsFor(null));
        Assert.Equal(
            [ContainerProblemCodes.QuantityMismatch, ContainerProblemCodes.PackagingDefect],
            JobExecutionEngine.InspectionDefectsFor(["quantity_mismatch", "PACKAGING_DEFECT", "QUANTITY_MISMATCH"]));
        Assert.Equal("container_problem_code_invalid",
            Assert.Throws<DomainValidationException>(() => JobExecutionEngine.InspectionDefectsFor(["NOPE"])).Code);
    }

    [Fact]
    public async Task With_every_container_failed_and_none_delivered_the_job_has_failed()
    {
        var jobId = await ProvisionAsync();
        await Engine().StartAsync(jobId, null);
        await RobotResultAsync(_fleet.Commands[^1].JobStepId);

        await Engine().FailContainerAtStepAsync(await CurrentStepIdAsync(jobId), C1, "missing");
        await Engine().FailContainerAtStepAsync(await CurrentStepIdAsync(jobId), C2, "missing");

        var job = await _db.Jobs.SingleAsync(j => j.Id == jobId);
        Assert.Equal(JobStatus.FAILED, job.Status);
        Assert.Equal(JobExecutionEngine.ContainerReportedFailedCode, job.FailureCode);
        Assert.Single(_fleet.Commands);
    }

    [Fact]
    public async Task Only_the_container_of_the_waiting_step_can_be_reported()
    {
        var jobId = await ProvisionAsync();
        await Engine().StartAsync(jobId, null);
        await RobotResultAsync(_fleet.Commands[^1].JobStepId);

        var stepId = await CurrentStepIdAsync(jobId);
        var error = await Assert.ThrowsAsync<DomainValidationException>(
            () => Engine().FailContainerAtStepAsync(stepId, Guid.NewGuid(), "nope"));
        Assert.Equal("handover_container_mismatch", error.Code);
    }

    [Fact]
    public async Task Cancelling_the_request_before_pickup_cancels_the_job_and_its_containers()
    {
        var jobId = await ProvisionAsync();
        var requestId = (await _db.JobContainers.FirstAsync(c => c.JobId == jobId)).TransportRequestId;

        var outcomes = await Engine().CancelForTransportRequestAsync(jobId, requestId, "wrong pallets");

        Assert.All(outcomes, o => Assert.Equal(ContainerCancelOutcome.Cancelled, o.Outcome));
        var job = await _db.Jobs.Include(j => j.JobContainers).SingleAsync(j => j.Id == jobId);
        Assert.Equal(JobStatus.CANCELLED, job.Status);
        Assert.All(job.JobContainers, c => Assert.Equal(JobContainerStatus.CANCELLED, c.Status));
        Assert.Empty(_fleet.Stops);
    }

    [Fact]
    public async Task Cancelling_the_request_with_cargo_on_board_holds_the_job_for_recovery()
    {
        var jobId = await ProvisionAsync();
        await Engine().StartAsync(jobId, null);
        await RobotResultAsync(_fleet.Commands[^1].JobStepId);
        await Engine().ConfirmHumanStepAsync(await CurrentStepIdAsync(jobId), C1, HumanConfirmationSource.StaffApp(_staff));
        await Engine().ConfirmHumanStepAsync(await CurrentStepIdAsync(jobId), C2, HumanConfirmationSource.StaffApp(_staff));
        var requestId = (await _db.JobContainers.FirstAsync(c => c.JobId == jobId)).TransportRequestId;
        var reporter = new RecordingIssueReporter();

        var outcomes = await EngineWith(reporter).CancelForTransportRequestAsync(jobId, requestId, "customer cancelled");
        var again = await EngineWith(reporter).CancelForTransportRequestAsync(jobId, requestId, "customer cancelled");

        Assert.All(outcomes.Concat(again), o => Assert.Equal(ContainerCancelOutcome.RecoveryRequired, o.Outcome));
        var job = await _db.Jobs.Include(j => j.JobContainers).SingleAsync(j => j.Id == jobId);
        Assert.Equal(JobStatus.PAUSED, job.Status);
        Assert.Equal(JobExecutionEngine.CargoOnboardCancelCode, job.FailureCode);
        // Nothing is treated as returned: the containers are still on the robot.
        Assert.All(job.JobContainers, c => Assert.Equal(JobContainerStatus.ONBOARD, c.Status));
        Assert.Equal((_fleet.RobotId, "PAUSE"), Assert.Single(_fleet.Stops));
        Assert.All(reporter.SystemDrafts, d => Assert.Equal($"cargo-onboard:{jobId}", d.SourceKey));

        // Closing the Job needs someone to say where the cargo is.
        var refused = await Assert.ThrowsAsync<DomainValidationException>(() => Engine().CancelJobAsync(jobId, null));
        Assert.Equal("cargo_onboard_reason_required", refused.Code);
        await Engine().CancelJobAsync(jobId, "unloaded back at A by hand");
        Assert.Equal(JobStatus.CANCELLED, (await _db.Jobs.SingleAsync(j => j.Id == jobId)).Status);
    }

    [Fact]
    public async Task Cancelling_a_cancelled_job_again_changes_nothing_and_finished_steps_keep_their_result()
    {
        var jobId = await ProvisionAsync();
        await Engine().StartAsync(jobId, null);
        await RobotResultAsync(_fleet.Commands[^1].JobStepId); // MOVE_PICKUP done

        await Engine().CancelJobAsync(jobId, "not needed");
        var again = await Engine().CancelJobAsync(jobId, "not needed");

        Assert.Equal(JobStatus.CANCELLED, again.Status);
        var steps = await StepsAsync(jobId);
        Assert.Equal(JobStepStatus.COMPLETED, steps.First(s => s.Key == "MOVE_PICKUP").Status);
        // Nothing is left half-open (READY / PAUSED included): every step is finished or cancelled.
        Assert.All(steps, s => Assert.Contains(s.Status, new[] { JobStepStatus.COMPLETED, JobStepStatus.CANCELLED, JobStepStatus.SKIPPED }));
    }

    [Fact]
    public async Task Cancelling_the_request_with_one_container_on_board_drops_the_ones_not_picked_up()
    {
        var jobId = await ProvisionAsync();
        await Engine().StartAsync(jobId, null);
        await RobotResultAsync(_fleet.Commands[^1].JobStepId);
        await Engine().ConfirmHumanStepAsync(await CurrentStepIdAsync(jobId), C1, HumanConfirmationSource.StaffApp(_staff));
        var requestId = (await _db.JobContainers.FirstAsync(c => c.JobId == jobId)).TransportRequestId;

        var outcomes = await Engine().CancelForTransportRequestAsync(jobId, requestId, "customer cancelled");

        Assert.Equal(ContainerCancelOutcome.RecoveryRequired, outcomes.Single(o => o.ContainerId == C1).Outcome);
        Assert.Equal(ContainerCancelOutcome.Cancelled, outcomes.Single(o => o.ContainerId == C2).Outcome);
        var job = await _db.Jobs.Include(j => j.JobContainers).Include(j => j.JobTasks).ThenInclude(t => t.JobSteps)
            .SingleAsync(j => j.Id == jobId);
        Assert.Equal(JobStatus.PAUSED, job.Status);
        Assert.Equal(JobContainerStatus.ONBOARD, job.JobContainers.Single(c => c.ContainerId == C1).Status);
        var c2 = job.JobContainers.Single(c => c.ContainerId == C2);
        Assert.Equal(JobContainerStatus.CANCELLED, c2.Status);
        Assert.Equal(JobExecutionEngine.DetailCancelledCode, c2.FailureCode);
        // C2's own handovers will not run when the Job is resumed to deliver C1.
        Assert.All(
            job.JobTasks.Where(t => t.ContextValues.TryGetValue("containerId", out var id) && id.GetGuid() == C2).SelectMany(t => t.JobSteps),
            s => Assert.Equal(JobStepStatus.SKIPPED, s.Status));
    }

    [Fact]
    public async Task Cargo_is_unloaded_by_scan_only_from_a_robot_that_holds_still_and_the_last_one_closes_the_job()
    {
        var jobId = await ProvisionAsync();
        await Engine().StartAsync(jobId, null);
        await RobotResultAsync(_fleet.Commands[^1].JobStepId);
        await Engine().ConfirmHumanStepAsync(await CurrentStepIdAsync(jobId), C1, HumanConfirmationSource.StaffApp(_staff));
        await Engine().ConfirmHumanStepAsync(await CurrentStepIdAsync(jobId), C2, HumanConfirmationSource.StaffApp(_staff));
        var requestId = (await _db.JobContainers.FirstAsync(c => c.JobId == jobId)).TransportRequestId;
        await Engine().CancelForTransportRequestAsync(jobId, requestId, "customer cancelled");
        _warehouse.Set(C1, ContainerStatus.IN_TRANSIT);
        _warehouse.Set(C2, ContainerStatus.IN_TRANSIT);
        var c1Label = _warehouse.Containers[C1].Barcode;
        var c2Label = _warehouse.Containers[C2].Barcode;

        // The STOP was sent but the robot does not report a motion hold yet: nobody unloads it.
        var moving = await Assert.ThrowsAsync<ConflictException>(
            () => Engine().HandOverCancelledCargoAsync(jobId, requestId, C1, c1Label, _staff, null));
        Assert.Equal("robot_not_stopped", moving.Code);

        SetRobot(r => r with { MotionHeld = true });
        var wrong = await Assert.ThrowsAsync<DomainValidationException>(
            () => Engine().HandOverCancelledCargoAsync(jobId, requestId, C1, c2Label, _staff, null));
        Assert.Equal("handover_barcode_mismatch", wrong.Code);
        var noScan = await Assert.ThrowsAsync<DomainValidationException>(
            () => Engine().HandOverCancelledCargoAsync(jobId, requestId, C1, " ", _staff, null));
        Assert.Equal("scan_required", noScan.Code);

        var first = await Engine().HandOverCancelledCargoAsync(jobId, requestId, C1, c1Label, _staff, "on shelf B2");
        Assert.False(first.JobCancelled);
        Assert.Equal(JobStatus.PAUSED, (await _db.Jobs.SingleAsync(j => j.Id == jobId)).Status);
        Assert.True((await Engine().HandOverCancelledCargoAsync(jobId, requestId, C1, c1Label, _staff, null)).AlreadyHandedOver);

        var last = await Engine().HandOverCancelledCargoAsync(jobId, requestId, C2, c2Label, _staff, null);

        Assert.True(last.JobCancelled);
        var job = await _db.Jobs.Include(j => j.JobContainers).SingleAsync(j => j.Id == jobId);
        Assert.Equal(JobStatus.CANCELLED, job.Status);
        Assert.All(job.JobContainers, c =>
        {
            Assert.Equal(JobContainerStatus.CANCELLED, c.Status);
            Assert.Equal(JobExecutionEngine.CancelHandedOverCode, c.FailureCode);
        });
        Assert.Equal(2, await _db.HandoverConfirmations.CountAsync(h => h.HandoverType == HandoverType.CANCEL_UNLOAD));
        // The hold is released only once the Job is over and nothing is left on the robot.
        Assert.Equal(_fleet.RobotId, Assert.Single(_fleet.Resumes));
    }

    // ------------------------------------------------------------------ TRN-03 destination policy

    /// <summary>A wait point (Wait = Queue = Recovery Point) on the test map, by its code.</summary>
    private Guid AddWaitPoint(string code, double x, double y = 0.0)
    {
        var id = Guid.NewGuid();
        _navigation.Poses[id] = new EndpointPoseSnapshot(id, _mapVersionId, code, x, y, 0.0, true);
        _navigation.OnMap.Add(new EndpointPoseWithType(id, code, "Wait Point", WaroTrans.Navigation.Enums.EndpointType.WAYPOINT, true, x, y, 0.25));
        return id;
    }

    /// <summary>Both containers on the robot, the request cancelled: the Job is held and the robot reports its hold.</summary>
    private async Task<(Guid JobId, Guid RequestId)> CancelledWithCargoAsync()
    {
        var jobId = await ProvisionAsync();
        await Engine().StartAsync(jobId, null);
        await RobotResultAsync(_fleet.Commands[^1].JobStepId);
        await Engine().ConfirmHumanStepAsync(await CurrentStepIdAsync(jobId), C1, HumanConfirmationSource.StaffApp(_staff));
        await Engine().ConfirmHumanStepAsync(await CurrentStepIdAsync(jobId), C2, HumanConfirmationSource.StaffApp(_staff));
        var requestId = (await _db.JobContainers.FirstAsync(c => c.JobId == jobId)).TransportRequestId;
        await Engine().CancelForTransportRequestAsync(jobId, requestId, "customer cancelled");
        SetRobot(r => r with { MotionHeld = true });
        return (jobId, requestId);
    }

    [Fact]
    public async Task Cancelled_cargo_is_taken_to_a_recovery_point_where_the_robot_holds_for_the_unload_by_scan()
    {
        var (jobId, requestId) = await CancelledWithCargoAsync();
        var wait = AddWaitPoint("EP-WAIT-POINT-1", 4.0, 1.0);
        var view = Assert.Single(await Engine().GetCancellationViewAsync(requestId));
        Assert.Equal(CancelRobotPhases.InTransit, view.Phase);
        Assert.True(view.CanSendToRecovery);

        await Engine().SendCancelledCargoToRecoveryAsync(jobId, wait, _staff);

        // The hold is released and the robot drives to the point (not to the drop-off).
        Assert.Equal(JobStatus.RUNNING, (await _db.Jobs.SingleAsync(j => j.Id == jobId)).Status);
        Assert.Contains(_fleet.RobotId, _fleet.Resumes);
        Assert.Equal((4.0, 1.0), (_fleet.Commands[^1].X, _fleet.Commands[^1].Y));
        Assert.Equal(CancelRobotPhases.ToRecovery, Assert.Single(await Engine().GetCancellationViewAsync(requestId)).Phase);
        var turning = await Assert.ThrowsAsync<ConflictException>(() => Engine().ContinueCancelledDeliveryAsync(jobId, _staff));
        Assert.Equal("robot_driving_to_recovery", turning.Code);
        // Sending it again to the same point while it drives there changes nothing.
        var commands = _fleet.Commands.Count;
        await Engine().SendCancelledCargoToRecoveryAsync(jobId, wait, _staff);
        Assert.Equal(commands, _fleet.Commands.Count);

        var stops = _fleet.Stops.Count;
        await RobotResultAsync(_fleet.Commands[^1].JobStepId);

        var job = await _db.Jobs.Include(j => j.JobContainers).SingleAsync(j => j.Id == jobId);
        Assert.Equal(JobStatus.PAUSED, job.Status);
        Assert.Equal(JobExecutionEngine.CargoOnboardCancelCode, job.FailureCode);
        Assert.All(job.JobContainers, c => Assert.Equal(JobContainerStatus.ONBOARD, c.Status));
        Assert.Equal((_fleet.RobotId, "PAUSE"), _fleet.Stops[stops]);
        var atPoint = Assert.Single(await Engine().GetCancellationViewAsync(requestId));
        Assert.Equal(CancelRobotPhases.AtRecovery, atPoint.Phase);
        Assert.Equal("EP-WAIT-POINT-1", atPoint.RecoveryEndpointCode);

        SetRobot(r => r with { MotionHeld = true });
        _warehouse.Set(C1, ContainerStatus.IN_TRANSIT);
        _warehouse.Set(C2, ContainerStatus.IN_TRANSIT);
        await Engine().HandOverCancelledCargoAsync(jobId, requestId, C1, _warehouse.Containers[C1].Barcode, _staff, null);
        var last = await Engine().HandOverCancelledCargoAsync(jobId, requestId, C2, _warehouse.Containers[C2].Barcode, _staff, null);
        Assert.True(last.JobCancelled);
    }

    [Fact]
    public async Task Continuing_the_delivery_from_a_recovery_point_drives_to_the_drop_off()
    {
        var (jobId, requestId) = await CancelledWithCargoAsync();
        var wait = AddWaitPoint("EP-QUEUE-POINT", 4.0);
        await Engine().SendCancelledCargoToRecoveryAsync(jobId, wait, _staff);
        await RobotResultAsync(_fleet.Commands[^1].JobStepId);
        SetRobot(r => r with { MotionHeld = true, PoseX = 4.0 });

        await Engine().ContinueCancelledDeliveryAsync(jobId, _staff);

        Assert.Equal(JobStatus.RUNNING, (await _db.Jobs.SingleAsync(j => j.Id == jobId)).Status);
        Assert.Equal(9.0, _fleet.Commands[^1].X); // D, the first drop-off
        var view = Assert.Single(await Engine().GetCancellationViewAsync(requestId));
        Assert.Equal(CancelRobotPhases.InTransit, view.Phase);
        Assert.Null(view.RecoveryEndpointCode);
    }

    [Fact]
    public async Task At_the_drop_off_the_containers_are_reconciled_before_the_robot_is_sent_anywhere()
    {
        var jobId = await ProvisionAsync();
        await Engine().StartAsync(jobId, null);
        await RobotResultAsync(_fleet.Commands[^1].JobStepId);
        await Engine().ConfirmHumanStepAsync(await CurrentStepIdAsync(jobId), C1, HumanConfirmationSource.StaffApp(_staff));
        await Engine().ConfirmHumanStepAsync(await CurrentStepIdAsync(jobId), C2, HumanConfirmationSource.StaffApp(_staff));
        await RobotResultAsync(_fleet.Commands[^1].JobStepId); // at D, C1's drop-off not confirmed
        var requestId = (await _db.JobContainers.FirstAsync(c => c.JobId == jobId)).TransportRequestId;
        await Engine().CancelForTransportRequestAsync(jobId, requestId, "customer cancelled");
        SetRobot(r => r with { MotionHeld = true });
        var wait = AddWaitPoint("EP-WAIT-POINT-2", 4.0);

        var view = Assert.Single(await Engine().GetCancellationViewAsync(requestId));
        Assert.Equal(CancelRobotPhases.AtDropoff, view.Phase);
        Assert.False(view.CanSendToRecovery);
        var refused = await Assert.ThrowsAsync<ConflictException>(() => Engine().SendCancelledCargoToRecoveryAsync(jobId, wait, _staff));
        Assert.Equal("at_dropoff_reconcile_first", refused.Code);
        Assert.Equal(JobStatus.PAUSED, (await _db.Jobs.SingleAsync(j => j.Id == jobId)).Status);
    }

    [Fact]
    public async Task A_robot_that_cannot_drive_safely_is_not_sent_and_its_job_stays_held()
    {
        var (jobId, _) = await CancelledWithCargoAsync();
        var wait = AddWaitPoint("EP-WAIT-POINT-1", 4.0);
        SetRobot(r => r with { LocalizationStatus = LocalizationStatus.LOST });

        await Assert.ThrowsAnyAsync<AppException>(() => Engine().SendCancelledCargoToRecoveryAsync(jobId, wait, _staff));

        var job = await _db.Jobs.Include(j => j.JobTasks).ThenInclude(t => t.JobSteps).SingleAsync(j => j.Id == jobId);
        Assert.Equal(JobStatus.PAUSED, job.Status);
        // A later "continue delivery" must not drive to the point.
        Assert.DoesNotContain(job.JobTasks.SelectMany(t => t.JobSteps), s => s.OutputValues.ContainsKey(JobExecutionEngine.CancelRecoveryToKey));
    }

    [Fact]
    public async Task After_a_cancellation_a_robot_goes_to_parking_or_the_nearer_wait_point_but_never_while_held_or_parked()
    {
        await ProvisionAsync();
        var park = AddEndpoint(WaroTrans.Navigation.Enums.EndpointType.PARK, 6.0);
        var wait = AddWaitPoint("EP-WAIT-POINT-1", 2.0);
        var robot = _fleet.RobotId;

        SetRobot(r => r with { MotionHeld = true });
        Assert.Equal(RobotDestinationResult.Retry, (await Care().SendAfterCancelAsync(robot, false, default)).Status);
        Assert.Empty(_fleet.Positioning);

        SetRobot(r => r with { MotionHeld = false });
        var parked = await Care().SendAfterCancelAsync(robot, false, default);
        Assert.Equal(RobotDestinationResult.Sent, parked.Status);
        Assert.Equal(park, _fleet.Positioning[robot]);
        Assert.Equal(RobotDestinationResult.NotNeeded, (await Care().SendAfterCancelAsync(robot, false, default)).Status);

        _fleet.Positioning.Clear();
        var nearer = await Care().SendAfterCancelAsync(robot, allowWaitPoint: true, default);
        Assert.Equal(RobotDestinationResult.Sent, nearer.Status);
        Assert.Equal(wait, _fleet.Positioning[robot]);

        _fleet.Positioning.Clear();
        SetRobot(r => r with { PoseX = 6.0 });
        var already = await Care().SendAfterCancelAsync(robot, false, default);
        Assert.Equal(RobotDestinationResult.NotNeeded, already.Status);
        Assert.Equal("already_parked", already.Note);
    }

    [Fact]
    public async Task Recovery_points_are_the_wait_and_queue_points_and_one_another_robot_stands_on_is_not_free()
    {
        await ProvisionAsync();
        var near = AddWaitPoint("EP-WAIT-POINT-1", 2.0);
        var far = AddWaitPoint("EP-QUEUE-POINT", 5.0);
        AddEndpoint(WaroTrans.Navigation.Enums.EndpointType.PARK, 3.0);
        var other = _fleet.AddRobot(_mapVersionId);
        _fleet.Robots[other] = _fleet.Robots[other] with { PoseX = 2.0 };

        var points = await Care().RecoveryPointsAsync(_fleet.RobotId, default);

        Assert.Equal([far, near], points.Select(p => p.EndpointId));
        Assert.True(points[0].Free);
        Assert.False(points[1].Free);
    }

    [Fact]
    public async Task A_container_not_picked_up_yet_can_be_cancelled_alone_and_the_job_goes_on()
    {
        var (jobId, c1Pickup) = await AtFirstHandoverAsync();
        var requestId = (await _db.JobContainers.FirstAsync(c => c.JobId == jobId)).TransportRequestId;

        // C1's pickup is the step the Job is waiting at: it is skipped and the Job moves on to C2.
        var outcomes = await Engine().CancelContainersBeforePickupAsync(jobId, requestId, [C1], "not needed");

        Assert.Equal(ContainerCancelOutcome.Cancelled, Assert.Single(outcomes).Outcome);
        var job = await _db.Jobs.Include(j => j.JobContainers).SingleAsync(j => j.Id == jobId);
        Assert.Equal(JobStatus.RUNNING, job.Status);
        Assert.Equal(JobContainerStatus.CANCELLED, job.JobContainers.Single(c => c.ContainerId == C1).Status);
        Assert.Equal(JobStepStatus.SKIPPED, (await _db.JobSteps.SingleAsync(s => s.Id == c1Pickup)).Status);
        var next = await CurrentStepIdAsync(jobId);
        Assert.NotEqual(c1Pickup, next);
        await Engine().ConfirmHumanStepAsync(next, C2, HumanConfirmationSource.StaffApp(_staff));

        // C2 is on the robot now: it can no longer be cancelled on its own.
        var picked = await Assert.ThrowsAsync<ConflictException>(
            () => Engine().CancelContainersBeforePickupAsync(jobId, requestId, [C2], "changed my mind"));
        Assert.Equal("detail_already_picked_up", picked.Code);
    }

    [Fact]
    public async Task Cancelling_every_container_before_pickup_cancels_the_job()
    {
        var jobId = await ProvisionAsync();
        var requestId = (await _db.JobContainers.FirstAsync(c => c.JobId == jobId)).TransportRequestId;

        await Engine().CancelContainersBeforePickupAsync(jobId, requestId, [C1, C2], "wrong request");

        Assert.Equal(JobStatus.CANCELLED, (await _db.Jobs.SingleAsync(j => j.Id == jobId)).Status);
    }

    /// <summary>Turns the workflow step <paramref name="stepKey"/> into WAIT.DURATION of <paramref name="seconds"/>.</summary>
    private async Task MakeWaitStepAsync(string stepKey, int seconds)
    {
        var workflowStep = await _db.WorkflowSteps.FirstAsync(w => w.StepKey == stepKey);
        workflowStep.StepType = StepType.WAIT;
        workflowStep.Config = new WaroTrans.WorkflowExecution.ValueObjects.WorkflowStepConfig { OperationCode = nameof(WaitMode.DURATION) };
        workflowStep.InputBindings = new Dictionary<string, WaroTrans.WorkflowExecution.ValueObjects.StepInputBinding>
        {
            ["durationSeconds"] = new()
            {
                SourceType = WaroTrans.BuildingBlocks.Enums.BindingSourceType.CONSTANT,
                ConstantValue = JsonSerializer.SerializeToElement(seconds)
            }
        };
        foreach (var jobStep in await _db.JobSteps.Where(s => s.WorkflowStepId == workflowStep.Id).ToListAsync())
        {
            jobStep.StepType = StepType.WAIT;
        }

        await _db.SaveChangesAsync();
    }

    [Fact]
    public async Task A_wait_step_holds_the_job_until_its_deadline_and_then_advances_once()
    {
        var jobId = await ProvisionAsync();
        await MakeWaitStepAsync("CHECK_REQUEST", 3600);

        await Engine().StartAsync(jobId, null);

        Assert.Equal(JobStepStatus.WAITING, (await StepsAsync(jobId)).Single(s => s.Key == "CHECK_REQUEST").Status);
        Assert.Empty(_fleet.Commands); // nothing after the WAIT ran
        Assert.Equal(0, await Engine().WakeDueWaitStepsAsync()); // not due yet

        // The deadline passes (stored on the step, so this survives a restart).
        var wait = await _db.JobSteps.SingleAsync(s => s.Id == _db.JobSteps
            .Where(x => x.StepType == StepType.WAIT).Select(x => x.Id).First());
        wait.OutputValues = new Dictionary<string, JsonElement>(wait.OutputValues)
        {
            [JobExecutionEngine.WaitUntilKey] = JsonSerializer.SerializeToElement(DateTimeOffset.UtcNow.AddSeconds(-1))
        };
        await _db.SaveChangesAsync();

        Assert.Equal(1, await Engine().WakeDueWaitStepsAsync());
        Assert.Equal(0, await Engine().WakeDueWaitStepsAsync()); // exactly once

        var woken = await _db.JobSteps.SingleAsync(s => s.Id == wait.Id);
        Assert.Equal(JobStepStatus.COMPLETED, woken.Status);
        Assert.Equal("DURATION_ELAPSED", woken.OutputValues["resumeReason"].GetString());
        Assert.Single(_fleet.Commands); // the job moved on to MOVE_PICKUP
    }

    [Fact]
    public async Task A_cancelled_job_is_never_woken()
    {
        var jobId = await ProvisionAsync();
        await MakeWaitStepAsync("CHECK_REQUEST", 0);
        await Engine().StartAsync(jobId, null);

        await Engine().CancelJobAsync(jobId, "not needed");

        Assert.Equal(0, await Engine().WakeDueWaitStepsAsync());
        Assert.Equal(JobStepStatus.CANCELLED, (await StepsAsync(jobId)).Single(s => s.Key == "CHECK_REQUEST").Status);
        Assert.Empty(_fleet.Commands);
    }

    /// <summary>Runs the Job to its first handover: PICKUP_CONFIRM of C1 is waiting, C2 comes next.</summary>
    private async Task<(Guid JobId, Guid StepId)> AtFirstHandoverAsync()
    {
        var jobId = await ProvisionAsync();
        await Engine().StartAsync(jobId, null);
        await RobotResultAsync(_fleet.Commands[^1].JobStepId);
        return (jobId, await CurrentStepIdAsync(jobId));
    }

    [Fact]
    public async Task A_claimed_step_can_only_be_confirmed_by_its_holder()
    {
        var (jobId, stepId) = await AtFirstHandoverAsync();
        var other = Guid.NewGuid();
        await Engine().ClaimHumanStepAsync(stepId, _staff);

        var taken = await Assert.ThrowsAsync<ConflictException>(() => Engine().ClaimHumanStepAsync(stepId, other));
        Assert.Equal(JobExecutionEngine.HumanTaskClaimedCode, taken.Code);
        var refused = await Assert.ThrowsAsync<ConflictException>(() => Engine().ConfirmHumanStepAsync(stepId, C1, HumanConfirmationSource.StaffApp(other)));
        Assert.Equal(JobExecutionEngine.HumanTaskClaimedCode, refused.Code);
        var failing = await Assert.ThrowsAsync<ConflictException>(() => Engine().FailContainerAtStepAsync(stepId, C1, "broken", default, other));
        Assert.Equal(JobExecutionEngine.HumanTaskClaimedCode, failing.Code);
        var button = await Assert.ThrowsAsync<ConflictException>(() => Engine().ConfirmHumanStepAsync(stepId, C1, HumanConfirmationSource.RobotButton(_fleet.RobotId, Guid.NewGuid())));
        Assert.Equal(JobExecutionEngine.HumanTaskClaimedCode, button.Code);
        Assert.Equal(JobContainerStatus.ASSIGNED, (await _db.JobContainers.SingleAsync(c => c.JobId == jobId && c.ContainerId == C1)).Status);

        await Engine().ConfirmHumanStepAsync(stepId, C1, HumanConfirmationSource.StaffApp(_staff));
        Assert.Equal(JobContainerStatus.ONBOARD, (await _db.JobContainers.SingleAsync(c => c.JobId == jobId && c.ContainerId == C1)).Status);
    }

    [Fact]
    public async Task Confirming_a_free_step_records_who_did_it_and_the_robot_button_still_works_on_a_free_step()
    {
        var (jobId, stepId) = await AtFirstHandoverAsync();
        await Engine().ConfirmHumanStepAsync(stepId, C1, HumanConfirmationSource.StaffApp(_staff));
        Assert.Equal(_staff, (await _db.JobSteps.SingleAsync(s => s.Id == stepId)).ClaimedBy);

        var next = await CurrentStepIdAsync(jobId);
        await Engine().ConfirmHumanStepAsync(next, C2, HumanConfirmationSource.RobotButton(_fleet.RobotId, Guid.NewGuid()));
        Assert.Equal(JobStepStatus.COMPLETED, (await _db.JobSteps.SingleAsync(s => s.Id == next)).Status);
    }

    [Fact]
    public async Task A_claim_that_runs_out_is_offered_again_and_the_job_does_not_finish_by_itself()
    {
        var (jobId, stepId) = await AtFirstHandoverAsync();
        await Engine().ClaimHumanStepAsync(stepId, _staff);
        var step = await _db.JobSteps.SingleAsync(s => s.Id == stepId);
        step.ClaimExpiresAt = DateTimeOffset.UtcNow.AddSeconds(-1);
        await _db.SaveChangesAsync();

        Assert.Equal(1, await Engine().EscalateHumanConfirmTimeoutsAsync());

        step = await _db.JobSteps.SingleAsync(s => s.Id == stepId);
        Assert.Null(step.ClaimedBy);
        Assert.Equal(JobStepStatus.WAITING, step.Status);
        var offered = Assert.Single(_events.Of<HumanTaskOffered>());
        Assert.Equal(_staff, offered.PreviousClaimant);
        Assert.Equal(JobStatus.RUNNING, (await _db.Jobs.SingleAsync(j => j.Id == jobId)).Status);

        // Someone else can take it now.
        var other = Guid.NewGuid();
        await Engine().ConfirmHumanStepAsync(stepId, C1, HumanConfirmationSource.StaffApp(other));
        Assert.Equal(other, (await _db.JobSteps.SingleAsync(s => s.Id == stepId)).ClaimedBy);
    }

    [Fact]
    public async Task Past_its_deadline_a_step_is_raised_once_and_nothing_is_confirmed_or_released()
    {
        var (jobId, stepId) = await AtFirstHandoverAsync();
        var reporter = new RecordingIssueReporter();
        var step = await _db.JobSteps.SingleAsync(s => s.Id == stepId);
        Assert.NotNull(step.DeadlineAt);
        step.DeadlineAt = DateTimeOffset.UtcNow.AddSeconds(-1);
        await _db.SaveChangesAsync();

        Assert.Equal(1, await EngineWith(reporter).EscalateHumanConfirmTimeoutsAsync());
        Assert.Equal(0, await EngineWith(reporter).EscalateHumanConfirmTimeoutsAsync());

        step = await _db.JobSteps.SingleAsync(s => s.Id == stepId);
        Assert.NotNull(step.EscalatedAt);
        Assert.Equal(JobStepStatus.WAITING, step.Status);
        Assert.Single(_events.Of<HumanStepOverdue>());
        Assert.Equal($"human-step-overdue:{stepId}", Assert.Single(reporter.SystemDrafts).SourceKey);
        Assert.Equal(JobStatus.RUNNING, (await _db.Jobs.SingleAsync(j => j.Id == jobId)).Status);
        Assert.Empty(_fleet.Cancels);
    }

    [Fact]
    public async Task If_the_issue_cannot_be_opened_the_next_scan_tries_again()
    {
        var (_, stepId) = await AtFirstHandoverAsync();
        var step = await _db.JobSteps.SingleAsync(s => s.Id == stepId);
        step.DeadlineAt = DateTimeOffset.UtcNow.AddSeconds(-1);
        await _db.SaveChangesAsync();

        await EngineWith(new RecordingIssueReporter(new InvalidOperationException("mongo down"))).EscalateHumanConfirmTimeoutsAsync();
        Assert.Null((await _db.JobSteps.AsNoTracking().SingleAsync(s => s.Id == stepId)).EscalatedAt);

        await EngineWith(new RecordingIssueReporter()).EscalateHumanConfirmTimeoutsAsync();
        Assert.NotNull((await _db.JobSteps.AsNoTracking().SingleAsync(s => s.Id == stepId)).EscalatedAt);
    }

    [Fact]
    public async Task Confirm_all_gives_each_container_its_own_result_and_repeating_changes_nothing()
    {
        var (jobId, _) = await AtFirstHandoverAsync();
        var stranger = Guid.NewGuid();

        var results = await Engine().ConfirmHandoverBatchAsync(jobId, HandoverType.PICKUP, [C2, stranger, C1], _staff, null);

        Assert.Equal(HandoverBatchOutcomes.Confirmed, results.Single(r => r.ContainerId == C1).Outcome);
        Assert.Equal(HandoverBatchOutcomes.Confirmed, results.Single(r => r.ContainerId == C2).Outcome);
        Assert.Equal(HandoverBatchOutcomes.Mismatch, results.Single(r => r.ContainerId == stranger).Outcome);
        Assert.All(await _db.JobContainers.Where(c => c.JobId == jobId).ToListAsync(), c => Assert.Equal(JobContainerStatus.ONBOARD, c.Status));
        var handovers = await _db.HandoverConfirmations.CountAsync();

        var again = await Engine().ConfirmHandoverBatchAsync(jobId, HandoverType.PICKUP, [C1, C2], _staff, null);

        Assert.All(again, r => Assert.Equal(HandoverBatchOutcomes.AlreadyConfirmed, r.Outcome));
        Assert.Equal(handovers, await _db.HandoverConfirmations.CountAsync());
    }

    [Fact]
    public async Task Confirm_all_stops_at_a_step_someone_else_holds_and_leaves_the_rest_alone()
    {
        var (jobId, stepId) = await AtFirstHandoverAsync();
        await Engine().ClaimHumanStepAsync(stepId, Guid.NewGuid());

        var results = await Engine().ConfirmHandoverBatchAsync(jobId, HandoverType.PICKUP, [C1, C2], _staff, null);

        var first = results.Single(r => r.ContainerId == C1);
        Assert.Equal(HandoverBatchOutcomes.Refused, first.Outcome);
        Assert.Equal(JobExecutionEngine.HumanTaskClaimedCode, first.Code);
        Assert.Equal(HandoverBatchOutcomes.NotReached, results.Single(r => r.ContainerId == C2).Outcome);
        Assert.All(await _db.JobContainers.Where(c => c.JobId == jobId).ToListAsync(), c => Assert.Equal(JobContainerStatus.ASSIGNED, c.Status));
    }

    [Fact]
    public async Task A_scanned_barcode_that_is_not_the_container_is_refused()
    {
        var (_, stepId) = await AtFirstHandoverAsync();
        _warehouse.Set(C1, ContainerStatus.STORED);
        var barcode = _warehouse.Containers[C1].Barcode;

        var wrong = await Assert.ThrowsAsync<DomainValidationException>(() =>
            Engine().ConfirmHumanStepAsync(stepId, C1, HumanConfirmationSource.StaffApp(_staff, null, "BOX-999")));
        Assert.Equal("handover_barcode_mismatch", wrong.Code);
        _db.ChangeTracker.Clear();

        await Engine().ConfirmHumanStepAsync(stepId, C1, HumanConfirmationSource.StaffApp(_staff, null, barcode.ToLowerInvariant()));
        Assert.Equal(JobStepStatus.COMPLETED, (await _db.JobSteps.SingleAsync(s => s.Id == stepId)).Status);
    }

    private async Task<Guid> ProvisionAnotherAsync(int priority = 0, DateTimeOffset? deadline = null)
    {
        var workflowId = (await _db.Workflows.AsNoTracking().FirstAsync()).Id;
        var snapshot = new TransportRequestExecutionSnapshot(
            Guid.NewGuid(), Guid.NewGuid(), _mapVersionId, workflowId, 1, new Dictionary<string, JsonElement>(),
            [new TransportRequestDetailSnapshot(Guid.NewGuid(), 1, Guid.NewGuid(), null, A, null, null, D, null)],
            priority,
            deadline);
        var result = await new JobRuntimeProvisioner(_db, new FakeJobCodeGenerator())
            .ProvisionAsync(snapshot, new CollectThenDeliverJobBatchPlanner().Plan(snapshot));
        return result.Jobs.Single().JobId;
    }

    private JobQueueProcessor Queue()
    {
        var engine = Engine();
        var options = Microsoft.Extensions.Options.Options.Create(new JobQueueOptions());
        return new(_db, engine, options, new DispatchPlanner(_db, engine, options, NullLogger<DispatchPlanner>.Instance));
    }

    private async Task QueueSinceAsync(Guid jobId, double minutesAgo)
    {
        await Engine().EnqueueAsync(jobId);
        var job = await _db.Jobs.SingleAsync(j => j.Id == jobId);
        job.QueuedAt = DateTimeOffset.UtcNow.AddMinutes(-minutesAgo);
        await _db.SaveChangesAsync();
    }

    [Fact]
    public async Task High_priority_goes_first_and_the_other_says_why_it_waits()
    {
        await ProvisionAsync();
        var normal = await ProvisionAnotherAsync();
        var high = await ProvisionAnotherAsync(priority: 1);
        await QueueSinceAsync(normal, 5);
        await QueueSinceAsync(high, 1);

        Assert.Equal(1, await Queue().TickAsync());

        Assert.Equal(JobStatus.RUNNING, (await _db.Jobs.AsNoTracking().SingleAsync(j => j.Id == high)).Status);
        var waiting = await _db.Jobs.AsNoTracking().SingleAsync(j => j.Id == normal);
        Assert.Equal(JobStatus.QUEUED, waiting.Status);
        // The only robot went to the higher-priority Job: the note says which robot went where.
        var highNo = (await _db.Jobs.AsNoTracking().SingleAsync(j => j.Id == high)).JobNo;
        Assert.Contains("robots_taken", waiting.BlockingReason);
        Assert.Contains($"RBT-SIM-01 → {highNo}", waiting.BlockingReason);
    }

    [Fact]
    public async Task Two_free_robots_take_two_waiting_trips_at_once()
    {
        await ProvisionAsync();
        var second = _fleet.AddRobot(_mapVersionId);
        var tripOne = await ProvisionAnotherAsync();
        var tripTwo = await ProvisionAnotherAsync();
        await QueueSinceAsync(tripOne, 2);
        await QueueSinceAsync(tripTwo, 1);

        Assert.Equal(2, await Queue().TickAsync());

        var running = await _db.Jobs.AsNoTracking().Where(j => j.Id == tripOne || j.Id == tripTwo).ToListAsync();
        Assert.All(running, j => Assert.Equal(JobStatus.RUNNING, j.Status));
        var robots = running.Select(j => j.ContextValues[JobExecutionEngine.AssignedRobotKey].GetGuid()).ToHashSet();
        Assert.Equal(new HashSet<Guid> { _fleet.RobotId, second }, robots);
    }

    [Fact]
    public async Task A_low_priority_job_is_not_starved_by_newcomers()
    {
        await ProvisionAsync();
        var low = await ProvisionAnotherAsync(priority: -1);
        var high = await ProvisionAnotherAsync(priority: 1);
        await QueueSinceAsync(low, 60);
        await QueueSinceAsync(high, 0);

        await Queue().TickAsync();

        Assert.Equal(JobStatus.RUNNING, (await _db.Jobs.AsNoTracking().SingleAsync(j => j.Id == low)).Status);
    }

    [Fact]
    public async Task A_near_deadline_moves_a_job_up_and_ties_are_first_come()
    {
        await ProvisionAsync();
        var early = await ProvisionAnotherAsync();
        var late = await ProvisionAnotherAsync();
        var urgent = await ProvisionAnotherAsync(deadline: DateTimeOffset.UtcNow.AddMinutes(10));
        await QueueSinceAsync(early, 10);
        await QueueSinceAsync(late, 5);
        await QueueSinceAsync(urgent, 1);

        var order = await Queue().ListAsync(DateTimeOffset.UtcNow, default);

        Assert.Equal([urgent, early, late], order.Select(j => j.JobId));
        Assert.Equal([1, 2, 3], order.Select(j => j.Position));
    }

    [Fact]
    public async Task A_job_nobody_enqueued_never_starts_by_itself_and_enqueue_twice_is_harmless()
    {
        var jobId = await ProvisionAsync();

        Assert.Equal(0, await Queue().TickAsync());
        Assert.Equal(JobStatus.CREATED, (await _db.Jobs.AsNoTracking().SingleAsync(j => j.Id == jobId)).Status);
        Assert.Empty(_fleet.Commands);

        await Engine().EnqueueAsync(jobId);
        await Engine().EnqueueAsync(jobId);
        Assert.Equal(1, await Queue().TickAsync());
        Assert.Equal(0, await Queue().TickAsync());
        Assert.Single(_fleet.Commands);

        var running = await Assert.ThrowsAsync<ConflictException>(() => Engine().EnqueueAsync(jobId));
        Assert.Equal("job_not_startable", running.Code);
    }

    // ------------------------------------------------------------------ robot care and the workflow catalog (FL-08, WH-06)

    private static WaroTrans.WorkflowExecution.Validation.WorkflowDefinitionModel Sample(string code)
    {
        var dir = new DirectoryInfo(AppContext.BaseDirectory);
        while (dir is not null && !Directory.Exists(Path.Combine(dir.FullName, "samples", "workflows")))
        {
            dir = dir.Parent;
        }

        var json = File.ReadAllText(Path.Combine(dir!.FullName, "samples", "workflows", code + ".request.json"));
        return JsonSerializer.Deserialize<WaroTrans.WorkflowExecution.Validation.WorkflowDefinitionModel>(json, new JsonSerializerOptions(JsonSerializerDefaults.Web)
        {
            Converters = { new System.Text.Json.Serialization.JsonStringEnumConverter() }
        })!;
    }

    private async Task<Guid> PublishSampleAsync(string code)
    {
        var workflow = await SeedPublishedAsync(_db, Sample(code));
        return workflow.Id;
    }

    [Theory]
    [InlineData("OUTBOUND_RETRIEVAL")]
    [InlineData("POINT_TO_POINT_TRANSPORT")]
    [InlineData("ROBOT_RETURN_TO_PARK")]
    [InlineData("ROBOT_CHARGING")]
    [InlineData("MAINTENANCE_ALL_ROBOTS")]
    public void Every_sample_workflow_can_be_published(string code)
    {
        var result = WaroTrans.WorkflowExecution.Validation.WorkflowDefinitionValidator.ValidateForPublish(Sample(code));

        Assert.True(result.IsValid, string.Join("; ", result.Errors.Select(e => $"{e.Path}: {e.Message}")));
    }

    private async Task<(Guid JobId, Guid RequestId)> ContainerJobOnSampleAsync(
        string code, Action<WaroTrans.WorkflowExecution.Validation.WorkflowDefinitionModel>? edit = null)
    {
        await ProvisionAsync();
        var model = Sample(code);
        edit?.Invoke(model);
        var workflowId = (await SeedPublishedAsync(_db, model)).Id;
        var requestId = Guid.NewGuid();
        var snapshot = new TransportRequestExecutionSnapshot(
            requestId, Guid.NewGuid(), _mapVersionId, workflowId, 1, new Dictionary<string, JsonElement>(),
            [new TransportRequestDetailSnapshot(Guid.NewGuid(), 1, C1, null, A, null, null, D, null)]);
        var result = await new JobRuntimeProvisioner(_db, new FakeJobCodeGenerator())
            .ProvisionAsync(snapshot, new CollectThenDeliverJobBatchPlanner().Plan(snapshot));
        return (result.Jobs.Single().JobId, requestId);
    }

    [Theory]
    [InlineData("OUTBOUND_RETRIEVAL")]
    [InlineData("POINT_TO_POINT_TRANSPORT")]
    public async Task A_container_workflow_runs_from_pickup_to_delivery(string code)
    {
        var (jobId, _) = await ContainerJobOnSampleAsync(code);
        _warehouse.Set(C1, ContainerStatus.STORED);

        await Engine().StartAsync(jobId, null);
        await RobotResultAsync(_fleet.Commands[^1].JobStepId);
        await Engine().ConfirmHumanStepAsync(await CurrentStepIdAsync(jobId), C1, HumanConfirmationSource.StaffApp(_staff));
        await RobotResultAsync(_fleet.Commands[^1].JobStepId);
        await Engine().ConfirmHumanStepAsync(await CurrentStepIdAsync(jobId), C1, HumanConfirmationSource.StaffApp(_staff));

        var job = await _db.Jobs.Include(j => j.JobContainers).SingleAsync(j => j.Id == jobId);
        Assert.Equal(JobStatus.COMPLETED, job.Status);
        Assert.Equal(JobContainerStatus.DELIVERED, Assert.Single(job.JobContainers).Status);
        Assert.Equal(["ASSIGNED", "ONBOARD", "DELIVERED"], _events.Of<JobContainerStatusChanged>().Select(e => e.Status));
    }

    [Fact]
    public async Task An_outbound_job_stops_at_the_pickup_when_the_container_is_no_longer_there()
    {
        // CHECK is retired for new workflows, but a version published with CHECK_INVENTORY before the pickup still runs it.
        var (jobId, _) = await ContainerJobOnSampleAsync("OUTBOUND_RETRIEVAL", model =>
        {
            var pickup = model.Tasks.Single(t => t.TaskKey == "PICKUP");
            var confirm = pickup.Steps.Single(s => s.StepKey == "PICKUP_CONFIRM");
            confirm.SequenceNo++;
            pickup.Steps.Add(new WaroTrans.WorkflowExecution.Validation.WorkflowStepModel
            {
                StepKey = "CHECK_INVENTORY",
                Name = "Check the container is still available",
                StepType = StepType.CHECK,
                OperationCode = "INVENTORY_AVAILABLE",
                SequenceNo = confirm.SequenceNo - 1,
                TimeoutSeconds = 30,
                MaxAttempts = 1,
                OnFailure = StepFailurePolicy.PAUSE_FOR_OPERATOR,
                InputBindings = new Dictionary<string, WaroTrans.WorkflowExecution.ValueObjects.StepInputBinding>
                {
                    ["containerId"] = new() { SourceType = WaroTrans.BuildingBlocks.Enums.BindingSourceType.CURRENT_MOVEMENT, SourceReference = "containerId" }
                }
            });
        });
        _warehouse.Set(C1, ContainerStatus.HOLD);

        await Engine().StartAsync(jobId, null);
        await RobotResultAsync(_fleet.Commands[^1].JobStepId);

        var job = await _db.Jobs.Include(j => j.JobContainers).SingleAsync(j => j.Id == jobId);
        Assert.Equal(JobStatus.PAUSED, job.Status);
        Assert.Contains("container_hold", job.FailureMessage);
        Assert.Equal(JobContainerStatus.ASSIGNED, Assert.Single(job.JobContainers).Status);
    }

    private RobotCareService Care(FleetIdleOptions? idle = null) => new(
        _db,
        new JobRuntimeProvisioner(_db, new FakeJobCodeGenerator()),
        Engine(),
        _fleet,
        _navigation,
        Microsoft.Extensions.Options.Options.Create(idle ?? new FleetIdleOptions()),
        TimeProvider.System,
        NullLogger<RobotCareService>.Instance);

    private Guid AddEndpoint(WaroTrans.Navigation.Enums.EndpointType type, double x)
    {
        var id = Guid.NewGuid();
        _navigation.Poses[id] = new EndpointPoseSnapshot(id, _mapVersionId, "EP-" + type + x, x, 0.0, 0.0, true);
        _navigation.OnMap.Add(new EndpointPoseWithType(id, "EP-" + type + x, "E", type, true, x, 0.0, 0.25));
        return id;
    }

    private async Task<Guid> ReadyForCareAsync(string code)
    {
        await ProvisionAsync();
        await PublishSampleAsync(code);
        return _fleet.RobotId;
    }

    [Fact]
    public async Task Return_to_park_picks_the_nearest_free_place_and_finishes_with_no_request_behind_it()
    {
        var robot = await ReadyForCareAsync(RobotCareService.ParkWorkflow);
        var other = _fleet.AddRobot(_mapVersionId);
        _fleet.Robots[other] = _fleet.Robots[other] with { PoseX = 2.0, PoseY = 0.0 };
        AddEndpoint(WaroTrans.Navigation.Enums.EndpointType.PARK, 2.0); // nearest, but taken
        var far = AddEndpoint(WaroTrans.Navigation.Enums.EndpointType.PARK, 6.0);
        AddEndpoint(WaroTrans.Navigation.Enums.EndpointType.WAYPOINT, 1.0);

        var job = await Care().ReturnToParkAsync(robot, null, _staff, default);

        Assert.Equal(robot, _fleet.Commands[^1].RobotId);
        Assert.Equal(_navigation.Poses[far].X, _fleet.Commands[^1].X);
        await RobotResultAsync(_fleet.Commands[^1].JobStepId);
        var done = await _db.Jobs.Include(j => j.JobContainers).SingleAsync(j => j.Id == job.Id);
        Assert.Equal(JobStatus.COMPLETED, done.Status);
        Assert.Empty(done.JobContainers);
    }

    [Fact]
    public async Task A_robot_with_cargo_does_not_go_to_park_and_a_busy_robot_leaves_no_job_behind()
    {
        var carrying = await JobOnTheWayWithCargoAsync();
        await PublishSampleAsync(RobotCareService.ParkWorkflow);
        var park = AddEndpoint(WaroTrans.Navigation.Enums.EndpointType.PARK, 6.0);
        var before = await _db.Jobs.CountAsync();

        var busy = await Assert.ThrowsAsync<ConflictException>(() => Care().ReturnToParkAsync(_fleet.RobotId, park, _staff, default));

        Assert.Equal("robot_assigned_to_other_job", busy.Code);
        Assert.Equal(before, await _db.Jobs.CountAsync());
        Assert.Equal(JobStatus.RUNNING, (await _db.Jobs.SingleAsync(j => j.Id == carrying)).Status);
    }

    [Fact]
    public async Task A_robot_on_a_low_battery_may_still_go_to_the_charger_and_a_person_confirms_connecting()
    {
        var robot = await ReadyForCareAsync(RobotCareService.ChargeWorkflow);
        _fleet.Battery = 5m;
        var charger = AddEndpoint(WaroTrans.Navigation.Enums.EndpointType.CHARGER, 4.0);

        var job = await Care().GoToChargerAsync(robot, null, _staff, default);

        Assert.Equal(_navigation.Poses[charger].X, _fleet.Commands[^1].X);
        await RobotResultAsync(_fleet.Commands[^1].JobStepId);
        var stepId = await CurrentStepIdAsync(job.Id);
        Assert.Equal(JobStepStatus.WAITING, (await _db.JobSteps.SingleAsync(s => s.Id == stepId)).Status);

        await Engine().ConfirmHumanStepAsync(stepId, null, HumanConfirmationSource.StaffApp(_staff, "plugged in"));
        Assert.Equal(JobStatus.COMPLETED, (await _db.Jobs.SingleAsync(j => j.Id == job.Id)).Status);
    }

    [Fact]
    public async Task With_no_free_place_it_says_so_and_without_the_workflow_it_says_that()
    {
        var robot = await ReadyForCareAsync(RobotCareService.ParkWorkflow);
        var none = await Assert.ThrowsAsync<ConflictException>(() => Care().ReturnToParkAsync(robot, null, _staff, default));
        Assert.Equal("no_free_parking", none.Code);

        AddEndpoint(WaroTrans.Navigation.Enums.EndpointType.CHARGER, 4.0);
        var missing = await Assert.ThrowsAsync<ConflictException>(() => Care().GoToChargerAsync(robot, null, _staff, default));
        Assert.Equal("workflow_not_published", missing.Code);
    }

    [Fact]
    public async Task Idle_robots_stay_put_unless_turned_on_and_never_while_work_is_queued()
    {
        var robot = await ReadyForCareAsync(RobotCareService.ParkWorkflow);
        _fleet.Idle.Add(robot);
        AddEndpoint(WaroTrans.Navigation.Enums.EndpointType.PARK, 6.0);
        var on = new FleetIdleOptions { AutoReturnToPark = true, IdleSeconds = 0 };

        Assert.Equal(0, await Care().ReturnIdleRobotsAsync(default));
        Assert.Empty(_fleet.Commands);

        var queued = await ProvisionAnotherAsync();
        await Engine().EnqueueAsync(queued);
        Assert.Equal(0, await Care(on).ReturnIdleRobotsAsync(default));
        Assert.Empty(_fleet.Commands);

        await Engine().CancelJobAsync(queued, "not needed");
        var jobsBefore = await _db.Jobs.CountAsync();
        Assert.Equal(1, await Care(on).ReturnIdleRobotsAsync(default));
        Assert.Equal(6.0, _fleet.Commands[^1].X);
        // FL-08: a Fleet positioning intent, not a ROBOT_RETURN_TO_PARK Job.
        Assert.Equal(Guid.Empty, _fleet.Commands[^1].JobStepId);
        Assert.Equal(jobsBefore, await _db.Jobs.CountAsync());

        // Already on its way: not sent again.
        Assert.Equal(0, await Care(on).ReturnIdleRobotsAsync(default));
    }

    [Fact]
    public async Task A_robot_already_parked_is_left_alone()
    {
        var robot = await ReadyForCareAsync(RobotCareService.ParkWorkflow);
        _fleet.Idle.Add(robot);
        AddEndpoint(WaroTrans.Navigation.Enums.EndpointType.PARK, 0.0);

        Assert.Equal(0, await Care(new FleetIdleOptions { AutoReturnToPark = true, IdleSeconds = 0 }).ReturnIdleRobotsAsync(default));
    }

    [Fact]
    public async Task Maintenance_is_one_job_per_robot_one_at_a_time_and_a_failure_does_not_stop_the_rest()
    {
        var first = await ReadyForCareAsync(RobotCareService.MaintenanceWorkflow);
        var second = _fleet.AddRobot(_mapVersionId);
        var bay = AddEndpoint(WaroTrans.Navigation.Enums.EndpointType.WAYPOINT, 7.0);

        var (_, jobs) = await Care().StartMaintenanceRunAsync([first, second], bay, default);

        Assert.Equal(2, jobs.Count);
        Assert.Equal(1, await Care().RunNextMaintenanceAsync(default));
        Assert.Equal(0, await Care().RunNextMaintenanceAsync(default)); // the first is still going
        Assert.Equal(first, _fleet.Commands[^1].RobotId);

        await RobotResultAsync(_fleet.Commands[^1].JobStepId);
        await Engine().ConfirmHumanStepAsync(await CurrentStepIdAsync(jobs[0]), null, HumanConfirmationSource.StaffApp(_staff));
        Assert.Equal(JobStatus.COMPLETED, (await _db.Jobs.SingleAsync(j => j.Id == jobs[0])).Status);

        Assert.Equal(1, await Care().RunNextMaintenanceAsync(default));
        Assert.Equal(second, _fleet.Commands[^1].RobotId);
    }

    private sealed class FakeWarehouse : IWarehouseModule
    {
        public Dictionary<Guid, ContainerSnapshot> Containers { get; } = [];

        public void Set(Guid id, ContainerStatus status, Guid? location = null, short? level = null) =>
            Containers[id] = new ContainerSnapshot(id, "BC-" + id.ToString("N")[..4], status, location, level);

        public Task<IReadOnlyList<ContainerSnapshot>> GetContainersAsync(IReadOnlyCollection<Guid> containerIds, CancellationToken cancellationToken = default) =>
            Task.FromResult<IReadOnlyList<ContainerSnapshot>>(containerIds.Where(Containers.ContainsKey).Select(id => Containers[id]).ToList());

        public Task<WarehouseSnapshot?> GetWarehouseAsync(Guid warehouseId, CancellationToken cancellationToken = default) => throw new NotSupportedException();
        public Dictionary<Guid, StorageLocationSnapshot> Shelves { get; } = [];
        public List<(Guid ContainerId, Guid LocationId, short Level)> Returned { get; } = [];

        public Task<IReadOnlyList<StorageLocationSnapshot>> GetStorageLocationsAsync(IReadOnlyCollection<Guid> storageLocationIds, CancellationToken cancellationToken = default) =>
            Task.FromResult<IReadOnlyList<StorageLocationSnapshot>>(storageLocationIds.Where(Shelves.ContainsKey).Select(id => Shelves[id]).ToList());

        public Task<StorageLocationSnapshot?> FindStorageLocationByCodeAsync(Guid warehouseId, string code, CancellationToken cancellationToken = default) =>
            Task.FromResult(Shelves.Values.FirstOrDefault(s => s.WarehouseId == warehouseId && s.IsActive
                                                              && string.Equals(s.Code, code.Trim(), StringComparison.OrdinalIgnoreCase)));

        public Task ReturnContainerToStorageAsync(Guid containerId, Guid storageLocationId, short levelNo, string? note, Guid? actorAccountId,
            CancellationToken cancellationToken = default)
        {
            Returned.Add((containerId, storageLocationId, levelNo));
            return Task.CompletedTask;
        }
        public Task<IReadOnlyList<StorageLocationSnapshot>> GetStorageLocationsByEndpointsAsync(Guid warehouseId, IReadOnlyCollection<Guid> endpointIds, CancellationToken cancellationToken = default) => throw new NotSupportedException();
        public Task<IReadOnlyList<ContainerVoucherSnapshot>> GetConfirmedVoucherLinesAsync(IReadOnlyCollection<Guid> containerIds, CancellationToken cancellationToken = default) => throw new NotSupportedException();
    }

    private static WaroTrans.WorkflowExecution.ValueObjects.StepInputBinding Constant(object value) => new()
    {
        SourceType = WaroTrans.BuildingBlocks.Enums.BindingSourceType.CONSTANT,
        ConstantValue = JsonSerializer.SerializeToElement(value)
    };

    /// <summary>Turns the first CHECK of the workflow into the given operation. Nothing runs after it until it passes.</summary>
    private async Task MakeCheckAsync(
        string operation,
        Dictionary<string, WaroTrans.WorkflowExecution.ValueObjects.StepInputBinding> inputs,
        int maxAttempts = 1,
        int backoffSeconds = 0,
        int timeoutSeconds = 0)
    {
        var workflowStep = await _db.WorkflowSteps.FirstAsync(w => w.StepKey == "CHECK_REQUEST");
        workflowStep.Config = new WaroTrans.WorkflowExecution.ValueObjects.WorkflowStepConfig { OperationCode = operation };
        workflowStep.InputBindings = inputs;
        workflowStep.MaxAttempts = maxAttempts;
        workflowStep.RetryBackoffSeconds = backoffSeconds;
        workflowStep.TimeoutSeconds = timeoutSeconds;
        await _db.SaveChangesAsync();
    }

    private Task MakeInventoryCheckAsync(int maxAttempts = 1, int backoffSeconds = 0, int timeoutSeconds = 0) =>
        MakeCheckAsync(
            nameof(CheckConditionCode.INVENTORY_AVAILABLE),
            new() { ["containerId"] = Constant(C1) },
            maxAttempts, backoffSeconds, timeoutSeconds);

    private async Task<WaroTrans.WorkflowExecution.Entities.JobStep> CheckStepAsync(Guid jobId)
    {
        var definition = await _db.WorkflowSteps.FirstAsync(w => w.StepKey == "CHECK_REQUEST");
        return await _db.JobSteps.FirstAsync(s => s.WorkflowStepId == definition.Id && s.JobTask.JobId == jobId);
    }

    private async Task MakeRetryDueAsync(Guid jobId)
    {
        var step = await CheckStepAsync(jobId);
        step.OutputValues = new Dictionary<string, JsonElement>(step.OutputValues)
        {
            [JobExecutionEngine.WaitUntilKey] = JsonSerializer.SerializeToElement(DateTimeOffset.UtcNow.AddSeconds(-1))
        };
        await _db.SaveChangesAsync();
    }

    [Theory]
    [InlineData(ContainerStatus.IN_TRANSIT, "container_in_transit")]
    [InlineData(ContainerStatus.HOLD, "container_hold")]
    [InlineData(ContainerStatus.ISSUED, "container_issued")]
    public async Task A_container_that_is_not_available_fails_the_check_and_nothing_moves(ContainerStatus status, string reason)
    {
        var jobId = await ProvisionAsync();
        await MakeInventoryCheckAsync();
        _warehouse.Set(C1, status);

        await Engine().StartAsync(jobId, null);

        var job = await _db.Jobs.SingleAsync(j => j.Id == jobId);
        Assert.Equal(JobStatus.FAILED, job.Status);
        Assert.Equal("check_failed_inventory_available", job.FailureCode);
        Assert.Contains(reason, job.FailureMessage);
        Assert.Empty(_fleet.Commands);
    }

    [Fact]
    public async Task An_unknown_container_fails_the_check()
    {
        var jobId = await ProvisionAsync();
        await MakeInventoryCheckAsync();

        await Engine().StartAsync(jobId, null);

        Assert.Contains("container_not_found", (await _db.Jobs.SingleAsync(j => j.Id == jobId)).FailureMessage);
        Assert.Empty(_fleet.Commands);
    }

    [Fact]
    public async Task A_stored_container_that_was_moved_away_from_the_source_fails_the_check()
    {
        var jobId = await ProvisionAsync();
        await MakeInventoryCheckAsync();
        var expected = Guid.NewGuid();
        var step = await CheckStepAsync(jobId);
        var task = await _db.JobTasks.SingleAsync(t => t.Id == step.JobTaskId);
        task.ContextValues = new Dictionary<string, JsonElement>(task.ContextValues)
        {
            ["source.storageLocationId"] = JsonSerializer.SerializeToElement(expected),
            ["source.levelNo"] = JsonSerializer.SerializeToElement(2)
        };
        await _db.SaveChangesAsync();
        _warehouse.Set(C1, ContainerStatus.STORED, Guid.NewGuid(), 2);

        await Engine().StartAsync(jobId, null);

        Assert.Contains("container_not_at_source", (await _db.Jobs.SingleAsync(j => j.Id == jobId)).FailureMessage);
        Assert.Empty(_fleet.Commands);
    }

    [Fact]
    public async Task A_stored_container_at_the_source_passes_and_the_job_moves_on()
    {
        var jobId = await ProvisionAsync();
        await MakeInventoryCheckAsync();
        var shelf = Guid.NewGuid();
        var step = await CheckStepAsync(jobId);
        var task = await _db.JobTasks.SingleAsync(t => t.Id == step.JobTaskId);
        task.ContextValues = new Dictionary<string, JsonElement>(task.ContextValues)
        {
            ["source.storageLocationId"] = JsonSerializer.SerializeToElement(shelf),
            ["source.levelNo"] = JsonSerializer.SerializeToElement(1)
        };
        await _db.SaveChangesAsync();
        _warehouse.Set(C1, ContainerStatus.STORED, shelf, 1);

        await Engine().StartAsync(jobId, null);

        Assert.Equal(JobStepStatus.COMPLETED, (await CheckStepAsync(jobId)).Status);
        Assert.Single(_fleet.Commands);
    }

    [Fact]
    public async Task A_container_on_another_live_job_fails_the_check()
    {
        var jobId = await ProvisionAsync();
        await MakeInventoryCheckAsync();
        _warehouse.Set(C1, ContainerStatus.STORED);
        var mine = await _db.Jobs.AsNoTracking().SingleAsync(j => j.Id == jobId);
        var other = new WaroTrans.WorkflowExecution.Entities.Job
        {
            Id = Guid.NewGuid(),
            JobNo = "JOB-OTHER",
            ProvisioningKey = "other",
            WorkflowId = mine.WorkflowId,
            MapVersionId = mine.MapVersionId,
            Status = JobStatus.RUNNING,
            ContextValues = new Dictionary<string, JsonElement>(),
            CreatedAt = DateTimeOffset.UtcNow
        };
        other.JobContainers.Add(new WaroTrans.WorkflowExecution.Entities.JobContainer
        {
            Id = Guid.NewGuid(),
            JobId = other.Id,
            TransportRequestId = Guid.NewGuid(),
            ContainerId = C1,
            Status = JobContainerStatus.ONBOARD,
            CreatedAt = DateTimeOffset.UtcNow,
            UpdatedAt = DateTimeOffset.UtcNow
        });
        _db.Jobs.Add(other);
        await _db.SaveChangesAsync();

        await Engine().StartAsync(jobId, null);

        Assert.Contains("container_on_another_job", (await _db.Jobs.SingleAsync(j => j.Id == jobId)).FailureMessage);
    }

    [Fact]
    public async Task A_check_waits_for_its_next_attempt_and_sees_the_change_made_meanwhile()
    {
        var jobId = await ProvisionAsync();
        await MakeInventoryCheckAsync(maxAttempts: 3, backoffSeconds: 3600);
        _warehouse.Set(C1, ContainerStatus.HOLD);

        await Engine().StartAsync(jobId, null);

        var waiting = await CheckStepAsync(jobId);
        Assert.Equal(JobStepStatus.WAITING, waiting.Status);
        Assert.Equal(1, waiting.OutputValues[JobExecutionEngine.CheckAttemptKey].GetInt32());
        Assert.Equal(JobStatus.RUNNING, (await _db.Jobs.SingleAsync(j => j.Id == jobId)).Status);
        Assert.Empty(_fleet.Commands);
        Assert.Equal(0, await Engine().WakeDueWaitStepsAsync()); // not due

        // The Container is released between the two attempts.
        _warehouse.Set(C1, ContainerStatus.STORED);
        await MakeRetryDueAsync(jobId);
        Assert.Equal(1, await Engine().WakeDueWaitStepsAsync());
        Assert.Equal(0, await Engine().WakeDueWaitStepsAsync()); // exactly once

        var done = await CheckStepAsync(jobId);
        Assert.Equal(JobStepStatus.COMPLETED, done.Status);
        Assert.Equal(2, done.OutputValues[JobExecutionEngine.CheckAttemptKey].GetInt32());
        Assert.Single(_fleet.Commands);
    }

    [Fact]
    public async Task A_check_that_uses_all_its_attempts_fails_and_a_timeout_stops_it_earlier()
    {
        var jobId = await ProvisionAsync();
        await MakeInventoryCheckAsync(maxAttempts: 2);
        _warehouse.Set(C1, ContainerStatus.HOLD);
        await Engine().StartAsync(jobId, null);
        await MakeRetryDueAsync(jobId);
        await Engine().WakeDueWaitStepsAsync();
        var job = await _db.Jobs.SingleAsync(j => j.Id == jobId);
        Assert.Equal(JobStatus.FAILED, job.Status);
        Assert.Equal("check_failed_inventory_available", job.FailureCode);
        Assert.Contains("after 2 attempts", job.FailureMessage);

        var timed = await ProvisionAsync();
        await MakeInventoryCheckAsync(maxAttempts: 5, timeoutSeconds: 60);
        await Engine().StartAsync(timed, null);
        var step = await CheckStepAsync(timed);
        step.OutputValues = new Dictionary<string, JsonElement>(step.OutputValues)
        {
            [JobExecutionEngine.WaitUntilKey] = JsonSerializer.SerializeToElement(DateTimeOffset.UtcNow.AddSeconds(-1)),
            [JobExecutionEngine.CheckFirstAttemptKey] = JsonSerializer.SerializeToElement(DateTimeOffset.UtcNow.AddMinutes(-2))
        };
        await _db.SaveChangesAsync();
        await Engine().WakeDueWaitStepsAsync();
        Assert.Equal("check_timeout", (await _db.Jobs.SingleAsync(j => j.Id == timed)).FailureCode);
        Assert.Empty(_fleet.Commands);
    }

    [Theory]
    [InlineData("EMPTY", null, false, true)]
    [InlineData("LOADED", null, false, false)]
    [InlineData("LOADED", null, true, true)]
    [InlineData("EMPTY", null, true, false)]
    [InlineData("LOADED", "C1", true, true)]
    [InlineData("LOADED", "C2", true, false)]
    public async Task Load_state_reads_the_confirmed_handovers(string expected, string? container, bool c1OnBoard, bool passes)
    {
        var jobId = await ProvisionAsync();
        var inputs = new Dictionary<string, WaroTrans.WorkflowExecution.ValueObjects.StepInputBinding>
        {
            ["robotId"] = Constant(_fleet.RobotId),
            ["expectedLoadState"] = Constant(expected)
        };
        if (container is not null)
        {
            inputs["containerId"] = Constant(container == "C1" ? C1 : C2);
        }

        await MakeCheckAsync(nameof(CheckConditionCode.LOAD_STATE), inputs);
        if (c1OnBoard)
        {
            (await _db.JobContainers.SingleAsync(c => c.JobId == jobId && c.ContainerId == C1)).Status = JobContainerStatus.ONBOARD;
            await _db.SaveChangesAsync();
        }

        await Engine().StartAsync(jobId, null);

        var step = await CheckStepAsync(jobId);
        Assert.Equal(passes ? JobStepStatus.COMPLETED : JobStepStatus.FAILED, step.Status);
        Assert.Equal("CONFIRMED_HANDOVER", step.OutputValues["loadStateSource"].GetString());
        if (!passes)
        {
            Assert.Equal("check_failed_load_state", (await _db.Jobs.SingleAsync(j => j.Id == jobId)).FailureCode);
            Assert.Empty(_fleet.Commands);
        }
    }

    private sealed class RecordingIssueReporter(Exception? failWith = null) : IIssueReporter
    {
        public List<StepIssueDraft> Drafts { get; } = [];
        public Guid IssueId { get; } = Guid.NewGuid();

        public Task<Guid> ReportFromStepAsync(StepIssueDraft draft, CancellationToken cancellationToken = default)
        {
            if (failWith is not null) throw failWith;
            Drafts.Add(draft);
            return Task.FromResult(IssueId);
        }

        public List<SystemIssueDraft> SystemDrafts { get; } = [];

        public List<ContainerProblemDraft> ContainerDrafts { get; } = [];

        public Task<Guid> ReportContainerProblemAsync(ContainerProblemDraft draft, CancellationToken cancellationToken = default)
        {
            if (failWith is not null) throw failWith;
            ContainerDrafts.Add(draft);
            return Task.FromResult(IssueId);
        }

        public Task<Guid> ReportAsync(SystemIssueDraft draft, CancellationToken cancellationToken = default)
        {
            if (failWith is not null) throw failWith;
            SystemDrafts.Add(draft);
            return Task.FromResult(IssueId);
        }
    }

    private JobExecutionEngine EngineWith(IIssueReporter reporter, IContainerHolds? holds = null) =>
        new(_db, _fleet, _navigation, _requests, new StepInputResolver(), _events, NullLogger<JobExecutionEngine>.Instance,
            issueReporter: reporter, warehouse: _warehouse, containerHolds: holds);

    private sealed class RecordingHolds : IContainerHolds
    {
        public List<ContainerHoldRequest> Holds { get; } = [];

        public Task<ContainerHoldSnapshot> HoldAsync(ContainerHoldRequest request, CancellationToken cancellationToken = default)
        {
            Holds.Add(request);
            return Task.FromResult(new ContainerHoldSnapshot(request.ContainerId, "CTN", "HOLD", request.ReasonCode, request.IssueId,
                DateTimeOffset.UtcNow, null, null, request.AtEndpointId, null));
        }

        public Task<ContainerHoldSnapshot> ReleaseAsync(ContainerReleaseRequest request, CancellationToken cancellationToken = default) =>
            throw new NotSupportedException();

        public Task<ContainerHoldSnapshot?> GetAsync(Guid containerId, CancellationToken cancellationToken = default) =>
            Task.FromResult<ContainerHoldSnapshot?>(null);
    }

    /// <summary>Turns the HUMAN step that is waiting now into a REPORT_ISSUE step.</summary>
    private async Task<Guid> WaitingReportIssueStepAsync(Guid jobId)
    {
        var stepId = await CurrentStepIdAsync(jobId);
        var step = await _db.JobSteps.SingleAsync(s => s.Id == stepId);
        var workflowStep = await _db.WorkflowSteps.SingleAsync(w => w.Id == step.WorkflowStepId);
        workflowStep.Config = new WaroTrans.WorkflowExecution.ValueObjects.WorkflowStepConfig
        {
            OperationCode = nameof(HumanActionCode.REPORT_ISSUE)
        };
        await _db.SaveChangesAsync();
        return stepId;
    }

    [Fact]
    public async Task Report_issue_step_opens_an_issue_before_it_completes()
    {
        var jobId = await ProvisionAsync();
        await Engine().StartAsync(jobId, null);
        await RobotResultAsync(_fleet.Commands[^1].JobStepId);
        var stepId = await WaitingReportIssueStepAsync(jobId);
        var reporter = new RecordingIssueReporter();

        await EngineWith(reporter).ConfirmHumanStepAsync(stepId, null, HumanConfirmationSource.StaffApp(_staff, "Box crushed"));

        var draft = Assert.Single(reporter.Drafts);
        Assert.Equal(stepId, draft.JobStepId);
        Assert.Equal("Box crushed", draft.Description);
        Assert.Equal(_staff, draft.ReportedBy);
        var step = await _db.JobSteps.SingleAsync(s => s.Id == stepId);
        Assert.Equal(JobStepStatus.COMPLETED, step.Status);
        Assert.Equal(reporter.IssueId, step.OutputValues["issueId"].GetGuid());
    }

    [Fact]
    public async Task Report_issue_step_stays_waiting_when_the_issue_cannot_be_opened()
    {
        var jobId = await ProvisionAsync();
        await Engine().StartAsync(jobId, null);
        await RobotResultAsync(_fleet.Commands[^1].JobStepId);
        var stepId = await WaitingReportIssueStepAsync(jobId);

        await Assert.ThrowsAsync<InvalidOperationException>(() =>
            EngineWith(new RecordingIssueReporter(new InvalidOperationException("mongo down")))
                .ConfirmHumanStepAsync(stepId, null, HumanConfirmationSource.StaffApp(_staff)));

        Assert.Equal(JobStepStatus.WAITING, (await _db.JobSteps.SingleAsync(s => s.Id == stepId)).Status);
    }

    [Fact]
    public async Task Confirming_the_wrong_container_is_rejected()
    {
        var jobId = await ProvisionAsync();
        await Engine().StartAsync(jobId, null);
        await RobotResultAsync(_fleet.Commands[^1].JobStepId);
        var waiting = await CurrentStepIdAsync(jobId);

        var ex = await Assert.ThrowsAsync<DomainValidationException>(() =>
            Engine().ConfirmHumanStepAsync(waiting, C2, HumanConfirmationSource.StaffApp(_staff)));

        Assert.Equal("handover_container_mismatch", ex.Code);
        Assert.Equal(JobStepStatus.WAITING, (await _db.JobSteps.FindAsync(waiting))!.Status);
    }

    [Fact]
    public async Task Confirming_a_step_that_is_not_waiting_is_rejected()
    {
        var jobId = await ProvisionAsync();
        await Engine().StartAsync(jobId, null);

        var current = await CurrentStepIdAsync(jobId);
        var ex = await Assert.ThrowsAsync<ConflictException>(() =>
            Engine().ConfirmHumanStepAsync(current, C1, HumanConfirmationSource.StaffApp(_staff)));

        Assert.Equal("job_step_not_waiting", ex.Code);
    }

    [Fact]
    public async Task Low_battery_fails_the_check_and_the_job()
    {
        var jobId = await ProvisionAsync();
        _fleet.Battery = 10m;

        await Engine().StartAsync(jobId, null);

        var job = await _db.Jobs.Include(j => j.JobContainers).SingleAsync(j => j.Id == jobId);
        Assert.Equal(JobStatus.FAILED, job.Status);
        Assert.Equal("check_failed_battery_min", job.FailureCode);
        Assert.Empty(_fleet.Commands);
        Assert.All(job.JobContainers, c => Assert.Equal(JobContainerStatus.FAILED, c.Status));
    }

    [Fact]
    public async Task Inactive_request_fails_the_request_check()
    {
        var jobId = await ProvisionAsync();
        _requests.Status = "CANCELLED";

        await Engine().StartAsync(jobId, null);

        var job = await _db.Jobs.SingleAsync(j => j.Id == jobId);
        Assert.Equal(JobStatus.FAILED, job.Status);
        Assert.Equal("check_failed_request_active", job.FailureCode);
    }

    [Fact]
    public async Task Failed_navigation_fails_the_job_by_default_policy()
    {
        var jobId = await ProvisionAsync();
        await Engine().StartAsync(jobId, null);

        await RobotResultAsync(_fleet.Commands[^1].JobStepId, "FAILED");

        var job = await _db.Jobs.SingleAsync(j => j.Id == jobId);
        Assert.Equal(JobStatus.FAILED, job.Status);
        Assert.Single(_fleet.Commands);
    }

    [Fact]
    public async Task Start_requires_a_free_robot_on_the_job_map()
    {
        var jobId = await ProvisionAsync();
        _fleet.Robots.Clear();

        var ex = await Assert.ThrowsAsync<ConflictException>(() => Engine().StartAsync(jobId, null));

        Assert.Equal("no_robot_available", ex.Code);
    }

    [Fact]
    public async Task Start_with_robot_on_another_map_is_rejected()
    {
        var jobId = await ProvisionAsync();
        var other = _fleet.AddRobot(Guid.NewGuid());

        var ex = await Assert.ThrowsAsync<DomainValidationException>(() => Engine().StartAsync(jobId, other));

        Assert.Equal("robot_map_mismatch", ex.Code);
    }

    // ------------------------------------------------------------------ multi-robot trips

    /// <summary>One request of <paramref name="containers"/> containers, all from A to D: trips of at most 3.</summary>
    private async Task<List<Guid>> ProvisionTripsAsync(int containers)
    {
        var workflowId = (await _db.Workflows.AsNoTracking().FirstAsync()).Id;
        var snapshot = new TransportRequestExecutionSnapshot(
            Guid.NewGuid(), Guid.NewGuid(), _mapVersionId, workflowId, 1, new Dictionary<string, JsonElement>(),
            Enumerable.Range(1, containers)
                .Select(i => new TransportRequestDetailSnapshot(Guid.NewGuid(), i, Guid.NewGuid(), null, A, null, null, D, null))
                .ToList());
        var result = await new JobRuntimeProvisioner(_db, new FakeJobCodeGenerator())
            .ProvisionAsync(snapshot, new CollectThenDeliverJobBatchPlanner().Plan(snapshot));
        return result.Jobs.Select(j => j.JobId).ToList();
    }

    /// <summary>Plays robot and staff until the Job is no longer RUNNING: every MOVE arrives, every person confirms.</summary>
    private async Task DriveToCompletionAsync(Guid jobId)
    {
        for (var guard = 0; guard < 60; guard++)
        {
            _db.ChangeTracker.Clear();
            var job = await _db.Jobs.Include(j => j.JobTasks).ThenInclude(t => t.JobSteps).AsNoTracking().SingleAsync(j => j.Id == jobId);
            if (job.Status != JobStatus.RUNNING)
            {
                return;
            }

            var step = job.JobTasks.OrderBy(t => t.SequenceNo).SelectMany(t => t.JobSteps.OrderBy(x => x.SequenceNo))
                .First(x => x.Status is not (JobStepStatus.COMPLETED or JobStepStatus.SKIPPED));
            if (step.StepType == StepType.MOVE && step.Status == JobStepStatus.EXECUTING)
            {
                var command = _fleet.Commands.Last(c => c.JobStepId == step.Id);
                await ResultHandler().HandleAsync(new RobotCommandLifecycleChanged(
                    command.CommandId, command.RobotId, "RBT-SIM", "NAVIGATE_TO_POSE", "COMPLETED", null, step.Id, "SUCCEEDED", null,
                    RobotCommandLifecycleChanged.Phases.Result));
            }
            else if (step.StepType == StepType.HUMAN_INTERACTION && step.Status == JobStepStatus.WAITING)
            {
                await Engine().ConfirmHumanStepAsync(step.Id, step.ResolvedInputs["containerId"].GetGuid(), HumanConfirmationSource.StaffApp(_staff));
            }
            else
            {
                throw new InvalidOperationException($"Job stuck at a {step.StepType} step in {step.Status}.");
            }
        }

        throw new InvalidOperationException("Job did not finish.");
    }

    private async Task<Job> JobAsync(Guid id)
    {
        _db.ChangeTracker.Clear();
        return await _db.Jobs.AsNoTracking().Include(j => j.JobContainers).SingleAsync(j => j.Id == id);
    }

    private static Guid? RobotOf(Job job) =>
        job.ContextValues.TryGetValue(JobExecutionEngine.AssignedRobotKey, out var v) ? v.GetGuid() : null;

    [Fact]
    public async Task One_robot_carries_seven_containers_in_three_trips_one_after_the_other()
    {
        await ProvisionAsync();
        var trips = await ProvisionTripsAsync(7);
        Assert.Equal(3, trips.Count);
        await Engine().EnqueueAsync(trips[0]);

        Assert.Equal(1, await Queue().TickAsync());
        Assert.Equal(JobStatus.RUNNING, (await JobAsync(trips[0])).Status);
        foreach (var waiting in trips.Skip(1))
        {
            Assert.Equal(JobStatus.QUEUED, (await JobAsync(waiting)).Status); // the rest wait in the queue
        }

        for (var i = 0; i < trips.Count; i++)
        {
            Assert.Equal(JobStatus.RUNNING, (await JobAsync(trips[i])).Status);
            await DriveToCompletionAsync(trips[i]);
            Assert.Equal(JobStatus.COMPLETED, (await JobAsync(trips[i])).Status);
            Assert.Equal(i < trips.Count - 1 ? 1 : 0, await Queue().TickAsync()); // the same robot takes the next trip
        }

        var done = new List<Job>();
        foreach (var trip in trips)
        {
            done.Add(await JobAsync(trip));
        }

        Assert.All(done, j => Assert.Equal(_fleet.RobotId, RobotOf(j)));
        Assert.Equal([3, 3, 1], done.Select(j => j.JobContainers.Count));
        Assert.All(done.SelectMany(j => j.JobContainers), c => Assert.Equal(JobContainerStatus.DELIVERED, c.Status));
    }

    [Fact]
    public async Task A_robot_that_becomes_free_takes_the_waiting_trip_while_the_first_robot_is_still_busy()
    {
        await ProvisionAsync();
        var trips = await ProvisionTripsAsync(5);
        await Engine().EnqueueAsync(trips[0]);
        await Queue().TickAsync();
        var waiting = await JobAsync(trips[1]);
        Assert.Equal(JobStatus.QUEUED, waiting.Status);
        Assert.Contains("robots_taken", waiting.BlockingReason);

        var second = _fleet.AddRobot(_mapVersionId); // put in service, or done with other work

        Assert.Equal(1, await Queue().TickAsync());
        Assert.Equal(second, RobotOf(await JobAsync(trips[1])));
        Assert.Equal(_fleet.RobotId, RobotOf(await JobAsync(trips[0])));
        Assert.Equal(second, _fleet.Commands[^1].RobotId);
        Assert.Equal(1.0, _fleet.Commands[^1].X); // to the pickup A
    }

    [Theory]
    [InlineData(StepFailurePolicy.PAUSE_FOR_OPERATOR)] // the standard workflows
    [InlineData(StepFailurePolicy.REQUEST_REASSIGN)]
    [InlineData(StepFailurePolicy.FAIL_JOB)]           // the INBOUND workflow in the dev database
    public async Task A_trip_whose_robot_went_offline_on_the_way_with_nothing_on_board_is_taken_by_the_other_robot(StepFailurePolicy policy)
    {
        var jobId = await ProvisionAsync();
        foreach (var step in await _db.WorkflowSteps.Where(s => s.StepType == StepType.MOVE).ToListAsync())
        {
            step.OnFailure = policy;
        }

        await _db.SaveChangesAsync();
        var lost = _fleet.RobotId;
        await Engine().StartAsync(jobId, null);
        await RobotOfflineAsync();
        SetRobot(r => r with { IsOnline = false });
        var second = _fleet.AddRobot(_mapVersionId);

        Assert.Equal(1, await Queue().TickAsync());

        var job = await JobAsync(jobId);
        Assert.Equal(JobStatus.RUNNING, job.Status);
        Assert.Equal(second, RobotOf(job));
        Assert.Null(job.FailureCode);
        Assert.Equal(second, _fleet.Commands[^1].RobotId);
        Assert.Equal(1.0, _fleet.Commands[^1].X);
        var assignments = await _db.JobRobotAssignments.AsNoTracking().Where(a => a.JobId == jobId).OrderBy(a => a.StartedAt).ToListAsync();
        Assert.Equal([lost, second], assignments.Select(a => a.RobotId));
        Assert.NotNull(assignments[0].EndedAt);
        Assert.Null(assignments[1].EndedAt);
        Assert.Contains(_events.Of<JobStatusChanged>(), e => e.Status == "QUEUED" && e.FailureCode == JobExecutionEngine.RequeuedAfterRobotLost);
    }

    [Fact]
    public async Task A_robot_lost_while_waiting_at_the_pickup_hands_the_trip_over_and_the_next_robot_drives_there_first()
    {
        var jobId = await ProvisionAsync();
        await Engine().StartAsync(jobId, null);
        await RobotResultAsync(_fleet.Commands[^1].JobStepId); // at A, waiting for a person, no command in flight
        SetRobot(r => r with { IsOnline = false, LastTelemetryAt = DateTimeOffset.UtcNow.AddMinutes(-5) });
        Assert.Equal(1, await Engine().HandleOfflineRobotsAsync());
        Assert.Equal(JobStatus.REASSIGNING, (await JobAsync(jobId)).Status);
        var second = _fleet.AddRobot(_mapVersionId);

        Assert.Equal(1, await Queue().TickAsync());

        Assert.Equal(second, RobotOf(await JobAsync(jobId)));
        Assert.Equal(second, _fleet.Commands[^1].RobotId);
        Assert.Equal(1.0, _fleet.Commands[^1].X); // drives to A again before staff are asked
        await DriveToCompletionAsync(jobId);
        Assert.Equal(JobStatus.COMPLETED, (await JobAsync(jobId)).Status);
    }

    [Fact]
    public async Task A_late_cancel_or_navigate_result_never_completes_a_trip_that_went_back_to_the_queue()
    {
        var jobId = await ProvisionAsync();
        await Engine().StartAsync(jobId, null);
        var move = _fleet.Commands[^1];
        await RobotOfflineAsync();
        SetRobot(r => r with { IsOnline = false });
        Assert.Equal(1, await Engine().RequeueTripsOfLostRobotsAsync());

        // The robot comes back still driving its old goal: the backend CANCELs it, and the old NAVIGATE ends too.
        foreach (var (type, id) in new[] { ("CANCEL", Guid.NewGuid()), ("NAVIGATE_TO_POSE", move.CommandId) })
        {
            await ResultHandler().HandleAsync(new RobotCommandLifecycleChanged(
                id, _fleet.RobotId, "RBT-SIM-01", type, "COMPLETED", null, move.JobStepId, "SUCCEEDED", null,
                RobotCommandLifecycleChanged.Phases.Result));
        }

        var step = await _db.JobSteps.AsNoTracking().SingleAsync(s => s.Id == move.JobStepId);
        Assert.Equal(JobStepStatus.PENDING, step.Status);
        Assert.Equal(JobStatus.QUEUED, (await JobAsync(jobId)).Status);
    }

    [Fact]
    public async Task Cargo_on_a_lost_robot_is_never_handed_to_another_robot_by_the_queue()
    {
        var jobId = await JobOnTheWayWithCargoAsync();
        await RobotOfflineAsync();
        SetRobot(r => r with { IsOnline = false });
        _fleet.AddRobot(_mapVersionId);

        Assert.Equal(0, await Queue().TickAsync());

        var job = await JobAsync(jobId);
        Assert.Equal(JobStatus.RECOVERY_REQUIRED, job.Status);
        Assert.Equal(_fleet.RobotId, RobotOf(job));
    }

    [Fact]
    public async Task With_auto_requeue_off_a_lost_trip_waits_for_an_operator()
    {
        var jobId = await ProvisionAsync();
        await Engine().StartAsync(jobId, null);
        await RobotOfflineAsync();
        SetRobot(r => r with { IsOnline = false });
        _fleet.AddRobot(_mapVersionId);
        var engine = new JobExecutionEngine(_db, _fleet, _navigation, _requests, new StepInputResolver(), _events,
            NullLogger<JobExecutionEngine>.Instance, warehouse: _warehouse,
            recoveryOptions: Microsoft.Extensions.Options.Options.Create(new RecoveryOptions { AutoRequeueWithoutCargo = false }));

        Assert.Equal(0, await engine.RequeueTripsOfLostRobotsAsync());
        Assert.NotEqual(JobStatus.QUEUED, (await JobAsync(jobId)).Status);
    }

    // ------------------------------------------------------------------ resume

    [Fact]
    public async Task Resume_after_robot_offline_continues_from_the_failed_move_on_the_same_robot()
    {
        var jobId = await ProvisionAsync();
        await MovesRequestReassignAsync();
        await Engine().StartAsync(jobId, null);
        await RobotOfflineAsync();
        Assert.Equal(JobStatus.REASSIGNING, (await _db.Jobs.SingleAsync(j => j.Id == jobId)).Status);

        await Engine().ResumeAsync(jobId, null, isAdministrator: true);

        var job = await _db.Jobs.SingleAsync(j => j.Id == jobId);
        Assert.Equal(JobStatus.RUNNING, job.Status);
        Assert.Null(job.FailureCode);
        var steps = await StepsAsync(jobId);
        Assert.Equal(JobStepStatus.EXECUTING, steps.First(s => s.Key == "MOVE_PICKUP").Status);
        Assert.All(steps.Where(s => s.Key.StartsWith("CHECK_") && s.Key != "CHECK_DEST_ENDPOINT"),
            s => Assert.Equal(JobStepStatus.COMPLETED, s.Status));
        Assert.Equal(2, _fleet.Commands.Count);                       // the same MOVE sent once more
        Assert.Equal(_fleet.RobotId, _fleet.Commands[^1].RobotId);
        Assert.Equal(1.0, _fleet.Commands[^1].X);
    }

    [Fact]
    public async Task Late_result_of_the_superseded_command_does_not_complete_the_resumed_move()
    {
        var jobId = await ProvisionAsync();
        await MovesRequestReassignAsync();
        await Engine().StartAsync(jobId, null);
        var (_, _, _, moveStepId, oldCommand) = _fleet.Commands[0];
        await RobotOfflineAsync();
        await Engine().ResumeAsync(jobId, null, isAdministrator: true);

        await RobotResultAsync(moveStepId, commandId: oldCommand);    // the robot only lost Wi-Fi, old goal finished
        Assert.Equal(JobStepStatus.EXECUTING, (await StepsAsync(jobId)).First(s => s.Key == "MOVE_PICKUP").Status);

        await RobotResultAsync(moveStepId);                          // the resumed command
        Assert.Equal(JobStepStatus.WAITING, (await StepsAsync(jobId)).First(s => s.Key == "PICKUP_CONFIRM").Status);
    }

    [Fact]
    public async Task Operator_pause_stops_the_robot_and_resume_sends_a_new_move()
    {
        var jobId = await ProvisionAsync();
        await Engine().StartAsync(jobId, null);
        var (_, _, _, moveStepId, oldCommand) = _fleet.Commands[0];
        var operatorId = Guid.NewGuid();

        await Engine().PauseAsync(jobId, "pallet in the aisle", operatorId);

        var job = await _db.Jobs.SingleAsync(j => j.Id == jobId);
        Assert.Equal(JobStatus.PAUSED, job.Status);
        Assert.Equal(JobExecutionEngine.OperatorPausedCode, job.FailureCode);
        Assert.Equal(operatorId, job.OperatorPausedBy);
        Assert.NotNull(job.OperatorPausedAt);
        Assert.Equal((_fleet.RobotId, "PAUSE"), Assert.Single(_fleet.Stops));
        Assert.Equal(JobStepStatus.PENDING, (await StepsAsync(jobId)).First(s => s.Key == "MOVE_PICKUP").Status);

        // The robot cancels its goal: that CANCELED result belongs to the superseded command and changes nothing.
        await RobotResultAsync(moveStepId, outcome: "CANCELED", commandId: oldCommand);
        Assert.Equal(JobStatus.PAUSED, (await _db.Jobs.SingleAsync(j => j.Id == jobId)).Status);

        // A different Staff account cannot lift the hold and a failed readiness check leaves it in place.
        SetRobot(r => r with { MotionHeld = true });
        var denied = await Assert.ThrowsAsync<AppException>(() => Engine().ResumeAsync(jobId, null, actor: Guid.NewGuid()));
        Assert.Equal("job_pause_owner_required", denied.Code);
        SetRobot(r => r with { IsOnline = false });
        var offline = await Assert.ThrowsAsync<ConflictException>(() => Engine().ResumeAsync(jobId, null, actor: operatorId));
        Assert.Equal("robot_not_available", offline.Code);
        Assert.Empty(_fleet.Resumes);

        SetRobot(r => r with { IsOnline = true });
        await Engine().ResumeAsync(jobId, null, actor: operatorId);

        Assert.Equal([_fleet.RobotId], _fleet.Resumes);
        Assert.Equal(2, _fleet.Commands.Count);
        Assert.NotEqual(oldCommand, _fleet.Commands[^1].CommandId);
        Assert.Equal(JobStatus.RUNNING, (await _db.Jobs.SingleAsync(j => j.Id == jobId)).Status);
        Assert.Null(job.OperatorPausedBy);
        Assert.Null(job.OperatorPausedAt);
    }

    [Fact]
    public async Task Only_a_running_job_can_be_paused()
    {
        var jobId = await ProvisionAsync();

        var ex = await Assert.ThrowsAsync<ConflictException>(() => Engine().PauseAsync(jobId, null, Guid.NewGuid()));

        Assert.Equal("job_not_running", ex.Code);
        Assert.Empty(_fleet.Stops);
    }

    [Fact]
    public async Task A_blank_pause_reason_does_not_stop_the_robot()
    {
        var jobId = await ProvisionAsync();
        await Engine().StartAsync(jobId, null);

        var error = await Assert.ThrowsAsync<DomainValidationException>(
            () => Engine().PauseAsync(jobId, "  ", Guid.NewGuid()));

        Assert.Equal("job_pause_reason_required", error.Code);
        Assert.Empty(_fleet.Stops);
        Assert.Equal(JobStatus.RUNNING, (await _db.Jobs.SingleAsync(j => j.Id == jobId)).Status);
    }

    [Fact]
    public async Task A_held_robot_cannot_start_a_job()
    {
        var jobId = await ProvisionAsync();
        SetRobot(r => r with { MotionHeld = true });

        var ex = await Assert.ThrowsAsync<ConflictException>(() => Engine().StartAsync(jobId, _fleet.RobotId));

        Assert.Equal("robot_motion_held", ex.Code);
    }

    [Fact]
    public async Task Resume_drives_back_to_the_stop_when_the_robot_came_back_elsewhere()
    {
        var jobId = await ProvisionAsync();
        await Engine().StartAsync(jobId, null);
        await RobotResultAsync(_fleet.Commands[^1].JobStepId);       // at A
        await Engine().ConfirmHumanStepAsync(await CurrentStepIdAsync(jobId), C1, HumanConfirmationSource.StaffApp(_staff));
        await PauseAsync(jobId);                                     // e.g. offline while Staff loads C2
        SetRobot(r => r with { PoseX = 5.0, PoseY = 2.0 });          // rebooted / pushed 4 m away

        await Engine().ResumeAsync(jobId, null, isAdministrator: true);

        var steps = await StepsAsync(jobId);
        Assert.Equal(JobStepStatus.EXECUTING, steps.First(s => s.Key == "MOVE_PICKUP").Status);
        Assert.Equal([JobStepStatus.COMPLETED, JobStepStatus.PENDING],
            steps.Where(s => s.Key == "PICKUP_CONFIRM").Select(s => s.Status).Take(2));
        Assert.Equal(2, _fleet.Commands.Count);
        Assert.Equal((1.0, 2.0), (_fleet.Commands[^1].X, _fleet.Commands[^1].Y)); // back to A, not on to D

        await RobotResultAsync(_fleet.Commands[^1].JobStepId);
        Assert.Equal(C2, await WaitingContainerAsync(jobId));        // only C2 is asked again
    }

    [Fact]
    public async Task Resume_at_the_stop_asks_staff_again_without_moving()
    {
        var jobId = await ProvisionAsync();
        await Engine().StartAsync(jobId, null);
        await RobotResultAsync(_fleet.Commands[^1].JobStepId);
        await PauseAsync(jobId);
        SetRobot(r => r with { PoseX = 1.05, PoseY = 2.0 });         // still within tolerance of A

        await Engine().ResumeAsync(jobId, null, isAdministrator: true);

        Assert.Single(_fleet.Commands);
        Assert.Equal(C1, await WaitingContainerAsync(jobId));
    }

    [Fact]
    public async Task Resume_is_refused_for_a_running_job()
    {
        var jobId = await ProvisionAsync();
        await Engine().StartAsync(jobId, null);

        var ex = await Assert.ThrowsAsync<ConflictException>(() => Engine().ResumeAsync(jobId, null, isAdministrator: true));

        Assert.Equal("job_not_resumable", ex.Code);
    }

    [Theory]
    [InlineData("not_localized", "robot_not_localized")]
    [InlineData("stale", "robot_telemetry_stale")]
    public async Task Resume_needs_a_localized_robot_with_fresh_telemetry(string robotState, string code)
    {
        var jobId = await ProvisionAsync();
        await MovesRequestReassignAsync();
        await Engine().StartAsync(jobId, null);
        await RobotOfflineAsync();
        SetRobot(r => robotState == "stale"
            ? r with { LastTelemetryAt = DateTimeOffset.UtcNow.AddMinutes(-2) }
            : r with { LocalizationStatus = LocalizationStatus.LOST });

        var ex = await Assert.ThrowsAsync<ConflictException>(() => Engine().ResumeAsync(jobId, null, isAdministrator: true));

        Assert.Equal(code, ex.Code);
        Assert.Equal(JobStatus.REASSIGNING, (await _db.Jobs.SingleAsync(j => j.Id == jobId)).Status);
    }

    [Fact]
    public async Task Resume_on_another_robot_with_containers_onboard_needs_payload_recovery()
    {
        var jobId = await JobOnTheWayWithCargoAsync();
        await PauseOperationalAsync(jobId);
        var other = _fleet.AddRobot(_mapVersionId);

        var ex = await Assert.ThrowsAsync<ConflictException>(() => Engine().ResumeAsync(jobId, other, isAdministrator: true));

        Assert.Equal("payload_recovery_required", ex.Code);
    }

    /// <summary>Both containers picked up, driving to D.</summary>
    private async Task<Guid> JobOnTheWayWithCargoAsync(bool reassignPolicy = true)
    {
        var jobId = await ProvisionAsync();
        if (reassignPolicy)
        {
            await MovesRequestReassignAsync();
        }

        await Engine().StartAsync(jobId, null);
        await RobotResultAsync(_fleet.Commands[^1].JobStepId);
        await Engine().ConfirmHumanStepAsync(await CurrentStepIdAsync(jobId), C1, HumanConfirmationSource.StaffApp(_staff));
        await Engine().ConfirmHumanStepAsync(await CurrentStepIdAsync(jobId), C2, HumanConfirmationSource.StaffApp(_staff));
        return jobId;
    }

    private async Task PauseOperationalAsync(Guid jobId)
    {
        var job = await _db.Jobs.SingleAsync(j => j.Id == jobId);
        job.Status = JobStatus.PAUSED;
        await _db.SaveChangesAsync();
    }

    private Guid RecoveryEndpoint()
    {
        var id = Guid.NewGuid();
        _navigation.Poses[id] = new EndpointPoseSnapshot(id, _mapVersionId, "EP-SAFE", 5.0, 5.0, 0.0, true);
        return id;
    }

    [Theory]
    [InlineData(true)]
    [InlineData(false)]
    public async Task A_robot_that_fails_with_cargo_opens_recovery_whatever_the_policy(bool reassignPolicy)
    {
        var jobId = await JobOnTheWayWithCargoAsync(reassignPolicy);
        var reporter = new RecordingIssueReporter();

        await new RobotCommandLifecycleJobStepHandler(_db, EngineWith(reporter), _events, NullLogger<RobotCommandLifecycleJobStepHandler>.Instance)
            .HandleAsync(new RobotCommandLifecycleChanged(
                _fleet.Commands[^1].CommandId, _fleet.RobotId, "RBT-SIM-01", "NAVIGATE_TO_POSE", "FAILED",
                null, _fleet.Commands[^1].JobStepId, null, "robot_offline", RobotCommandLifecycleChanged.Phases.OfflineAbort));

        // Lost with cargo: held for the robot first (a short outage is no breakdown), no recovery yet.
        Assert.Equal(JobStatus.PAUSED, (await JobAsync(jobId)).Status);
        Assert.False(await _db.JobRecoveryCases.AnyAsync(c => c.JobId == jobId));
        // Still silent after the grace period: the payload recovery opens.
        SetRobot(r => r with { IsOnline = false, LastTelemetryAt = DateTimeOffset.UtcNow.AddMinutes(-5) });
        Assert.Equal(1, await EngineWith(reporter).HandleOfflineRobotsAsync());

        var job = await _db.Jobs.Include(j => j.JobContainers).SingleAsync(j => j.Id == jobId);
        Assert.Equal(JobStatus.RECOVERY_REQUIRED, job.Status);
        Assert.Null(job.CompletedAt);
        Assert.All(job.JobContainers, c => Assert.Equal(JobContainerStatus.ONBOARD, c.Status));
        var recovery = await _db.JobRecoveryCases.SingleAsync(c => c.JobId == jobId);
        Assert.Equal(_fleet.RobotId, recovery.FromRobotId);
        Assert.Equal(2, recovery.ContainerIds.Count);
        Assert.Equal($"payload-recovery:{jobId}:{recovery.Id}", Assert.Single(reporter.SystemDrafts).SourceKey);
        Assert.Equal(RecoveryPhases.AssessmentRequired, recovery.Phase);

        // Still the Job's robot, and busy: nothing else may take it while it may hold cargo.
        Assert.Equal(_fleet.RobotId, (await _db.JobRobotAssignments.SingleAsync(a => a.JobId == jobId && a.EndedAt == null)).RobotId);
        var ordinary = await Assert.ThrowsAsync<ConflictException>(() => Engine().ResumeAsync(jobId, null, isAdministrator: true));
        Assert.Equal("job_not_resumable", ordinary.Code);
    }

    [Fact]
    public async Task A_robot_back_online_after_a_short_outage_goes_on_with_its_cargo_without_a_recovery()
    {
        // Sim 2026-11-30: a 5 s heartbeat gap aborted the NAVIGATE and opened a payload recovery at once.
        var jobId = await JobOnTheWayWithCargoAsync();
        var commands = _fleet.Commands.Count;
        await RobotLostAsync();
        Assert.Equal(JobStatus.PAUSED, (await JobAsync(jobId)).Status);

        // Not back yet: nothing happens.
        SetRobot(r => r with { IsOnline = false, LastTelemetryAt = DateTimeOffset.UtcNow.AddSeconds(-30) });
        Assert.Equal(0, await Engine().ResumeJobsOfReconnectedRobotsAsync());

        // Back: the trip goes on by itself on the same robot, the cargo still ONBOARD, no recovery case.
        SetRobot(r => r with { IsOnline = true, LastTelemetryAt = DateTimeOffset.UtcNow });
        foreach (var lost in await _db.JobSteps.Where(st => st.ErrorCode == "robot_offline").ToListAsync())
        {
            lost.CompletedAt = DateTimeOffset.UtcNow.AddSeconds(-10);
        }

        await _db.SaveChangesAsync();
        Assert.Equal(1, await Engine().ResumeJobsOfReconnectedRobotsAsync());
        var job = await _db.Jobs.Include(j => j.JobContainers).SingleAsync(j => j.Id == jobId);
        Assert.Equal(JobStatus.RUNNING, job.Status);
        Assert.All(job.JobContainers, c => Assert.Equal(JobContainerStatus.ONBOARD, c.Status));
        Assert.False(await _db.JobRecoveryCases.AnyAsync(c => c.JobId == jobId));
        Assert.True(_fleet.Commands.Count > commands, "a new NAVIGATE went out");
    }

    [Fact]
    public async Task Cargo_moves_to_a_second_robot_only_after_it_arrived_and_a_person_confirmed_and_the_same_job_goes_on()
    {
        var jobId = await JobOnTheWayWithCargoAsync();
        var first = _fleet.RobotId;
        var movesBefore = await _db.JobTasks.CountAsync(t => t.JobId == jobId);
        await RobotOfflineAsync();
        var second = _fleet.AddRobot(_mapVersionId);
        var safe = RecoveryEndpoint();

        var notYet = await Assert.ThrowsAsync<ConflictException>(() => Engine().ConfirmRecoveryTransferAsync(jobId, [C1, C2], _staff, null));
        Assert.Equal("recovery_no_target", notYet.Code);
        var same = await Assert.ThrowsAsync<DomainValidationException>(() => Engine().AssignRecoveryRobotAsync(jobId, first, safe));
        Assert.Equal("recovery_same_robot", same.Code);

        await Engine().AssignRecoveryRobotAsync(jobId, second, safe);

        var sent = _fleet.Commands[^1];
        Assert.Equal(second, sent.RobotId);
        Assert.Equal(5.0, sent.X);
        // The Job still belongs to the first robot.
        Assert.Equal(first, (await _db.JobRobotAssignments.SingleAsync(a => a.JobId == jobId && a.EndedAt == null)).RobotId);
        var early = await Assert.ThrowsAsync<ConflictException>(() => Engine().ConfirmRecoveryTransferAsync(jobId, [C1, C2], _staff, null));
        Assert.Equal("recovery_robot_not_arrived", early.Code);

        await RobotResultAsync(sent.JobStepId);
        Assert.Equal(JobStatus.RECOVERY_REQUIRED, (await _db.Jobs.SingleAsync(j => j.Id == jobId)).Status);

        var partial = await Assert.ThrowsAsync<DomainValidationException>(() => Engine().ConfirmRecoveryTransferAsync(jobId, [C1], _staff, null));
        Assert.Equal("recovery_containers_mismatch", partial.Code);

        await Engine().ConfirmRecoveryTransferAsync(jobId, [C1, C2], _staff, "moved by hand");

        var rows = await _db.JobRobotAssignments.Where(a => a.JobId == jobId).ToListAsync();
        Assert.Equal(second, Assert.Single(rows, a => a.EndedAt == null).RobotId);
        Assert.Equal(JobRobotAssignmentReasons.Reassigned, Assert.Single(rows, a => a.RobotId == first).EndReason);
        var job = await _db.Jobs.Include(j => j.JobContainers).SingleAsync(j => j.Id == jobId);
        Assert.Equal(JobStatus.PAUSED, job.Status);
        Assert.All(job.JobContainers, c => Assert.Equal(JobContainerStatus.ONBOARD, c.Status));
        var closed = await _db.JobRecoveryCases.SingleAsync(c => c.JobId == jobId);
        Assert.Equal(JobRecoveryStatuses.Transferred, closed.Status);
        Assert.Equal(_staff, closed.ConfirmedBy);

        // Resume: the second robot drives to the original destination, on the same Job.
        await Engine().ResumeAsync(jobId, null, isAdministrator: true);
        Assert.Equal(JobStatus.RUNNING, (await _db.Jobs.SingleAsync(j => j.Id == jobId)).Status);
        Assert.Equal(second, _fleet.Commands[^1].RobotId);
        Assert.Equal(9.0, _fleet.Commands[^1].X);
        Assert.Equal(movesBefore + 1, await _db.JobTasks.CountAsync(t => t.JobId == jobId));
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task Claimed_recovery_keeps_the_manifest_together_and_refuses_a_cancelled_request(bool robotButton)
    {
        var jobId = await JobOnTheWayWithCargoAsync();
        await RobotOfflineAsync();
        var destination = RecoveryEndpoint();
        var second = _fleet.AddRobot(_mapVersionId);
        _fleet.Robots[second] = _fleet.Robots[second] with { MaxContainers = 1, Capabilities = [RobotRecoveryTransfer.Capability] };
        var recovery = await _db.JobRecoveryCases.SingleAsync(item => item.JobId == jobId);
        var engine = Engine(new RecoveryOptions { EnableTransferButton = robotButton, RequireSourceSecured = false });
        var claim = new RecoveryCaseAccess(recovery.Id, recovery.Version, _staff);
        await engine.SetRecoveryClaimAsync(jobId, claim, false, default);
        var access = claim with { Version = recovery.Version };
        var other = access with { Actor = Guid.NewGuid() };
        var alreadyClaimed = await Assert.ThrowsAsync<ConflictException>(() => engine.SetRecoveryClaimAsync(jobId, other, false, default));
        Assert.Equal("recovery_claimed", alreadyClaimed.Code);
        var insufficient = Assert.Single(await engine.ListRecoveryCandidatesAsync(jobId, default));
        Assert.False(insufficient.Eligible);
        Assert.Contains(DispatchReasons.ContainerLimitExceeded, insufficient.Reasons);
        var tooSmall = await Assert.ThrowsAsync<ConflictException>(() => engine.AssignRecoveryRobotAsync(jobId, second, destination, access: access));
        Assert.Equal(DispatchReasons.ContainerLimitExceeded, tooSmall.Code);

        _fleet.Robots[second] = _fleet.Robots[second] with { MaxContainers = 2 };
        await engine.AssignRecoveryRobotAsync(jobId, second, destination, access: access);
        await RobotResultAsync(_fleet.Commands[^1].JobStepId);
        _fleet.Robots[second] = _fleet.Robots[second] with { PoseX = 5, PoseY = 5, LastTelemetryAt = DateTimeOffset.UtcNow };
        _warehouse.Set(C1, ContainerStatus.IN_TRANSIT);
        _warehouse.Set(C2, ContainerStatus.IN_TRANSIT);
        var scans = new[] { new HandoverStopScan(C1, _warehouse.Containers[C1].Barcode), new(C2, _warehouse.Containers[C2].Barcode) };

        var version = access with { Version = recovery.Version };
        Task<JobRecoveryCase> Confirm(IReadOnlyList<HandoverStopScan> values) =>
            engine.ConfirmRecoveryTransferAsync(jobId, [], _staff, null, access: version, expectedRobotId: second, scans: values);

        var missing = await Assert.ThrowsAsync<DomainValidationException>(() => Confirm(scans[..1]));
        Assert.Equal("handover_scan_manifest_mismatch", missing.Code);
        _requests.Status = "CANCELLING";
        var cancelled = await Assert.ThrowsAsync<ConflictException>(() => Confirm(scans));
        Assert.Equal("recovery_request_inactive", cancelled.Code);
        Assert.Equal(_fleet.RobotId, (await _db.JobRobotAssignments.SingleAsync(item => item.JobId == jobId && item.EndedAt == null)).RobotId);

        _requests.Status = "IN_PROGRESS";
        JobRecoveryCase closed;
        if (robotButton)
        {
            var needsScan = await Assert.ThrowsAsync<DomainValidationException>(
                () => engine.ArmRecoveryTransferAsync(jobId, version, second, scans[..1], default));
            Assert.Equal("handover_scan_manifest_mismatch", needsScan.Code);
            _fleet.RefuseRecoveryArm = true;
            var refused = await Assert.ThrowsAsync<ConflictException>(
                () => engine.ArmRecoveryTransferAsync(jobId, version, second, scans, default));
            Assert.Equal("recovery_button_unavailable", refused.Code);
            var afterFailure = await _db.JobRecoveryCases.AsNoTracking().SingleAsync(item => item.Id == recovery.Id);
            Assert.Null(afterFailure.ButtonArmId);
            Assert.Equal(version.Version, afterFailure.Version);
            _fleet.RefuseRecoveryArm = false;
            await engine.ArmRecoveryTransferAsync(jobId, version, second, scans, default);
            await engine.ArmRecoveryTransferAsync(jobId, version, second, scans, default);

            var click = new RobotInteractionConfirmed(
                second, _fleet.Robots[second].Code, Guid.NewGuid(), jobId, recovery.MoveStepId!.Value,
                RobotRecoveryTransfer.InteractionType, recovery.ContainerIds[0], destination, DateTimeOffset.UtcNow,
                recovery.ButtonArmId, RecoveryTransfer: new(recovery.Id, recovery.Version));
            var stale = await Assert.ThrowsAsync<ConflictException>(() =>
                engine.ConfirmRecoveryTransferByRobotAsync(click with { RequestMessageId = Guid.NewGuid() }, default));
            Assert.Equal("interaction_arm_changed", stale.Code);
            closed = await engine.ConfirmRecoveryTransferByRobotAsync(click, default);
            Assert.Equal(second, closed.ConfirmedByRobotId);
            Assert.Null(closed.ConfirmedBy);
            Assert.Equal(closed.Id, (await engine.ConfirmRecoveryTransferByRobotAsync(click, default)).Id);
        }
        else
        {
            closed = await Confirm(scans);
            Assert.Equal(closed.Id, (await Confirm(scans)).Id);
        }
        Assert.Equal(JobRecoveryStatuses.Transferred, closed.Status);
        Assert.Equal(second, (await _db.JobRobotAssignments.SingleAsync(item => item.JobId == jobId && item.EndedAt == null)).RobotId);

        _requests.Status = "CANCELLING";
        var resume = await Assert.ThrowsAsync<ConflictException>(() => engine.ResumeAsync(jobId, null, isAdministrator: true));
        Assert.Equal("recovery_request_inactive", resume.Code);
    }

    [Fact]
    public async Task A_robot_going_to_fetch_cargo_is_waited_for_when_named_for_other_work()
    {
        var jobId = await JobOnTheWayWithCargoAsync();
        await RobotOfflineAsync();
        var second = _fleet.AddRobot(_mapVersionId);
        await Engine().AssignRecoveryRobotAsync(jobId, second, RecoveryEndpoint());

        var other = new WaroTrans.WorkflowExecution.Entities.Job
        {
            Id = Guid.NewGuid(),
            JobNo = "JOB-OTHER",
            ProvisioningKey = "other",
            WorkflowId = (await _db.Jobs.AsNoTracking().SingleAsync(j => j.Id == jobId)).WorkflowId,
            MapVersionId = _mapVersionId,
            Status = JobStatus.CREATED,
            ContextValues = new Dictionary<string, JsonElement>(),
            CreatedAt = DateTimeOffset.UtcNow
        };
        _db.Jobs.Add(other);
        await _db.SaveChangesAsync();

        // Named while it fetches cargo: the Job waits for it in the queue instead of being refused.
        await Engine().StartAsync(other.Id, second);
        var waiting = await _db.Jobs.AsNoTracking().SingleAsync(j => j.Id == other.Id);
        Assert.Equal(JobStatus.QUEUED, waiting.Status);
        Assert.Equal(second, waiting.ReservedRobotId);
        Assert.DoesNotContain(_fleet.Commands, c => c.RobotId == second && c.JobStepId != Guid.Empty
            && _db.JobSteps.AsNoTracking().Any(s => s.Id == c.JobStepId && s.JobTask.JobId == other.Id));
    }

    [Fact]
    public async Task A_robot_silent_with_no_command_in_flight_is_noticed_after_the_grace_period()
    {
        var jobId = await JobOnTheWayWithCargoAsync(reassignPolicy: false);
        var move = _fleet.Commands[^1].JobStepId;
        await RobotResultAsync(move);                         // at D, waiting for a person: no command in flight
        SetRobot(r => r with { IsOnline = false, LastTelemetryAt = DateTimeOffset.UtcNow });

        Assert.Equal(0, await Engine().HandleOfflineRobotsAsync()); // inside the grace period
        Assert.Equal(JobStatus.RUNNING, (await _db.Jobs.SingleAsync(j => j.Id == jobId)).Status);

        SetRobot(r => r with { LastTelemetryAt = DateTimeOffset.UtcNow.AddMinutes(-5) });
        Assert.Equal(1, await Engine().HandleOfflineRobotsAsync());

        Assert.Equal(JobStatus.RECOVERY_REQUIRED, (await _db.Jobs.SingleAsync(j => j.Id == jobId)).Status);
        Assert.Equal("robot_offline", (await _db.JobRecoveryCases.SingleAsync(c => c.JobId == jobId)).Reason);
        Assert.Equal(0, await Engine().HandleOfflineRobotsAsync()); // once
    }

    /// <summary>
    /// 2026-12-05: the Host itself lost the broker (AWS IoT Core / its network). Every robot is silent then, none is gone:
    /// no payload recovery may open while the link is down, and the outage does not count as time the robot was gone.
    /// </summary>
    [Fact]
    public async Task A_robot_is_not_judged_gone_while_the_hosts_own_broker_link_is_down_or_just_back()
    {
        var jobId = await JobOnTheWayWithCargoAsync(reassignPolicy: false);
        await RobotResultAsync(_fleet.Commands[^1].JobStepId);
        SetRobot(r => r with { IsOnline = false, LastTelemetryAt = DateTimeOffset.UtcNow.AddMinutes(-5) });
        var link = new WaroTrans.BuildingBlocks.Mqtt.MqttLinkHealth(
            Options.Create(new WaroTrans.BuildingBlocks.Options.MqttOptions { HeartbeatTimeoutSeconds = 5 }));
        link.Track();
        JobExecutionEngine WithLink() =>
            new(_db, _fleet, _navigation, _requests, new StepInputResolver(), _events, NullLogger<JobExecutionEngine>.Instance,
                warehouse: _warehouse, recoveryOptions: Options.Create(new RecoveryOptions { RequireSourceSecured = false }),
                accounts: _accounts, mqttLink: link);

        Assert.Equal(0, await WithLink().HandleOfflineRobotsAsync());            // link never up
        var now = DateTimeOffset.UtcNow;
        link.Proven(now.AddSeconds(-30));                                        // back 30 s ago, steady again
        link.Proven(now);
        Assert.Equal(0, await WithLink().HandleOfflineRobotsAsync());            // silent 30 s since the Host hears again, not 5 min
        Assert.Equal(JobStatus.RUNNING, (await _db.Jobs.SingleAsync(j => j.Id == jobId)).Status);

        link.Lost();
        link.Proven(now.AddMinutes(-3));                                         // up for 3 min: the robot really is gone
        link.Proven(DateTimeOffset.UtcNow);
        Assert.Equal(1, await WithLink().HandleOfflineRobotsAsync());
        Assert.Equal(JobStatus.RECOVERY_REQUIRED, (await _db.Jobs.SingleAsync(j => j.Id == jobId)).Status);
    }

    [Fact]
    public async Task A_silent_robot_with_nothing_on_board_leaves_its_job_waiting_for_another_robot()
    {
        var jobId = await ProvisionAsync();
        await Engine().StartAsync(jobId, null);
        SetRobot(r => r with { IsOnline = false, LastTelemetryAt = DateTimeOffset.UtcNow.AddMinutes(-5) });

        Assert.Equal(1, await Engine().HandleOfflineRobotsAsync());

        var job = await _db.Jobs.SingleAsync(j => j.Id == jobId);
        Assert.Equal(JobStatus.REASSIGNING, job.Status);
        Assert.Equal("robot_offline", job.FailureCode);
        Assert.False(await _db.JobRecoveryCases.AnyAsync(c => c.JobId == jobId));

        var other = _fleet.AddRobot(_mapVersionId);
        await Engine().ResumeAsync(jobId, other, isAdministrator: true);
        Assert.Equal(other, _fleet.Commands[^1].RobotId);
    }

    /// <summary>2026-12-03: a cancel cannot wipe a recovery whose cargo is not accounted for (the Administrator decides first).</summary>
    [Fact]
    public async Task Cancelling_during_recovery_is_refused_while_its_cargo_is_not_accounted_for()
    {
        var jobId = await JobOnTheWayWithCargoAsync();
        await RobotOfflineAsync();
        var second = _fleet.AddRobot(_mapVersionId);
        await Engine().AssignRecoveryRobotAsync(jobId, second, RecoveryEndpoint());

        var refused = await Assert.ThrowsAsync<ConflictException>(() => Engine().CancelJobAsync(jobId, "unloaded by hand"));

        Assert.Equal("recovery_cargo_unreconciled", refused.Code);
        Assert.Null((await _db.JobRecoveryCases.AsNoTracking().SingleAsync(c => c.JobId == jobId)).ResolvedAt);
        Assert.Equal(JobStatus.RECOVERY_REQUIRED, (await _db.Jobs.AsNoTracking().SingleAsync(j => j.Id == jobId)).Status);
    }


    // ------------------------------------------------------------------ payload recovery: technician first (2026-11-26)

    private JobExecutionEngine Phased() => Engine(new RecoveryOptions { RequireSourceSecured = true });

    private static readonly RecoveryChecklistItem[] AllGood =
    [
        new("Motor and driver stop safely", true), new("Localization trusted", true), new("Lidar and safety sensors", true),
        new("STOP and collision monitor", true), new("Payload secure", true), new("Battery enough", true)
    ];

    /// <summary>A QUEUE (recovery point for both robots) at (1, 5) and a parking place at (3, 5).</summary>
    private (Guid Queue, Guid Park) RecoveryPlaces()
    {
        var queue = Guid.NewGuid();
        var park = Guid.NewGuid();
        _navigation.Poses[queue] = new EndpointPoseSnapshot(queue, _mapVersionId, "EP-QUEUE", 1.0, 5.0, 0.0, true);
        _navigation.Poses[park] = new EndpointPoseSnapshot(park, _mapVersionId, "EP-PARKING-A", 3.0, 5.0, 0.0, true);
        _navigation.OnMap.Add(new EndpointPoseWithType(queue, "EP-QUEUE", "Queue", WaroTrans.Navigation.Enums.EndpointType.QUEUE, true, 1.0, 5.0, 0.1));
        _navigation.OnMap.Add(new EndpointPoseWithType(park, "EP-PARKING-A", "Parking A", WaroTrans.Navigation.Enums.EndpointType.PARK, true, 3.0, 5.0, 0.1));
        return (queue, park);
    }

    private async Task<RecoveryCaseAccess> AccessAsync(Guid jobId)
    {
        var open = await _db.JobRecoveryCases.AsNoTracking().SingleAsync(c => c.JobId == jobId && c.ResolvedAt == null);
        return new RecoveryCaseAccess(open.Id, open.Version, _staff);
    }

    private static readonly Guid AdminId = Guid.NewGuid();

    private async Task<RecoveryCaseAccess> AdminAccessAsync(Guid jobId)
    {
        var open = await _db.JobRecoveryCases.AsNoTracking().SingleAsync(c => c.JobId == jobId && c.ResolvedAt == null);
        return new RecoveryCaseAccess(open.Id, open.Version, AdminId, "ADMIN");
    }

    private async Task DecideAsync(Guid jobId, string decision) =>
        await Engine().DecideRecoveryAsync(jobId, await AdminAccessAsync(jobId), decision, "decided in the test");

    [Fact]
    public async Task The_only_flow_unload_carry_the_robot_away_localized_then_a_second_robot_takes_the_cargo()
    {
        var jobId = await JobOnTheWayWithCargoAsync();
        var first = _fleet.RobotId;
        PlaceRobot(first, 6.0, 2.0);
        await RobotOfflineAsync();
        var (queue, park) = RecoveryPlaces();
        var second = _fleet.AddRobot(_mapVersionId);
        _warehouse.Set(C1, ContainerStatus.IN_TRANSIT);
        _warehouse.Set(C2, ContainerStatus.IN_TRANSIT);
        var scans = new[] { new HandoverStopScan(C1, _warehouse.Containers[C1].Barcode), new HandoverStopScan(C2, _warehouse.Containers[C2].Barcode) };
        var open = await _db.JobRecoveryCases.AsNoTracking().SingleAsync(c => c.JobId == jobId);
        Assert.Equal(RecoveryPhases.AssessmentRequired, open.Phase);
        Assert.Equal(6.0, open.LastPoseX);
        await Phased().SetRecoveryClaimAsync(jobId, new RecoveryCaseAccess(open.Id, open.Version, _staff), false, CancellationToken.None);

        // Nothing before the technician confirmed the robot cannot move.
        var early = await Assert.ThrowsAsync<ConflictException>(async () =>
            await Phased().UnloadRecoveryCargoAsync(jobId, await AccessAsync(jobId), scans, "STAFF", null, null));
        Assert.Equal("recovery_assessment_required", early.Code);
        var tooEarly = await Assert.ThrowsAsync<ConflictException>(async () => await Phased().AssignRecoveryRobotAsync(jobId, second, queue, access: await AccessAsync(jobId)));
        Assert.Equal("recovery_source_not_secured", tooEarly.Code);

        // The only verdict: it cannot move. Another one is refused; the robot is held (STOP).
        var other = await Assert.ThrowsAsync<DomainValidationException>(async () =>
            await Phased().AssessRecoveryAsync(jobId, await AccessAsync(jobId), "SELF_EVACUATION_APPROVED", [], null));
        Assert.Equal("recovery_assessment_invalid", other.Code);
        await Phased().AssessRecoveryAsync(jobId, await AccessAsync(jobId), null, [], "drive fault");
        var assessed = await _db.JobRecoveryCases.AsNoTracking().SingleAsync(c => c.JobId == jobId);
        Assert.Equal(RecoveryAssessmentResults.ManualRecoveryRequired, assessed.AssessmentResult);
        Assert.Equal(RecoveryModes.Manual, assessed.RecoveryMode);
        Assert.Contains(_fleet.Stops, stop => stop.RobotId == first);
        _fleet.Robots[first] = _fleet.Robots[first] with { MotionHeld = true };

        // Carried away only once its cargo is off it.
        var loaded = await Assert.ThrowsAsync<ConflictException>(async () =>
            await Phased().CarryRecoverySourceAsync(jobId, await AccessAsync(jobId), park, null));
        Assert.Equal("recovery_cargo_still_on_robot", loaded.Code);
        await Phased().UnloadRecoveryCargoAsync(jobId, await AccessAsync(jobId), scans, "STAFF", null, "on the trolley");

        // The STOP sent a moment ago still runs on the robot: LOCALIZE is refused once, then goes (sim PR2 2026-11-30).
        _fleet.LocalizeBusyTimes = 1;
        _fleet.LatestHold = new RobotCommandSummary(Guid.NewGuid(), "STOP", "SENT", DateTimeOffset.UtcNow, null, null);
        await Phased().CarryRecoverySourceAsync(jobId, await AccessAsync(jobId), park, "carried by two people");
        Assert.Equal((first, park), Assert.Single(_fleet.Localizes));
        var carried = await _db.JobRecoveryCases.AsNoTracking().SingleAsync(c => c.JobId == jobId);
        Assert.Equal(RecoveryPhases.SourceSecured, carried.Phase);
        Assert.Equal(park, carried.SourceEndpointId);
        Assert.Equal(3.0, carried.VerifiedX);

        // Pressed twice: no second LOCALIZE (lab 2026-11-29), even with the old version.
        await Phased().CarryRecoverySourceAsync(jobId, new RecoveryCaseAccess(open.Id, 0, _staff), park, null);
        Assert.Single(_fleet.Localizes);

        // The second robot never goes where the failed robot stands; the recovery (queue) point comes first.
        var onTop = await Assert.ThrowsAsync<DomainValidationException>(async () => await Phased().AssignRecoveryRobotAsync(jobId, second, park, access: await AccessAsync(jobId)));
        Assert.Equal("recovery_point_unsuitable", onTop.Code);
        var candidates = await Phased().ListRecoveryEndpointCandidatesAsync(jobId, forSource: false);
        Assert.Equal(queue, candidates[0].EndpointId);
        await Phased().AssignRecoveryRobotAsync(jobId, second, queue, access: await AccessAsync(jobId));

        // On its way: the failed robot is not moved again.
        var moving = await Assert.ThrowsAsync<ConflictException>(async () =>
            await Phased().CarryRecoverySourceAsync(jobId, await AccessAsync(jobId), queue, null));
        Assert.Equal("recovery_target_assigned", moving.Code);

        await RobotResultAsync(_fleet.Commands[^1].JobStepId);
        Assert.Equal(RecoveryPhases.AwaitingTransfer, (await _db.JobRecoveryCases.AsNoTracking().SingleAsync(c => c.JobId == jobId)).Phase);
        // Stopped 0.11 m off the point (lab 2026-11-29: 0.077 m off was refused with a 0.05 m tolerance): accepted.
        PlaceRobot(second, 1.11, 5.0);
        await Phased().ConfirmRecoveryTransferAsync(jobId, [], _staff, null, access: await AccessAsync(jobId), expectedRobotId: second, scans: scans);
        Assert.Equal(second, (await _db.JobRobotAssignments.SingleAsync(a => a.JobId == jobId && a.EndedAt == null)).RobotId);
        Assert.Equal(JobStatus.PAUSED, (await _db.Jobs.SingleAsync(j => j.Id == jobId)).Status);
    }

    [Fact]
    public async Task An_offline_failed_robot_carried_away_only_gets_its_place_recorded()
    {
        var jobId = await JobOnTheWayWithCargoAsync();
        var first = _fleet.RobotId;
        await RobotOfflineAsync();
        _fleet.Robots[first] = _fleet.Robots[first] with { IsOnline = false };
        var (_, park) = RecoveryPlaces();
        var open = await _db.JobRecoveryCases.AsNoTracking().SingleAsync(c => c.JobId == jobId);
        await Phased().SetRecoveryClaimAsync(jobId, new RecoveryCaseAccess(open.Id, open.Version, _staff), false, CancellationToken.None);
        _warehouse.Set(C1, ContainerStatus.IN_TRANSIT);
        _warehouse.Set(C2, ContainerStatus.IN_TRANSIT);

        await Phased().AssessRecoveryAsync(jobId, await AccessAsync(jobId), RecoveryAssessmentResults.ManualRecoveryRequired, [], "no power");
        Assert.DoesNotContain(_fleet.Stops, stop => stop.RobotId == first); // offline: nothing reaches it
        await Phased().UnloadRecoveryCargoAsync(jobId, await AccessAsync(jobId),
            [new HandoverStopScan(C1, _warehouse.Containers[C1].Barcode), new HandoverStopScan(C2, _warehouse.Containers[C2].Barcode)], "STAFF", null, null);
        await Phased().CarryRecoverySourceAsync(jobId, await AccessAsync(jobId), park, null);

        Assert.Empty(_fleet.Localizes);
        var secured = await _db.JobRecoveryCases.AsNoTracking().SingleAsync(c => c.JobId == jobId);
        Assert.Equal(RecoveryPhases.SourceSecured, secured.Phase);
        Assert.True(secured.LocationVerified);
        Assert.Contains("offline", secured.AssessmentNote);
    }

    [Fact]
    public async Task A_robot_on_its_way_to_parking_can_be_sent_for_the_cargo_and_one_called_back_waits_before_going_home()
    {
        var jobId = await JobOnTheWayWithCargoAsync();
        await RobotOfflineAsync();
        var second = _fleet.AddRobot(_mapVersionId);
        var safe = RecoveryEndpoint();
        // Lab 2026-11-29: RBT-001, heading home, was refused "not available EXECUTING".
        _fleet.Robots[second] = _fleet.Robots[second] with { Status = RobotStatus.EXECUTING };
        _fleet.Positioning[second] = Guid.NewGuid();

        await Engine().AssignRecoveryRobotAsync(jobId, second, safe);
        Assert.Equal(JobRecoveryStatuses.TargetAssigned, (await _db.JobRecoveryCases.AsNoTracking().SingleAsync(c => c.JobId == jobId)).Status);

        await Engine().UnassignRecoveryRobotAsync(jobId);
        Assert.True(JobExecutionEngine.IsRescuerCalledBack(second, DateTimeOffset.UtcNow));
        Assert.False(JobExecutionEngine.IsRescuerCalledBack(second, DateTimeOffset.UtcNow.AddSeconds(JobExecutionEngine.RescuerCalledBackHoldSeconds + 1)));

        _fleet.Positioning.Clear();
        _fleet.Robots[second] = _fleet.Robots[second] with { Status = RobotStatus.AVAILABLE };
        await Engine().AssignRecoveryRobotAsync(jobId, second, safe);
        Assert.False(JobExecutionEngine.IsRescuerCalledBack(second, DateTimeOffset.UtcNow));
    }

    [Theory]
    [InlineData(0.0, 1.0, -0.6)]   // the other robot ahead on the left: turn right
    [InlineData(1.0, -1.0, 0.6)]   // ahead on the right: turn left
    [InlineData(1.0, 0.0, 0.6)]    // head-on: left (lab 2026-11-29)
    public void A_robot_stepping_back_turns_away_from_the_other_one(double otherX, double otherY, double expected)
    {
        Assert.Equal(expected, JobExecutionEngine.StepBackTurn(0, 0, 0, otherX, otherY), 3);
    }

    [Fact]
    public async Task Asking_for_recovery_turns_a_paused_job_with_cargo_into_one_case_however_often_it_is_asked()
    {
        var jobId = await JobOnTheWayWithCargoAsync();
        await Engine().PauseAsync(jobId, "robot stuck behind a pallet", _staff);
        Assert.Equal(JobStatus.PAUSED, (await _db.Jobs.SingleAsync(j => j.Id == jobId)).Status);

        var first = await Phased().RequestRecoveryAsync(jobId, "it cannot go on");
        var again = await Phased().RequestRecoveryAsync(jobId, "pressed twice");

        Assert.Equal(first.Id, again.Id);
        Assert.Equal(JobStatus.RECOVERY_REQUIRED, (await _db.Jobs.SingleAsync(j => j.Id == jobId)).Status);
        Assert.Equal(RecoveryPhases.AssessmentRequired, first.Phase);
        Assert.Single(await _db.JobRecoveryCases.Where(c => c.JobId == jobId).ToListAsync());
    }

    [Fact]
    public async Task Cargo_taken_off_the_failed_robot_is_held_by_a_person_until_the_second_robot_takes_every_container()
    {
        var jobId = await JobOnTheWayWithCargoAsync();
        var first = _fleet.RobotId;
        await RobotOfflineAsync();
        var second = _fleet.AddRobot(_mapVersionId);
        var safe = RecoveryEndpoint();
        var open = await _db.JobRecoveryCases.AsNoTracking().SingleAsync(c => c.JobId == jobId);
        await Engine().SetRecoveryClaimAsync(jobId, new RecoveryCaseAccess(open.Id, open.Version, _staff), false, CancellationToken.None);
        _warehouse.Set(C1, ContainerStatus.IN_TRANSIT);
        _warehouse.Set(C2, ContainerStatus.IN_TRANSIT);
        var barcodes = new Dictionary<Guid, string> { [C1] = _warehouse.Containers[C1].Barcode, [C2] = _warehouse.Containers[C2].Barcode };

        // The failed robot still moves (no STOP hold): nobody takes cargo off it.
        var moving = await Assert.ThrowsAsync<ConflictException>(async () => await Engine().UnloadRecoveryCargoAsync(jobId,
            await AccessAsync(jobId), [new HandoverStopScan(C1, barcodes[C1])], "STAFF", null, null));
        Assert.Equal("robot_not_stopped", moving.Code);
        _fleet.Robots[first] = _fleet.Robots[first] with { MotionHeld = true };

        var wrong = await Assert.ThrowsAsync<DomainValidationException>(async () => await Engine().UnloadRecoveryCargoAsync(jobId,
            await AccessAsync(jobId), [new HandoverStopScan(C1, "NOT-THIS-ONE")], "STAFF", null, null));
        Assert.NotNull(wrong.Code);

        await Engine().UnloadRecoveryCargoAsync(jobId, await AccessAsync(jobId), [new HandoverStopScan(C1, barcodes[C1])], "STAFF", null, "on the trolley");
        var recovery = await _db.JobRecoveryCases.AsNoTracking().SingleAsync(c => c.JobId == jobId);
        var custody = await Engine().RecoveryCustodyAsync(recovery, CancellationToken.None);
        Assert.Equal((CustodyTypes.Staff, (Guid?)_staff), custody[C1]);
        Assert.Equal((CustodyTypes.Robot, (Guid?)first), custody[C2]);

        // The second robot takes both: the one a person holds and the one still on the failed robot.
        await Engine().AssignRecoveryRobotAsync(jobId, second, safe, access: await AccessAsync(jobId));
        await RobotResultAsync(_fleet.Commands[^1].JobStepId);
        PlaceRobot(second, 5.0, 5.0);
        await Engine().ConfirmRecoveryTransferAsync(jobId, [], _staff, null, access: await AccessAsync(jobId), expectedRobotId: second,
            scans: [new HandoverStopScan(C1, barcodes[C1]), new HandoverStopScan(C2, barcodes[C2])]);

        var history = await _db.CargoTransferRecords.Where(r => r.JobId == jobId).OrderBy(r => r.ConfirmedAt).ToListAsync();
        Assert.Equal(3, history.Count);
        Assert.Equal(CustodyTypes.Staff, Assert.Single(history, r => r.ContainerId == C1 && r.ToCustodyType == CustodyTypes.Robot).FromCustodyType);
        Assert.All(history.Where(r => r.ToCustodyType == CustodyTypes.Robot), r => Assert.Equal(second, r.ToCustodyId));
        var after = await Engine().RecoveryCustodyAsync(recovery, CancellationToken.None);
        Assert.All(after.Values, held => Assert.Equal((CustodyTypes.Robot, (Guid?)second), held));
    }

    [Fact]
    public async Task Cargo_taken_off_by_hand_leaves_the_job_held_by_warehouse_and_the_case_closes_when_none_is_left()
    {
        var jobId = await JobOnTheWayWithCargoAsync();
        var first = _fleet.RobotId;
        await RobotOfflineAsync();
        _fleet.Robots[first] = _fleet.Robots[first] with { MotionHeld = true };
        _warehouse.Set(C1, ContainerStatus.IN_TRANSIT);
        _warehouse.Set(C2, ContainerStatus.IN_TRANSIT);
        var open = await _db.JobRecoveryCases.AsNoTracking().SingleAsync(c => c.JobId == jobId);
        await Engine().SetRecoveryClaimAsync(jobId, new RecoveryCaseAccess(open.Id, open.Version, _staff), false, CancellationToken.None);

        var unknown = await Assert.ThrowsAsync<DomainValidationException>(async () => await Engine().ResolveRecoveryManuallyAsync(jobId,
            await AccessAsync(jobId), "THROW_AWAY", [new HandoverStopScan(C1, _warehouse.Containers[C1].Barcode)], null, null));
        Assert.Equal("recovery_disposition_invalid", unknown.Code);

        // Taking cargo off the request is the Administrator's decision (2026-12-03): refused until decided.
        var undecided = await Assert.ThrowsAsync<ConflictException>(async () => await Engine().ResolveRecoveryManuallyAsync(jobId,
            await AccessAsync(jobId), RecoveryDispositions.ReturnToStorage, [new HandoverStopScan(C1, _warehouse.Containers[C1].Barcode)], null, null));
        Assert.Equal("recovery_decision_required", undecided.Code);
        await DecideAsync(jobId, RecoveryDecisions.ReturnToStorage);

        // Back to storage means on a shelf, confirmed by its label (2026-12-03): the wrong label is refused.
        var shelf = Guid.NewGuid();
        _warehouse.Shelves[shelf] = new StorageLocationSnapshot(shelf, Guid.NewGuid(), A, "SH-A-1", "Shelf A-1", true);
        var wrongShelf = await Assert.ThrowsAsync<DomainValidationException>(async () => await Engine().ResolveRecoveryManuallyAsync(jobId,
            await AccessAsync(jobId), RecoveryDispositions.ReturnToStorage, [new HandoverStopScan(C1, _warehouse.Containers[C1].Barcode)],
            null, null, default, shelf, 2, "SH-B-9"));
        Assert.Equal("recovery_location_mismatch", wrongShelf.Code);

        // One back to storage: the case stays open for the other one.
        await Engine().ResolveRecoveryManuallyAsync(jobId, await AccessAsync(jobId), RecoveryDispositions.ReturnToStorage,
            [new HandoverStopScan(C1, _warehouse.Containers[C1].Barcode)], null, "shelf A", default, shelf, 2, "sh-a-1");
        Assert.Equal((C1, shelf, (short)2), Assert.Single(_warehouse.Returned)); // stored on that shelf at once
        var still = await _db.JobRecoveryCases.AsNoTracking().SingleAsync(c => c.JobId == jobId);
        Assert.Null(still.ResolvedAt);
        Assert.Equal([C2], still.ContainerIds);
        Assert.Equal(JobContainerStatus.FAILED, (await _db.JobContainers.SingleAsync(c => c.JobId == jobId && c.ContainerId == C1)).Status);

        // The last one quarantined: the case closes and the Job ends (nothing was delivered: FAILED).
        await DecideAsync(jobId, RecoveryDecisions.Quarantine);
        await Engine().ResolveRecoveryManuallyAsync(jobId, await AccessAsync(jobId), RecoveryDispositions.QuarantineCargo,
            [new HandoverStopScan(C2, _warehouse.Containers[C2].Barcode)], "CONTAINER_DAMAGED", "dented");
        var closed = await _db.JobRecoveryCases.AsNoTracking().SingleAsync(c => c.JobId == jobId);
        Assert.Equal(JobRecoveryStatuses.ResolvedManually, closed.Status); // one back on a shelf, one quarantined: a mix
        Assert.NotNull(closed.ResolvedAt);
        var job = await _db.Jobs.SingleAsync(j => j.Id == jobId);
        Assert.Equal(JobStatus.FAILED, job.Status);
        Assert.Null(await _db.JobRobotAssignments.FirstOrDefaultAsync(a => a.JobId == jobId && a.EndedAt == null));
        var records = await _db.CargoTransferRecords.Where(r => r.JobId == jobId).ToListAsync();
        Assert.Equal(1, records.Count(r => r.ToCustodyType == CustodyTypes.Stored && r.ToCustodyId == shelf));
        Assert.Equal(1, records.Count(r => r.ToCustodyType == CustodyTypes.WarehouseHold)); // the quarantined one
    }

    // ------------------------------------------------------------------ one robot per area (queue point)

    /// <summary>An area around pickup A (1, 2) with queue point EP-Q at (1, 5).</summary>
    private Guid AreaAroundPickupWithQueuePoint()
    {
        _singleOccupancyJson = """
            {"zones":[{"code":"AREA-A","rings":[[[0.4,1.4],[1.6,1.4],[1.6,2.6],[0.4,2.6],[0.4,1.4]]],"queueEndpointCode":"EP-Q"}]}
            """;
        var q = Guid.NewGuid();
        _navigation.Poses[q] = new EndpointPoseSnapshot(q, _mapVersionId, "EP-Q", 1.0, 5.0, 0.0, true);
        return q;
    }

    private void PlaceRobot(Guid robot, double x, double y) =>
        _fleet.Robots[robot] = _fleet.Robots[robot] with { PoseX = x, PoseY = y, LastTelemetryAt = DateTimeOffset.UtcNow };

    private async Task WakeAreaWaitsAsync(JobExecutionEngine engine)
    {
        foreach (var s in await _db.JobSteps.Where(s => s.Status == JobStepStatus.WAITING && s.StepType == StepType.MOVE).ToListAsync())
        {
            s.OutputValues = new Dictionary<string, JsonElement>(s.OutputValues)
            {
                [JobExecutionEngine.WaitUntilKey] = JsonSerializer.SerializeToElement(DateTimeOffset.UtcNow.AddSeconds(-1))
            };
        }

        await _db.SaveChangesAsync();
        await engine.WakeDueWaitStepsAsync();
    }

    [Fact]
    public async Task A_second_robot_waits_at_the_queue_point_while_the_area_is_taken_and_goes_in_once_it_is_free()
    {
        var first = await ProvisionAsync();
        AreaAroundPickupWithQueuePoint();
        var second = await ProvisionAnotherAsync();
        var r2 = _fleet.AddRobot(_mapVersionId);
        PlaceRobot(_fleet.RobotId, 0, 0);
        PlaceRobot(r2, 5, 5);

        await SemanticEngine().StartAsync(first, _fleet.RobotId);
        Assert.Equal((1.0, 2.0), (_fleet.Commands[^1].X, _fleet.Commands[^1].Y));     // R1 into area A

        await SemanticEngine().StartAsync(second, r2);
        var toQueue = _fleet.Commands[^1];
        Assert.Equal(r2, toQueue.RobotId);
        Assert.Equal((1.0, 5.0), (toQueue.X, toQueue.Y));                            // R2 to the queue point, not into A

        // R2 arrives at the queue point: the MOVE is not done, it waits there.
        PlaceRobot(r2, 1, 5);
        await SemanticResultHandler().HandleAsync(new RobotCommandLifecycleChanged(
            toQueue.CommandId, r2, "RBT-SIM-02", "NAVIGATE_TO_POSE", "COMPLETED", null, toQueue.JobStepId, "SUCCEEDED", null,
            RobotCommandLifecycleChanged.Phases.Result));
        var waiting = await _db.JobSteps.AsNoTracking().SingleAsync(s => s.Id == toQueue.JobStepId);
        Assert.Equal(JobStepStatus.WAITING, waiting.Status);
        Assert.StartsWith("area_queue:AREA-A", waiting.OutputValues["waitingFor"].GetString());

        // R1 is at A, people load it: still taken, R2 stays at the queue point.
        PlaceRobot(_fleet.RobotId, 1, 2);
        await SemanticRobotResultAsync(_fleet.Commands.Last(c => c.RobotId == _fleet.RobotId).JobStepId);
        var commands = _fleet.Commands.Count;
        await WakeAreaWaitsAsync(SemanticEngine());
        Assert.Equal(commands, _fleet.Commands.Count);

        // R1 loaded and on its way to D, out of the area: R2 goes in.
        await SemanticEngine().ConfirmHumanStepAsync(await CurrentStepIdAsync(first), C1, HumanConfirmationSource.StaffApp(_staff));
        await SemanticEngine().ConfirmHumanStepAsync(await CurrentStepIdAsync(first), C2, HumanConfirmationSource.StaffApp(_staff));
        Assert.Equal(9.0, _fleet.Commands[^1].X);
        PlaceRobot(_fleet.RobotId, 5, 2);
        await WakeAreaWaitsAsync(SemanticEngine());

        var inside = _fleet.Commands[^1];
        Assert.Equal(r2, inside.RobotId);
        Assert.Equal((1.0, 2.0), (inside.X, inside.Y));
        var step = await _db.JobSteps.AsNoTracking().SingleAsync(s => s.Id == inside.JobStepId);
        Assert.Equal(JobStepStatus.EXECUTING, step.Status);
        Assert.False(step.OutputValues.ContainsKey(JobExecutionEngine.AreaQueueLegKey));
    }

    [Fact]
    public async Task With_the_area_free_the_robot_drives_straight_in_and_a_waiter_keeps_its_turn()
    {
        var first = await ProvisionAsync();
        AreaAroundPickupWithQueuePoint();
        PlaceRobot(_fleet.RobotId, 0, 0);

        await SemanticEngine().StartAsync(first, _fleet.RobotId);

        Assert.Single(_fleet.Commands);
        Assert.Equal((1.0, 2.0), (_fleet.Commands[0].X, _fleet.Commands[0].Y));
    }

    [Fact]
    public async Task A_busy_robot_makes_the_move_retry_and_it_goes_out_once_the_robot_is_free()
    {
        var job = await ProvisionAsync();
        PlaceRobot(_fleet.RobotId, 0, 0);
        _fleet.NavigateFailures.Enqueue(new ConflictException("Robot already has an in-flight command.", "robot_busy"));

        await SemanticEngine().StartAsync(job, _fleet.RobotId);

        var step = await _db.JobSteps.AsNoTracking().SingleAsync(s => s.StepType == StepType.MOVE && s.Status == JobStepStatus.WAITING);
        Assert.True(step.OutputValues.ContainsKey(JobExecutionEngine.RetryWaitSinceKey));
        Assert.Empty(_fleet.Commands);

        await WakeAreaWaitsAsync(SemanticEngine());

        Assert.Single(_fleet.Commands);
        var issued = await _db.JobSteps.AsNoTracking().SingleAsync(s => s.Id == step.Id);
        Assert.Equal(JobStepStatus.EXECUTING, issued.Status);
        Assert.False(issued.OutputValues.ContainsKey(JobExecutionEngine.RetryWaitSinceKey));
    }

    [Fact]
    public async Task A_robot_that_stays_busy_fails_the_move_instead_of_retrying_forever()
    {
        var job = await ProvisionAsync();
        PlaceRobot(_fleet.RobotId, 0, 0);
        _fleet.NavigateFailures.Enqueue(new ConflictException("Robot already has an in-flight command.", "robot_busy"));
        await SemanticEngine().StartAsync(job, _fleet.RobotId);

        // Still busy, and it has been for longer than the bound.
        var step = await _db.JobSteps.SingleAsync(s => s.StepType == StepType.MOVE && s.Status == JobStepStatus.WAITING);
        step.OutputValues = new Dictionary<string, JsonElement>(step.OutputValues)
        {
            [JobExecutionEngine.RetryWaitSinceKey] = JsonSerializer.SerializeToElement(
                DateTimeOffset.UtcNow.AddSeconds(-JobExecutionEngine.TransientRetryLimitSeconds - 1))
        };
        await _db.SaveChangesAsync();
        _fleet.NavigateFailures.Enqueue(new ConflictException("Robot already has an in-flight command.", "robot_busy"));

        await WakeAreaWaitsAsync(SemanticEngine());

        var failed = await _db.JobSteps.AsNoTracking().SingleAsync(s => s.Id == step.Id);
        Assert.Equal(JobStepStatus.FAILED, failed.Status);
        Assert.Equal("transient_retry_timeout", failed.ErrorCode);
        Assert.Empty(_fleet.Commands);
    }

    [Theory]
    [InlineData("AUTHORITY_ALREADY_HELD", true)]
    [InlineData("QUARANTINED:NAVIGATE:NAVIGATION_CANCELED", true)]
    [InlineData("QUARANTINED:NAVIGATE:NAV_FAILED", false)]
    [InlineData("ROBOT_OFFLINE", false)]
    [InlineData(null, false)]
    public void Only_a_retreat_handover_refusal_is_retried(string? reason, bool retried) =>
        Assert.Equal(retried, JobExecutionEngine.IsRetreatHandoverReason(reason));

    [Fact]
    public void Extra_deadlock_retreat_endpoints_come_from_configuration()
    {
        var options = new WaroTrans.Fleet.Traffic.TrafficOptions { DeadlockRetreatEndpointCodes = " EP-WAIT, EP-SIDING ,," };
        Assert.Equal(["EP-SIDING", "EP-WAIT"], options.DeadlockRetreatCodes().Order(StringComparer.Ordinal));
        Assert.Empty(new WaroTrans.Fleet.Traffic.TrafficOptions().DeadlockRetreatCodes());
    }

    [Fact]
    public async Task A_robot_standing_in_the_area_keeps_others_out_even_without_a_job()
    {
        var job = await ProvisionAsync();
        AreaAroundPickupWithQueuePoint();
        var parked = _fleet.AddRobot(_mapVersionId);
        PlaceRobot(parked, 1.1, 2.1);           // idle in the area
        PlaceRobot(_fleet.RobotId, 0, 0);

        await SemanticEngine().StartAsync(job, _fleet.RobotId);

        Assert.Equal((1.0, 5.0), (_fleet.Commands[^1].X, _fleet.Commands[^1].Y));
    }

    // ------------------------------------------------------------------ goal queue (wait point = queue point = recovery point)

    private Guid AddStandAside(string code, WaroTrans.Navigation.Enums.EndpointType type, double x, double y)
    {
        var id = Guid.NewGuid();
        _navigation.Poses[id] = new EndpointPoseSnapshot(id, _mapVersionId, code, x, y, 0.0, true);
        _navigation.OnMap.Add(new EndpointPoseWithType(id, code, code, type, true, x, y, 0.1));
        return id;
    }

    [Fact]
    public async Task A_robot_whose_goal_another_robot_drives_to_waits_at_its_parking_place_until_that_robot_has_pulled_out()
    {
        var first = await ProvisionAsync();
        var second = await ProvisionAnotherAsync();
        var r2 = _fleet.AddRobot(_mapVersionId);
        AddStandAside("EP-PARKING-B", WaroTrans.Navigation.Enums.EndpointType.PARK, 5, 5);
        PlaceRobot(_fleet.RobotId, 0, 0);
        PlaceRobot(r2, 5, 5);

        await SemanticEngine().StartAsync(first, _fleet.RobotId);
        await SemanticEngine().StartAsync(second, r2);

        // R2 does not drive up behind R1: it waits at its parking place, no command.
        Assert.DoesNotContain(_fleet.Commands, c => c.RobotId == r2);
        var waiting = await _db.JobSteps.AsNoTracking().SingleAsync(s => s.JobTask.JobId == second && s.Status == JobStepStatus.WAITING);
        Assert.StartsWith("area_queue:GOAL:EP-1", waiting.OutputValues["waitingFor"].GetString());

        // R1 at the pickup: still taken.
        PlaceRobot(_fleet.RobotId, 1, 2);
        await SemanticRobotResultAsync(_fleet.Commands.Last(c => c.RobotId == _fleet.RobotId).JobStepId);
        await WakeAreaWaitsAsync(SemanticEngine());
        Assert.DoesNotContain(_fleet.Commands, c => c.RobotId == r2);

        // Loaded, on its way to D but still close to the pickup: pulling out, still taken.
        await SemanticEngine().ConfirmHumanStepAsync(await CurrentStepIdAsync(first), C1, HumanConfirmationSource.StaffApp(_staff));
        await SemanticEngine().ConfirmHumanStepAsync(await CurrentStepIdAsync(first), C2, HumanConfirmationSource.StaffApp(_staff));
        PlaceRobot(_fleet.RobotId, 1.6, 2);
        await WakeAreaWaitsAsync(SemanticEngine());
        Assert.DoesNotContain(_fleet.Commands, c => c.RobotId == r2);

        // Clear of it: R2 drives to the pickup.
        PlaceRobot(_fleet.RobotId, 4, 2);
        await WakeAreaWaitsAsync(SemanticEngine());
        var go = _fleet.Commands[^1];
        Assert.Equal(r2, go.RobotId);
        Assert.Equal((1.0, 2.0), (go.X, go.Y));
    }

    [Fact]
    public async Task A_robot_out_of_the_other_robots_way_waits_for_its_goal_where_it_stands()
    {
        // User, 2026-11-23: a queue point only when the robot cannot wait where it is.
        var first = await ProvisionAsync();
        var second = await ProvisionAnotherAsync();
        var r2 = _fleet.AddRobot(_mapVersionId);
        AddStandAside("EP-QUEUE-2", WaroTrans.Navigation.Enums.EndpointType.QUEUE, 3, 4);
        PlaceRobot(_fleet.RobotId, 1, 0);
        PlaceRobot(r2, 5, 6);

        await SemanticEngine().StartAsync(first, _fleet.RobotId);
        var commands = _fleet.Commands.Count;
        await SemanticEngine().StartAsync(second, r2);

        Assert.Equal(commands, _fleet.Commands.Count);
        var waiting = await _db.JobSteps.AsNoTracking()
            .SingleAsync(s => s.Status == JobStepStatus.WAITING && s.StepType == StepType.MOVE);
        Assert.Equal("GOAL:EP-1", waiting.OutputValues[JobExecutionEngine.AreaQueueZoneKey].GetString());
    }

    [Fact]
    public async Task A_robot_in_the_other_robots_way_waits_for_its_goal_at_the_queue_point_nearest_the_goal()
    {
        var first = await ProvisionAsync();
        var second = await ProvisionAnotherAsync();
        var r2 = _fleet.AddRobot(_mapVersionId);
        AddStandAside("EP-WAIT", WaroTrans.Navigation.Enums.EndpointType.QUEUE, 1.2, 0.6);        // on R1's way: not this one
        AddStandAside("EP-QUEUE-FAR", WaroTrans.Navigation.Enums.EndpointType.QUEUE, 6, 6);       // farther from the goal
        AddStandAside("EP-QUEUE-2", WaroTrans.Navigation.Enums.EndpointType.QUEUE, 2.2, 2.6);   // 1.34 m from the goal: it serves it
        AddStandAside("EP-SHELF-X", WaroTrans.Navigation.Enums.EndpointType.WAYPOINT, 2.5, 3.5);   // not a wait point
        PlaceRobot(_fleet.RobotId, 1, 0);
        PlaceRobot(r2, 1.0, 1.1); // on R1's straight way to EP-1 (1, 2)

        await SemanticEngine().StartAsync(first, _fleet.RobotId);
        await SemanticEngine().StartAsync(second, r2);

        var toWait = _fleet.Commands[^1];
        Assert.Equal(r2, toWait.RobotId);
        Assert.Equal((2.2, 2.6), (toWait.X, toWait.Y));

        // There: the MOVE is not done, it waits at the wait point for its goal.
        PlaceRobot(r2, 2.2, 2.6);
        await SemanticResultHandler().HandleAsync(new RobotCommandLifecycleChanged(
            toWait.CommandId, r2, "RBT-SIM-02", "NAVIGATE_TO_POSE", "COMPLETED", null, toWait.JobStepId, "SUCCEEDED", null,
            RobotCommandLifecycleChanged.Phases.Result));
        var step = await _db.JobSteps.AsNoTracking().SingleAsync(s => s.Id == toWait.JobStepId);
        Assert.Equal(JobStepStatus.WAITING, step.Status);
        Assert.Equal("GOAL:EP-1", step.OutputValues[JobExecutionEngine.AreaQueueZoneKey].GetString());
    }

    [Fact]
    public async Task An_idle_robot_on_the_goal_is_named_so_it_is_moved_away_and_the_move_waits_until_it_has_left()
    {
        var job = await ProvisionAsync();
        var idle = _fleet.AddRobot(_mapVersionId);
        AddStandAside("EP-PARKING-A", WaroTrans.Navigation.Enums.EndpointType.PARK, 0, 0);
        PlaceRobot(idle, 1, 2);                 // no job, left on the goal (a dead-end bay: it needs the way out)
        PlaceRobot(_fleet.RobotId, 0, 0);

        await SemanticEngine().StartAsync(job, _fleet.RobotId);

        Assert.Empty(_fleet.Commands);
        var waiting = await _db.JobSteps.AsNoTracking().SingleAsync(s => s.Status == JobStepStatus.WAITING && s.StepType == StepType.MOVE);
        Assert.Equal(idle, waiting.OutputValues[JobExecutionEngine.GoalBlockerKey].GetGuid());

        // RobotCareService sent it off; once it is clear of the goal the MOVE goes.
        PlaceRobot(idle, 4, 4);
        await WakeAreaWaitsAsync(SemanticEngine());
        Assert.Equal((1.0, 2.0), (_fleet.Commands[^1].X, _fleet.Commands[^1].Y));
    }

    [Theory]
    [InlineData("EP-WAIT", "Wait", "WAYPOINT", true)]
    [InlineData("EP-QUEUE-POINT", "Q", "WAYPOINT", true)]
    [InlineData("EP-RECOVERY-1", "R", "WAYPOINT", true)]
    [InlineData("EP-SIDE-7", "Side waiting bay", "WAYPOINT", true)]
    [InlineData("EP-SIDING", "Siding", "WAYPOINT", true)]       // configured
    [InlineData("EP-WAIT-CHARGE", "Wait", "CHARGER", false)]   // a charger never
    [InlineData("EP-SHELF-A-1", "Shelf A 1", "WAYPOINT", false)]
    [InlineData("EP-PARKING-A", "Parking A", "PARK", false)]     // parking: stand-aside, not a wait point
    [InlineData("EP-LANE-STOP", "Lane stop", "QUEUE", true)]     // the QUEUE type is a wait point whatever its code
    public void One_rule_says_what_a_wait_point_is(string code, string name, string type, bool waitPoint)
    {
        var e = new EndpointPoseWithType(Guid.NewGuid(), code, name, Enum.Parse<WaroTrans.Navigation.Enums.EndpointType>(type), true, 0, 0, 0.1);
        var configured = WaroTrans.WorkflowExecution.Services.WaitPoints.ConfiguredCodes("EP-QUEUE-POINT", " EP-SIDING ,");
        Assert.Equal(waitPoint, WaroTrans.WorkflowExecution.Services.WaitPoints.Is(e, configured));
        Assert.Equal(waitPoint || type == "PARK", WaroTrans.WorkflowExecution.Services.WaitPoints.IsStandAside(e, configured));
    }

    // ------------------------------------------------------------------ Semantic traffic mode (Nav2 plans, backend grants)

    /// <summary>
    /// Engine wired like the Host with Traffic:Mode=Semantic. The bundle directory holds a manifest for
    /// <paramref name="bundleMapVersionId"/> (default: the Job's map).
    /// </summary>
    private JobExecutionEngine SemanticEngine(Guid? bundleMapVersionId = null, string? singleOccupancyJson = null)
    {
        var dir = Path.Combine(Path.GetTempPath(), "wt-semantic-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(dir);
        _lastBundleDir = dir;
        File.WriteAllText(Path.Combine(dir, "semantic_manifest.json"), JsonSerializer.Serialize(new
        {
            mapCode = "MAP-TEST",
            mapVersionId = bundleMapVersionId ?? _mapVersionId,
            semanticMapFingerprint = "fp-test"
        }));
        File.WriteAllText(Path.Combine(dir, "single_occupancy.json"), singleOccupancyJson ?? _singleOccupancyJson ?? """{"zones":[]}""");

        var options = Microsoft.Extensions.Options.Options.Create(new WaroTrans.Fleet.Traffic.TrafficOptions
        {
            Mode = WaroTrans.Fleet.Traffic.TrafficCoordinatorMode.Semantic,
            SemanticMapDirectory = dir,
            EventLogCapacity = 64
        });
        _semanticTraffic ??= new WaroTrans.Fleet.Traffic.SegmentedTrafficCoordinator(
            options, new WaroTrans.Fleet.Traffic.TrafficEventOutbox(),
            NullLogger<WaroTrans.Fleet.Traffic.SegmentedTrafficCoordinator>.Instance);
        return new JobExecutionEngine(
            _db, _fleet, _navigation, _requests, new StepInputResolver(), _events,
            NullLogger<JobExecutionEngine>.Instance,
            trafficOptions: options,
            segmentedTraffic: _semanticTraffic);
    }

    private WaroTrans.Fleet.Traffic.SegmentedTrafficCoordinator? _semanticTraffic;
    private string? _singleOccupancyJson;
    private string _lastBundleDir = "";

    private RobotCommandLifecycleJobStepHandler SemanticResultHandler() =>
        new(_db, SemanticEngine(), _events, NullLogger<RobotCommandLifecycleJobStepHandler>.Instance);

    private Task SemanticRobotResultAsync(Guid stepId, string outcome = "SUCCEEDED", Guid? commandId = null) =>
        SemanticResultHandler().HandleAsync(new RobotCommandLifecycleChanged(
            commandId ?? _fleet.Commands.Last(c => c.JobStepId == stepId).CommandId, _fleet.RobotId, "RBT-SIM-01",
            "NAVIGATE_TO_POSE", "COMPLETED", null, stepId, outcome, outcome == "SUCCEEDED" ? null : "NAV_FAILED",
            RobotCommandLifecycleChanged.Phases.Result));

    [Fact]
    public async Task Semantic_move_on_a_quarantined_robot_pauses_the_job_and_resumes_after_reconcile()
    {
        var jobId = await ProvisionAsync();
        SemanticEngine();
        await _semanticTraffic!.CompleteReconciliationAsync([]);
        await _semanticTraffic.MarkOfflineAsync(_fleet.RobotId);    // e.g. link dropped before the job started

        await SemanticEngine().StartAsync(jobId, null);

        // A safety wait, not a failed job: no motion, PAUSED whatever OnFailure says, containers untouched.
        var job = await _db.Jobs.Include(j => j.JobContainers).SingleAsync(j => j.Id == jobId);
        Assert.Equal(JobStatus.PAUSED, job.Status);
        Assert.Equal("traffic_robot_unavailable", job.FailureCode);
        Assert.All(job.JobContainers, c => Assert.Equal(JobContainerStatus.ASSIGNED, c.Status));
        Assert.Empty(_fleet.Commands);

        // Operator reconciles the localized robot, then resumes: the MOVE goes out.
        Assert.True((await _semanticTraffic.ReconcileRobotAsync(_fleet.RobotId, 0, 0, true, [])).Ok);
        await SemanticEngine().ResumeAsync(jobId, null, isAdministrator: true);
        Assert.Equal(JobStatus.RUNNING, (await _db.Jobs.SingleAsync(j => j.Id == jobId)).Status);
        Assert.Single(_fleet.Commands);
    }

    // ------------------------------------------------------------------ semantic traffic: a confirmed pose before new work

    [Fact]
    public async Task A_robot_whose_pose_is_being_checked_is_waited_for_when_named_and_skipped_by_the_system()
    {
        var jobId = await ProvisionAsync();
        _fleet.LocalizationChecks[_fleet.RobotId] = WaroTrans.Fleet.Contracts.LocalizationChecks.Verifying;

        // The system finds no robot.
        var none = await Assert.ThrowsAsync<ConflictException>(() => Engine().StartAsync(jobId, null));
        Assert.Equal("no_robot_available", none.Code);

        // A person names it: the Job waits for it (it confirms its pose in seconds).
        await Engine().StartAsync(jobId, _fleet.RobotId, default, new JobExecutionEngine.DispatchOverride(Guid.NewGuid(), null));
        var waiting = await _db.Jobs.AsNoTracking().SingleAsync(j => j.Id == jobId);
        Assert.Equal(JobStatus.QUEUED, waiting.Status);
        Assert.Equal(_fleet.RobotId, waiting.ReservedRobotId);
        Assert.Empty(_fleet.Commands);

        // Confirmed: the queue starts it on that robot, as the person's choice.
        _fleet.LocalizationChecks.Remove(_fleet.RobotId);
        Assert.Equal(1, await Queue().TickAsync());
        Assert.Equal(JobStatus.RUNNING, (await _db.Jobs.AsNoTracking().SingleAsync(j => j.Id == jobId)).Status);
        var decision = _fleet.Decisions.Last(d => d.JobId == jobId && d.SelectedRobotId == _fleet.RobotId);
        Assert.Equal(DispatchSources.Operator, decision.Source);
        Assert.Equal(DispatchExplanations.OperatorReserved, decision.Explanation!.Code);
    }

    [Fact]
    public async Task A_robot_whose_pose_could_not_be_confirmed_is_refused_when_named()
    {
        var jobId = await ProvisionAsync();
        _fleet.LocalizationChecks[_fleet.RobotId] = WaroTrans.Fleet.Contracts.LocalizationChecks.Unverified;

        var refused = await Assert.ThrowsAsync<ConflictException>(() => Engine().StartAsync(jobId, _fleet.RobotId));

        Assert.Equal(DispatchReasons.LocalizationUnverified, refused.Code);
        Assert.Empty(_fleet.Commands);
        Assert.Null((await _db.Jobs.AsNoTracking().SingleAsync(j => j.Id == jobId)).ReservedRobotId);
    }

    [Fact]
    public async Task Semantic_move_with_stale_telemetry_pauses_instead_of_trusting_the_stored_pose()
    {
        var jobId = await ProvisionAsync();
        SetRobot(r => r with { LastTelemetryAt = DateTimeOffset.UtcNow.AddMinutes(-1) });

        await SemanticEngine().StartAsync(jobId, null);

        var job = await _db.Jobs.SingleAsync(j => j.Id == jobId);
        Assert.Equal(JobStatus.PAUSED, job.Status);
        Assert.Equal("traffic_robot_unavailable", job.FailureCode);
        Assert.Empty(_fleet.Commands);
    }

    [Fact]
    public async Task An_ack_handled_before_the_move_saved_its_command_is_still_recorded_as_the_accepted_move()
    {
        // Sim U2 2026-11-30: published, ACK handled, then the MOVE saved its command: the ACK was ignored, the stop's
        // hand-over was never offered and the Job stood still for good.
        var jobId = await ProvisionAsync();
        PlaceRobot(_fleet.RobotId, 0, 0);
        await SemanticEngine().StartAsync(jobId, _fleet.RobotId);
        var command = _fleet.Commands.Last(c => c.RobotId == _fleet.RobotId);
        var move = await _db.JobSteps.SingleAsync(s => s.Id == command.JobStepId);
        var saved = move.OutputValues;
        move.OutputValues = new Dictionary<string, JsonElement>(saved.Where(kv => kv.Key != "robotCommandId"));
        move.Status = JobStepStatus.WAITING;
        await _db.SaveChangesAsync();

        await SemanticResultHandler().HandleAsync(new RobotCommandLifecycleChanged(
            command.CommandId, _fleet.RobotId, "RBT-SIM-01", "NAVIGATE_TO_POSE", "ACKED", null, command.JobStepId, null, null,
            RobotCommandLifecycleChanged.Phases.AckAccepted));

        var acked = await _db.JobSteps.AsNoTracking().SingleAsync(s => s.Id == command.JobStepId);
        Assert.Equal(command.CommandId, acked.AcceptedMoveCommandId);
        Assert.NotNull(acked.MoveAcceptedAt);
        Assert.Equal(JobStepStatus.WAITING, acked.Status); // nothing else is decided on it
    }

    [Fact]
    public async Task Semantic_move_of_a_robot_silent_for_a_few_seconds_waits_for_the_heartbeat_timeout()
    {
        // Sim PR5 2026-11-30: the robot dropped off and the next leg started before it was marked offline.
        var jobId = await ProvisionAsync();
        SetRobot(r => r with { LastTelemetryAt = DateTimeOffset.UtcNow.AddSeconds(-8) });

        await SemanticEngine().StartAsync(jobId, null);

        var job = await _db.Jobs.Include(j => j.JobTasks).ThenInclude(t => t.JobSteps).SingleAsync(j => j.Id == jobId);
        Assert.Equal(JobStatus.RUNNING, job.Status);
        Assert.Contains(job.JobTasks.SelectMany(t => t.JobSteps), s => s.Status == JobStepStatus.WAITING);
        Assert.Empty(_fleet.Commands);
    }

    [Fact]
    public async Task Semantic_move_of_an_offline_robot_without_cargo_sends_the_trip_back_to_the_queue()
    {
        var jobId = await ProvisionAsync();
        SetRobot(r => r with { LastTelemetryAt = DateTimeOffset.UtcNow.AddSeconds(-8) });
        await SemanticEngine().StartAsync(jobId, null);

        // The heartbeat timeout marks it offline while the MOVE waits; the next try hands the empty trip back.
        SetRobot(r => r with { IsOnline = false });
        await WakeAreaWaitsAsync(SemanticEngine());

        var job = await _db.Jobs.SingleAsync(j => j.Id == jobId);
        Assert.Equal(JobStatus.REASSIGNING, job.Status);
        Assert.Equal("robot_offline", job.FailureCode);
        Assert.Empty(_fleet.Commands);
    }

    [Fact]
    public async Task Semantic_move_blocked_by_obstacle_pauses_the_job_for_resume()
    {
        var jobId = await ProvisionAsync();
        await SemanticEngine().StartAsync(jobId, null);
        var move = await _db.JobSteps.FirstAsync(s => s.Id == _fleet.Commands[0].JobStepId);

        await SemanticResultHandler().HandleAsync(new RobotCommandLifecycleChanged(
            _fleet.Commands[0].CommandId, _fleet.RobotId, "RBT-SIM-01",
            "NAVIGATE_TO_POSE", "COMPLETED", null, move.Id, "FAILED", "NAVIGATION_BLOCKED",
            RobotCommandLifecycleChanged.Phases.Result));

        var job = await _db.Jobs.Include(j => j.JobContainers).SingleAsync(j => j.Id == jobId);
        Assert.Equal(JobStatus.PAUSED, job.Status);
        Assert.Equal("NAVIGATION_BLOCKED", job.FailureCode);
        Assert.All(job.JobContainers, c => Assert.Equal(JobContainerStatus.ASSIGNED, c.Status));

        await SemanticEngine().ResumeAsync(jobId, null, isAdministrator: true);
        Assert.Equal(JobStatus.RUNNING, (await _db.Jobs.SingleAsync(j => j.Id == jobId)).Status);
    }

    [Fact]
    public async Task Semantic_move_waits_for_the_robot_before_asking_staff()
    {
        var jobId = await ProvisionAsync();

        await SemanticEngine().StartAsync(jobId, null);

        var started = await _db.Jobs.SingleAsync(j => j.Id == jobId);
        Assert.Null(started.FailureMessage);
        // Was: the Semantic branch reported the MOVE as finished, so PICKUP_CONFIRM was armed while driving.
        var steps = await StepsAsync(jobId);
        Assert.Equal(JobStepStatus.EXECUTING, steps.First(s => s.Key == "MOVE_PICKUP").Status);
        Assert.All(steps.Where(s => s.Key == "PICKUP_CONFIRM"), s => Assert.Equal(JobStepStatus.PENDING, s.Status));
        Assert.Empty(_fleet.InteractionRequests);
        Assert.Single(_fleet.Commands);

        var move = await _db.JobSteps.FirstAsync(s => s.Id == _fleet.Commands[0].JobStepId);
        Assert.Equal(_fleet.Commands[0].CommandId, move.OutputValues["robotCommandId"].GetGuid());
        Assert.Equal("Semantic", move.OutputValues["trafficMode"].GetString());

        await SemanticRobotResultAsync(move.Id);

        steps = await StepsAsync(jobId);
        Assert.Equal(JobStepStatus.WAITING, steps.First(s => s.Key == "PICKUP_CONFIRM").Status);
        Assert.Single(_fleet.InteractionRequests);
    }

    [Fact]
    public async Task Semantic_job_with_two_containers_runs_to_completion_and_closes_every_task()
    {
        var jobId = await ProvisionAsync();
        await SemanticEngine().StartAsync(jobId, null);

        await SemanticRobotResultAsync(_fleet.Commands[^1].JobStepId);                  // at A
        await SemanticEngine().ConfirmHumanStepAsync(await CurrentStepIdAsync(jobId), C1, HumanConfirmationSource.StaffApp(_staff));
        await SemanticEngine().ConfirmHumanStepAsync(await CurrentStepIdAsync(jobId), C2, HumanConfirmationSource.StaffApp(_staff));
        Assert.Equal(9.0, _fleet.Commands[^1].X);                                       // â†’ D
        await SemanticRobotResultAsync(_fleet.Commands[^1].JobStepId);
        await SemanticEngine().ConfirmHumanStepAsync(await CurrentStepIdAsync(jobId), C1, HumanConfirmationSource.StaffApp(_staff));
        Assert.Equal(9.5, _fleet.Commands[^1].X);                                       // â†’ E
        await SemanticRobotResultAsync(_fleet.Commands[^1].JobStepId);
        await SemanticEngine().ConfirmHumanStepAsync(await CurrentStepIdAsync(jobId), C2, HumanConfirmationSource.StaffApp(_staff));

        var job = await _db.Jobs.Include(j => j.JobContainers).Include(j => j.JobTasks)
            .SingleAsync(j => j.Id == jobId);
        Assert.Equal(JobStatus.COMPLETED, job.Status);
        Assert.Equal(3, _fleet.Commands.Count);
        Assert.All(job.JobContainers, c => Assert.Equal(JobContainerStatus.DELIVERED, c.Status));
        // Was: the stop tasks whose last step is a MOVE stayed RUNNING after the Job completed.
        Assert.All(job.JobTasks, t => Assert.Equal(JobTaskStatus.COMPLETED, t.Status));
        Assert.Equal(["ASSIGNED", "ONBOARD", "DELIVERED"],
            _events.Of<JobContainerStatusChanged>().Where(e => e.ContainerId == C2).Select(e => e.Status));
    }

    [Fact]
    public async Task Semantic_move_against_a_bundle_of_another_map_fails_without_moving()
    {
        var jobId = await ProvisionAsync();

        await SemanticEngine(bundleMapVersionId: Guid.NewGuid()).StartAsync(jobId, null);

        var job = await _db.Jobs.SingleAsync(j => j.Id == jobId);
        Assert.Equal(JobStatus.FAILED, job.Status);
        Assert.Equal("semantic_map_mismatch", job.FailureCode);
        Assert.Empty(_fleet.Commands);
    }

    [Fact]
    public async Task Semantic_late_result_of_a_superseded_command_does_not_complete_the_resumed_move()
    {
        var jobId = await ProvisionAsync();
        await MovesRequestReassignAsync();
        await SemanticEngine().StartAsync(jobId, null);
        var (_, _, _, moveStepId, oldCommand) = _fleet.Commands[0];
        await SemanticResultHandler().HandleAsync(new RobotCommandLifecycleChanged(
            oldCommand, _fleet.RobotId, "RBT-SIM-01", "NAVIGATE_TO_POSE", "FAILED",
            null, moveStepId, null, "robot_offline", RobotCommandLifecycleChanged.Phases.OfflineAbort));
        await SemanticEngine().ResumeAsync(jobId, null, isAdministrator: true);

        await SemanticRobotResultAsync(moveStepId, commandId: oldCommand);
        Assert.Equal(JobStepStatus.EXECUTING, (await StepsAsync(jobId)).First(s => s.Key == "MOVE_PICKUP").Status);

        await SemanticRobotResultAsync(moveStepId);
        Assert.Equal(JobStepStatus.WAITING, (await StepsAsync(jobId)).First(s => s.Key == "PICKUP_CONFIRM").Status);
    }

    [Fact]
    public async Task Cancelling_a_semantic_job_stops_the_robot_and_releases_the_containers()
    {
        var jobId = await ProvisionAsync();
        await SemanticEngine().StartAsync(jobId, null);
        var running = _fleet.Commands[^1];

        await SemanticEngine().CancelJobAsync(jobId, "operator test");

        // Was: no CANCEL left the backend outside Active mode, so the robot kept driving to the goal.
        Assert.Equal([(_fleet.RobotId, running.CommandId)], _fleet.Cancels);
        var job = await _db.Jobs.Include(j => j.JobContainers).SingleAsync(j => j.Id == jobId);
        Assert.Equal(JobStatus.CANCELLED, job.Status);
        Assert.All(job.JobContainers, c => Assert.Equal(JobContainerStatus.CANCELLED, c.Status));
        Assert.Contains(_events.Of<JobContainerStatusChanged>(), e => e.ContainerId == C1 && e.Status == "CANCELLED");
    }

    [Fact]
    public async Task Move_command_timeout_input_reaches_the_robot_command()
    {
        var jobId = await ProvisionAsync();
        foreach (var move in await _db.WorkflowSteps.Where(s => s.StepType == StepType.MOVE).ToListAsync())
        {
            move.InputBindings = new Dictionary<string, WaroTrans.WorkflowExecution.ValueObjects.StepInputBinding>(move.InputBindings)
            {
                ["commandTimeoutSeconds"] = new()
                {
                    SourceType = WaroTrans.BuildingBlocks.Enums.BindingSourceType.CONSTANT,
                    ConstantValue = JsonSerializer.SerializeToElement(360)
                }
            };
        }

        await _db.SaveChangesAsync();

        await SemanticEngine().StartAsync(jobId, null);

        Assert.Equal([360.0], _fleet.Timeouts);
    }

    private async Task PauseAsync(Guid jobId)
    {
        var job = await _db.Jobs.SingleAsync(j => j.Id == jobId);
        job.Status = JobStatus.PAUSED;
        await _db.SaveChangesAsync();
    }

    private async Task<Guid> WaitingContainerAsync(Guid jobId)
    {
        var job = await _db.Jobs.Include(j => j.JobTasks).ThenInclude(t => t.JobSteps).SingleAsync(j => j.Id == jobId);
        var waiting = job.JobTasks.SelectMany(t => t.JobSteps).Single(s => s.Status == JobStepStatus.WAITING);
        return waiting.ResolvedInputs["containerId"].GetGuid();
    }

    // ------------------------------------------------------------------ one dispatcher (2026-11-30)

    [Fact]
    public async Task A_robot_that_delivered_a_trip_takes_the_next_trip_of_the_same_request_before_a_closer_robot()
    {
        await ProvisionAsync();
        var first = _fleet.RobotId;
        var trips = await ProvisionTripsAsync(7); // 3 + 3 + 1
        await Engine().StartAsync(trips[0], first);
        var second = _fleet.AddRobot(_mapVersionId);
        _fleet.Scores[first] = 5;  // farther
        _fleet.Scores[second] = 1; // closer
        await DriveToCompletionAsync(trips[0]);

        Assert.Equal(2, await Queue().TickAsync());

        Assert.Equal(first, RobotOf(await JobAsync(trips[1])));  // its next trip, though the other robot is closer
        Assert.Equal(second, RobotOf(await JobAsync(trips[2]))); // the rest goes by score
        var decision = _fleet.Decisions.Last(d => d.JobId == trips[1]);
        Assert.Equal(DispatchSources.System, decision.Source);
        Assert.Equal(DispatchExplanations.SameRequest, decision.Explanation!.Code);
        Assert.Equal(DispatchOutcomes.Selected, decision.Candidates.Single(c => c.RobotId == first).Outcome);
        Assert.Equal(DispatchOutcomes.AssignedToOther, decision.Candidates.Single(c => c.RobotId == second).Outcome);
    }

    [Fact]
    public async Task A_busy_robot_named_by_a_person_is_waited_for_and_the_name_can_be_taken_back()
    {
        await ProvisionAsync();
        var robot = _fleet.RobotId;
        var running = await ProvisionAnotherAsync();
        await Engine().StartAsync(running, robot);
        var named = await ProvisionAnotherAsync();

        await Engine().StartAsync(named, robot, default, new JobExecutionEngine.DispatchOverride(_staff, null));

        var waiting = await JobAsync(named);
        Assert.Equal(JobStatus.QUEUED, waiting.Status);
        Assert.Equal(robot, waiting.ReservedRobotId);
        Assert.Equal(_staff, waiting.ReservedBy);
        Assert.StartsWith("waits_for_robot", waiting.BlockingReason);

        // Another robot comes free: the named Job does not take it.
        var other = _fleet.AddRobot(_mapVersionId);
        Assert.Equal(0, await Queue().TickAsync());
        Assert.Equal(JobStatus.QUEUED, (await JobAsync(named)).Status);

        // The person takes the name back: the system chooses, and the free robot takes it.
        await Engine().ReleaseReservationAsync(named);
        Assert.Equal(1, await Queue().TickAsync());
        Assert.Equal(other, RobotOf(await JobAsync(named)));
        Assert.Equal(DispatchSources.System, _fleet.Decisions.Last(d => d.JobId == named).Source);
    }

    [Fact]
    public async Task A_named_robot_put_in_maintenance_lets_go_of_the_job_and_someone_is_told()
    {
        await ProvisionAsync();
        var robot = _fleet.RobotId;
        var running = await ProvisionAnotherAsync();
        await Engine().StartAsync(running, robot);
        var named = await ProvisionAnotherAsync();
        await Engine().StartAsync(named, robot, default, new JobExecutionEngine.DispatchOverride(_staff, null));

        SetRobot(r => r with { Status = RobotStatus.MAINTENANCE });
        await Queue().TickAsync();

        // Back to the system's choice (no robot free now, which is what it waits for); the drop itself is told as a notification.
        var job = await JobAsync(named);
        Assert.Null(job.ReservedRobotId);
        Assert.StartsWith("no_robot_available", job.BlockingReason);
        var dropped = Assert.Single(_events.Of<DispatchReservationDropped>());
        Assert.Equal(named, dropped.JobId);
        Assert.False(dropped.Recovery);
    }

    [Fact]
    public async Task A_recovery_left_to_the_system_is_given_a_free_robot_by_the_dispatcher()
    {
        var jobId = await JobOnTheWayWithCargoAsync();
        await RobotOfflineAsync();
        RecoveryPlaces();
        var second = _fleet.AddRobot(_mapVersionId);
        var engine = Engine();
        var recovery = await _db.JobRecoveryCases.SingleAsync(item => item.JobId == jobId);
        await engine.SetRecoveryClaimAsync(jobId, new RecoveryCaseAccess(recovery.Id, recovery.Version, _staff), false, default);

        await engine.AssignRecoveryRobotAsync(jobId, null, null, access: await AccessAsync(jobId));

        var asked = await _db.JobRecoveryCases.AsNoTracking().SingleAsync(item => item.JobId == jobId);
        Assert.Equal(JobRecoveryStatuses.Open, asked.Status);
        Assert.Equal(RescueModes.System, asked.RescueMode);
        Assert.DoesNotContain(_fleet.Commands, c => c.RobotId == second);

        await Queue().TickAsync();

        var sent = await _db.JobRecoveryCases.AsNoTracking().SingleAsync(item => item.JobId == jobId);
        Assert.Equal(JobRecoveryStatuses.TargetAssigned, sent.Status);
        Assert.Equal(second, sent.ToRobotId);
        Assert.NotNull(sent.RecoveryEndpointId); // the system chose the transfer point too
        Assert.Contains(_fleet.Commands, c => c.RobotId == second);
        var decision = _fleet.Decisions.Last(d => d.JobId == jobId);
        Assert.Equal(DispatchTriggers.Recovery, decision.Trigger);
        Assert.Equal(DispatchSources.System, decision.Source);
    }

    [Fact]
    public async Task A_busy_robot_named_for_a_recovery_goes_once_it_finished_its_own_job()
    {
        var jobId = await JobOnTheWayWithCargoAsync();
        await RobotOfflineAsync();
        RecoveryPlaces();
        var second = _fleet.AddRobot(_mapVersionId);
        var own = await ProvisionAnotherAsync();
        await Engine().StartAsync(own, second);
        var engine = Engine();
        var recovery = await _db.JobRecoveryCases.SingleAsync(item => item.JobId == jobId);
        await engine.SetRecoveryClaimAsync(jobId, new RecoveryCaseAccess(recovery.Id, recovery.Version, _staff), false, default);

        await engine.AssignRecoveryRobotAsync(jobId, second, null, access: await AccessAsync(jobId));

        var waiting = await _db.JobRecoveryCases.AsNoTracking().SingleAsync(item => item.JobId == jobId);
        Assert.Equal(JobRecoveryStatuses.Open, waiting.Status);
        Assert.Equal(RescueModes.Robot, waiting.RescueMode);
        Assert.Equal(second, waiting.RescueRobotId);
        var candidates = await Engine().ListRecoveryCandidatesAsync(jobId, default);
        Assert.True(candidates.Single(c => c.RobotId == second).Waitable);

        await DriveToCompletionAsync(own);
        await Queue().TickAsync();

        var sent = await _db.JobRecoveryCases.AsNoTracking().SingleAsync(item => item.JobId == jobId);
        Assert.Equal(JobRecoveryStatuses.TargetAssigned, sent.Status);
        Assert.Equal(second, sent.ToRobotId);
        var decision = _fleet.Decisions.Last(d => d.JobId == jobId);
        Assert.Equal(DispatchSources.Operator, decision.Source);
        Assert.Equal(DispatchExplanations.OperatorReserved, decision.Explanation!.Code);
    }

    // ------------------------------------------------------------------ robot fault: only an Administrator lets it go on (2026-11-30)

    [Fact]
    public async Task A_job_its_robot_fault_stopped_is_resumed_by_an_administrator_not_by_staff()
    {
        var jobId = await ProvisionAsync();
        await MovesRequestReassignAsync();
        await Engine().StartAsync(jobId, null);
        await RobotOfflineAsync();
        Assert.True(JobActionPolicy.StoppedByRobotFault(await JobAsync(jobId)));

        var staff = await Assert.ThrowsAsync<AppException>(() => Engine().ResumeAsync(jobId, null, actor: _staff));
        Assert.Equal("resume_robot_fault_admin_only", staff.Code);
        var reassign = await Assert.ThrowsAsync<AppException>(() => Engine().ReassignAsync(jobId, null, _staff));
        Assert.Equal("resume_robot_fault_admin_only", reassign.Code);

        await Engine().ResumeAsync(jobId, null, actor: Guid.NewGuid(), isAdministrator: true);
        Assert.Equal(JobStatus.RUNNING, (await JobAsync(jobId)).Status);
    }

    [Fact]
    public async Task A_job_paused_by_a_person_is_not_a_robot_fault()
    {
        var jobId = await ProvisionAsync();
        await Engine().StartAsync(jobId, _fleet.RobotId);
        await PauseOperationalAsync(jobId);

        var job = await JobAsync(jobId);
        Assert.False(JobActionPolicy.StoppedByRobotFault(job));
        Assert.Null(JobActionPolicy.RobotFaultReason(job, isAdministrator: false));
    }

    // ------------------------------------------------------------------ reassign a paused Job (2026-11-30)

    [Fact]
    public async Task A_paused_job_reassigned_to_the_system_goes_to_another_robot_never_back_to_its_own()
    {
        var jobId = await ProvisionAsync();
        var first = _fleet.RobotId;
        await Engine().StartAsync(jobId, first);
        await PauseOperationalAsync(jobId);
        var second = _fleet.AddRobot(_mapVersionId);
        _fleet.Scores[first] = 0;  // the old robot would score best
        _fleet.Scores[second] = 5;

        await Engine().ReassignAsync(jobId, null, _staff);

        var queued = await JobAsync(jobId);
        Assert.Equal(JobStatus.QUEUED, queued.Status);
        Assert.Null(RobotOf(queued));
        Assert.Null(await _db.JobRobotAssignments.AsNoTracking().FirstOrDefaultAsync(a => a.JobId == jobId && a.EndedAt == null));

        Assert.Equal(1, await Queue().TickAsync());
        var running = await JobAsync(jobId);
        Assert.Equal(JobStatus.RUNNING, running.Status);
        Assert.Equal(second, RobotOf(running));
        Assert.False(running.ContextValues.ContainsKey(JobExecutionEngine.ReassignedFromKey));
        var decision = _fleet.Decisions.Last(d => d.JobId == jobId);
        Assert.Contains(DispatchReasons.ReassignedFrom, decision.Candidates.Single(c => c.RobotId == first).Reasons);
    }

    [Fact]
    public async Task A_paused_job_reassigned_to_the_system_goes_back_to_its_robot_when_no_other_robot_can_take_it()
    {
        var jobId = await ProvisionAsync();
        var only = _fleet.RobotId;
        await Engine().StartAsync(jobId, only);
        await PauseOperationalAsync(jobId);

        await Engine().ReassignAsync(jobId, null, _staff);

        Assert.Equal(1, await Queue().TickAsync());
        var running = await JobAsync(jobId);
        Assert.Equal(JobStatus.RUNNING, running.Status);
        Assert.Equal(only, RobotOf(running));
    }

    [Fact]
    public async Task A_paused_job_resumes_on_its_own_robot_that_it_still_holds_executing()
    {
        var jobId = await ProvisionAsync();
        await SemanticEngine().StartAsync(jobId, null);
        var move = await _db.JobSteps.FirstAsync(s => s.Id == _fleet.Commands[0].JobStepId);
        await SemanticResultHandler().HandleAsync(new RobotCommandLifecycleChanged(
            _fleet.Commands[0].CommandId, _fleet.RobotId, "RBT-SIM-01",
            "NAVIGATE_TO_POSE", "COMPLETED", null, move.Id, "FAILED", "NAVIGATION_BLOCKED",
            RobotCommandLifecycleChanged.Phases.Result));
        Assert.Equal(JobStatus.PAUSED, (await JobAsync(jobId)).Status);
        // Fleet keeps a robot that holds a paused Job EXECUTING.
        _fleet.Robots[_fleet.RobotId] = _fleet.Robots[_fleet.RobotId] with { Status = RobotStatus.EXECUTING };

        await SemanticEngine().ResumeAsync(jobId, null, isAdministrator: true);

        var running = await JobAsync(jobId);
        Assert.Equal(JobStatus.RUNNING, running.Status);
        Assert.Equal(_fleet.RobotId, RobotOf(running));
    }

    [Fact]
    public async Task A_paused_job_reassigned_to_a_busy_robot_waits_for_it()
    {
        var jobId = await ProvisionAsync();
        await Engine().StartAsync(jobId, _fleet.RobotId);
        await PauseOperationalAsync(jobId);
        var second = _fleet.AddRobot(_mapVersionId);
        var other = await ProvisionAnotherAsync();
        await Engine().StartAsync(other, second);

        await Engine().ReassignAsync(jobId, second, _staff);

        var waiting = await JobAsync(jobId);
        Assert.Equal(JobStatus.QUEUED, waiting.Status);
        Assert.Equal(second, waiting.ReservedRobotId);
    }

    [Fact]
    public async Task A_job_with_cargo_on_board_or_named_to_its_own_robot_is_not_reassigned()
    {
        var jobId = await JobOnTheWayWithCargoAsync(reassignPolicy: false);
        await PauseOperationalAsync(jobId);
        var cargo = await Assert.ThrowsAsync<ConflictException>(() => Engine().ReassignAsync(jobId, null, _staff));
        Assert.Equal("payload_recovery_required", cargo.Code);

        var empty = await ProvisionAnotherAsync();
        var robot = _fleet.AddRobot(_mapVersionId);
        await Engine().StartAsync(empty, robot);
        await PauseOperationalAsync(empty);
        var same = await Assert.ThrowsAsync<DomainValidationException>(() => Engine().ReassignAsync(empty, robot, _staff));
        Assert.Equal("reassign_same_robot", same.Code);
    }

    // ------------------------------------------------------------------ fakes

    private sealed class FakeFleet : IFleetModule
    {
        public Dictionary<Guid, RobotSnapshot> Robots { get; } = [];
        public List<(Guid RobotId, double X, double Y, Guid JobStepId, Guid CommandId)> Commands { get; } = [];
        public List<(Guid RobotId, Guid JobStepId, string InteractionType, Guid ContainerId, Guid EndpointId)> InteractionRequests { get; } = [];
        public List<(Guid RobotId, Guid JobStepId, Guid ConfirmMessageId, bool Accepted, string? ReasonCode)> InteractionResults { get; } = [];
        public Guid RobotId { get; private set; }
        public decimal Battery { get; set; } = 90m;
        public List<double?> PositionTolerances { get; } = [];

        /// <summary>NOTIFY commands sent (by id), and the result the robot gives for each (none = no answer yet).</summary>
        public List<(Guid CommandId, NotifyCommandRequest Request)> Notifies { get; } = [];
        public Dictionary<Guid, RobotCommandResultSummary> CommandResults { get; } = [];
        public bool RefuseNotify { get; set; }

        public Task<Guid?> NotifyAsync(NotifyCommandRequest request, CancellationToken cancellationToken = default)
        {
            if (RefuseNotify)
            {
                return Task.FromResult<Guid?>(null);
            }

            var id = Guid.NewGuid();
            Notifies.Add((id, request));
            CommandResults[id] = new RobotCommandResultSummary("SENT", null, null, null);
            return Task.FromResult<Guid?>(id);
        }

        public Task<RobotCommandResultSummary?> GetCommandResultAsync(Guid commandId, CancellationToken cancellationToken = default) =>
            Task.FromResult(CommandResults.TryGetValue(commandId, out var r) ? r : null);

        public Guid AddRobot(Guid mapVersionId)
        {
            var id = Guid.NewGuid();
            Robots[id] = new RobotSnapshot(id, "RBT-SIM-01", Guid.NewGuid(), mapVersionId, RobotStatus.AVAILABLE, true, true,
                LocalizationStatus.LOCALIZED, NavigationStatus.IDLE, 90m, DateTimeOffset.UtcNow, 0, 0, 0);
            if (RobotId == Guid.Empty)
            {
                RobotId = id;
            }

            return id;
        }

        public Task<RobotSnapshot?> GetRobotAsync(Guid robotId, CancellationToken cancellationToken = default) =>
            Task.FromResult(Robots.TryGetValue(robotId, out var r) ? r with { BatteryPercent = Battery } : null);

        public Task<IReadOnlyList<RobotSnapshot>> GetEnabledRobotsAsync(CancellationToken cancellationToken = default) =>
            Task.FromResult<IReadOnlyList<RobotSnapshot>>(Robots.Values.Where(r => r.IsEnabled).ToList());

        public List<Guid> Idle { get; } = [];

        /// <summary>FL-08 positioning intents: robot -> parking Endpoint it is heading for.</summary>
        public Dictionary<Guid, Guid> Positioning { get; } = [];

        public Task<IReadOnlySet<Guid>> GetPositioningRobotIdsAsync(CancellationToken cancellationToken = default) =>
            Task.FromResult<IReadOnlySet<Guid>>(Positioning.Keys.ToHashSet());

        public Task<IReadOnlySet<Guid>> GetPositioningTargetsAsync(Guid mapVersionId, CancellationToken cancellationToken = default) =>
            Task.FromResult<IReadOnlySet<Guid>>(Positioning.Values.ToHashSet());

        public Task<Guid> StartReturnToParkAsync(Guid robotId, Guid endpointId, double x, double y, double yaw, CancellationToken cancellationToken = default)
        {
            Positioning[robotId] = endpointId;
            var commandId = Guid.NewGuid();
            Commands.Add((robotId, x, y, Guid.Empty, commandId)); // a NAVIGATE that belongs to no Job step
            return Task.FromResult(Guid.NewGuid());
        }

        public Task<IReadOnlyList<IdleRobot>> GetIdleRobotsAsync(CancellationToken cancellationToken = default) =>
            Task.FromResult<IReadOnlyList<IdleRobot>>(Idle.Select(id => new IdleRobot(Robots[id], null)).ToList());

        public Task<IReadOnlyList<Guid>> GetRecentJobIdsAsync(Guid robotId, int take, CancellationToken cancellationToken = default) =>
            Task.FromResult<IReadOnlyList<Guid>>([]);

        public Task<IReadOnlyList<RobotSnapshot>> GetDispatchCandidatesAsync(Guid mapVersionId, CancellationToken cancellationToken = default) =>
            Task.FromResult<IReadOnlyList<RobotSnapshot>>(Robots.Values.Where(r => r.CurrentMapVersionId == mapVersionId).ToList());

        public bool RefuseRecoveryArm { get; set; }

        public Task<bool> ArmRecoveryButtonAsync(
            Guid robotId, Guid jobId, Guid moveStepId, Guid containerId, Guid endpointId,
            Guid requestId, RobotRecoveryTransfer recoveryTransfer, CancellationToken cancellationToken = default) =>
            Task.FromResult(!RefuseRecoveryArm && Robots[robotId].Capabilities?.Contains(RobotRecoveryTransfer.Capability) == true);

        /// <summary>Score per robot (lower is better); 0 when not set.</summary>
        public Dictionary<Guid, double> Scores { get; } = [];

        /// <summary>The pose check of semantic traffic per robot (LocalizationChecks); not checked when not set.</summary>
        public Dictionary<Guid, string> LocalizationChecks { get; } = [];

        public List<DispatchDecisionRecord> Decisions { get; } = [];

        public Task RecordDispatchDecisionAsync(DispatchDecisionRecord record, CancellationToken cancellationToken = default)
        {
            Decisions.Add(record);
            return Task.CompletedTask;
        }

        /// <summary>Like Fleet: a busy, named-for-other-work, offline, in-maintenance or pose-unconfirmed robot is not eligible.</summary>
        public Task<IReadOnlyList<DispatchCandidate>> EvaluateDispatchAsync(DispatchQuery query, CancellationToken cancellationToken = default) =>
            Task.FromResult<IReadOnlyList<DispatchCandidate>>(Robots.Values.Where(r => r.CurrentMapVersionId == query.MapVersionId)
                .Select(r =>
                {
                    var reasons = new List<string>();
                    if (query.BusyRobotIds.Contains(r.Id)) reasons.Add(DispatchReasons.Busy);
                    else if (query.HeldFor?.ContainsKey(r.Id) == true) reasons.Add(DispatchReasons.ReservedForOther);
                    if (!r.IsOnline) reasons.Add(DispatchReasons.Offline);
                    if (r.Status == RobotStatus.MAINTENANCE) reasons.Add(DispatchReasons.InMaintenance);
                    if (LocalizationChecks.TryGetValue(r.Id, out var check))
                    {
                        if (check == WaroTrans.Fleet.Contracts.LocalizationChecks.Verifying) reasons.Add(DispatchReasons.LocalizationVerifying);
                        if (check == WaroTrans.Fleet.Contracts.LocalizationChecks.Unverified) reasons.Add(DispatchReasons.LocalizationUnverified);
                    }

                    return new DispatchCandidate(r.Id, r.Code, reasons.Count == 0, reasons, Battery, "OK", null, null,
                        Scores.GetValueOrDefault(r.Id), r.Status.ToString(), r.IsOnline);
                })
                .OrderByDescending(c => c.Eligible)
                .ThenBy(c => c.Score)
                .ToList());

        public Task<Guid> NavigateAsync(
            Guid robotId,
            double x,
            double y,
            double yaw,
            Guid jobId,
            Guid jobStepId,
            CancellationToken cancellationToken = default,
            RouteGrantSnapshot? route = null,
            double? timeoutSeconds = null,
            double? positionTolerance = null)
        {
            if (NavigateFailures.TryDequeue(out var failure))
            {
                throw failure;
            }

            var commandId = Guid.NewGuid();
            Commands.Add((robotId, x, y, jobStepId, commandId));
            PositionTolerances.Add(positionTolerance);
            Timeouts.Add(timeoutSeconds);
            return Task.FromResult(commandId);
        }

        public List<double?> Timeouts { get; } = [];

        /// <summary>Thrown by the next NavigateAsync calls, one per call (e.g. robot_busy while a command closes).</summary>
        public Queue<Exception> NavigateFailures { get; } = new();
        public List<(Guid RobotId, Guid CommandId)> Cancels { get; } = [];

        public Task<bool> CancelNavigationAsync(Guid robotId, Guid navigateCommandId, CancellationToken cancellationToken = default)
        {
            Cancels.Add((robotId, navigateCommandId));
            return Task.FromResult(true);
        }

        public List<(Guid RobotId, string Mode)> Stops { get; } = [];
        public List<Guid> Resumes { get; } = [];
        public List<(Guid RobotId, Guid EndpointId)> Localizes { get; } = [];

        /// <summary>LOCALIZE refused as busy this many times first (a STOP still running on the robot).</summary>
        public int LocalizeBusyTimes { get; set; }
        public RobotCommandSummary? LatestHold { get; set; }

        public Task<RobotCommandSummary?> GetLatestHoldCommandAsync(Guid robotId, CancellationToken cancellationToken = default) =>
            Task.FromResult(LatestHold);

        public Task<Guid?> LocalizeRobotAtEndpointAsync(Guid robotId, Guid endpointId, CancellationToken cancellationToken = default)
        {
            if (LocalizeBusyTimes > 0)
            {
                LocalizeBusyTimes--;
                return Task.FromResult<Guid?>(null);
            }

            Localizes.Add((robotId, endpointId));
            return Task.FromResult<Guid?>(Guid.NewGuid());
        }

        public Task<Guid?> StopRobotAsync(Guid robotId, string mode, string? reason, CancellationToken cancellationToken = default)
        {
            Stops.Add((robotId, mode));
            return Task.FromResult<Guid?>(Guid.NewGuid());
        }

        public List<Guid> Maintenance { get; } = [];
        public bool MaintenanceRefused { get; set; }

        public Task StartRecoveryMaintenanceAsync(Guid robotId, string reason, CancellationToken cancellationToken = default)
        {
            if (MaintenanceRefused)
                throw new ConflictException("The robot still runs a command.", "robot_busy");
            Maintenance.Add(robotId);
            return Task.CompletedTask;
        }

        public Task<Guid?> ResumeRobotAsync(Guid robotId, CancellationToken cancellationToken = default)
        {
            Resumes.Add(robotId);
            if (Robots.TryGetValue(robotId, out var robot))
            {
                Robots[robotId] = robot with { MotionHeld = false };
            }

            return Task.FromResult<Guid?>(Guid.NewGuid());
        }

        public Task RequestHumanInteractionAsync(
            Guid robotId,
            Guid jobId,
            Guid jobStepId,
            string interactionType,
            Guid containerId,
            Guid endpointId,
            CancellationToken cancellationToken = default)
        {
            InteractionRequests.Add((robotId, jobStepId, interactionType, containerId, endpointId));
            return Task.CompletedTask;
        }

        public Task PublishInteractionResultAsync(
            Guid robotId,
            Guid jobStepId,
            Guid confirmMessageId,
            bool accepted,
            string? reasonCode,
            CancellationToken cancellationToken = default)
        {
            InteractionResults.Add((robotId, jobStepId, confirmMessageId, accepted, reasonCode));
            return Task.CompletedTask;
        }
    }

    private sealed class FakeNavigation : INavigationModule
    {
        public Dictionary<Guid, EndpointPoseSnapshot> Poses { get; } = [];

        public Task<EndpointPoseSnapshot?> GetEndpointPoseAsync(Guid endpointId, CancellationToken cancellationToken = default) =>
            Task.FromResult(Poses.GetValueOrDefault(endpointId));

        /// <summary>Null unless a test sets it (most tests run without a map snapshot).</summary>
        public MapVersionSnapshot? Map { get; set; }

        public Task<MapVersionSnapshot?> GetMapVersionAsync(Guid mapVersionId, CancellationToken cancellationToken = default) =>
            Task.FromResult(Map?.Id == mapVersionId ? Map : null);

        public Task<IReadOnlyList<EndpointSnapshot>> GetEndpointsAsync(IReadOnlyCollection<Guid> endpointIds, CancellationToken cancellationToken = default) =>
            Task.FromResult<IReadOnlyList<EndpointSnapshot>>([]);

        public Task<EndpointPoseSnapshot?> GetEndpointPoseByCodeAsync(Guid mapVersionId, string code, CancellationToken cancellationToken = default) =>
            Task.FromResult(Poses.Values.FirstOrDefault(p => p.MapVersionId == mapVersionId && p.Code == code));

        public List<EndpointPoseWithType> OnMap { get; } = [];

        public Task<IReadOnlyList<EndpointPoseWithType>> GetEndpointsOnMapAsync(Guid mapVersionId, CancellationToken cancellationToken = default) =>
            Task.FromResult<IReadOnlyList<EndpointPoseWithType>>(OnMap);
    }

    private sealed class FakeRequestActivity : ITransportRequestActivityQuery
    {
        public string? Status { get; set; }

        public Task<string?> GetStatusAsync(Guid transportRequestId, CancellationToken cancellationToken = default) =>
            Task.FromResult(Status);
    }

    private sealed class RecordingEvents : IIntegrationEventPublisher
    {
        private readonly List<IIntegrationEvent> _events = [];

        public IEnumerable<T> Of<T>() => _events.OfType<T>();

        public Task PublishAsync<TEvent>(TEvent integrationEvent, CancellationToken cancellationToken = default)
            where TEvent : IIntegrationEvent
        {
            _events.Add(integrationEvent);
            return Task.CompletedTask;
        }
    }
}
