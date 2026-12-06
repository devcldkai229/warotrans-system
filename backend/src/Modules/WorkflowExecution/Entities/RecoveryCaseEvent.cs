namespace WaroTrans.WorkflowExecution.Entities;

/// <summary>
/// The history of a payload recovery: every step, assignment, decision and what the system did on its own, with who
/// (null: the system) and in which role. Never changed afterwards.
/// </summary>
public sealed class RecoveryCaseEvent
{
    public Guid Id { get; set; }
    public Guid CaseId { get; set; }
    public Guid JobId { get; set; }
    public DateTimeOffset At { get; set; }

    /// <summary>Null: the system did it.</summary>
    public Guid? ActorId { get; set; }
    public string? ActorRole { get; set; }

    /// <summary><see cref="RecoveryEventKinds"/>.</summary>
    public string Kind { get; set; } = string.Empty;
    public string? Detail { get; set; }
}

public static class RecoveryEventKinds
{
    public const string Opened = "OPENED";
    public const string Assessed = "ASSESSED";
    public const string LocationVerified = "LOCATION_VERIFIED";
    public const string Claimed = "CLAIMED";
    public const string Released = "RELEASED";
    public const string Unloaded = "UNLOADED";
    public const string SourceSecured = "SOURCE_SECURED";
    public const string RescueRequested = "RESCUE_REQUESTED";
    public const string RescuerDispatched = "RESCUER_DISPATCHED";
    public const string RescuerArrived = "RESCUER_ARRIVED";
    public const string RescuerFailed = "RESCUER_FAILED";
    public const string RescuerRecalled = "RESCUER_RECALLED";
    public const string Transferred = "TRANSFERRED";
    public const string TechnicianAssigned = "TECHNICIAN_ASSIGNED";
    public const string OperatorAssigned = "OPERATOR_ASSIGNED";
    public const string OperatorHandover = "OPERATOR_HANDOVER";
    public const string PriorityChanged = "PRIORITY_CHANGED";
    public const string RobotOverridden = "ROBOT_OVERRIDDEN";
    public const string OverrideCleared = "OVERRIDE_CLEARED";
    public const string Waiting = "WAITING";
    public const string Escalated = "ESCALATED";
    public const string DiscrepancyReported = "DISCREPANCY_REPORTED";
    public const string ExceptionRaised = "EXCEPTION_RAISED";
    public const string Decided = "DECIDED";
    public const string ResolvedManually = "RESOLVED_MANUALLY";
    public const string DeliveredByHand = "DELIVERED_BY_HAND";
    public const string SplitPlanned = "SPLIT_PLANNED";
    public const string RobotRecovered = "ROBOT_RECOVERED";
    public const string Closed = "CLOSED";

    /// <summary>PR-U25: nobody did the next step for <c>Recovery:EscalateIdleAfterMinutes</c>; the Administrators are told once.</summary>
    public const string Stalled = "STALLED";
}
