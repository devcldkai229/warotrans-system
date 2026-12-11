namespace WaroTrans.Fleet.Contracts;

/// <summary>FL-01: stable reason codes a robot is not (automatically) eligible for new work.</summary>
public static class DispatchReasons
{
    public const string Disabled = "robot_disabled";
    public const string Offline = "robot_offline";

    /// <summary>The robot is building a map (it reports map code MAPPING): driven by hand, off the operational map.</summary>
    public const string Mapping = "robot_mapping";
    public const string InMaintenance = "robot_in_maintenance";
    public const string NotAvailable = "robot_not_available";
    public const string MotionHeld = "robot_motion_held";
    public const string ManualMode = "robot_in_manual_mode";
    public const string MapMismatch = "robot_map_mismatch";
    public const string NotLocalized = "robot_not_localized";
    public const string Busy = "robot_busy";
    public const string BatteryLow = "battery_low";
    public const string BatteryUnknown = "battery_unknown";
    public const string BatteryStale = "battery_stale";
    public const string PayloadExceeded = "robot_payload_exceeded";
    public const string ContainerLimitExceeded = "robot_container_limit_exceeded";
    public const string LargerThanTrafficFootprint = "robot_larger_than_traffic_footprint";

    /// <summary>The robot's own telemetry names another map than the Job's: it would drive on the wrong coordinates.</summary>
    public const string ReportedMapMismatch = "robot_reported_map_mismatch";

    /// <summary>The robot reports an error code in its telemetry.</summary>
    public const string Faulted = "robot_faulted";

    /// <summary>Not a reason to refuse: the figures were missing, so the load could not be checked.</summary>
    public const string CapacityUnknown = "capacity_unknown";

    /// <summary>Not a reason to refuse: no map bundle to plan on, the distance is the straight line times a detour factor.</summary>
    public const string DistanceStraightLine = "distance_straight_line";

    /// <summary>The map has no way from where the robot stands to the pickup (walls, keep-out zones, one-way lanes).</summary>
    public const string NoPathToPickup = "robot_no_path_to_pickup";

    /// <summary>
    /// Semantic traffic trusts the pose a robot reports. After the Host or the robot restarted, that pose is confirmed
    /// first (the robot stands at its home, its own scan matched the map, or a person localized it). Checking now.
    /// </summary>
    public const string LocalizationVerifying = "robot_localization_verifying";

    /// <summary>Its pose could not be confirmed (the scan matched nothing for sure): a person has to localize it.</summary>
    public const string LocalizationUnverified = "robot_localization_unverified";

    /// <summary>A person named this robot for other work (a Job or a payload recovery) that waits for it.</summary>
    public const string ReservedForOther = "robot_reserved_for_other";

    /// <summary>The Job was just taken from this robot (reassigned): the system does not give it back to it.</summary>
    public const string ReassignedFrom = "robot_reassigned_from";

    public static bool IsCapacity(string reason) => reason is PayloadExceeded or ContainerLimitExceeded or LargerThanTrafficFootprint;

    /// <summary>
    /// The robot is only busy for now (other work, a charger plugged in, its pose being checked, named for other work):
    /// a person who names it is answered with "waits for it", not refused.
    /// </summary>
    public static bool IsWaitable(string reason) => reason is Busy or NotAvailable or LocalizationVerifying or ReservedForOther;

    /// <summary>What the robot itself reports makes it unsafe to send, whoever asks: never skipped, not even when a robot is named.</summary>
    public static bool IsRobotReported(string reason) => reason is ReportedMapMismatch or Faulted;

    /// <summary>
    /// The only reasons an operator override (dispatch.override + a reason) may skip: the battery is not known to be
    /// low, only not known. Safety, maintenance, manual mode and a low battery are never overridable.
    /// </summary>
    public static bool IsOverridable(string reason) => reason is BatteryUnknown or BatteryStale;
}

/// <summary>Where the work starts (the pickup endpoint), for the distance score. Null = score without distance.</summary>
public sealed record DispatchQuery(Guid MapVersionId, double? PickupX, double? PickupY, IReadOnlySet<Guid> BusyRobotIds)
{
    /// <summary>FL-03: what the Job carries. Null weight = at least one Container has none on record.</summary>
    public int? ContainerCount { get; init; }
    public decimal? TotalWeightKg { get; init; }

    /// <summary>Code of <see cref="MapVersionId"/> (MAP-ONE-V013), compared with the map the robot says it runs. Null = not compared.</summary>
    public string? MapVersionCode { get; init; }

    /// <summary>
    /// Length (m) of the way on the map from each robot to the pickup, planned by the caller (A* on the map bundle: walls,
    /// keep-out zones, one-way lanes). A robot missing from it was not planned for (straight line used); a null value
    /// means there is no way. Null: no bundle at all, every distance is the straight line.
    /// </summary>
    public IReadOnlyDictionary<Guid, double?>? PathMeters { get; init; }

    /// <summary>When each robot ended its last Job (the idle bonus counts from there). Missing: its last command.</summary>
    public IReadOnlyDictionary<Guid, DateTimeOffset>? LastJobEndedAt { get; init; }

    /// <summary>Robots a person named for other waiting work, with what that is (a Job number): not offered here.</summary>
    public IReadOnlyDictionary<Guid, string>? HeldFor { get; init; }
}

/// <summary>Where a robot stands with its pose check (semantic traffic): NOT_REQUIRED, VERIFIED, VERIFYING, UNVERIFIED.</summary>
public static class LocalizationChecks
{
    public const string NotRequired = "NOT_REQUIRED";
    public const string Verified = "VERIFIED";
    public const string Verifying = "VERIFYING";
    public const string Unverified = "UNVERIFIED";
}

/// <summary>How the distance of a candidate was measured.</summary>
public static class DistanceKinds
{
    /// <summary>The way on the map (A*).</summary>
    public const string Path = "PATH";

    /// <summary>No map bundle: the straight line times a detour factor.</summary>
    public const string Straight = "STRAIGHT";
}

/// <summary>Who chose the robot of a decision: the system, or a person who named it.</summary>
public static class DispatchSources
{
    public const string System = "SYSTEM";
    public const string Operator = "OPERATOR";
}

/// <summary>
/// Why the robot of a decision is the one (the web words each one). The robot is the lowest score unless the
/// explanation says otherwise.
/// </summary>
public static class DispatchExplanations
{
    /// <summary>The eligible robot with the lowest score.</summary>
    public const string LowestScore = "LOWEST_SCORE";

    /// <summary>
    /// Cargo is stuck on a failed robot: a payload recovery goes before all other work, the case opened first first
    /// (params: openedAt). The rescue robot is the eligible free robot with the lowest score.
    /// </summary>
    public const string PayloadRecoveryFirst = "PAYLOAD_RECOVERY_FIRST";

    /// <summary>The robot had just delivered the previous trip of the same request, and takes the next one.</summary>
    public const string SameRequest = "SAME_REQUEST";

    /// <summary>
    /// A robot with a lower score went to other work it is much closer to: all trips together drive less
    /// (params: lowerRobot, lowerScore, chosenScore, otherJob, otherScore, total, alternativeTotal).
    /// </summary>
    public const string Batch = "BATCH";

    /// <summary>A robot with a lower score was refused when the Job started (params: refusedRobot, refusedCode).</summary>
    public const string Fallback = "FALLBACK";

    /// <summary>A person named this robot (params: actor, at).</summary>
    public const string Operator = "OPERATOR";

    /// <summary>A person named this robot while it was busy; the work waited for it (params: actor, at).</summary>
    public const string OperatorReserved = "OPERATOR_RESERVED";
}

/// <summary>What became of each robot in a decision.</summary>
public static class DispatchOutcomes
{
    public const string Selected = "SELECTED";

    /// <summary>Eligible, and given to other work in the same round (OutcomeRef: that Job).</summary>
    public const string AssignedToOther = "ASSIGNED_TO_OTHER";

    /// <summary>Named by a person for other waiting work (OutcomeRef: that Job).</summary>
    public const string HeldFor = "HELD_FOR";

    /// <summary>Chosen first, refused when the Job started (OutcomeDetail: the code).</summary>
    public const string RefusedAtStart = "REFUSED_AT_START";

    /// <summary>Eligible, not chosen: another robot scored better.</summary>
    public const string NotChosen = "NOT_CHOSEN";

    /// <summary>Not eligible (see Reasons).</summary>
    public const string Ineligible = "INELIGIBLE";
}

/// <summary>Why a decision chose its robot: an <see cref="DispatchExplanations"/> code and its values, for the web to word.</summary>
public sealed record DispatchExplanation(string Code, IReadOnlyDictionary<string, string>? Params = null);

/// <summary>One way of pairing the waiting work with the free robots that was weighed, with its total score.</summary>
public sealed record DispatchAlternative(IReadOnlyList<DispatchPairing> Pairings, double Total, bool Chosen);

public sealed record DispatchPairing(Guid JobId, string JobNo, Guid RobotId, string RobotCode, double Score);

/// <summary>FL-03: the most any robot in service on a map can carry. Null when a robot has not declared it: nothing can be concluded then.</summary>
public sealed record FleetCapacity(int? LargestMaxContainers, decimal? LargestPayloadKg);

/// <summary>
/// One robot as dispatch saw it: eligible or not and why, with the factors of its score (lower = better).
/// Ineligible robots are listed too, so an operator can see why a robot was not chosen.
/// </summary>
public sealed record DispatchCandidate(
    Guid RobotId,
    string RobotCode,
    bool Eligible,
    IReadOnlyList<string> Reasons,
    decimal? BatteryPercent,
    string BatteryState,
    double? DistanceMeters,
    double? IdleSeconds,
    double? Score,
    string Status,
    bool IsOnline)
{
    /// <summary>Things worth knowing that did not refuse the robot (capacity_unknown).</summary>
    public IReadOnlyList<string> Notes { get; init; } = [];

    /// <summary>Not eligible, but every reason may be overridden by an operator with a reason.</summary>
    public bool Overridable => !Eligible && Reasons.Count > 0 && Reasons.All(DispatchReasons.IsOverridable);

    /// <summary><see cref="DistanceKinds"/>: the way on the map, or the straight line; null when not measured.</summary>
    public string? DistanceKind { get; init; }

    /// <summary>The parts of <see cref="Score"/>: distance, missing battery, idle bonus (negative).</summary>
    public double? DistanceTerm { get; init; }
    public double? BatteryTerm { get; init; }
    public double? IdleTerm { get; init; }

    /// <summary><see cref="LocalizationChecks"/> of the robot when it was evaluated.</summary>
    public string? LocalizationCheck { get; init; }

    /// <summary>Set in a stored decision: <see cref="DispatchOutcomes"/>, the work it refers to and a detail (a code).</summary>
    public string? Outcome { get; init; }
    public string? OutcomeRef { get; init; }
    public string? OutcomeDetail { get; init; }
}

/// <summary>FLT-01: what dispatch decided for a Job and on which evidence.</summary>
public sealed record DispatchDecisionRecord(
    Guid JobId,
    Guid? SelectedRobotId,
    string Trigger,
    Guid? ActorId,
    string? OverrideReason,
    IReadOnlyList<DispatchCandidate> Candidates)
{
    /// <summary>Set when <see cref="SelectedRobotId"/> was named but refused; that robot was not assigned.</summary>
    public string? RefusalCode { get; init; }

    /// <summary><see cref="DispatchSources"/>: the system chose, or a person named the robot. Null: not known (older callers).</summary>
    public string? Source { get; init; }

    public DispatchExplanation? Explanation { get; init; }

    /// <summary>The pairings weighed when several Jobs were matched with several robots at once.</summary>
    public IReadOnlyList<DispatchAlternative>? Alternatives { get; init; }
}

public sealed record DispatchDecisionView(
    Guid Id,
    Guid JobId,
    Guid? SelectedRobotId,
    string Type,
    string Trigger,
    Guid? ActorId,
    string? OverrideReason,
    DateTimeOffset CreatedAt,
    IReadOnlyList<DispatchCandidate> Candidates,
    string? RefusalCode = null)
{
    public string? Source { get; init; }
    public DispatchExplanation? Explanation { get; init; }
    public IReadOnlyList<DispatchAlternative>? Alternatives { get; init; }
}

public static class DispatchTriggers
{
    public const string Start = "START";
    public const string Resume = "RESUME";

    /// <summary>The second robot of a payload recovery.</summary>
    public const string Recovery = "RECOVERY";
}
