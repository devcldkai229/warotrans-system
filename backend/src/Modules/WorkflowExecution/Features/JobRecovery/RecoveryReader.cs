using Microsoft.EntityFrameworkCore;
using WaroTrans.BuildingBlocks.Abstractions;
using WaroTrans.BuildingBlocks.Authorization;
using WaroTrans.Warehouse.Contracts;
using WaroTrans.WorkflowExecution.Entities;
using WaroTrans.WorkflowExecution.Execution;
using WaroTrans.WorkflowExecution.Features.Shared;
using WaroTrans.WorkflowExecution.Persistence;

namespace WaroTrans.WorkflowExecution.Features.JobRecovery;

/// <summary>
/// A recovery case as one role sees it: what it may do now (availableActions) follows from the role and from who is in
/// charge. Staff: the cargo. Technician: the failed robot. Administrator: people, priority, robot override, decisions.
/// </summary>
public sealed class RecoveryReader(
    WorkflowExecutionDbContext db,
    IWarehouseModule warehouse,
    JobExecutionEngine engine,
    ICurrentUser user,
    IAccountNameLookup? names = null)
{
    public async Task<JobRecoveryDto?> ReadAsync(Guid jobId, CancellationToken cancellationToken)
    {
        var recovery = await db.JobRecoveryCases.AsNoTracking()
            .Where(c => c.JobId == jobId)
            .OrderByDescending(c => c.CreatedAt)
            .FirstOrDefaultAsync(cancellationToken);
        return recovery is null ? null : await ToDtoAsync(recovery, cancellationToken);
    }

    public async Task<JobRecoveryDto> ToDtoAsync(JobRecoveryCase recovery, CancellationToken cancellationToken)
    {
        var jobId = recovery.JobId;
        var arrived = recovery.MoveStepId is { } stepId
            && await db.JobSteps.AsNoTracking().AnyAsync(s => s.Id == stepId && s.Status == Enums.JobStepStatus.COMPLETED, cancellationToken);
        var discrepancies = await db.RecoveryDiscrepancies.AsNoTracking().Where(d => d.CaseId == recovery.Id).ToListAsync(cancellationToken);
        var containerIds = recovery.ContainerIds.Concat(discrepancies.Select(d => d.ContainerId)).Distinct().ToList();
        var barcodes = (await warehouse.GetContainersAsync(containerIds, cancellationToken)).ToDictionary(item => item.Id, item => item.Barcode);
        var custody = await engine.RecoveryCustodyAsync(recovery, cancellationToken);
        var active = recovery.ResolvedAt is null
            && await db.Jobs.AsNoTracking().AnyAsync(job => job.Id == jobId && job.Status == Enums.JobStatus.RECOVERY_REQUIRED, cancellationToken);
        var me = user.AccountId;

        var isStaff = user.IsStaff;
        var isTech = user.IsTechnician;
        var isAdmin = user.IsAdmin;
        var own = recovery.ClaimedBy == me;
        var ownership = !active ? "job_not_in_recovery" : own ? null : "recovery_claim_required";
        var target = recovery.Status == JobRecoveryStatuses.TargetAssigned;
        var waiting = recovery.Status == JobRecoveryStatuses.Open && recovery.RescueMode is not null;
        var requestDenial = active ? await engine.RecoveryRequestDenialAsync(jobId, cancellationToken) : null;
        var openDiscrepancy = discrepancies.Any(d => d.Decision is null);
        var confirmDenial = ownership ?? requestDenial
            ?? (openDiscrepancy ? "recovery_exception_open" : !target ? "recovery_no_target" : !arrived ? "recovery_robot_not_arrived" : null);
        var canArm = confirmDenial is null && recovery.ToRobotId is { } targetId && await engine.CanArmRecoveryButtonAsync(targetId, cancellationToken);
        var phased = recovery.Phase is not null && engine.RecoveryRequiresSourceSecured;
        var open = active && recovery.Status == JobRecoveryStatuses.Open;
        var assessed = recovery.AssessmentResult is not null;
        var cargoOnFailedRobot = custody.Values.Any(c => c.Type == CustodyTypes.Robot && c.Id == recovery.FromRobotId);
        var techOther = recovery.TechnicianId is { } tech && tech != me ? "recovery_technician_other" : null;
        var heldByMe = custody.Values.Count(c => c.Type == CustodyTypes.Staff && c.Id == me);
        var offRobot = custody.Values.Count(c => c.Type is CustodyTypes.Staff or CustodyTypes.RecoveryStation);
        var byHand = recovery.Decision is { } decision && RecoveryDecisions.ByHand.Contains(decision);

        var checklist = string.IsNullOrWhiteSpace(recovery.AssessmentChecklistJson)
            ? new List<RecoveryChecklistItem>()
            : System.Text.Json.JsonSerializer.Deserialize<List<RecoveryChecklistItem>>(recovery.AssessmentChecklistJson,
                new System.Text.Json.JsonSerializerOptions(System.Text.Json.JsonSerializerDefaults.Web)) ?? [];

        var people = new[] { recovery.ClaimedBy, recovery.PendingOperatorId, recovery.TechnicianId, recovery.DecidedBy, recovery.AssessedBy, recovery.SourceSecuredBy }
            .Concat(discrepancies.Select(d => (Guid?)d.ReportedBy))
            // Whoever holds cargo now is named on the cargo line.
            .Concat(custody.Values.Where(c => c.Type == CustodyTypes.Staff).Select(c => (Guid?)c.Id))
            .Where(id => id is not null).Select(id => id!.Value).Distinct().ToList();
        var nameOf = names is null ? new Dictionary<Guid, string>() : await names.GetNamesAsync(people, cancellationToken);

        List<ActionAvailability> actions =
        [
            // ---- Staff: the cargo
            ActionAvailability.Of("CLAIM", !active ? "job_not_in_recovery" : recovery.ClaimedBy is null ? null : "recovery_claimed", isStaff),
            ActionAvailability.Of("RELEASE", ownership ?? (target ? "recovery_target_assigned" : heldByMe > 0 ? "recovery_operator_holds_cargo" : null), isStaff),
            ActionAvailability.Of("UNLOAD", ownership ?? (phased && !assessed ? "recovery_assessment_required"
                : cargoOnFailedRobot ? null : "recovery_nothing_on_robot"), isStaff),
            ActionAvailability.Of("REPORT_DISCREPANCY", ownership, isStaff),
            ActionAvailability.Of("CONFIRM", confirmDenial, isStaff),
            ActionAvailability.Of("ARM_BUTTON", confirmDenial ?? (canArm ? null : "recovery_button_unavailable"), isStaff),
            ActionAvailability.Of("RESOLVE_MANUALLY", ownership ?? (target ? "recovery_target_assigned" : !byHand ? "recovery_decision_required" : null), isStaff),
            ActionAvailability.Of("MANUAL_DELIVERY", ownership ?? (recovery.Decision != RecoveryDecisions.ManualDelivery ? "recovery_decision_required"
                : offRobot == 0 ? "recovery_cargo_still_on_robot" : null), isStaff),
            ActionAvailability.Of("TAKE_OVER", !active ? "job_not_in_recovery" : recovery.PendingOperatorId == me ? null : "recovery_handover_not_pending", isStaff),
            // ---- Technician: the failed robot
            ActionAvailability.Of("ASSESS", !open ? "recovery_not_open" : assessed ? "recovery_assessed" : techOther, isTech),
            ActionAvailability.Of("VERIFY_LOCATION", !active ? "job_not_in_recovery" : techOther, isTech),
            ActionAvailability.Of("REPORT_RECOVERED", !open ? "recovery_not_open"
                : !cargoOnFailedRobot || custody.Values.Any(c => c.Type != CustodyTypes.Robot) ? "recovery_cargo_off_robot"
                : recovery.ExceptionKind == RecoveryExceptions.RobotRecovered ? "recovery_exception_open"
                : techOther, isTech),
            ActionAvailability.Of("SOURCE_CARRY", !active ? "job_not_in_recovery"
                : !assessed ? "recovery_assessment_required"
                : target ? "recovery_target_assigned"
                : cargoOnFailedRobot ? "recovery_cargo_still_on_robot"
                : techOther, isTech),
            // ---- Administrator: people, priority, robot, decisions
            ActionAvailability.Of("SET_PRIORITY", !active ? "job_not_in_recovery" : null, isAdmin),
            ActionAvailability.Of("ASSIGN_TECHNICIAN", !active ? "job_not_in_recovery" : null, isAdmin),
            ActionAvailability.Of("ASSIGN_OPERATOR", !active ? "job_not_in_recovery" : null, isAdmin),
            ActionAvailability.Of("ESCALATE", !active ? "job_not_in_recovery" : null, isAdmin),
            ActionAvailability.Of("OVERRIDE_ROBOT", !open ? (target ? "recovery_target_assigned" : "recovery_not_open")
                : phased && recovery.SourceSecuredAt is null ? "recovery_source_not_secured" : requestDenial, isAdmin),
            ActionAvailability.Of("CLEAR_OVERRIDE", !open ? "recovery_not_open" : recovery.RescueMode == RescueModes.Robot ? null : "recovery_no_override", isAdmin),
            ActionAvailability.Of("RECALL", !active ? "job_not_in_recovery" : !target ? "recovery_no_target"
                : recovery.ButtonArmId is not null ? "recovery_button_armed" : null, isAdmin),
            ActionAvailability.Of("DECIDE", !active ? "job_not_in_recovery" : null, isAdmin),
        ];

        return new JobRecoveryDto(
            recovery.Id, recovery.JobId, recovery.Status, recovery.Reason, recovery.FromRobotId, recovery.ToRobotId, recovery.RecoveryEndpointId,
            recovery.ContainerIds, arrived, recovery.ConfirmedBy, recovery.ConfirmedAt, recovery.Note, recovery.CreatedAt, recovery.ResolvedAt,
            recovery.ClaimedBy, recovery.Version, recovery.ContainerIds.Select(id => new RecoveryContainerDto(id, barcodes.GetValueOrDefault(id),
                custody.TryGetValue(id, out var held) ? held.Type : CustodyTypes.Robot, custody.TryGetValue(id, out var h) ? h.Id : recovery.FromRobotId,
                recovery.TripContainerIds is null || recovery.TripContainerIds.Contains(id))).ToList(),
            actions, active && recovery.ButtonArmId is not null, recovery.ConfirmedByRobotId,
            recovery.Phase, recovery.RecoveryMode,
            new RecoveryFaultDto(recovery.LastPoseX, recovery.LastPoseY, recovery.LastPoseYaw, recovery.LastPoseAt,
                recovery.FaultMapVersionId, recovery.FaultErrorCode, recovery.FaultRobotOnline),
            recovery.AssessmentResult is null ? null
                : new RecoveryAssessmentDto(recovery.AssessmentResult, recovery.AssessedBy, recovery.AssessedAt, checklist, recovery.AssessmentNote),
            recovery.LocationVerified
                ? new RecoveryLocationDto(recovery.VerifiedX, recovery.VerifiedY, recovery.LocationVerifiedBy, recovery.LocationVerifiedAt)
                : null,
            recovery.SourceEndpointId, false, recovery.SourceSecuredAt, recovery.SourceSecuredBy,
            recovery.RescueMode is null ? null
                : new RecoveryRescueDto(recovery.RescueMode, recovery.RescueRobotId, recovery.RescueEndpointId, recovery.RescueRequestedBy,
                    recovery.RescueRequestedAt, waiting))
        {
            TechnicianId = recovery.TechnicianId,
            PendingOperatorId = recovery.PendingOperatorId,
            WaitingReason = recovery.WaitingReason,
            WaitingSince = recovery.WaitingSince,
            EscalatedAt = recovery.EscalatedAt,
            EscalationReason = recovery.EscalationReason,
            ExceptionKind = recovery.ExceptionKind,
            Decision = recovery.Decision is null ? null
                : new RecoveryDecisionDto(recovery.Decision, recovery.DecisionNote, recovery.DecidedBy, recovery.DecidedAt),
            TripNo = recovery.TripNo,
            ParentCaseId = recovery.ParentCaseId,
            Discrepancies = discrepancies.OrderBy(d => d.ReportedAt).Select(d => new RecoveryDiscrepancyDto(
                d.ContainerId, barcodes.GetValueOrDefault(d.ContainerId), d.Kind, d.Note, d.ReportedBy, d.ReportedAt, d.Decision, d.DecidedAt)).ToList(),
            HeldByMe = heldByMe,
            Names = nameOf
        };
    }
}
