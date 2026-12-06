namespace WaroTrans.WorkflowExecution.Entities;

/// <summary>
/// WFX-04 / FL-06: a robot failed with cargo on board. The Job stays the same Job (rules/12): the case records whose
/// cargo it is, which robot comes for it, where, and who confirmed the physical transfer.
/// </summary>
public sealed class JobRecoveryCase
{
    public Guid Id { get; set; }
    public Guid JobId { get; set; }
    public Guid? FromRobotId { get; set; }
    public Guid? ToRobotId { get; set; }
    public Guid? RecoveryEndpointId { get; set; }
    public Guid? MoveStepId { get; set; }

    /// <summary>OPEN, TARGET_ASSIGNED, TRANSFERRED, RESUMED_SAME_ROBOT or CANCELLED.</summary>
    public string Status { get; set; } = JobRecoveryStatuses.Open;
    public string Reason { get; set; } = string.Empty;
    public List<Guid> ContainerIds { get; set; } = [];
    public Guid? ClaimedBy { get; set; }
    public int Version { get; set; }
    public Guid? ButtonArmId { get; set; }
    public Guid? ConfirmedBy { get; set; }
    public Guid? ConfirmedByRobotId { get; set; }
    public Guid? ButtonConfirmationMessageId { get; set; }
    public DateTimeOffset? ConfirmedAt { get; set; }
    public string? Note { get; set; }
    public DateTimeOffset CreatedAt { get; set; }

    // ------------------------------------------------------------------ payload recovery design (2026-11-26)

    /// <summary>
    /// Where the open case stands (<see cref="RecoveryPhases"/>): assessment, the failed robot moving or secured, the
    /// second robot on its way or there. Null on cases opened before phases existed (treated as secured).
    /// </summary>
    public string? Phase { get; set; }

    /// <summary><see cref="RecoveryModes"/>: how the failed robot is dealt with, set by the technical assessment.</summary>
    public string? RecoveryMode { get; set; }

    /// <summary>The failed robot when the case opened: last pose, when it was seen, its map and error. A hint, not proof.</summary>
    public double? LastPoseX { get; set; }
    public double? LastPoseY { get; set; }
    public double? LastPoseYaw { get; set; }
    public DateTimeOffset? LastPoseAt { get; set; }
    public Guid? FaultMapVersionId { get; set; }
    public string? FaultErrorCode { get; set; }
    public bool? FaultRobotOnline { get; set; }

    /// <summary>A technician confirmed where the failed robot really stands (the last pose is only a hint).</summary>
    public bool LocationVerified { get; set; }
    public double? VerifiedX { get; set; }
    public double? VerifiedY { get; set; }
    public Guid? LocationVerifiedBy { get; set; }
    public DateTimeOffset? LocationVerifiedAt { get; set; }

    /// <summary><see cref="RecoveryAssessmentResults"/>, with who and when, the checklist (JSON) and a note.</summary>
    public string? AssessmentResult { get; set; }
    public Guid? AssessedBy { get; set; }
    public DateTimeOffset? AssessedAt { get; set; }
    public string? AssessmentChecklistJson { get; set; }
    public string? AssessmentNote { get; set; }

    /// <summary>Where the failed robot drives to by itself (a wait point) and the step that takes it there.</summary>
    public Guid? SourceEndpointId { get; set; }
    public Guid? SourceMoveStepId { get; set; }

    /// <summary>A technician confirmed the failed robot stands still in a safe place: the second robot may come.</summary>
    public Guid? SourceSecuredBy { get; set; }
    public DateTimeOffset? SourceSecuredAt { get; set; }

    /// <summary>
    /// <see cref="RescueModes"/>: a person asked for the second robot, chosen by the system or named. Null: nobody asked
    /// yet (or the request was dropped). While the case is OPEN with a mode, the dispatcher sends the robot when one is free.
    /// </summary>
    public string? RescueMode { get; set; }

    /// <summary>The robot a person named (mode ROBOT); it may be busy, the case waits for it.</summary>
    public Guid? RescueRobotId { get; set; }

    /// <summary>The transfer point a person picked; null: the system takes the best free queue / parking point.</summary>
    public Guid? RescueEndpointId { get; set; }
    public Guid? RescueRequestedBy { get; set; }
    public DateTimeOffset? RescueRequestedAt { get; set; }

    /// <summary>Null while the case is open. A Job has at most one open case.</summary>
    public DateTimeOffset? ResolvedAt { get; set; }

    // ---------------------------------------------------------------- who is responsible (set by an Administrator)

    /// <summary><see cref="RecoveryPriorities"/>: NORMAL waits behind work queued before it; HIGH goes before every queued Job.</summary>
    public string Priority { get; set; } = RecoveryPriorities.Normal;

    /// <summary>The technician in charge of the failed robot; null: any technician the robot is assigned to.</summary>
    public Guid? TechnicianId { get; set; }

    /// <summary>
    /// An Administrator gave the case to another staff member while the current one (<see cref="ClaimedBy"/>) still holds
    /// cargo: the case moves to them only when they scan that cargo from the current holder (custody never changes by itself).
    /// </summary>
    public Guid? PendingOperatorId { get; set; }

    // ---------------------------------------------------------------- what the system is waiting for

    /// <summary>Why no robot was sent yet (no_free_point, no_robot_eligible, robots_busy …), and since when.</summary>
    public string? WaitingReason { get; set; }
    public DateTimeOffset? WaitingSince { get; set; }

    /// <summary>The case needs an Administrator (no robot for too long, a container missing, the request cancelled …).</summary>
    public DateTimeOffset? EscalatedAt { get; set; }
    public string? EscalationReason { get; set; }

    /// <summary><see cref="RecoveryExceptions"/>: what an Administrator has to decide; null when nothing is open.</summary>
    public string? ExceptionKind { get; set; }

    /// <summary><see cref="RecoveryDecisions"/>: what the Administrator decided; staff carry it out.</summary>
    public string? Decision { get; set; }
    public string? DecisionNote { get; set; }
    public Guid? DecidedBy { get; set; }
    public DateTimeOffset? DecidedAt { get; set; }

    /// <summary>
    /// Capacity split (several trips of the same request): the containers of this trip only; null: all of them. The rest
    /// follows in a continuation Job with its own case (<see cref="ParentCaseId"/>, <see cref="TripNo"/>).
    /// </summary>
    public List<Guid>? TripContainerIds { get; set; }
    public Guid? ParentCaseId { get; set; }
    public int TripNo { get; set; } = 1;

    public Job Job { get; set; } = null!;
}

public static class RecoveryPriorities
{
    public const string Normal = "NORMAL";
    public const string High = "HIGH";
    public static readonly string[] All = [Normal, High];
}

/// <summary>What an Administrator has to decide on a recovery case.</summary>
public static class RecoveryExceptions
{
    /// <summary>No robot could be sent for too long (all failed, busy, or none fit).</summary>
    public const string NoRobot = "NO_ROBOT";

    /// <summary>No free queue / parking point to bring the cargo to for too long.</summary>
    public const string NoPoint = "NO_POINT";

    /// <summary>Staff found a container missing or damaged.</summary>
    public const string Discrepancy = "DISCREPANCY";

    /// <summary>The transport request was cancelled while the cargo was in a person's or a recovery point's hands.</summary>
    public const string RequestCancelled = "REQUEST_CANCELLED";

    /// <summary>No robot can carry all of the cargo at once: several trips are needed.</summary>
    public const string Capacity = "CAPACITY";

    /// <summary>Raised by an Administrator (or the robot rescue keeps failing).</summary>
    public const string Escalated = "ESCALATED";

    /// <summary>The technician says the failed robot works again with its cargo still on it: may it go on itself?</summary>
    public const string RobotRecovered = "ROBOT_RECOVERED";
}

/// <summary>An Administrator's decision on a recovery exception; staff carry it out, the system checks it.</summary>
public static class RecoveryDecisions
{
    /// <summary>Keep the cargo at the recovery point and wait for a robot.</summary>
    public const string WaitForRobot = "WAIT_FOR_ROBOT";

    /// <summary>Staff take the cargo back to storage (scan; it leaves the Job under a CONTAINER issue).</summary>
    public const string ReturnToStorage = "RETURN_TO_STORAGE";

    /// <summary>Staff carry the cargo to its destination by hand and confirm there (scan); stock is posted as delivered.</summary>
    public const string ManualDelivery = "MANUAL_DELIVERY";

    /// <summary>Cancel what is left of the transport once every container has a known holder.</summary>
    public const string CancelRemaining = "CANCEL_REMAINING";

    /// <summary>The reported containers leave the Job (missing: a MISSING_CONTAINER issue and hold); the rest goes on.</summary>
    public const string ContinueWithout = "CONTINUE_WITHOUT";

    /// <summary>Staff keep the cargo aside for a problem (scan; it leaves the Job under a CONTAINER issue).</summary>
    public const string Quarantine = "QUARANTINE";

    /// <summary>Several trips of the same request, never more than a robot carries.</summary>
    public const string ApproveSplit = "APPROVE_SPLIT";

    /// <summary>The failed robot works again (technician's word) and carries its own cargo on: no rescue needed.</summary>
    public const string ResumeSameRobot = "RESUME_SAME_ROBOT";

    public static readonly string[] All =
        [WaitForRobot, ReturnToStorage, ManualDelivery, CancelRemaining, ContinueWithout, Quarantine, ApproveSplit, ResumeSameRobot];

    /// <summary>Decisions staff may carry out by taking cargo off the Job by hand (resolve-manually).</summary>
    public static readonly string[] ByHand = [ReturnToStorage, Quarantine, CancelRemaining];
}

public static class JobRecoveryStatuses
{
    public const string Open = "OPEN";
    public const string TargetAssigned = "TARGET_ASSIGNED";
    public const string Transferred = "TRANSFERRED";
    public const string ResumedSameRobot = "RESUMED_SAME_ROBOT";
    public const string Cancelled = "CANCELLED";

    /// <summary>The cargo was dealt with by hand (returned, quarantined, kept at a recovery point), not by a second robot.</summary>
    public const string ResolvedManually = "RESOLVED_MANUALLY";

    /// <summary>All of the cargo was carried to its destination by hand and posted there.</summary>
    public const string DeliveredByHand = "DELIVERED_BY_HAND";

    /// <summary>All of the cargo was put back on shelves (stored, counted in stock).</summary>
    public const string ReturnedToStorage = "RETURNED_TO_STORAGE";

    /// <summary>All of the cargo was kept aside under container issues (quarantined, damaged).</summary>
    public const string Quarantined = "QUARANTINED";

    /// <summary>Statuses of a case closed by hand (RESOLVED_MANUALLY: a mix of these).</summary>
    public static readonly string[] ByHand = [ResolvedManually, DeliveredByHand, ReturnedToStorage, Quarantined];
}

/// <summary>Where an open recovery case stands, beside its <see cref="JobRecoveryCase.Status"/>.</summary>
public static class RecoveryPhases
{
    public const string AssessmentRequired = "ASSESSMENT_REQUIRED";
    public const string Assessed = "ASSESSED";
    public const string SourceRepositioning = "SOURCE_REPOSITIONING";
    public const string SourceSecured = "SOURCE_SECURED";
    public const string TargetEnRoute = "TARGET_EN_ROUTE";
    public const string AwaitingTransfer = "AWAITING_TRANSFER";
    public const string InterventionRequired = "INTERVENTION_REQUIRED";
}

/// <summary>How the second robot of a recovery is chosen.</summary>
public static class RescueModes
{
    /// <summary>The system chooses (the same matching as every Job).</summary>
    public const string System = "SYSTEM";

    /// <summary>A person named the robot.</summary>
    public const string Robot = "ROBOT";
}

public static class RecoveryModes
{
    /// <summary>The only mode (lab 2026-11-29): the robot cannot move; people unload it and carry it away.</summary>
    public const string Manual = "MANUAL";
}

public static class RecoveryAssessmentResults
{
    /// <summary>It must not move by itself: people take its cargo off and carry it to a parking place.</summary>
    public const string ManualRecoveryRequired = "MANUAL_RECOVERY_REQUIRED";

    public static readonly string[] All = [ManualRecoveryRequired];
}
