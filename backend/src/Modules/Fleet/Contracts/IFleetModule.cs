using WaroTrans.Fleet.Enums;

namespace WaroTrans.Fleet.Contracts;

/// <summary>
/// Public contract of Fleet for other modules (WorkflowExecution Job engine).
/// Returns snapshots, never Fleet entities.
/// </summary>
public interface IFleetModule
{
    Task<RobotSnapshot?> GetRobotAsync(Guid robotId, CancellationToken cancellationToken = default);

    /// <summary>Manual charging: a person confirmed the charger is plugged in (robot CHARGING, given no work).</summary>
    Task<RobotChargingSnapshot> StartChargingAsync(Guid robotId, Guid? jobId, CancellationToken cancellationToken = default) =>
        throw new NotSupportedException();

    /// <summary>A person confirmed the charger is unplugged (robot AVAILABLE); before full only with <paramref name="force"/>.</summary>
    Task<RobotChargingSnapshot> EndChargingAsync(Guid robotId, bool force, CancellationToken cancellationToken = default) =>
        throw new NotSupportedException();

    Task<RobotChargingSnapshot> GetChargingAsync(Guid robotId, CancellationToken cancellationToken = default) =>
        throw new NotSupportedException();

    /// <summary>
    /// The Jobs the robot was assigned to, most recently assigned first, one entry per Job (a Job handed over to
    /// another robot still counts for this one). Empty for an unknown robot.
    /// </summary>
    Task<IReadOnlyList<Guid>> GetRecentJobIdsAsync(Guid robotId, int take, CancellationToken cancellationToken = default);

    /// <summary>FL-03: the most any enabled robot on this map can carry. Default: unknown (test doubles).</summary>
    Task<FleetCapacity> GetCapacityAsync(Guid mapVersionId, CancellationToken cancellationToken = default) =>
        Task.FromResult(new FleetCapacity(null, null));

    /// <summary>FL-08: enabled, online, available, not held and not driven by hand, with when each last got a command.</summary>
    Task<IReadOnlyList<IdleRobot>> GetIdleRobotsAsync(CancellationToken cancellationToken = default) =>
        Task.FromResult<IReadOnlyList<IdleRobot>>([]);

    /// <summary>
    /// Every online robot on this map whatever its status (busy, held, in maintenance, failed): where bodies stand. A free
    /// place is free of all of them (lab 2026-11-29: RBT-001 was sent home to EP-PARKING-B, where RBT-002 stood in
    /// maintenance after a payload recovery, and stood stuck in front of it). Default: none (test doubles).
    /// </summary>
    Task<IReadOnlyList<RobotSnapshot>> GetRobotsOnMapAsync(Guid mapVersionId, CancellationToken cancellationToken = default) =>
        Task.FromResult<IReadOnlyList<RobotSnapshot>>([]);

    /// <summary>
    /// Every enabled robot, online or not (N3: telling one robot off the network from the whole fleet losing it at once).
    /// Default: none (test doubles).
    /// </summary>
    Task<IReadOnlyList<RobotSnapshot>> GetEnabledRobotsAsync(CancellationToken cancellationToken = default) =>
        Task.FromResult<IReadOnlyList<RobotSnapshot>>([]);

    /// <summary>BOTH-01: the robot's most recent command, whatever its kind. Null when it has none.</summary>
    Task<RobotCommandSummary?> GetLatestCommandAsync(Guid robotId, CancellationToken cancellationToken = default) =>
        Task.FromResult<RobotCommandSummary?>(null);

    /// <summary>The robot's most recent STOP or RESUME (whichever came last). Null when it has none.</summary>
    Task<RobotCommandSummary?> GetLatestHoldCommandAsync(Guid robotId, CancellationToken cancellationToken = default) =>
        Task.FromResult<RobotCommandSummary?>(null);

    /// <summary>
    /// A robot held by STOP still reports a NAVIGATE this backend has closed (it dropped off the network while driving):
    /// tell it to let go now (CANCEL), instead of after the usual orphan grace. True when a CANCEL went out.
    /// </summary>
    Task<bool> CancelClosedCommandOfHeldRobotAsync(Guid robotId, CancellationToken cancellationToken = default) =>
        Task.FromResult(false);

    /// <summary>Robots that may take new work on a map (FL-01 eligible, ignoring other Jobs); best first.</summary>
    Task<IReadOnlyList<RobotSnapshot>> GetDispatchCandidatesAsync(
        Guid mapVersionId,
        CancellationToken cancellationToken = default);

    /// <summary>
    /// FL-01: every robot of the map's warehouse with its eligibility, reasons and score, eligible best-first.
    /// The default treats the plain candidates as eligible (test doubles); Fleet evaluates the full policy.
    /// </summary>
    async Task<IReadOnlyList<DispatchCandidate>> EvaluateDispatchAsync(DispatchQuery query, CancellationToken cancellationToken = default) =>
        (await GetDispatchCandidatesAsync(query.MapVersionId, cancellationToken))
        .Select(r => new DispatchCandidate(
            r.Id, r.Code, !query.BusyRobotIds.Contains(r.Id),
            query.BusyRobotIds.Contains(r.Id) ? [DispatchReasons.Busy] : [],
            r.BatteryPercent, "OK", null, null, 0, r.Status.ToString(), r.IsOnline))
        .ToList();

    /// <summary>FLT-01: stores what dispatch decided and on which candidates. Default: not recorded.</summary>
    Task RecordDispatchDecisionAsync(DispatchDecisionRecord record, CancellationToken cancellationToken = default) => Task.CompletedTask;

    Task<IReadOnlyList<DispatchDecisionView>> GetDispatchDecisionsAsync(Guid jobId, CancellationToken cancellationToken = default) =>
        Task.FromResult<IReadOnlyList<DispatchDecisionView>>([]);

    /// <summary>
    /// Sends NAVIGATE_TO_POSE to the robot for one Job step. Progress comes back asynchronously as
    /// <c>RobotCommandLifecycleChanged</c> (ACK / RESULT) carrying <paramref name="jobStepId"/>.
    /// Throws an AppException when the robot cannot take the command (offline, disabled, busy).
    /// Optional <paramref name="route"/> attaches a traffic route grant (graph hash + authorized edge ids).
    /// Optional <paramref name="timeoutSeconds"/> is sent as payload.timeoutSeconds: the robot cancels the
    /// Nav2 goal and reports FAILED once it is exceeded.
    /// Optional <paramref name="positionTolerance"/> (m) is the target Endpoint's allowed distance, sent as
    /// payload.positionTolerance: the robot accepts its arrival within it instead of re-driving to the goal.
    /// </summary>
    Task<Guid> NavigateAsync(
        Guid robotId,
        double x,
        double y,
        double yaw,
        Guid jobId,
        Guid jobStepId,
        CancellationToken cancellationToken = default,
        RouteGrantSnapshot? route = null,
        double? timeoutSeconds = null,
        double? positionTolerance = null);

    /// <summary>
    /// Sends CANCEL for an in-flight NAVIGATE. Best effort: returns false (and logs) when the robot is offline
    /// or the command already finished, so a Job cancel is never blocked by it.
    /// </summary>
    Task<bool> CancelNavigationAsync(Guid robotId, Guid navigateCommandId, CancellationToken cancellationToken = default);

    /// <summary>STEP_BACK the robot straight back this far (traffic grants it). Null when it was not sent.</summary>
    /// <summary>
    /// STEP_BACK that also turns in place by <paramref name="turnRadians"/> (+ = left) once backed off, away from the robot
    /// it parts from (lab 2026-11-29: a straight reverse put the pair back on the same line). Default: no turn.
    /// </summary>
    /// <param name="thenBackMeters">After the turn, back on this far at the new heading (a sideways shift, lab 2026-11-30).</param>
    Task<Guid?> StepBackAndTurnAsync(Guid robotId, double distanceMeters, double turnRadians, string reason, CancellationToken cancellationToken = default,
        double thenBackMeters = 0) =>
        StepBackAsync(robotId, distanceMeters, reason, cancellationToken);

    Task<Guid?> StepBackAsync(Guid robotId, double distanceMeters, string reason, CancellationToken cancellationToken = default) =>
        Task.FromResult<Guid?>(null);

    /// <summary>
    /// NOTIFY: ask the robot to play one catalog announcement for this JobStep. Null when it was not sent (offline,
    /// unknown robot): the caller skips the advisory step, it never fails the Job for it.
    /// </summary>
    Task<Guid?> NotifyAsync(NotifyCommandRequest request, CancellationToken cancellationToken = default) =>
        Task.FromResult<Guid?>(null);

    /// <summary>
    /// Manual rescue (deadlock the fleet cannot part): <paramref name="active"/> true makes the robot drop its goal and accept
    /// manual drive (forced Drive Assist, the authority gate held open for it) until it is sent again with false. Null when
    /// it was not sent (offline, unknown robot).
    /// </summary>
    Task<Guid?> SetManualRescueAsync(Guid robotId, bool active, string? reason, CancellationToken cancellationToken = default) =>
        Task.FromResult<Guid?>(null);

    /// <summary>A command's status, outcome, error code and the robot's result detail (JSON); null when unknown.</summary>
    Task<RobotCommandResultSummary?> GetCommandResultAsync(Guid commandId, CancellationToken cancellationToken = default) =>
        Task.FromResult<RobotCommandResultSummary?>(null);

    /// <summary>A command's status (SENT, ACKED, RUNNING, COMPLETED, REJECTED, ...) and outcome; null when unknown.</summary>
    Task<(string Status, string? Outcome)?> GetCommandStatusAsync(Guid commandId, CancellationToken cancellationToken = default) =>
        Task.FromResult<(string Status, string? Outcome)?>(null);

    /// <summary>
    /// RB-03 / WFX-03: STOP (or PAUSE) — the robot cancels its goal and holds all motion until RESUME.
    /// Returns the command id, or null when the robot is offline and nothing could be sent (state UNKNOWN).
    /// </summary>
    Task<Guid?> StopRobotAsync(Guid robotId, string mode, string? reason, CancellationToken cancellationToken = default);

    /// <summary>
    /// When the robot's latest STOP was issued, or null when it never got one (default for test doubles). A person's
    /// STOP cancels the running NAVIGATE before the robot reports its motion hold.
    /// </summary>
    Task<DateTimeOffset?> GetLastStopIssuedAtAsync(Guid robotId, CancellationToken cancellationToken = default) =>
        Task.FromResult<DateTimeOffset?>(null);

    /// <summary>
    /// Whether a CANCEL was sent for this NAVIGATE (POST /robots/{id}/commands/cancel, or the system's own). False by
    /// default for test doubles.
    /// </summary>
    Task<bool> WasNavigationCancelSentAsync(Guid robotId, Guid navigateCommandId, CancellationToken cancellationToken = default) =>
        Task.FromResult(false);

    /// <summary>Releases the motion hold. Returns the command id, or null when the robot is offline.</summary>
    Task<Guid?> ResumeRobotAsync(Guid robotId, CancellationToken cancellationToken = default);

    /// <summary>
    /// A robot that failed for good (its payload recovery is over) goes into maintenance, so no Job takes it until a
    /// technician returns it to service. Nothing happens when it already is in maintenance.
    /// </summary>
    Task StartRecoveryMaintenanceAsync(Guid robotId, string reason, CancellationToken cancellationToken = default) => Task.CompletedTask;

    /// <summary>
    /// People put the robot on this endpoint by hand: it sets its pose estimate there (LOCALIZE), so traffic sees its body
    /// at the new place. Returns the command id; null when it could not be sent (offline, no localize support).
    /// </summary>
    Task<Guid?> LocalizeRobotAtEndpointAsync(Guid robotId, Guid endpointId, CancellationToken cancellationToken = default) =>
        Task.FromResult<Guid?>(null);

    /// <summary>
    /// Emergency stop: every command of the robot still open (sent, acknowledged, running) except <paramref name="keep"/>
    /// is closed as CANCELED, so nothing the robot answers later restarts work; the robot has no current command after.
    /// Returns how many were closed.
    /// </summary>
    Task<int> ClearOpenCommandsAsync(Guid robotId, Guid? keep, string reason, CancellationToken cancellationToken = default) =>
        Task.FromResult(0);

    /// <summary>
    /// Arms the physical HUMAN_INTERACTION confirm button on the robot (MQTT interaction_request).
    /// Not a RobotCommand.
    /// </summary>
    Task RequestHumanInteractionAsync(
        Guid robotId,
        Guid jobId,
        Guid jobStepId,
        string interactionType,
        Guid containerId,
        Guid endpointId,
        CancellationToken cancellationToken = default);

    Task<bool> ArmHandoverStopButtonAsync(
        Guid robotId, Guid jobId, Guid jobStepId, string interactionType, Guid containerId, Guid endpointId,
        Guid requestId, WaroTrans.BuildingBlocks.Mqtt.Messages.RobotHandoverStop handoverStop, CancellationToken cancellationToken = default) =>
        Task.FromResult(false);

    Task<bool> ArmRecoveryButtonAsync(
        Guid robotId, Guid jobId, Guid moveStepId, Guid containerId, Guid endpointId,
        Guid requestId, WaroTrans.BuildingBlocks.Mqtt.Messages.RobotRecoveryTransfer recoveryTransfer, CancellationToken cancellationToken = default) =>
        Task.FromResult(false);

    /// <summary>
    /// Signal tower hint to an online robot (RobotIndicatorMessage): WAITING_FOR_PEOPLE, FAULT or null, valid for
    /// <paramref name="ttlSeconds"/>. Best effort; returns false when the robot is unknown, disabled or offline.
    /// </summary>
    Task<bool> PublishIndicatorAsync(
        Guid robotId, string? state, string? reason, int ttlSeconds, CancellationToken cancellationToken = default) =>
        Task.FromResult(false);

    /// <summary>
    /// Publishes business acceptance/rejection of an interaction_confirm (MQTT interaction_result).
    /// </summary>
    Task PublishInteractionResultAsync(
        Guid robotId,
        Guid jobStepId,
        Guid confirmMessageId,
        bool accepted,
        string? reasonCode,
        CancellationToken cancellationToken = default);

    // ------------------------------------------------------------------ FL-08 positioning intent (auto return-to-park)

    /// <summary>Robots returning to park on their own: they may still be given a Job (the Job's first MOVE waits for them).</summary>
    Task<IReadOnlySet<Guid>> GetPositioningRobotIdsAsync(CancellationToken cancellationToken = default) =>
        Task.FromResult<IReadOnlySet<Guid>>(new HashSet<Guid>());

    /// <summary>Parking Endpoints of this map some robot is already heading for.</summary>
    Task<IReadOnlySet<Guid>> GetPositioningTargetsAsync(Guid mapVersionId, CancellationToken cancellationToken = default) =>
        Task.FromResult<IReadOnlySet<Guid>>(new HashSet<Guid>());

    /// <summary>
    /// The parking Endpoint this robot drives to on its own, or gave up for a Job less than <paramref name="within"/> ago
    /// (not one it arrived at). Null when none.
    /// </summary>
    Task<Guid?> GetRecentPositioningTargetAsync(Guid robotId, TimeSpan within, CancellationToken cancellationToken = default) =>
        Task.FromResult<Guid?>(null);

    /// <summary>Claims robot and Endpoint and sends the NAVIGATE. Throws with a code when either is taken or the robot refuses.</summary>
    Task<Guid> StartReturnToParkAsync(Guid robotId, Guid endpointId, double x, double y, double yaw, CancellationToken cancellationToken = default) =>
        throw new NotSupportedException("Positioning is not available.");

    /// <summary>A Job took the robot: stop returning to park. Ready once the NAVIGATE ended and traffic was reconciled.</summary>
    Task<PositioningYield> YieldPositioningAsync(Guid robotId, Guid jobId, CancellationToken cancellationToken = default) =>
        Task.FromResult(PositioningYield.Ready);

    /// <summary>Closes intents whose NAVIGATE ended with no Job waiting (ARRIVED / FAILED).</summary>
    Task<int> SettlePositioningAsync(CancellationToken cancellationToken = default) => Task.FromResult(0);

    /// <summary>
    /// Synchronizes operational <see cref="RobotStatus"/> when a robot's Job assignment opens or closes:
    /// EXECUTING while any Job is assigned (unless MAINTENANCE/CHARGING), and AVAILABLE once no Job or command remains.
    /// </summary>
    Task SyncRobotJobOccupancyAsync(Guid robotId, bool hasAssignedJob, CancellationToken cancellationToken = default) =>
        Task.CompletedTask;
}

public sealed record RobotSnapshot(
    Guid Id,
    string Code,
    Guid WarehouseId,
    Guid CurrentMapVersionId,
    RobotStatus Status,
    bool IsEnabled,
    bool IsOnline,
    LocalizationStatus? LocalizationStatus,
    NavigationStatus? NavigationStatus,
    decimal? BatteryPercent,
    DateTimeOffset? LastTelemetryAt,
    double PoseX,
    double PoseY,
    double PoseYaw,
    bool MotionHeld = false,
    bool InManualMode = false,
    DateTimeOffset? BatteryMeasuredAt = null,
    int? MaxContainers = null,
    IReadOnlyList<string>? Capabilities = null,
    // The fault the robot reports in its telemetry (ROBOT_DRIVE_FAULT: a broken drive, Fault Injection Lab PR-01); null: none.
    string? ErrorCode = null,
    // Per-robot dispatch minimum (operating limits); null: Fleet:Battery:MinDispatchPercent.
    decimal? MinDispatchBatteryPercent = null);

/// <summary>
/// FL-06: whether a robot still holds a Job that is going on. Fleet owns this contract and WorkflowExecution implements it, because
/// WorkflowExecution already depends on Fleet.
/// </summary>
public interface IRobotWorkQuery
{
    Task<bool> HasActiveJobAsync(Guid robotId, CancellationToken cancellationToken = default);

    /// <summary>True when the robot holds any open Job assignment (including PAUSED and RECOVERY_REQUIRED).</summary>
    Task<bool> HasAssignedJobAsync(Guid robotId, CancellationToken cancellationToken = default) =>
        HasActiveJobAsync(robotId, cancellationToken);

    Task<bool> HasOperatorPausedJobAsync(Guid robotId, CancellationToken cancellationToken = default) =>
        Task.FromResult(false);

    /// <summary>Job numbers (J…) of these Jobs, for the robot history; unknown ids are left out.</summary>
    Task<IReadOnlyDictionary<Guid, string>> GetJobNumbersAsync(IReadOnlyCollection<Guid> jobIds, CancellationToken cancellationToken = default) =>
        Task.FromResult<IReadOnlyDictionary<Guid, string>>(new Dictionary<Guid, string>());
}

public sealed record IdleRobot(RobotSnapshot Robot, DateTimeOffset? LastCommandAt);

public sealed record NotifyCommandRequest(
    Guid RobotId,
    Guid JobId,
    Guid JobStepId,
    string Purpose,
    string Text,
    string Locale,
    string CatalogVersion,
    int ExecutionAttempt,
    int TimeoutMs);

public sealed record RobotCommandResultSummary(string Status, string? Outcome, string? ErrorCode, string? ResultJson);

public sealed record RobotCommandSummary(Guid Id, string Type, string Status, DateTimeOffset IssuedAt, DateTimeOffset? AckedAt, DateTimeOffset? CompletedAt);

/// <summary>Traffic route grant attached to NAVIGATE_TO_POSE (graph hash + authorized edge ids).</summary>
public sealed record RouteGrantSnapshot(string GraphHash, IReadOnlyList<int> EdgeIds);

/// <summary>
/// FL-08: whether a robot that was returning to park may take its Job's first MOVE. <see cref="WaitingFor"/> says what is
/// still pending (CANCEL not answered, pose not fresh, traffic not reconciled).
/// </summary>
public sealed record PositioningYield(bool IsReady, string? WaitingFor)
{
    public static PositioningYield Ready { get; } = new(true, null);

    public static PositioningYield Waiting(string reason) => new(false, reason);
}

/// <summary>A robot's manual charge: since when it is plugged in, and when its battery was seen full.</summary>
public sealed record RobotChargingSnapshot(
    Guid RobotId,
    string RobotCode,
    string Status,
    decimal? BatteryPercent,
    DateTimeOffset? ChargingSince,
    DateTimeOffset? ChargeFullAt,
    decimal FullPercent);
