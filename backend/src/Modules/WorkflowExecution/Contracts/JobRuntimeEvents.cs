using WaroTrans.BuildingBlocks.Abstractions;

namespace WaroTrans.WorkflowExecution.Contracts;

/// <summary>
/// A JobContainer moved through its lifecycle (ASSIGNED → ONBOARD → DELIVERED | FAILED | CANCELLED).
/// Transportation maps it onto the matching TransportRequestDetail (TransportRequestId + ContainerId).
/// </summary>
public sealed record JobContainerStatusChanged(
    Guid JobId,
    Guid TransportRequestId,
    Guid ContainerId,
    string Status) : IIntegrationEvent
{
    public Guid EventId { get; init; } = Guid.NewGuid();
    public DateTimeOffset OccurredAt { get; init; } = DateTimeOffset.UtcNow;
    public Guid? HandoverConfirmedBy { get; init; }
    public string? FailureCode { get; init; }

    /// <summary>N7, DELIVERED: the shelf the person really put the container on (scanned), when not the planned one or
    /// when the shelf was scanned; null: the request detail's destination.</summary>
    public Guid? PutawayStorageLocationId { get; init; }
    public short? PutawayLevelNo { get; init; }
    /// <summary>Why it is not the planned place: SHELF_FULL, LEVEL_FULL, SHELF_BLOCKED.</summary>
    public string? PutawayReason { get; init; }

    /// <summary>FAILED at the quality inspection: the container is held there and its request waits for the report.</summary>
    public InspectionFailure? Inspection { get; init; }

    /// <summary>Whether a robot had loaded it in this Job (CANCELLED: false means it never left where it stood).</summary>
    public bool Loaded { get; init; }
}

/// <summary>A container taken off its Job at the quality inspection point, by whom and for what.</summary>
public sealed record InspectionFailure(
    string JobNo,
    Guid? JobStepId,
    string? StepKey,
    Guid? RobotId,
    Guid? EndpointId,
    IReadOnlyList<string> Defects,
    string Reason,
    Guid? ActorId);

/// <summary>The issue of a container that failed the quality inspection exists now: photos can be added to it.</summary>
public sealed record InspectionIssueFiled(Guid JobId, Guid ContainerId, Guid IssueId) : IIntegrationEvent
{
    public Guid EventId { get; } = Guid.NewGuid();
    public DateTimeOffset OccurredAt { get; } = DateTimeOffset.UtcNow;
}

/// <summary>Job status changed (e.g. RUNNING, COMPLETED, FAILED). Consumed by realtime UI.</summary>
public sealed record JobStatusChanged(
    Guid JobId,
    string JobNo,
    string Status,
    Guid? RobotId,
    string? FailureCode,
    Guid? MapVersionId = null) : IIntegrationEvent
{
    public Guid EventId { get; } = Guid.NewGuid();
    public DateTimeOffset OccurredAt { get; } = DateTimeOffset.UtcNow;
}

/// <summary>A JobStep changed status (EXECUTING, WAITING, COMPLETED, FAILED …). Consumed by realtime UI.</summary>
/// <summary>
/// Staff scanned a label that is not the container of the handover step: the confirmation was refused. Published even
/// though the confirmation rolls back, so the investigation sees the wrong scan.
/// </summary>
public sealed record HandoverScanRejected(
    Guid JobId,
    Guid JobStepId,
    Guid? RobotId,
    Guid ExpectedContainerId,
    string? ExpectedBarcode,
    string ScannedBarcode) : IIntegrationEvent
{
    public Guid EventId { get; } = Guid.NewGuid();
    public DateTimeOffset OccurredAt { get; } = DateTimeOffset.UtcNow;
}

public sealed record JobStepStatusChanged(
    Guid JobId,
    Guid JobTaskId,
    Guid JobStepId,
    string StepKey,
    string Status,
    string? ErrorCode) : IIntegrationEvent
{
    public Guid EventId { get; } = Guid.NewGuid();
    public DateTimeOffset OccurredAt { get; } = DateTimeOffset.UtcNow;
}

/// <summary>
/// A robot got (OPENED) or lost (CLOSED) a Job: a row of execution.job_robot_assignments was written. One row is one
/// robot running one trip, so its <see cref="AssignmentId"/> keys that run for listeners outside the module
/// (Evidence). <see cref="EndReason"/> is the Job status that ended it, or REASSIGNED; values as stored, never mapped.
/// </summary>
public sealed record JobRobotAssignmentChanged(
    Guid AssignmentId,
    Guid JobId,
    string JobNo,
    Guid RobotId,
    string Phase,
    string StartReason,
    DateTimeOffset StartedAt,
    DateTimeOffset? EndedAt,
    string? EndReason) : IIntegrationEvent
{
    public const string Opened = "OPENED";
    public const string Closed = "CLOSED";

    public Guid EventId { get; } = Guid.NewGuid();
    public DateTimeOffset OccurredAt { get; } = DateTimeOffset.UtcNow;
}

/// <summary>
/// A payload recovery moved on, or needs someone: who is next (technician, operator, pending operator, the
/// Administrators) follows from <paramref name="Kind"/> (RecoveryEventKinds). Consumed by notifications and live pages.
/// </summary>
public sealed record RecoveryCaseChanged(
    Guid JobId,
    string JobNo,
    Guid CaseId,
    string Kind,
    string? Phase,
    Guid? FailedRobotId,
    Guid? RescueRobotId,
    Guid? TechnicianId,
    Guid? OperatorId,
    Guid? PendingOperatorId,
    Guid? MapVersionId,
    string? Detail,
    /// <summary>Where the cargo goes onto the rescue robot (the queue / parking point the system chose); null: not chosen yet.</summary>
    Guid? TransferEndpointId = null) : IIntegrationEvent
{
    public Guid EventId { get; } = Guid.NewGuid();
    public DateTimeOffset OccurredAt { get; } = DateTimeOffset.UtcNow;
}
