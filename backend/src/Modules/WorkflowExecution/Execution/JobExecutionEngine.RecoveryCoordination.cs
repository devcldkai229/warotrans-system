using System.Text.Json;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.Logging;
using WaroTrans.BuildingBlocks;
using WaroTrans.BuildingBlocks.Abstractions;
using WaroTrans.BuildingBlocks.Authorization;
using WaroTrans.BuildingBlocks.Exceptions;
using WaroTrans.Fleet.Contracts;
using WaroTrans.WorkflowExecution.Contracts;
using WaroTrans.WorkflowExecution.Entities;
using WaroTrans.WorkflowExecution.Enums;
using WaroTrans.WorkflowExecution.Persistence;

namespace WaroTrans.WorkflowExecution.Execution;

/// <summary>One container staff could not hand on as it should be: MISSING or DAMAGED.</summary>
public sealed record RecoveryDiscrepancyItem(Guid ContainerId, string Kind, string? Note);

/// <summary>
/// Payload recovery, who does what (2026-12-03):
/// <list type="bullet">
/// <item>Staff: the cargo (claim, unload by scan, hand over to another staff member, report a missing or damaged
/// container, load the rescue robot by scan, resume, deliver by hand when decided).</item>
/// <item>Technician: the failed robot (assess, locate, carry it out of the way, maintenance).</item>
/// <item>System: opens the case, chooses the rescue robot and the transfer point once the failed robot is secured, keeps
/// the custody records, tells the next person, and goes to the Administrators when it cannot go on.</item>
/// <item>Administrator: watches every case, assigns the people, sets the priority, names another rescue robot (still
/// checked like any), and decides the exceptions. Never a step on the floor.</item>
/// </list>
/// </summary>
public sealed partial class JobExecutionEngine
{
    // ------------------------------------------------------------------ history and notifications

    /// <summary>Adds a line to the case history and tells whoever is next (the caller saves).</summary>
    private void RecordRecovery(Job job, JobRecoveryCase recovery, string kind, RecoveryCaseAccess? access = null, string? detail = null,
        Guid? actor = null, string? role = null)
    {
        var text = string.IsNullOrWhiteSpace(detail) ? null : detail.Trim();
        if (text?.Length > 1000) text = text[..1000];
        db.RecoveryCaseEvents.Add(new RecoveryCaseEvent
        {
            Id = Guid.NewGuid(),
            CaseId = recovery.Id,
            JobId = job.Id,
            At = DateTimeOffset.UtcNow,
            ActorId = access?.Actor ?? actor,
            ActorRole = access?.Role ?? role,
            Kind = kind,
            Detail = text
        });
        _pendingEvents.Add(new RecoveryCaseChanged(job.Id, job.JobNo, recovery.Id, kind, recovery.Phase, recovery.FromRobotId,
            recovery.ToRobotId, recovery.TechnicianId, recovery.ClaimedBy, recovery.PendingOperatorId, job.MapVersionId, text,
            recovery.RecoveryEndpointId));
        // The case is over and the failed robot let go of the Job: it goes into maintenance (no Job takes a broken robot)
        // until a technician returns it to service. Not when the technician found it working and it carried on.
        if (kind is RecoveryEventKinds.Transferred or RecoveryEventKinds.Closed
            && recovery.Status != JobRecoveryStatuses.ResumedSameRobot && recovery.FromRobotId is { } failed)
            _maintenanceAfterSave.Add((failed, $"Payload recovery of {job.JobNo}: the robot failed with cargo on board", job.Id, job.JobNo));
    }

    // ------------------------------------------------------------------ the failed robot works again

    /// <summary>The failed robot works again: from now on it is no robot's fault (the Job is resumed by staff).</summary>
    public const string RobotRecoveredCode = "recovery_robot_recovered";

    /// <summary>
    /// The technician found the failed robot working again (restarted, re-localized) with all its cargo still on it. Only
    /// reported: an Administrator decides whether it carries its own cargo on (RESUME_SAME_ROBOT) or the rescue goes on.
    /// </summary>
    public async Task<JobRecoveryCase> ReportRobotRecoveredAsync(
        Guid jobId, RecoveryCaseAccess access, string? note, CancellationToken cancellationToken = default)
    {
        await using var transaction = await JobWriteLock.AcquireAsync(db, jobId, cancellationToken);
        var (job, recovery) = await LoadRecoveryAsync(jobId, cancellationToken);
        EnsureRecoveryVersion(recovery, access);
        EnsureTechnicianInCharge(recovery, access);
        await EnsureFailedRobotCarriesOnAsync(recovery, cancellationToken);
        recovery.ExceptionKind = RecoveryExceptions.RobotRecovered;
        recovery.EscalatedAt = DateTimeOffset.UtcNow;
        recovery.EscalationReason = "The technician says the robot works again with its cargo on board"
                                    + (string.IsNullOrWhiteSpace(note) ? "." : $": {note.Trim()}");
        if (recovery.EscalationReason.Length > 500) recovery.EscalationReason = recovery.EscalationReason[..500];
        recovery.Version++;
        RecordRecovery(job, recovery, RecoveryEventKinds.RobotRecovered, access, recovery.EscalationReason);
        await SaveAndPublishAsync(cancellationToken, transaction);
        return recovery;
    }

    /// <summary>
    /// The failed robot may carry its own cargo on: nothing was taken off it, no rescue robot is on its way, and it is
    /// online and localized.
    /// </summary>
    private async Task EnsureFailedRobotCarriesOnAsync(JobRecoveryCase recovery, CancellationToken cancellationToken)
    {
        if (recovery.Status != JobRecoveryStatuses.Open)
            throw new ConflictException("A rescue robot is on its way: call it back first.", "recovery_target_assigned");
        var custody = await RecoveryCustodyAsync(recovery, cancellationToken);
        if (custody.Values.Any(c => c.Type != CustodyTypes.Robot || c.Id != recovery.FromRobotId))
            throw new ConflictException("Cargo was already taken off the robot: the rescue goes on.", "recovery_cargo_off_robot");
        var robot = recovery.FromRobotId is { } id ? await fleet.GetRobotAsync(id, cancellationToken) : null;
        if (robot is not { IsOnline: true })
            throw new ConflictException("The robot is not online.", "robot_offline");
        if (robot.LocalizationStatus != WaroTrans.Fleet.Enums.LocalizationStatus.LOCALIZED)
            throw new ConflictException("The robot does not know where it is: localize it first.", "robot_not_localized");
        // Still reporting its fault (a broken drive): it would refuse the drive (Fault Injection Lab PR-01 still on).
        if (robot.ErrorCode is { } fault)
            throw new ConflictException($"The robot still reports {fault}: repair it first.", "robot_faulted");
    }

    private static void EnsureCaseOpen(JobRecoveryCase recovery)
    {
        if (recovery.ResolvedAt is not null)
            throw new ConflictException("This recovery is closed.", "recovery_not_open");
    }

    // ------------------------------------------------------------------ the system asks for the rescue robot

    /// <summary>
    /// The failed robot is secured and its cargo is off: the system asks for a rescue robot by itself (the dispatcher
    /// chooses robot and transfer point). Nobody picks one by hand any more; an Administrator may still name one.
    /// </summary>
    private void RequestRescueBySystem(Job job, JobRecoveryCase recovery, string why)
    {
        if (recovery.Status != JobRecoveryStatuses.Open || recovery.RescueMode == RescueModes.System && recovery.RescueRobotId is null)
            return;
        RequestRescue(recovery, RescueModes.System, null, null, null);
        recovery.WaitingReason = null;
        recovery.WaitingSince = DateTimeOffset.UtcNow;
        RecordRecovery(job, recovery, RecoveryEventKinds.RescueRequested, detail: why);
    }

    // ------------------------------------------------------------------ administrator: people, priority, robot

    public async Task<JobRecoveryCase> SetRecoveryPriorityAsync(
        Guid jobId, RecoveryCaseAccess access, string priority, string? reason, CancellationToken cancellationToken = default)
    {
        var value = (priority ?? string.Empty).Trim().ToUpperInvariant();
        if (!RecoveryPriorities.All.Contains(value))
            throw new DomainValidationException("Choose NORMAL or HIGH.", "recovery_priority_invalid");
        await using var transaction = await JobWriteLock.AcquireAsync(db, jobId, cancellationToken);
        var (job, recovery) = await LoadRecoveryAsync(jobId, cancellationToken);
        EnsureRecoveryVersion(recovery, access);
        if (recovery.Priority == value) return recovery;
        recovery.Priority = value;
        recovery.Version++;
        RecordRecovery(job, recovery, RecoveryEventKinds.PriorityChanged, access, $"{value}" + (string.IsNullOrWhiteSpace(reason) ? "" : $": {reason}"));
        await SaveAndPublishAsync(cancellationToken, transaction);
        return recovery;
    }

    /// <summary>The technician in charge of the failed robot: active, a Technician, and the robot assigned to them.</summary>
    public async Task<JobRecoveryCase> AssignRecoveryTechnicianAsync(
        Guid jobId, RecoveryCaseAccess access, Guid? technicianId, CancellationToken cancellationToken = default)
    {
        string? name = null;
        await using var transaction = await JobWriteLock.AcquireAsync(db, jobId, cancellationToken);
        var (job, recovery) = await LoadRecoveryAsync(jobId, cancellationToken);
        EnsureRecoveryVersion(recovery, access);
        if (technicianId is { } id)
        {
            var facts = await AccountAsync(id, cancellationToken);
            if (facts is not { Role: AppRoles.Technician, Active: true })
                throw new DomainValidationException("Choose an active technician.", "recovery_technician_invalid");
            if (recovery.FromRobotId is { } robot && !facts.RobotIds.Contains(robot))
                throw new ConflictException($"{facts.Name} is not assigned to this robot. Assign the robot to them first (Accounts → Robots).",
                    "technician_robot_out_of_scope");
            name = facts.Name;
        }

        if (recovery.TechnicianId == technicianId) return recovery;
        recovery.TechnicianId = technicianId;
        recovery.Version++;
        RecordRecovery(job, recovery, RecoveryEventKinds.TechnicianAssigned, access, name ?? "any technician of the robot");
        await SaveAndPublishAsync(cancellationToken, transaction);
        return recovery;
    }

    /// <summary>
    /// The staff member in charge of the cargo. Moving the case to someone else never moves the cargo: when the current
    /// operator still holds containers, the new one becomes "pending" and takes over only by scanning them (staff
    /// handover); until then the current operator stays in charge.
    /// </summary>
    public async Task<JobRecoveryCase> AssignRecoveryOperatorAsync(
        Guid jobId, RecoveryCaseAccess access, Guid staffId, CancellationToken cancellationToken = default)
    {
        var facts = await AccountAsync(staffId, cancellationToken);
        if (facts is not { Role: AppRoles.Staff, Active: true })
            throw new DomainValidationException("Choose an active staff member.", "recovery_operator_invalid");
        await using var transaction = await JobWriteLock.AcquireAsync(db, jobId, cancellationToken);
        var (job, recovery) = await LoadRecoveryAsync(jobId, cancellationToken);
        EnsureRecoveryVersion(recovery, access);
        if (recovery.ClaimedBy == staffId)
        {
            if (recovery.PendingOperatorId is null) return recovery;
            recovery.PendingOperatorId = null; // the handover is called off: the current operator stays
            recovery.Version++;
            RecordRecovery(job, recovery, RecoveryEventKinds.OperatorAssigned, access, $"{facts.Name} stays in charge");
            await SaveAndPublishAsync(cancellationToken, transaction);
            return recovery;
        }

        var held = await HeldByStaffAsync(recovery, recovery.ClaimedBy, cancellationToken);
        if (recovery.ClaimedBy is null || held.Count == 0)
        {
            recovery.ClaimedBy = staffId;
            recovery.PendingOperatorId = null;
            RecordRecovery(job, recovery, RecoveryEventKinds.OperatorAssigned, access, facts.Name);
        }
        else
        {
            recovery.PendingOperatorId = staffId;
            RecordRecovery(job, recovery, RecoveryEventKinds.OperatorAssigned, access,
                $"{facts.Name} takes over once they scan the {held.Count} container(s) the current operator holds");
        }

        recovery.Version++;
        await SaveAndPublishAsync(cancellationToken, transaction);
        return recovery;
    }

    /// <summary>
    /// The new operator scanned every container the current one holds: custody moves person to person, then the case.
    /// </summary>
    public async Task<JobRecoveryCase> ConfirmOperatorHandoverAsync(
        Guid jobId, RecoveryCaseAccess access, IReadOnlyList<HandoverStopScan> scans, CancellationToken cancellationToken = default)
    {
        await using var transaction = await JobWriteLock.AcquireAsync(db, jobId, cancellationToken);
        var (job, recovery) = await LoadRecoveryAsync(jobId, cancellationToken);
        EnsureRecoveryVersion(recovery, access);
        if (recovery.PendingOperatorId != access.Actor)
            throw new ConflictException("This recovery is not being handed over to you.", "recovery_handover_not_pending");
        var from = recovery.ClaimedBy;
        var held = await HeldByStaffAsync(recovery, from, cancellationToken);
        if (held.Count > 0)
            await VerifyContainerScansAsync(held, scans, cancellationToken);

        var now = DateTimeOffset.UtcNow;
        foreach (var containerId in held)
        {
            db.CargoTransferRecords.Add(new CargoTransferRecord
            {
                Id = Guid.NewGuid(), RecoveryCaseId = recovery.Id, JobId = job.Id, ContainerId = containerId,
                FromCustodyType = CustodyTypes.Staff, FromCustodyId = from, ToCustodyType = CustodyTypes.Staff, ToCustodyId = access.Actor,
                ConfirmedBy = access.Actor, ConfirmedAt = now, IdempotencyKey = $"{recovery.Id:N}:{containerId:N}:handover:{access.Actor:N}:{now.Ticks}",
                Note = "STAFF_HANDOVER"
            });
        }

        recovery.ClaimedBy = access.Actor;
        recovery.PendingOperatorId = null;
        recovery.Version++;
        RecordRecovery(job, recovery, RecoveryEventKinds.OperatorHandover, access, $"{held.Count} container(s) handed over");
        await SaveAndPublishAsync(cancellationToken, transaction);
        return recovery;
    }

    /// <summary>An Administrator raises the case by hand (it needs attention: a robot that keeps failing, people missing …).</summary>
    public async Task<JobRecoveryCase> EscalateRecoveryAsync(
        Guid jobId, RecoveryCaseAccess access, string? reason, bool high, CancellationToken cancellationToken = default)
    {
        await using var transaction = await JobWriteLock.AcquireAsync(db, jobId, cancellationToken);
        var (job, recovery) = await LoadRecoveryAsync(jobId, cancellationToken);
        EnsureRecoveryVersion(recovery, access);
        var text = string.IsNullOrWhiteSpace(reason) ? "Escalated by an administrator." : reason.Trim();
        recovery.EscalatedAt = DateTimeOffset.UtcNow;
        recovery.EscalationReason = text.Length > 500 ? text[..500] : text;
        recovery.ExceptionKind ??= RecoveryExceptions.Escalated;
        if (high) recovery.Priority = RecoveryPriorities.High;
        recovery.Version++;
        RecordRecovery(job, recovery, RecoveryEventKinds.Escalated, access, recovery.EscalationReason);
        await SaveAndPublishAsync(cancellationToken, transaction);
        return recovery;
    }

    /// <summary>
    /// An Administrator names the rescue robot. It is checked like any choice (capacity, battery, localization,
    /// connection, other work, traffic): refused when it does not qualify; only busy, it is waited for.
    /// </summary>
    public Task<JobRecoveryCase> OverrideRescueRobotAsync(
        Guid jobId, RecoveryCaseAccess access, Guid robotId, CancellationToken cancellationToken = default) =>
        AssignRecoveryRobotAsync(jobId, robotId, null, cancellationToken, access);

    /// <summary>Back to the system's choice: a named robot is no longer waited for (one on its way is called back first).</summary>
    public async Task<JobRecoveryCase> ClearRescueOverrideAsync(
        Guid jobId, RecoveryCaseAccess access, CancellationToken cancellationToken = default)
    {
        await using var transaction = await JobWriteLock.AcquireAsync(db, jobId, cancellationToken);
        var (job, recovery) = await LoadRecoveryAsync(jobId, cancellationToken);
        EnsureRecoveryVersion(recovery, access);
        if (recovery.Status != JobRecoveryStatuses.Open)
            throw new ConflictException("A robot is on its way: call it back first.", "recovery_target_assigned");
        RequestRescue(recovery, RescueModes.System, null, null, null);
        RecordRecovery(job, recovery, RecoveryEventKinds.OverrideCleared, access);
        await SaveAndPublishAsync(cancellationToken, transaction);
        return recovery;
    }

    // ------------------------------------------------------------------ staff: discrepancies, manual delivery

    /// <summary>
    /// Staff could not find a container, or found it damaged. Only reported: the container stays on the request and the
    /// transfer waits until an Administrator decides what becomes of it.
    /// </summary>
    public async Task<JobRecoveryCase> ReportRecoveryDiscrepancyAsync(
        Guid jobId, RecoveryCaseAccess access, IReadOnlyList<RecoveryDiscrepancyItem> items, CancellationToken cancellationToken = default)
    {
        if (items is null || items.Count == 0)
            throw new DomainValidationException("Say which container is missing or damaged.", "recovery_discrepancy_required");
        await using var transaction = await JobWriteLock.AcquireAsync(db, jobId, cancellationToken);
        var (job, recovery) = await LoadRecoveryAsync(jobId, cancellationToken);
        EnsureRecoveryOwner(recovery, access);
        var now = DateTimeOffset.UtcNow;
        foreach (var item in items)
        {
            var kind = (item.Kind ?? string.Empty).Trim().ToUpperInvariant();
            if (!DiscrepancyKinds.All.Contains(kind))
                throw new DomainValidationException("Say MISSING or DAMAGED.", "recovery_discrepancy_invalid");
            if (!recovery.ContainerIds.Contains(item.ContainerId))
                throw new DomainValidationException("That container is not part of this recovery.", "recovery_containers_mismatch");
            var note = string.IsNullOrWhiteSpace(item.Note) ? null : item.Note.Trim()[..Math.Min(item.Note.Trim().Length, 500)];
            var row = await db.RecoveryDiscrepancies.FirstOrDefaultAsync(d => d.CaseId == recovery.Id && d.ContainerId == item.ContainerId, cancellationToken);
            if (row is null)
            {
                db.RecoveryDiscrepancies.Add(new RecoveryDiscrepancy
                {
                    Id = Guid.NewGuid(), CaseId = recovery.Id, JobId = job.Id, ContainerId = item.ContainerId, Kind = kind, Note = note,
                    ReportedBy = access.Actor, ReportedAt = now
                });
            }
            else if (row.Decision is null)
            {
                row.Kind = kind;
                row.Note = note;
                row.ReportedBy = access.Actor;
                row.ReportedAt = now;
            }
        }

        recovery.ExceptionKind = RecoveryExceptions.Discrepancy;
        recovery.EscalatedAt = now;
        recovery.EscalationReason = $"{items.Count} container(s) reported missing or damaged";
        ClearDecision(recovery);
        recovery.Version++;
        RecordRecovery(job, recovery, RecoveryEventKinds.DiscrepancyReported, access,
            string.Join(", ", items.Select(i => $"{i.ContainerId}: {i.Kind}")));
        await SaveAndPublishAsync(cancellationToken, transaction);
        return recovery;
    }

    /// <summary>Containers reported missing or damaged that nobody has decided on yet.</summary>
    private Task<bool> HasOpenDiscrepancyAsync(Guid caseId, CancellationToken cancellationToken) =>
        db.RecoveryDiscrepancies.AnyAsync(d => d.CaseId == caseId && d.Decision == null, cancellationToken);

    internal Task<bool> OpenDiscrepancyAsync(Guid caseId, CancellationToken cancellationToken) => HasOpenDiscrepancyAsync(caseId, cancellationToken);

    /// <summary>
    /// MANUAL_DELIVERY decided: staff carried these containers to their destination and scanned them there. Each is posted
    /// as delivered (the same stock handover as a robot's drop-off); with nothing left the case closes and the Job ends.
    /// </summary>
    /// <param name="locationCode">The label staff scanned where they set the cargo down: its destination shelf or point.</param>
    public async Task<JobRecoveryCase> ConfirmManualDeliveryAsync(
        Guid jobId, RecoveryCaseAccess access, IReadOnlyList<HandoverStopScan> scans, string? note, CancellationToken cancellationToken = default,
        string? locationCode = null)
    {
        await using var transaction = await JobWriteLock.AcquireAsync(db, jobId, cancellationToken);
        var (job, recovery) = await LoadRecoveryAsync(jobId, cancellationToken);
        EnsureRecoveryOwner(recovery, access);
        if (recovery.Decision != RecoveryDecisions.ManualDelivery)
            throw new ConflictException("An administrator has to approve a delivery by hand first.", "recovery_decision_required");
        if (await HasOpenDiscrepancyAsync(recovery.Id, cancellationToken))
            throw new ConflictException("A container is reported missing or damaged: wait for the administrator's decision.", "recovery_exception_open");

        var custody = await RecoveryCustodyAsync(recovery, cancellationToken);
        var ids = (scans ?? []).Select(scan => scan.ContainerId).ToHashSet();
        var deliverable = custody.Where(c => c.Value.Type is CustodyTypes.Staff or CustodyTypes.RecoveryStation).Select(c => c.Key).ToHashSet();
        if (ids.Count == 0 || !ids.IsSubsetOf(deliverable))
            throw new DomainValidationException("Scan only containers taken off the failed robot (held by staff or at the recovery point).",
                "recovery_containers_mismatch");
        await VerifyContainerScansAsync(ids, scans, cancellationToken);
        // A cancelled request is never delivered: its cargo goes back to storage (or is held) instead.
        foreach (var requestId in job.JobContainers.Where(c => ids.Contains(c.ContainerId)).Select(c => c.TransportRequestId).Distinct())
        {
            var status = await requestActivity.GetStatusAsync(requestId, cancellationToken);
            if (status == "CANCELLING" || !ITransportRequestActivityQuery.IsActive(status))
                throw new ConflictException("A scanned container belongs to a cancelled transport request: return it to storage instead.",
                    "recovery_request_inactive");
        }

        await EnsureDeliveredWhereItGoesAsync(job, ids, locationCode, cancellationToken);

        var now = DateTimeOffset.UtcNow;
        var dropSteps = await DropStepsAsync(job, cancellationToken);
        var anchor = OrderedSteps(job).Last().Step;
        foreach (var containerId in ids)
        {
            var container = job.JobContainers.First(c => c.ContainerId == containerId);
            var step = dropSteps.FirstOrDefault(s => GuidInput(s, "containerId") == containerId) ?? dropSteps.FirstOrDefault() ?? anchor;
            var confirmation = new HandoverConfirmation
            {
                Id = Guid.NewGuid(), JobStepId = step.Id, ContainerId = containerId, ConfirmedBy = access.Actor,
                ConfirmationSource = ConfirmationSource.STAFF_APP, HandoverType = HandoverType.DROPOFF, ConfirmedAt = now,
                Note = "Payload recovery: delivered by hand" + (string.IsNullOrWhiteSpace(note) ? "" : $": {note.Trim()}")
            };
            db.HandoverConfirmations.Add(confirmation);
            SetContainerStatus(job, container, JobContainerStatus.DELIVERED, now, confirmation);
            var from = custody[containerId];
            db.CargoTransferRecords.Add(new CargoTransferRecord
            {
                Id = Guid.NewGuid(), RecoveryCaseId = recovery.Id, JobId = job.Id, ContainerId = containerId,
                FromCustodyType = from.Type, FromCustodyId = from.Id, ToCustodyType = CustodyTypes.Delivered,
                ConfirmedBy = access.Actor, ConfirmedAt = now, IdempotencyKey = $"{recovery.Id:N}:{containerId:N}:manual-delivery",
                Note = RecoveryDecisions.ManualDelivery
            });
        }

        recovery.ContainerIds = recovery.ContainerIds.Where(id => !ids.Contains(id)).ToList();
        RecordRecovery(job, recovery, RecoveryEventKinds.DeliveredByHand, access, $"{ids.Count} container(s)");
        CloseWhenNothingLeft(job, recovery, access.Actor, RecoveryDecisions.ManualDelivery, now);
        recovery.Version++;
        await SaveAndPublishAsync(cancellationToken, transaction);
        return recovery;
    }

    /// <summary>
    /// Delivered by hand only where each container goes: the scanned label is its destination shelf (or, without a shelf,
    /// its destination point). Several destinations: one confirmation per place.
    /// </summary>
    private async Task EnsureDeliveredWhereItGoesAsync(
        Job job, IReadOnlyCollection<Guid> ids, string? locationCode, CancellationToken cancellationToken)
    {
        if (string.IsNullOrWhiteSpace(locationCode))
            throw new DomainValidationException("Scan the label of the place you delivered the cargo to.", "recovery_location_scan_required");
        var scanned = locationCode.Trim();
        var shelfIds = ids.Select(id => ContextGuid(job, id, "destination.storageLocationId")).OfType<Guid>().Distinct().ToList();
        var shelves = warehouse is null || shelfIds.Count == 0 ? [] : await warehouse.GetStorageLocationsAsync(shelfIds, cancellationToken);
        var wrong = new List<string>();
        foreach (var id in ids)
        {
            string? expected = null;
            if (ContextGuid(job, id, "destination.storageLocationId") is { } shelfId)
                expected = shelves.FirstOrDefault(s => s.Id == shelfId)?.Code;
            if (expected is null && ContextGuid(job, id, "destination.endpointId") is { } endpointId)
                expected = (await navigation.GetEndpointPoseAsync(endpointId, cancellationToken))?.Code;
            if (expected is null)
                throw new ConflictException("The destination of this cargo is not known: return it to storage instead.", "recovery_destination_unknown");
            if (!string.Equals(expected, scanned, StringComparison.OrdinalIgnoreCase))
                wrong.Add(expected);
        }

        if (wrong.Count > 0)
            throw new DomainValidationException(
                $"This is not where the cargo goes ({string.Join(", ", wrong.Distinct())}). Deliver it there and scan that label.",
                "recovery_location_mismatch");
    }

    private async Task<List<JobStep>> DropStepsAsync(Job job, CancellationToken cancellationToken)
    {
        var drops = await db.WorkflowSteps.AsNoTracking()
            .Where(s => s.WorkflowTask.WorkflowId == job.WorkflowId)
            .ToListAsync(cancellationToken);
        var dropIds = drops.Where(s => s.Config.OperationCode == nameof(HumanActionCode.DROPOFF_CONFIRM)).Select(s => s.Id).ToHashSet();
        return OrderedSteps(job).Where(x => dropIds.Contains(x.Step.WorkflowStepId)).Select(x => x.Step).ToList();
    }

    /// <summary>
    /// Nothing of the case is left on the Job: the case closes and the Job ends (COMPLETED when something was delivered,
    /// FAILED otherwise). Its remaining steps are skipped.
    /// </summary>
    private void CloseWhenNothingLeft(Job job, JobRecoveryCase recovery, Guid? actor, string why, DateTimeOffset now)
    {
        var left = job.JobContainers.Where(c => c.Status == JobContainerStatus.ONBOARD).Select(c => c.ContainerId).ToList();
        recovery.ContainerIds = recovery.ContainerIds.Where(left.Contains).ToList();
        if (left.Count > 0) return;
        recovery.Status = ClosedByHandStatus(recovery);
        recovery.ConfirmedBy = actor;
        recovery.ConfirmedAt = now;
        recovery.Note = why;
        recovery.ResolvedAt = now;
        recovery.ExceptionKind = null;
        RecordRecovery(job, recovery, RecoveryEventKinds.Closed, actor: actor, detail: why);
        if (job.Status != JobStatus.RECOVERY_REQUIRED) return;
        var delivered = job.JobContainers.Any(c => c.Status == JobContainerStatus.DELIVERED);
        foreach (var (task, open) in OrderedSteps(job).Where(x => x.Step.Status is JobStepStatus.PENDING or JobStepStatus.READY
                     or JobStepStatus.WAITING or JobStepStatus.EXECUTING))
        {
            open.Status = JobStepStatus.SKIPPED;
            task.Status = JobTaskStatus.SKIPPED;
        }

        job.Status = delivered ? JobStatus.COMPLETED : JobStatus.FAILED;
        job.CompletedAt = now;
        job.FailureCode = delivered ? null : PayloadResolvedManuallyCode;
        job.FailureMessage = delivered ? null : $"Payload recovery ended: {why}.";
        _pendingEvents.Add(new JobStatusChanged(job.Id, job.JobNo, job.Status.ToString(), AssignedRobot(job), job.FailureCode));
    }

    /// <summary>
    /// What became of the cargo of a case closed by hand, from where each container ended up: all delivered, all back on
    /// shelves, all kept aside, or a mix (RESOLVED_MANUALLY). Includes the custody records of this change, not saved yet.
    /// </summary>
    private string ClosedByHandStatus(JobRecoveryCase recovery)
    {
        var records = db.CargoTransferRecords.Local.Where(r => r.RecoveryCaseId == recovery.Id)
            .Concat(db.CargoTransferRecords.AsNoTracking().Where(r => r.RecoveryCaseId == recovery.Id).ToList())
            .GroupBy(r => r.Id).Select(g => g.First())
            .GroupBy(r => r.ContainerId)
            .Select(g => g.OrderBy(r => r.ConfirmedAt).Last().ToCustodyType)
            .Distinct()
            .ToList();
        return records.Count != 1 ? JobRecoveryStatuses.ResolvedManually : records[0] switch
        {
            CustodyTypes.Delivered => JobRecoveryStatuses.DeliveredByHand,
            CustodyTypes.Stored => JobRecoveryStatuses.ReturnedToStorage,
            CustodyTypes.WarehouseHold => JobRecoveryStatuses.Quarantined,
            _ => JobRecoveryStatuses.ResolvedManually
        };
    }

    // ------------------------------------------------------------------ administrator: exception decisions

    /// <summary>
    /// An Administrator decides an exception; staff carry the decision out, the system checks it. A decision that
    /// changes nothing on the floor (wait, continue without, split) takes effect at once.
    /// </summary>
    public async Task<JobRecoveryCase> DecideRecoveryAsync(
        Guid jobId, RecoveryCaseAccess access, string decision, string? note, CancellationToken cancellationToken = default)
    {
        var value = (decision ?? string.Empty).Trim().ToUpperInvariant();
        if (!RecoveryDecisions.All.Contains(value))
            throw new DomainValidationException("Unknown decision.", "recovery_decision_invalid");
        await using var transaction = await JobWriteLock.AcquireAsync(db, jobId, cancellationToken);
        var (job, recovery) = await LoadRecoveryAsync(jobId, cancellationToken);
        EnsureRecoveryVersion(recovery, access);
        var now = DateTimeOffset.UtcNow;
        if (recovery.ExceptionKind == RecoveryExceptions.RequestCancelled
            && value is RecoveryDecisions.WaitForRobot or RecoveryDecisions.ApproveSplit
            && !await AnyActiveRequestCargoAsync(job, cancellationToken))
            throw new ConflictException("The transport request was cancelled: no robot takes this cargo on. Deliver what is still allowed, "
                + "return it to storage or quarantine it.", "recovery_decision_not_fitting");
        var custody = await RecoveryCustodyAsync(recovery, cancellationToken);
        var open = await db.RecoveryDiscrepancies.Where(d => d.CaseId == recovery.Id && d.Decision == null).ToListAsync(cancellationToken);
        IReadOnlyList<ContainerFailure> removed = [];

        switch (value)
        {
            case RecoveryDecisions.ContinueWithout:
                if (open.Count == 0)
                    throw new ConflictException("No container is reported missing or damaged.", "recovery_no_discrepancy");
                removed = await RemoveReportedContainersAsync(job, recovery, open, custody, access, now, cancellationToken);
                break;
            case RecoveryDecisions.WaitForRobot:
                // After too many failed rescue robots (INTERVENTION_REQUIRED): the system chooses again, with a fresh count.
                if (recovery.Phase == RecoveryPhases.InterventionRequired)
                    recovery.Phase = recovery.SourceSecuredAt is not null ? RecoveryPhases.SourceSecured : RecoveryPhases.Assessed;
                if (recovery.Status == JobRecoveryStatuses.Open && recovery.RescueMode is null && recovery.SourceSecuredAt is not null)
                    RequestRescueBySystem(job, recovery, "the administrator decided to wait for a robot");
                recovery.WaitingSince = now; // the clock to the next escalation starts again
                break;
            case RecoveryDecisions.CancelRemaining:
                if (custody.Values.Any(c => c.Type == CustodyTypes.Robot && c.Id == recovery.FromRobotId))
                    throw new ConflictException("Some cargo is still on the failed robot: staff take it off (scan) before the rest is cancelled.",
                        "recovery_cargo_unreconciled");
                break;
            case RecoveryDecisions.ApproveSplit:
                if (!await PlanSplitAsync(job, recovery, force: true, cancellationToken))
                    throw new ConflictException("No robot can carry part of this cargo now; wait for one or decide otherwise.", "recovery_split_impossible");
                break;
            case RecoveryDecisions.ResumeSameRobot:
                if (recovery.ExceptionKind != RecoveryExceptions.RobotRecovered)
                    throw new ConflictException("Only once the technician reported the robot working again.", "recovery_decision_not_fitting");
                await EnsureFailedRobotCarriesOnAsync(recovery, cancellationToken);
                // The rescue is over before it started: the robot keeps the Job and its cargo, staff resume it.
                if (recovery.RescueMode is not null) ClearRescueRequest(recovery);
                recovery.Status = JobRecoveryStatuses.ResumedSameRobot;
                recovery.ResolvedAt = now;
                recovery.ConfirmedBy = access.Actor;
                recovery.ConfirmedAt = now;
                job.Status = JobStatus.PAUSED;
                job.FailureCode = RobotRecoveredCode;
                job.FailureMessage = "The robot works again and keeps its cargo. Resume the Job to continue.";
                _pendingEvents.Add(new JobStatusChanged(job.Id, job.JobNo, job.Status.ToString(), AssignedRobot(job), job.FailureCode));
                break;
            case RecoveryDecisions.ManualDelivery or RecoveryDecisions.ReturnToStorage or RecoveryDecisions.Quarantine:
                if (recovery.Status == JobRecoveryStatuses.TargetAssigned)
                    throw new ConflictException("A robot is on its way for this cargo: call it back first.", "recovery_target_assigned");
                break;
        }

        foreach (var row in open.Where(r => r.Decision is null && value is not (RecoveryDecisions.WaitForRobot or RecoveryDecisions.ApproveSplit)))
        {
            row.Decision = value;
            row.DecidedBy = access.Actor;
            row.DecidedAt = now;
        }

        recovery.Decision = value;
        recovery.DecisionNote = string.IsNullOrWhiteSpace(note) ? null : note.Trim()[..Math.Min(note.Trim().Length, 500)];
        recovery.DecidedBy = access.Actor;
        recovery.DecidedAt = now;
        // Decided: nothing waits for an Administrator any more (staff carry it out).
        recovery.ExceptionKind = null;
        recovery.EscalatedAt = null;
        recovery.Version++;
        RecordRecovery(job, recovery, RecoveryEventKinds.Decided, access, value + (recovery.DecisionNote is { } n ? $": {n}" : ""));
        await SaveAndPublishAsync(cancellationToken, transaction);
        // It was held (STOP) since the assessment: it may move again; the Job waits for staff to resume it.
        if (value == RecoveryDecisions.ResumeSameRobot && recovery.FromRobotId is { } recovered)
            await fleet.ResumeRobotAsync(recovered, CancellationToken.None);
        var heldAt = recovery.SourceEndpointId ?? recovery.RecoveryEndpointId;
        foreach (var failure in removed)
            await ReportRecoveryContainerAsync(job, failure, failure.Code, heldAt, access.Actor, CancellationToken.None);
        return recovery;
    }

    /// <summary>Some cargo on the Job belongs to a request that is still active (a robot may still carry that on).</summary>
    private async Task<bool> AnyActiveRequestCargoAsync(Job job, CancellationToken cancellationToken)
    {
        foreach (var requestId in job.JobContainers.Where(c => c.Status is JobContainerStatus.ONBOARD or JobContainerStatus.ASSIGNED)
                     .Select(c => c.TransportRequestId).Distinct())
        {
            var status = await requestActivity.GetStatusAsync(requestId, cancellationToken);
            if (status != "CANCELLING" && ITransportRequestActivityQuery.IsActive(status)) return true;
        }

        return false;
    }

    private static void ClearDecision(JobRecoveryCase recovery)
    {
        recovery.Decision = null;
        recovery.DecisionNote = null;
        recovery.DecidedBy = null;
        recovery.DecidedAt = null;
    }

    /// <summary>
    /// CONTINUE_WITHOUT: the reported containers leave the Job (missing: MISSING_CONTAINER, damaged: CONTAINER_DAMAGED) with a
    /// CONTAINER issue and a hold, so someone looks for or checks them; the rest of the cargo goes on.
    /// </summary>
    private async Task<IReadOnlyList<ContainerFailure>> RemoveReportedContainersAsync(
        Job job, JobRecoveryCase recovery, IReadOnlyList<RecoveryDiscrepancy> rows,
        IReadOnlyDictionary<Guid, (string Type, Guid? Id)> custody, RecoveryCaseAccess access, DateTimeOffset now,
        CancellationToken cancellationToken)
    {
        var anchor = OrderedSteps(job).LastOrDefault(x => x.Step.Status != JobStepStatus.PENDING).Step ?? OrderedSteps(job).First().Step;
        var failures = new List<ContainerFailure>();
        foreach (var row in rows)
        {
            var container = job.JobContainers.FirstOrDefault(c => c.ContainerId == row.ContainerId);
            if (container is null || container.Status != JobContainerStatus.ONBOARD) continue;
            var code = row.Kind == DiscrepancyKinds.Missing ? ContainerProblemCodes.MissingContainer : ContainerProblemCodes.ContainerDamaged;
            var reason = $"Payload recovery: {row.Kind.ToLowerInvariant()} when the cargo was taken off the failed robot"
                         + (row.Note is { } note ? $" ({note})" : "") + ".";
            failures.Add(await FailContainerCoreAsync(job, anchor, row.ContainerId, code, reason, now, cancellationToken));
            var from = custody.TryGetValue(row.ContainerId, out var held) ? held : (CustodyTypes.Robot, recovery.FromRobotId);
            db.CargoTransferRecords.Add(new CargoTransferRecord
            {
                Id = Guid.NewGuid(), RecoveryCaseId = recovery.Id, JobId = job.Id, ContainerId = row.ContainerId,
                FromCustodyType = from.Item1, FromCustodyId = from.Item2,
                ToCustodyType = row.Kind == DiscrepancyKinds.Missing ? CustodyTypes.Missing : CustodyTypes.WarehouseHold,
                ConfirmedBy = access.Actor, ConfirmedAt = now, IdempotencyKey = $"{recovery.Id:N}:{row.ContainerId:N}:discrepancy",
                Note = row.Kind
            });
        }

        recovery.ContainerIds = recovery.ContainerIds.Where(id => rows.All(r => r.ContainerId != id)).ToList();
        if (recovery.TripContainerIds is { } trip)
            recovery.TripContainerIds = trip.Where(recovery.ContainerIds.Contains).ToList();
        CloseWhenNothingLeft(job, recovery, access.Actor, RecoveryDecisions.ContinueWithout, now);
        return failures;
    }

    // ------------------------------------------------------------------ the system: waiting, escalation, capacity

    /// <summary>
    /// The dispatcher could not send a robot this round: why (shown to everyone) and since when. A change of reason keeps
    /// the time it started waiting. Not a version change: staff working the case are not disturbed.
    /// </summary>
    public async Task NoteRecoveryWaitingAsync(Guid jobId, string reason, CancellationToken cancellationToken = default)
    {
        var recovery = await db.JobRecoveryCases.FirstOrDefaultAsync(c => c.JobId == jobId && c.ResolvedAt == null, cancellationToken);
        if (recovery is null || recovery.Status != JobRecoveryStatuses.Open) return;
        var text = reason.Length > 200 ? reason[..200] : reason;
        if (recovery.WaitingReason == text && recovery.WaitingSince is not null) return;
        // A new kind of waiting (busy robots → none qualifies …) starts its own clock: time spent waiting in the queue
        // never counts toward "no robot for too long".
        static string Kind(string? r) => r?.Split(':')[0] ?? "";
        if (Kind(recovery.WaitingReason) != Kind(text)) recovery.WaitingSince = DateTimeOffset.UtcNow;
        recovery.WaitingReason = text;
        recovery.WaitingSince ??= DateTimeOffset.UtcNow;
        await db.SaveChangesAsync(cancellationToken);
    }

    /// <summary>
    /// Cases that waited too long for a robot or a transfer point go to the Administrators (once); and when no robot can
    /// carry all the cargo, the system plans several trips (up to <c>AutoSplitMaxTrips</c>, more need an Administrator).
    /// </summary>
    public async Task<int> EscalateWaitingRecoveriesAsync(CancellationToken cancellationToken = default)
    {
        var options = recoveryOptions?.Value ?? new RecoveryOptions();
        var now = DateTimeOffset.UtcNow;
        var waiting = await db.JobRecoveryCases.AsNoTracking()
            .Where(c => c.ResolvedAt == null && c.Status == JobRecoveryStatuses.Open && c.RescueMode != null && c.WaitingSince != null
                        && c.ExceptionKind == null && c.Job.Status == JobStatus.RECOVERY_REQUIRED
                        // An Administrator decided to wait for a robot: they are not asked again.
                        && c.Decision != RecoveryDecisions.WaitForRobot)
            .Select(c => new { c.JobId, c.WaitingReason, c.WaitingSince })
            .ToListAsync(cancellationToken);
        var raised = 0;
        foreach (var c in waiting)
        {
            // Robots busy with earlier work is ordinary waiting (NORMAL priority): never an exception.
            if (c.WaitingReason is null || c.WaitingReason.StartsWith(RecoveryWaiting.Busy, StringComparison.Ordinal)
                || c.WaitingReason.StartsWith(RecoveryWaiting.Queued, StringComparison.Ordinal)) continue;
            var noPoint = c.WaitingReason.StartsWith(RecoveryWaiting.NoFreePoint, StringComparison.Ordinal);
            var capacity = c.WaitingReason?.StartsWith(RecoveryWaiting.Capacity, StringComparison.Ordinal) == true;
            var limit = noPoint ? options.EscalateNoPointAfterSeconds : options.EscalateNoRobotAfterSeconds;
            if (!capacity && now - c.WaitingSince!.Value < TimeSpan.FromSeconds(Math.Max(1, limit))) continue;
            try
            {
                await using var transaction = await JobWriteLock.AcquireAsync(db, c.JobId, cancellationToken);
                var (job, recovery) = await LoadRecoveryAsync(c.JobId, cancellationToken);
                if (recovery.ExceptionKind is not null || recovery.Status != JobRecoveryStatuses.Open) continue;
                if (capacity && options.AllowSplitTransfer && await PlanSplitAsync(job, recovery, force: false, cancellationToken))
                {
                    await SaveAndPublishAsync(cancellationToken, transaction);
                    continue;
                }

                recovery.ExceptionKind = noPoint ? RecoveryExceptions.NoPoint : capacity ? RecoveryExceptions.Capacity : RecoveryExceptions.NoRobot;
                recovery.EscalatedAt = now;
                recovery.EscalationReason = noPoint
                    ? "No free queue or parking point to bring the cargo to."
                    : capacity
                        ? "No robot can carry all of this cargo at once: approve several trips, or decide otherwise."
                        : $"No robot could be sent: {c.WaitingReason}.";
                RecordRecovery(job, recovery, RecoveryEventKinds.Escalated, detail: recovery.EscalationReason);
                await SaveAndPublishAsync(cancellationToken, transaction);
                raised++;
            }
            catch (AppException ex)
            {
                logger.LogInformation("Recovery of job {JobId} not escalated: {Code}", c.JobId, ex.Code);
            }
            finally
            {
                db.ChangeTracker.Clear();
            }
        }

        return raised;
    }

    /// <summary>
    /// PR-U25: a case nobody worked on for <c>EscalateIdleAfterMinutes</c> (no step, no decision) is reported to the
    /// Administrators, once per quiet spell: the STALLED line itself is the case's latest event until someone acts. Not while
    /// the system itself waits (a robot on its way, a robot or a point to become free): that has its own escalation.
    /// The case is not changed otherwise (no new version, nothing taken from the person whose step it is).
    /// </summary>
    public async Task<int> EscalateIdleRecoveriesAsync(CancellationToken cancellationToken = default)
    {
        var minutes = (recoveryOptions?.Value ?? new RecoveryOptions()).EscalateIdleAfterMinutes;
        if (minutes <= 0) return 0;
        var now = DateTimeOffset.UtcNow;
        var cutoff = now.AddMinutes(-minutes);
        var candidates = await db.JobRecoveryCases.AsNoTracking()
            .Where(c => c.ResolvedAt == null && c.Job.Status == JobStatus.RECOVERY_REQUIRED && c.CreatedAt <= cutoff
                        && c.WaitingReason == null && c.Phase != RecoveryPhases.TargetEnRoute
                        && !(c.Status == JobRecoveryStatuses.TargetAssigned))
            .Select(c => new
            {
                c.Id, c.JobId,
                Last = db.RecoveryCaseEvents.Where(e => e.CaseId == c.Id).OrderByDescending(e => e.At)
                    .Select(e => new { e.At, e.Kind }).FirstOrDefault()
            })
            .ToListAsync(cancellationToken);
        var raised = 0;
        foreach (var c in candidates.Where(c => c.Last is null || c.Last.At <= cutoff && c.Last.Kind != RecoveryEventKinds.Stalled))
        {
            try
            {
                await using var transaction = await JobWriteLock.AcquireAsync(db, c.JobId, cancellationToken);
                var (job, recovery) = await LoadRecoveryAsync(c.JobId, cancellationToken);
                if (recovery.Id != c.Id) continue;
                RecordRecovery(job, recovery, RecoveryEventKinds.Stalled,
                    detail: $"Nobody worked on this case for {minutes} min: {IdleNextStep(recovery)}");
                await SaveAndPublishAsync(cancellationToken, transaction);
                raised++;
            }
            catch (AppException ex)
            {
                logger.LogInformation("Idle recovery of job {JobId} not reported: {Code}", c.JobId, ex.Code);
            }
            finally
            {
                db.ChangeTracker.Clear();
            }
        }

        return raised;
    }

    /// <summary>Who the case waits for, in a few words (shown to the Administrators).</summary>
    private static string IdleNextStep(JobRecoveryCase recovery) =>
        recovery.ExceptionKind is not null ? $"an administrator has to decide ({recovery.ExceptionKind})"
        : recovery.Phase switch
        {
            null or RecoveryPhases.AssessmentRequired => "the technician has not assessed the failed robot",
            RecoveryPhases.Assessed or RecoveryPhases.SourceRepositioning =>
                "staff have not taken the cargo off, or the technician has not carried the robot away",
            RecoveryPhases.AwaitingTransfer => "staff have not loaded the rescue robot",
            RecoveryPhases.InterventionRequired => "an administrator has to decide how the cargo goes on",
            _ => $"the case waits at {recovery.Phase}"
        };

    /// <summary>
    /// Several trips: the first takes what the largest robot that could otherwise go can carry. Planned by the system up to
    /// <c>AutoSplitMaxTrips</c> trips (or always when an Administrator approves). Never more than a robot can carry.
    /// </summary>
    private async Task<bool> PlanSplitAsync(Job job, JobRecoveryCase recovery, bool force, CancellationToken cancellationToken)
    {
        var options = recoveryOptions?.Value ?? new RecoveryOptions();
        if (!options.AllowSplitTransfer) return false;
        var remaining = recovery.ContainerIds.ToList();
        // Not picked up yet: the rescue robot would pick them up on this Job too, so they count toward its load.
        var notPicked = job.JobContainers.Count(c => c.Status == JobContainerStatus.ASSIGNED);
        var (candidates, _) = await EvaluateRescueAsync(job, recovery, null, cancellationToken);
        var capacity = 0;
        foreach (var candidate in candidates.Where(c => c.Reasons.All(r => r == DispatchReasons.ContainerLimitExceeded || DispatchReasons.IsWaitable(r))))
        {
            if (await fleet.GetRobotAsync(candidate.RobotId, cancellationToken) is { } robot)
                capacity = Math.Max(capacity, RobotLoad.EffectiveMaxContainers(robot.MaxContainers));
        }

        if (capacity <= 0 || capacity >= remaining.Count + notPicked) return false;
        var trips = (int)Math.Ceiling((remaining.Count + notPicked) / (double)capacity);
        if (!force && trips > Math.Max(1, options.AutoSplitMaxTrips)) return false;
        // This trip: what is in people's hands first (as much as fits); the rest, and whatever was never picked up, goes
        // to a later trip of the same request.
        recovery.TripContainerIds = remaining.Take(capacity).ToList();
        recovery.WaitingReason = null;
        recovery.WaitingSince = DateTimeOffset.UtcNow;
        recovery.Version++;
        RecordRecovery(job, recovery, RecoveryEventKinds.SplitPlanned,
            detail: $"{trips} trips of at most {capacity} container(s); this trip: {recovery.TripContainerIds.Count}");
        return true;
    }

    /// <summary>
    /// After a split trip was loaded: the containers left behind go to a continuation Job of the same request, with its
    /// own recovery case (same people, same priority, cargo where it is), and the system asks a robot for it. The Job
    /// that was loaded keeps only what is on its robot.
    /// </summary>
    private async Task<Job?> SplitRemainderAsync(Job job, JobRecoveryCase recovery, IReadOnlyCollection<Guid> trip,
        IReadOnlyDictionary<Guid, (string Type, Guid? Id)> custody, DateTimeOffset now, CancellationToken cancellationToken)
    {
        var rest = recovery.ContainerIds.Where(id => !trip.Contains(id)).ToList();
        // Never picked up: the robot of this trip would have to fetch them as well; they go with the rest.
        var notPicked = job.JobContainers.Where(c => c.Status == JobContainerStatus.ASSIGNED).Select(c => c.ContainerId).ToList();
        if (rest.Count == 0 && notPicked.Count == 0) return null;
        var jobNo = codes is not null ? await codes.NextJobCodeAsync(cancellationToken: cancellationToken) : $"{job.JobNo}-T{recovery.TripNo + 1}";
        var copy = new Job
        {
            Id = Guid.NewGuid(),
            JobNo = jobNo,
            WorkflowId = job.WorkflowId,
            MapVersionId = job.MapVersionId,
            ProvisioningKey = $"{job.ProvisioningKey}:trip{recovery.TripNo + 1}",
            Status = JobStatus.RUNNING,
            ContextValues = job.ContextValues.Where(kv => kv.Key != AssignedRobotKey).ToDictionary(kv => kv.Key, kv => kv.Value),
            CreatedAt = now,
            QueuedAt = job.QueuedAt,
            StartedAt = job.StartedAt,
            Priority = job.Priority,
            DeadlineAt = job.DeadlineAt
        };
        var restSet = rest.Concat(notPicked).ToHashSet();
        var tripSet = trip.ToHashSet();
        // The JobContainer rows (a stop task lists them as jobContainerIds) that go with each part.
        var restRows = job.JobContainers.Where(c => restSet.Contains(c.ContainerId)).Select(c => c.Id).ToHashSet();
        var tripRows = job.JobContainers.Where(c => !restSet.Contains(c.ContainerId)).Select(c => c.Id).ToHashSet();
        foreach (var task in job.JobTasks.Where(t => !IsRecoveryTask(t)).OrderBy(t => t.SequenceNo))
        {
            var served = ContainersOf(task);
            var clone = new JobTask
            {
                Id = Guid.NewGuid(), JobId = copy.Id, WorkflowTaskId = task.WorkflowTaskId, SequenceNo = task.SequenceNo,
                ContextValues = WithContainers(task.ContextValues, served, restSet, restRows), Status = task.Status,
                StartedAt = task.StartedAt, CompletedAt = task.CompletedAt, FailureCode = task.FailureCode
            };
            var onlyTrip = served is { Count: > 0 } && served.All(tripSet.Contains);
            var onlyRest = served is { Count: > 0 } && served.All(restSet.Contains);
            foreach (var step in task.JobSteps.OrderBy(s => s.SequenceNo))
            {
                var open = step.Status is not (JobStepStatus.COMPLETED or JobStepStatus.SKIPPED or JobStepStatus.FAILED or JobStepStatus.CANCELLED);
                clone.JobSteps.Add(new JobStep
                {
                    Id = Guid.NewGuid(), JobTaskId = clone.Id, WorkflowStepId = step.WorkflowStepId, SequenceNo = step.SequenceNo,
                    StepType = step.StepType, Status = onlyTrip && open ? JobStepStatus.SKIPPED : step.Status,
                    ResolvedInputs = new Dictionary<string, JsonElement>(step.ResolvedInputs),
                    OutputValues = step.OutputValues.Where(kv => kv.Key != RobotCommandIdKey).ToDictionary(kv => kv.Key, kv => kv.Value),
                    TargetEndpointId = step.TargetEndpointId, StartedAt = step.StartedAt, CompletedAt = step.CompletedAt,
                    ErrorCode = step.ErrorCode, ErrorMessage = step.ErrorMessage
                });
                // The loaded Job no longer serves what stays behind.
                if (onlyRest && open) step.Status = JobStepStatus.SKIPPED;
            }

            if (onlyTrip && clone.Status is not JobTaskStatus.COMPLETED) clone.Status = JobTaskStatus.SKIPPED;
            if (onlyRest && task.Status is not JobTaskStatus.COMPLETED) task.Status = JobTaskStatus.SKIPPED;
            task.ContextValues = WithContainers(task.ContextValues, served, tripSet, tripRows);
            copy.JobTasks.Add(clone);
        }

        foreach (var container in job.JobContainers.Where(c => restSet.Contains(c.ContainerId)).ToList())
        {
            container.JobId = copy.Id;
            container.UpdatedAt = now;
            job.JobContainers.Remove(container);
            copy.JobContainers.Add(container);
        }

        if (rest.Count == 0)
        {
            // Nothing of it is in people's hands: an ordinary trip of the request, queued for the next free robot (it
            // starts with the pickups the failed robot never made).
            var workflowSteps = await db.WorkflowSteps.AsNoTracking().Where(s => s.WorkflowTask.WorkflowId == job.WorkflowId)
                .ToDictionaryAsync(s => s.Id, cancellationToken);
            foreach (var (task, step) in OrderedSteps(copy).Where(x => x.Step.Status is JobStepStatus.FAILED or JobStepStatus.CANCELLED
                         or JobStepStatus.EXECUTING or JobStepStatus.WAITING or JobStepStatus.PAUSED or JobStepStatus.READY))
            {
                step.Status = JobStepStatus.PENDING;
                step.StartedAt = null;
                step.CompletedAt = null;
                step.ClaimedBy = null;
                if (task.Status is JobTaskStatus.FAILED) task.Status = JobTaskStatus.RUNNING;
            }

            // The next robot stands somewhere else: it drives to the stop the failed robot had reached, again.
            ReopenCurrentStopMove(copy, workflowSteps, now);
            foreach (var container in copy.JobContainers.Where(c => c.Status == JobContainerStatus.ASSIGNED))
            {
                container.Status = JobContainerStatus.PENDING;
                container.UpdatedAt = now;
            }

            copy.Status = JobStatus.QUEUED;
            copy.QueuedAt = now;
            copy.BlockingReason = $"Rest of job {job.JobNo} after its robot failed: waits for a free robot.";
            db.Jobs.Add(copy);
            recovery.TripContainerIds = null;
            RecordRecovery(job, recovery, RecoveryEventKinds.SplitPlanned, detail: $"{notPicked.Count} container(s) not picked up go on in job {copy.JobNo}");
            _pendingEvents.Add(new JobStatusChanged(copy.Id, copy.JobNo, copy.Status.ToString(), null, null, copy.MapVersionId));
            logger.LogWarning("Job {JobNo}: {Count} container(s) not picked up queued as job {Next}", job.JobNo, notPicked.Count, copy.JobNo);
            return copy;
        }

        copy.MarkRecoveryRequired("recovery_trip", $"The rest of job {job.JobNo}: waits for a robot (trip {recovery.TripNo + 1}).");
        db.Jobs.Add(copy);

        var next = new JobRecoveryCase
        {
            Id = Guid.NewGuid(), JobId = copy.Id, FromRobotId = recovery.FromRobotId, Status = JobRecoveryStatuses.Open,
            Reason = "recovery_trip", ContainerIds = rest, CreatedAt = now, Phase = RecoveryPhases.SourceSecured,
            RecoveryMode = recovery.RecoveryMode, AssessmentResult = recovery.AssessmentResult, AssessedBy = recovery.AssessedBy,
            AssessedAt = recovery.AssessedAt, AssessmentChecklistJson = recovery.AssessmentChecklistJson, AssessmentNote = recovery.AssessmentNote,
            LocationVerified = recovery.LocationVerified, VerifiedX = recovery.VerifiedX, VerifiedY = recovery.VerifiedY,
            LocationVerifiedBy = recovery.LocationVerifiedBy, LocationVerifiedAt = recovery.LocationVerifiedAt,
            SourceEndpointId = recovery.SourceEndpointId, SourceSecuredBy = recovery.SourceSecuredBy, SourceSecuredAt = recovery.SourceSecuredAt,
            LastPoseX = recovery.LastPoseX, LastPoseY = recovery.LastPoseY, LastPoseYaw = recovery.LastPoseYaw, LastPoseAt = recovery.LastPoseAt,
            FaultMapVersionId = recovery.FaultMapVersionId, FaultErrorCode = recovery.FaultErrorCode, FaultRobotOnline = recovery.FaultRobotOnline,
            ClaimedBy = recovery.ClaimedBy, TechnicianId = recovery.TechnicianId, Priority = recovery.Priority,
            ParentCaseId = recovery.Id, TripNo = recovery.TripNo + 1,
            RescueMode = RescueModes.System, RescueRequestedAt = now, WaitingSince = now
        };
        db.JobRecoveryCases.Add(next);
        // The cargo stays where it is: the new case starts from the holder each container has now.
        foreach (var id in rest)
        {
            var holder = custody.TryGetValue(id, out var h) ? h : (CustodyTypes.Robot, recovery.FromRobotId);
            db.CargoTransferRecords.Add(new CargoTransferRecord
            {
                Id = Guid.NewGuid(), RecoveryCaseId = next.Id, JobId = copy.Id, ContainerId = id,
                FromCustodyType = holder.Item1, FromCustodyId = holder.Item2, ToCustodyType = holder.Item1, ToCustodyId = holder.Item2,
                ConfirmedAt = now, IdempotencyKey = $"{next.Id:N}:{id:N}:carry-over", Note = "SPLIT_CARRYOVER"
            });
        }

        recovery.ContainerIds = trip.ToList();
        recovery.TripContainerIds = null;
        RecordRecovery(copy, next, RecoveryEventKinds.Opened, detail: $"Trip {next.TripNo} of job {job.JobNo}: {rest.Count} container(s)");
        _pendingEvents.Add(new JobStatusChanged(copy.Id, copy.JobNo, copy.Status.ToString(), null, copy.FailureCode, copy.MapVersionId));
        logger.LogWarning("Job {JobNo}: {Count} container(s) left for trip {Trip} in job {Next}", job.JobNo, rest.Count, next.TripNo, copy.JobNo);
        return copy;
    }

    /// <summary>The containers a task serves (its containerId or containerIds); null when it serves the whole Job.</summary>
    private static HashSet<Guid>? ContainersOf(JobTask task)
    {
        if (task.ContextValues.TryGetValue("containerId", out var single) && single.ValueKind == JsonValueKind.String)
            return [single.GetGuid()];
        if (task.ContextValues.TryGetValue("containerIds", out var many) && many.ValueKind == JsonValueKind.Array)
            return many.EnumerateArray().Select(id => id.GetGuid()).ToHashSet();
        return null;
    }

    /// <summary>A task serving several containers keeps only those of its Job in <c>containerIds</c>.</summary>
    private static Dictionary<string, JsonElement> WithContainers(
        Dictionary<string, JsonElement> context, HashSet<Guid>? served, IReadOnlySet<Guid> keep, IReadOnlySet<Guid> keepRows)
    {
        var result = new Dictionary<string, JsonElement>(context);
        if (served is { Count: > 1 } && context.ContainsKey("containerIds"))
            result["containerIds"] = JsonSerializer.SerializeToElement(served.Where(keep.Contains).ToList());
        if (context.TryGetValue("jobContainerIds", out var rows) && rows.ValueKind == JsonValueKind.Array)
            result["jobContainerIds"] = JsonSerializer.SerializeToElement(rows.EnumerateArray().Select(r => r.GetGuid()).Where(keepRows.Contains).ToList());
        return result;
    }

    // ------------------------------------------------------------------ the system: a robot's fault opens a case

    /// <summary>
    /// R5: a Job PAUSED because its robot failed (not a person, not a hold that resolves itself) with cargo on board gets
    /// its recovery case by itself after <c>AutoOpenOnRobotFaultPauseSeconds</c>.
    /// </summary>
    public async Task<int> OpenRecoveriesForFaultedJobsAsync(CancellationToken cancellationToken = default)
    {
        var seconds = recoveryOptions?.Value.AutoOpenOnRobotFaultPauseSeconds ?? 60;
        if (seconds <= 0) return 0;
        var before = DateTimeOffset.UtcNow.AddSeconds(-seconds);
        var paused = await db.Jobs.AsNoTracking()
            .Where(j => j.Status == JobStatus.PAUSED && j.JobContainers.Any(c => c.Status == JobContainerStatus.ONBOARD)
                        && !db.JobRecoveryCases.Any(c => c.JobId == j.Id && c.ResolvedAt == null))
            .Select(j => new { j.Id, j.FailureCode })
            .ToListAsync(cancellationToken);
        var opened = 0;
        // A pause the system resumes by itself (traffic, navigation retries, a robot back online) gets the case only once
        // those retries clearly gave up.
        var gaveUp = DateTimeOffset.UtcNow.AddSeconds(-Math.Max(seconds, SelfResolvingGiveUpSeconds));
        foreach (var candidate in paused.Where(p => p.FailureCode is not null))
        {
            try
            {
                var job = await LoadJobAsync(candidate.Id, cancellationToken);
                if (!JobActionPolicy.StoppedByRobotFault(job)) continue;
                var since = OrderedSteps(job).Select(x => x.Step.CompletedAt ?? x.Step.StartedAt).Where(t => t is not null).Max() ?? job.StartedAt;
                var limit = SelfResolvingPauseCodes.Contains(candidate.FailureCode!) ? gaveUp : before;
                if (since is null || since > limit) continue;
                await RequestRecoveryAsync(job.Id, $"Opened by the system: the robot stopped the job ({candidate.FailureCode}).", cancellationToken);
                opened++;
            }
            catch (AppException ex)
            {
                logger.LogInformation("Recovery for paused job {JobId} not opened: {Code}", candidate.Id, ex.Code);
            }
            finally
            {
                db.ChangeTracker.Clear();
            }
        }

        return opened;
    }

    /// <summary>How long a pause the system retries by itself may last before it is treated as the robot's failure.</summary>
    private const int SelfResolvingGiveUpSeconds = 600;

    /// <summary>
    /// Pauses the system resumes by itself (traffic, navigation retries, a lost robot that comes back). The lost-robot
    /// codes are the ones the Fleet really writes (InFlightCommandAborter: ROBOT_OFFLINE, ROBOT_RESTARTED): with only
    /// "robot_offline" here, a robot off the network for one minute opened a recovery (lab 2026-12-05).
    /// </summary>
    private static readonly HashSet<string> SelfResolvingPauseCodes = new(StringComparer.Ordinal)
    {
        TrafficRobotUnavailable, NavigationBlocked, "NAVIGATION_FAILED", "POSE_UNCERTAIN",
        "ROBOT_OFFLINE", "robot_offline", "ROBOT_RESTARTED", "robot_lost"
    };

    // ------------------------------------------------------------------ helpers

    private async Task<AccountFacts?> AccountAsync(Guid id, CancellationToken cancellationToken) =>
        accounts is null
            ? throw new AppException("Accounts cannot be checked now.", 503, "accounts_unavailable")
            : await accounts.GetFactsAsync(id, cancellationToken);

    /// <summary>Containers of the case a staff member holds now.</summary>
    private async Task<List<Guid>> HeldByStaffAsync(JobRecoveryCase recovery, Guid? staffId, CancellationToken cancellationToken)
    {
        if (staffId is null) return [];
        var custody = await RecoveryCustodyAsync(recovery, cancellationToken);
        return custody.Where(c => c.Value.Type == CustodyTypes.Staff && c.Value.Id == staffId).Select(c => c.Key).ToList();
    }
}

/// <summary>Why the system has not sent a rescue robot yet (prefix of <see cref="JobRecoveryCase.WaitingReason"/>).</summary>
public static class RecoveryWaiting
{
    public const string NoFreePoint = "no_free_point";
    public const string NoRobot = "no_robot_eligible";
    public const string Busy = "robots_busy";
    public const string Capacity = "capacity";
    public const string Queued = "queued_behind";
}
