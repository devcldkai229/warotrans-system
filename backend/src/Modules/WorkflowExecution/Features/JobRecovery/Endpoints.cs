using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Routing;
using Microsoft.EntityFrameworkCore;
using WaroTrans.BuildingBlocks.Abstractions;
using WaroTrans.BuildingBlocks.Authorization;
using WaroTrans.BuildingBlocks.Exceptions;
using WaroTrans.Warehouse.Contracts;
using WaroTrans.WorkflowExecution.Entities;
using WaroTrans.WorkflowExecution.Execution;
using WaroTrans.WorkflowExecution.Features.Shared;
using WaroTrans.WorkflowExecution.Persistence;
using WaroTrans.WorkflowExecution.Services;

namespace WaroTrans.WorkflowExecution.Features.JobRecovery;

public sealed record JobRecoveryDto(
    Guid Id,
    Guid JobId,
    string Status,
    string Reason,
    Guid? FromRobotId,
    Guid? ToRobotId,
    Guid? RecoveryEndpointId,
    IReadOnlyList<Guid> ContainerIds,
    bool RobotArrived,
    Guid? ConfirmedBy,
    DateTimeOffset? ConfirmedAt,
    string? Note,
    DateTimeOffset CreatedAt,
    DateTimeOffset? ResolvedAt,
    Guid? ClaimedBy,
    int Version,
    IReadOnlyList<RecoveryContainerDto> Containers,
    IReadOnlyList<ActionAvailability> AvailableActions,
    bool ButtonArmed,
    Guid? ConfirmedByRobotId,
    string? Phase = null,
    string? RecoveryMode = null,
    RecoveryFaultDto? Fault = null,
    RecoveryAssessmentDto? Assessment = null,
    RecoveryLocationDto? VerifiedLocation = null,
    Guid? SourceEndpointId = null,
    bool SourceArrived = false,
    DateTimeOffset? SourceSecuredAt = null,
    Guid? SourceSecuredBy = null,
    RecoveryRescueDto? Rescue = null)
{
    /// <summary>NORMAL waits behind work queued before it; HIGH goes first (an Administrator sets it).</summary>
    public string Priority { get; init; } = RecoveryPriorities.Normal;
    public Guid? TechnicianId { get; init; }

    /// <summary>The staff member taking over once they scan the cargo the current operator holds.</summary>
    public Guid? PendingOperatorId { get; init; }

    /// <summary>Why the system has not sent a rescue robot yet, and since when.</summary>
    public string? WaitingReason { get; init; }
    public DateTimeOffset? WaitingSince { get; init; }
    public DateTimeOffset? EscalatedAt { get; init; }
    public string? EscalationReason { get; init; }

    /// <summary>What an Administrator has to decide (NO_ROBOT, NO_POINT, DISCREPANCY, REQUEST_CANCELLED, CAPACITY, ESCALATED).</summary>
    public string? ExceptionKind { get; init; }
    public RecoveryDecisionDto? Decision { get; init; }
    public int TripNo { get; init; } = 1;
    public Guid? ParentCaseId { get; init; }
    public IReadOnlyList<RecoveryDiscrepancyDto> Discrepancies { get; init; } = [];

    /// <summary>Containers the caller holds now (a staff member who holds cargo cannot walk away from the case).</summary>
    public int HeldByMe { get; init; }

    /// <summary>Display names of the people the case mentions.</summary>
    public IReadOnlyDictionary<Guid, string> Names { get; init; } = new Dictionary<Guid, string>();
}

public sealed record RecoveryDecisionDto(string Decision, string? Note, Guid? DecidedBy, DateTimeOffset? DecidedAt);

public sealed record RecoveryDiscrepancyDto(
    Guid ContainerId, string? Barcode, string Kind, string? Note, Guid ReportedBy, DateTimeOffset ReportedAt, string? Decision, DateTimeOffset? DecidedAt);

/// <summary>
/// How the second robot is asked for: SYSTEM (the system chooses) or ROBOT (a person named it, it may be busy and is
/// waited for). Waiting: asked for, no robot on its way yet.
/// </summary>
public sealed record RecoveryRescueDto(
    string Mode, Guid? RobotId, Guid? EndpointId, Guid? RequestedBy, DateTimeOffset? RequestedAt, bool Waiting);

/// <summary>The failed robot when the case opened. A hint for finding it, never proof of where it stands now.</summary>
public sealed record RecoveryFaultDto(
    double? X, double? Y, double? Yaw, DateTimeOffset? SeenAt, Guid? MapVersionId, string? ErrorCode, bool? Online);

public sealed record RecoveryAssessmentDto(
    string Result, Guid? AssessedBy, DateTimeOffset? AssessedAt, IReadOnlyList<RecoveryChecklistItem> Checklist, string? Note);

public sealed record RecoveryLocationDto(double? X, double? Y, Guid? VerifiedBy, DateTimeOffset? VerifiedAt);

public sealed record RequestRecoveryRequest(string? Reason);

public sealed record AssessRecoveryRequest(Guid CaseId, int Version, string? Result, IReadOnlyList<RecoveryChecklistItem>? Checklist, string? Note);

public sealed record VerifyRecoveryLocationRequest(Guid CaseId, int Version, Guid? EndpointId, double? X, double? Y);

/// <summary>The technician carried the failed robot to this parking / recovery point (its cargo already taken off).</summary>
public sealed record CarryRecoverySourceRequest(Guid CaseId, int Version, Guid EndpointId, string? Note);

/// <param name="HolderType">Who holds it now: ROBOT (the failed one, or the second after the transfer), STAFF or RECOVERY_STATION.</param>
/// <param name="InTrip">Rides with this trip (a split recovery takes the rest on a later trip).</param>
public sealed record RecoveryContainerDto(Guid ContainerId, string? Barcode, string HolderType = "ROBOT", Guid? HolderId = null, bool InTrip = true);

/// <param name="StorageLocationId">RETURN_TO_STORAGE: the shelf; null: each container's own source shelf.</param>
/// <param name="LocationCode">RETURN_TO_STORAGE: the shelf label scanned there.</param>
public sealed record ResolveRecoveryManuallyRequest(
    Guid CaseId, int Version, string Disposition, IReadOnlyList<HandoverStopScan> Scans, string? ProblemCode, string? Note,
    Guid? StorageLocationId = null, short? LevelNo = null, string? LocationCode = null);

/// <param name="LocationCode">The label scanned where the cargo was set down: its destination shelf or point.</param>
public sealed record ManualDeliveryRequest(Guid CaseId, int Version, IReadOnlyList<HandoverStopScan> Scans, string? LocationCode, string? Note);

public sealed record UnloadRecoveryCargoRequest(
    Guid CaseId, int Version, IReadOnlyList<HandoverStopScan> Scans, string Holder, Guid? EndpointId, string? Note);

public sealed record RecoveryVersionRequest(Guid CaseId, int Version);

public sealed record RecoveryVersionNoteRequest(Guid CaseId, int Version, string? Note);

/// <summary>An Administrator names the rescue robot (checked like any choice; only busy, it is waited for).</summary>
public sealed record OverrideRecoveryRobotRequest(Guid CaseId, int Version, Guid RobotId);

public sealed record RecoveryPriorityRequest(Guid CaseId, int Version, string Priority, string? Reason);

/// <param name="AccountId">Null: any technician the robot is assigned to.</param>
public sealed record RecoveryTechnicianRequest(Guid CaseId, int Version, Guid? AccountId);

public sealed record RecoveryOperatorRequest(Guid CaseId, int Version, Guid AccountId);

public sealed record RecoveryEscalateRequest(Guid CaseId, int Version, string? Reason, bool High);

public sealed record RecoveryDecisionRequest(Guid CaseId, int Version, string Decision, string? Note);

public sealed record RecoveryDiscrepancyRequest(Guid CaseId, int Version, IReadOnlyList<RecoveryDiscrepancyItem> Items);

public sealed record RecoveryScanRequest(Guid CaseId, int Version, IReadOnlyList<HandoverStopScan> Scans, string? Note);

public sealed record ConfirmRecoveryTransferRequest(
    Guid CaseId, int Version, Guid RobotId, IReadOnlyList<HandoverStopScan>? Scans, string? Note);

/// <summary>
/// WFX-04 payload recovery, one route per responsibility: Staff the cargo, Technician the failed robot, Administrator the
/// people, priority, robot override and decisions. The system chooses the rescue robot and the transfer point.
/// </summary>
public static class JobRecoveryEndpoints
{
    private const string Tag = "Jobs";

    public static void Map(RouteGroupBuilder group)
    {
        group.MapGet("/jobs/{id:guid}/recovery", async (
                Guid id, RecoveryReader reader, ICurrentUser currentUser, StaffWarehouseScope warehouseScope, CancellationToken cancellationToken) =>
            {
                await warehouseScope.EnsureJobAccessAsync(id, currentUser, cancellationToken);
                return Results.Ok(new { recovery = await reader.ReadAsync(id, cancellationToken) });
            })
            .RequireRoles(AppRoles.Everyone)
            .WithName("GetJobRecovery")
            .WithSummary("The latest recovery of a Job, with what the caller's role may do now; null when it never needed one")
            .WithTags(Tag);

        group.MapGet("/jobs/{id:guid}/recovery/endpoint-candidates", async (
                Guid id, string? @for, JobExecutionEngine engine, ICurrentUser currentUser, StaffWarehouseScope warehouseScope,
                CancellationToken cancellationToken) =>
            {
                await warehouseScope.EnsureJobAccessAsync(id, currentUser, cancellationToken);
                var forSource = string.Equals(@for, "SOURCE", StringComparison.OrdinalIgnoreCase);
                return Results.Ok(new { items = await engine.ListRecoveryEndpointCandidatesAsync(id, forSource, cancellationToken) });
            })
            .RequireRoles(AppRoles.Everyone)
            .WithName("ListRecoveryEndpointCandidates")
            .WithSummary("Parking / queue points for the failed robot (for=SOURCE) or where the system would bring the rescue robot (for=TARGET)")
            .WithTags(Tag);

        // Staff or a technician may ask for help; the system also opens a case by itself when the robot's fault stopped the Job.
        group.MapPost("/jobs/{id:guid}/recovery/request", async (
                Guid id, RequestRecoveryRequest? request, JobExecutionEngine engine, RecoveryReader reader,
                ICurrentUser currentUser, StaffWarehouseScope warehouseScope, CancellationToken cancellationToken) =>
            {
                await warehouseScope.EnsureJobAccessAsync(id, currentUser, cancellationToken);
                await engine.RequestRecoveryAsync(id, request?.Reason, cancellationToken);
                return Results.Ok(new { recovery = await reader.ReadAsync(id, cancellationToken) });
            })
            .RequireRoles(AppRoles.Staff, AppRoles.Technician)
            .Audited("job.recovery_requested", "JOB", "id")
            .WithName("RequestJobRecovery")
            .WithSummary("A paused Job with cargo on board needs a payload recovery (idempotent)")
            .WithTags(Tag);

        MapStaff(group);
        MapTechnician(group);
        MapAdministrator(group);
    }

    // ------------------------------------------------------------------ staff: the cargo

    private static void MapStaff(RouteGroupBuilder group)
    {
        MapClaim("claim", release: false);
        MapClaim("release", release: true);

        void MapClaim(string path, bool release)
        {
            group.MapPost($"/jobs/{{id:guid}}/recovery/{path}", async (
                    Guid id, RecoveryVersionRequest request, JobExecutionEngine engine, RecoveryReader reader,
                    ICurrentUser currentUser, StaffWarehouseScope warehouseScope, CancellationToken cancellationToken) =>
                {
                    await warehouseScope.EnsureJobAccessAsync(id, currentUser, cancellationToken);
                    await engine.SetRecoveryClaimAsync(id, Access(request.CaseId, request.Version, currentUser), release, cancellationToken);
                    return Results.Ok(new { recovery = await reader.ReadAsync(id, cancellationToken) });
                })
                .RequireRoles(AppRoles.Staff).Audited($"job.recovery_{path}", "JOB", "id")
                .WithName(release ? "ReleaseJobRecovery" : "ClaimJobRecovery").WithTags(Tag);
        }

        group.MapPost("/jobs/{id:guid}/recovery/unload-confirm", async (
                Guid id, UnloadRecoveryCargoRequest request, JobExecutionEngine engine, RecoveryReader reader,
                ICurrentUser currentUser, StaffWarehouseScope warehouseScope, CancellationToken cancellationToken) =>
            {
                await warehouseScope.EnsureJobAccessAsync(id, currentUser, cancellationToken);
                EnsureNote(request.Note);
                await engine.UnloadRecoveryCargoAsync(id, Access(request.CaseId, request.Version, currentUser), request.Scans ?? [],
                    request.Holder, request.EndpointId, request.Note, cancellationToken);
                return Results.Ok(new { recovery = await reader.ReadAsync(id, cancellationToken) });
            })
            .RequireRoles(AppRoles.Staff)
            .Audited("job.recovery_cargo_unloaded", "JOB", "id")
            .WithName("UnloadJobRecoveryCargo")
            .WithSummary("Staff scanned containers off the failed robot; they (STAFF) or a recovery point (RECOVERY_STATION) hold them")
            .WithTags(Tag);

        group.MapPost("/jobs/{id:guid}/recovery/discrepancy", async (
                Guid id, RecoveryDiscrepancyRequest request, JobExecutionEngine engine, RecoveryReader reader,
                ICurrentUser currentUser, StaffWarehouseScope warehouseScope, CancellationToken cancellationToken) =>
            {
                await warehouseScope.EnsureJobAccessAsync(id, currentUser, cancellationToken);
                await engine.ReportRecoveryDiscrepancyAsync(id, Access(request.CaseId, request.Version, currentUser), request.Items ?? [],
                    cancellationToken);
                return Results.Ok(new { recovery = await reader.ReadAsync(id, cancellationToken) });
            })
            .RequireRoles(AppRoles.Staff)
            .Audited("job.recovery_discrepancy_reported", "JOB", "id")
            .WithName("ReportJobRecoveryDiscrepancy")
            .WithSummary("A container of the recovery is missing or damaged: an administrator decides what becomes of it")
            .WithTags(Tag);

        group.MapPost("/jobs/{id:guid}/recovery/operator-handover/confirm", async (
                Guid id, RecoveryScanRequest request, JobExecutionEngine engine, RecoveryReader reader,
                ICurrentUser currentUser, StaffWarehouseScope warehouseScope, CancellationToken cancellationToken) =>
            {
                await warehouseScope.EnsureJobAccessAsync(id, currentUser, cancellationToken);
                await engine.ConfirmOperatorHandoverAsync(id, Access(request.CaseId, request.Version, currentUser), request.Scans ?? [],
                    cancellationToken);
                return Results.Ok(new { recovery = await reader.ReadAsync(id, cancellationToken) });
            })
            .RequireRoles(AppRoles.Staff)
            .Audited("job.recovery_operator_handover", "JOB", "id")
            .WithName("ConfirmJobRecoveryOperatorHandover")
            .WithSummary("The staff member the case was given to scanned the cargo from the previous one and takes over")
            .WithTags(Tag);

        group.MapPost("/jobs/{id:guid}/recovery/manual-delivery", async (
                Guid id, ManualDeliveryRequest request, JobExecutionEngine engine, RecoveryReader reader,
                ICurrentUser currentUser, StaffWarehouseScope warehouseScope, CancellationToken cancellationToken) =>
            {
                await warehouseScope.EnsureJobAccessAsync(id, currentUser, cancellationToken);
                EnsureNote(request.Note);
                await engine.ConfirmManualDeliveryAsync(id, Access(request.CaseId, request.Version, currentUser), request.Scans ?? [],
                    request.Note, cancellationToken, request.LocationCode);
                return Results.Ok(new { recovery = await reader.ReadAsync(id, cancellationToken) });
            })
            .RequireRoles(AppRoles.Staff)
            .Audited("job.recovery_delivered_by_hand", "JOB", "id")
            .WithName("ConfirmJobRecoveryManualDelivery")
            .WithSummary("MANUAL_DELIVERY decided: staff scanned the containers at their destination; they are posted as delivered")
            .WithTags(Tag);

        group.MapPost("/jobs/{id:guid}/recovery/resolve-manually", async (
                Guid id, ResolveRecoveryManuallyRequest request, JobExecutionEngine engine, RecoveryReader reader,
                ICurrentUser currentUser, StaffWarehouseScope warehouseScope, CancellationToken cancellationToken) =>
            {
                await warehouseScope.EnsureJobAccessAsync(id, currentUser, cancellationToken);
                EnsureNote(request.Note);
                await engine.ResolveRecoveryManuallyAsync(id, Access(request.CaseId, request.Version, currentUser), request.Disposition,
                    request.Scans ?? [], request.ProblemCode, request.Note, cancellationToken, request.StorageLocationId, request.LevelNo,
                    request.LocationCode);
                return Results.Ok(new { recovery = await reader.ReadAsync(id, cancellationToken) });
            })
            .RequireRoles(AppRoles.Staff)
            .Audited("job.recovery_resolved_manually", "JOB", "id")
            .WithName("ResolveJobRecoveryManually")
            .WithSummary("Carrying out an administrator's decision: RETURN_TO_STORAGE or QUARANTINE_CARGO (held under a CONTAINER issue)")
            .WithTags(Tag);

        group.MapPost("/jobs/{id:guid}/recovery/transfer-confirm", async (
                Guid id, ConfirmRecoveryTransferRequest request, JobExecutionEngine engine, JobQueries queries, IAuditTrail audit,
                ICurrentUser currentUser, StaffWarehouseScope warehouseScope, CancellationToken cancellationToken) =>
            {
                await warehouseScope.EnsureJobAccessAsync(id, currentUser, cancellationToken);
                var access = Access(request.CaseId, request.Version, currentUser);
                EnsureNote(request.Note);
                var recovery = await engine.ConfirmRecoveryTransferAsync(id, [], access.Actor, request.Note, cancellationToken,
                    access, request.RobotId, request.Scans);
                await audit.RecordAsync(
                    new AuditEntry(
                        "job.payload_transferred",
                        "JOB",
                        id,
                        Before: new Dictionary<string, object?> { ["robotId"] = recovery.FromRobotId },
                        After: new Dictionary<string, object?> { ["robotId"] = recovery.ToRobotId, ["containerIds"] = recovery.ContainerIds },
                        Reason: recovery.Note),
                    cancellationToken);
                return Results.Ok(await queries.GetDetailAsync(id, cancellationToken));
            })
            .RequireRoles(AppRoles.Staff)
            .WithName("ConfirmJobRecoveryTransfer")
            .WithSummary("Staff scanned the cargo onto the rescue robot; the Job now belongs to it")
            .WithTags(Tag);

        group.MapPost("/jobs/{id:guid}/recovery/arm-button", async (
                Guid id, ConfirmRecoveryTransferRequest request, JobExecutionEngine engine, RecoveryReader reader,
                ICurrentUser currentUser, StaffWarehouseScope warehouseScope, CancellationToken cancellationToken) =>
            {
                await warehouseScope.EnsureJobAccessAsync(id, currentUser, cancellationToken);
                await engine.ArmRecoveryTransferAsync(id, Access(request.CaseId, request.Version, currentUser), request.RobotId,
                    request.Scans, cancellationToken);
                return Results.Ok(new { recovery = await reader.ReadAsync(id, cancellationToken) });
            })
            .RequireRoles(AppRoles.Staff).Audited("job.recovery_button_armed", "JOB", "id")
            .WithName("ArmRecoveryTransferButton").WithTags(Tag);
    }

    // ------------------------------------------------------------------ technician: the failed robot

    /// <summary>The robot side is a technician's: the failed robot must be one assigned to them.</summary>
    private static async Task EnsureFailedRobotInScopeAsync(
        Guid jobId, WorkflowExecutionDbContext db, IRobotAccessScope robotScope, CancellationToken cancellationToken)
    {
        var robotId = await db.JobRecoveryCases.AsNoTracking()
            .Where(c => c.JobId == jobId && c.ResolvedAt == null)
            .Select(c => c.FromRobotId)
            .FirstOrDefaultAsync(cancellationToken);
        var scope = await robotScope.GetCurrentAsync(cancellationToken);
        if (robotId is { } id && !scope.Allows(id))
            throw new AppException("This robot is not assigned to you.", 403, "robot_out_of_scope");
    }

    private static void MapTechnician(RouteGroupBuilder group)
    {
        group.MapPost("/jobs/{id:guid}/recovery/assessment", async (
                Guid id, AssessRecoveryRequest request, JobExecutionEngine engine, RecoveryReader reader, WorkflowExecutionDbContext db,
                IRobotAccessScope robotScope, ICurrentUser currentUser, StaffWarehouseScope warehouseScope, CancellationToken cancellationToken) =>
            {
                await warehouseScope.EnsureJobAccessAsync(id, currentUser, cancellationToken);
                await EnsureFailedRobotInScopeAsync(id, db, robotScope, cancellationToken);
                await engine.AssessRecoveryAsync(id, Access(request.CaseId, request.Version, currentUser), request.Result,
                    request.Checklist ?? [], request.Note, cancellationToken);
                return Results.Ok(new { recovery = await reader.ReadAsync(id, cancellationToken) });
            })
            .RequireRoles(AppRoles.Technician)
            .Audited("job.recovery_assessed", "JOB", "id")
            .WithName("AssessJobRecovery")
            .WithSummary("The technician confirms the failed robot cannot move (MANUAL_RECOVERY_REQUIRED): it is held (STOP)")
            .WithTags(Tag);

        group.MapPost("/jobs/{id:guid}/recovery/verify-location", async (
                Guid id, VerifyRecoveryLocationRequest request, JobExecutionEngine engine, RecoveryReader reader, WorkflowExecutionDbContext db,
                IRobotAccessScope robotScope, ICurrentUser currentUser, StaffWarehouseScope warehouseScope, CancellationToken cancellationToken) =>
            {
                await warehouseScope.EnsureJobAccessAsync(id, currentUser, cancellationToken);
                await EnsureFailedRobotInScopeAsync(id, db, robotScope, cancellationToken);
                await engine.VerifyRecoveryLocationAsync(id, Access(request.CaseId, request.Version, currentUser), request.EndpointId,
                    request.X, request.Y, cancellationToken);
                return Results.Ok(new { recovery = await reader.ReadAsync(id, cancellationToken) });
            })
            .RequireRoles(AppRoles.Technician)
            .Audited("job.recovery_location_verified", "JOB", "id")
            .WithName("VerifyJobRecoveryLocation")
            .WithSummary("The technician found the failed robot at this endpoint or point")
            .WithTags(Tag);

        group.MapPost("/jobs/{id:guid}/recovery/robot-recovered", async (
                Guid id, RecoveryVersionNoteRequest request, JobExecutionEngine engine, RecoveryReader reader, WorkflowExecutionDbContext db,
                IRobotAccessScope robotScope, ICurrentUser currentUser, StaffWarehouseScope warehouseScope, CancellationToken cancellationToken) =>
            {
                await warehouseScope.EnsureJobAccessAsync(id, currentUser, cancellationToken);
                await EnsureFailedRobotInScopeAsync(id, db, robotScope, cancellationToken);
                EnsureNote(request.Note);
                await engine.ReportRobotRecoveredAsync(id, Access(request.CaseId, request.Version, currentUser), request.Note, cancellationToken);
                return Results.Ok(new { recovery = await reader.ReadAsync(id, cancellationToken) });
            })
            .RequireRoles(AppRoles.Technician)
            .Audited("job.recovery_robot_recovered", "JOB", "id")
            .WithName("ReportJobRecoveryRobotRecovered")
            .WithSummary("The technician found the failed robot working again with its cargo on it; an administrator decides whether it carries on")
            .WithTags(Tag);

        group.MapPost("/jobs/{id:guid}/recovery/source-carried", async (
                Guid id, CarryRecoverySourceRequest request, JobExecutionEngine engine, RecoveryReader reader, WorkflowExecutionDbContext db,
                IRobotAccessScope robotScope, ICurrentUser currentUser, StaffWarehouseScope warehouseScope, CancellationToken cancellationToken) =>
            {
                await warehouseScope.EnsureJobAccessAsync(id, currentUser, cancellationToken);
                await EnsureFailedRobotInScopeAsync(id, db, robotScope, cancellationToken);
                await engine.CarryRecoverySourceAsync(id, Access(request.CaseId, request.Version, currentUser), request.EndpointId,
                    request.Note, cancellationToken);
                return Results.Ok(new { recovery = await reader.ReadAsync(id, cancellationToken) });
            })
            .RequireRoles(AppRoles.Technician)
            .Audited("job.recovery_source_carried", "JOB", "id")
            .WithName("CarryJobRecoverySource")
            .WithSummary("The technician carried the failed robot (cargo already off) to a parking / queue point; the system then asks for a rescue robot")
            .WithTags(Tag);
    }

    // ------------------------------------------------------------------ administrator: people, priority, robot, decisions

    private static void MapAdministrator(RouteGroupBuilder group)
    {
        group.MapGet("/jobs/{id:guid}/recovery/candidates", async (
                Guid id, JobExecutionEngine engine, CancellationToken cancellationToken) =>
                Results.Ok(new { items = await engine.ListRecoveryCandidatesAsync(id, cancellationToken) }))
            .RequireRoles(AppRoles.Admin).WithName("ListRecoveryRobotCandidates")
            .WithSummary("Every robot with why it would or would not be sent (for an administrator's override)").WithTags(Tag);

        MapAdmin("priority", "job.recovery_priority_set", "SetJobRecoveryPriority",
            async (Guid id, RecoveryPriorityRequest r, JobExecutionEngine e, ICurrentUser u, CancellationToken ct) =>
                await e.SetRecoveryPriorityAsync(id, Access(r.CaseId, r.Version, u), r.Priority, r.Reason, ct));
        MapAdmin("technician", "job.recovery_technician_assigned", "AssignJobRecoveryTechnician",
            async (Guid id, RecoveryTechnicianRequest r, JobExecutionEngine e, ICurrentUser u, CancellationToken ct) =>
                await e.AssignRecoveryTechnicianAsync(id, Access(r.CaseId, r.Version, u), r.AccountId, ct));
        MapAdmin("operator", "job.recovery_operator_assigned", "AssignJobRecoveryOperator",
            async (Guid id, RecoveryOperatorRequest r, JobExecutionEngine e, ICurrentUser u, CancellationToken ct) =>
                await e.AssignRecoveryOperatorAsync(id, Access(r.CaseId, r.Version, u), r.AccountId, ct));
        MapAdmin("escalate", "job.recovery_escalated", "EscalateJobRecovery",
            async (Guid id, RecoveryEscalateRequest r, JobExecutionEngine e, ICurrentUser u, CancellationToken ct) =>
                await e.EscalateRecoveryAsync(id, Access(r.CaseId, r.Version, u), r.Reason, r.High, ct));
        MapAdmin("rescue-robot", "job.recovery_robot_overridden", "OverrideJobRecoveryRobot",
            async (Guid id, OverrideRecoveryRobotRequest r, JobExecutionEngine e, ICurrentUser u, CancellationToken ct) =>
                await e.OverrideRescueRobotAsync(id, Access(r.CaseId, r.Version, u), r.RobotId, ct));
        MapAdmin("rescue-robot/clear", "job.recovery_override_cleared", "ClearJobRecoveryRobotOverride",
            async (Guid id, RecoveryVersionRequest r, JobExecutionEngine e, ICurrentUser u, CancellationToken ct) =>
                await e.ClearRescueOverrideAsync(id, Access(r.CaseId, r.Version, u), ct));
        MapAdmin("recall", "job.recovery_robot_recalled", "RecallJobRecoveryRobot",
            async (Guid id, RecoveryVersionRequest r, JobExecutionEngine e, ICurrentUser u, CancellationToken ct) =>
                await e.UnassignRecoveryRobotAsync(id, ct, Access(r.CaseId, r.Version, u)));
        MapAdmin("decision", "job.recovery_decided", "DecideJobRecovery",
            async (Guid id, RecoveryDecisionRequest r, JobExecutionEngine e, ICurrentUser u, CancellationToken ct) =>
                await e.DecideRecoveryAsync(id, Access(r.CaseId, r.Version, u), r.Decision, r.Note, ct));

        void MapAdmin<TRequest>(string path, string audit, string name,
            Func<Guid, TRequest, JobExecutionEngine, ICurrentUser, CancellationToken, Task<JobRecoveryCase>> act)
        {
            group.MapPost($"/jobs/{{id:guid}}/recovery/{path}", async (
                    Guid id, TRequest request, JobExecutionEngine engine, RecoveryReader reader, ICurrentUser currentUser,
                    CancellationToken cancellationToken) =>
                {
                    await act(id, request, engine, currentUser, cancellationToken);
                    return Results.Ok(new { recovery = await reader.ReadAsync(id, cancellationToken) });
                })
                .RequireRoles(AppRoles.Admin)
                .Audited(audit, "JOB", "id")
                .WithName(name)
                .WithTags(Tag);
        }
    }

    private static RecoveryCaseAccess Access(Guid caseId, int version, ICurrentUser currentUser) =>
        new(caseId, version,
            currentUser.AccountId ?? throw new AppException("An authenticated account is required.", 401, "unauthenticated"),
            currentUser.Role);

    private static void EnsureNote(string? note)
    {
        if (note?.Length > 500)
            throw new DomainValidationException("Keep the note to 500 characters.", "recovery_note_too_long");
    }
}
