namespace WaroTrans.WorkflowExecution.Execution;

/// <summary>WFX-04. Section "Recovery".</summary>
public sealed class RecoveryOptions
{
    public const string SectionName = "Recovery";

    /// <summary>How long a robot may be silent before its Job leaves RUNNING. Short drops of the network stay below this.</summary>
    public int OfflineGraceSeconds { get; set; } = 120;

    /// <summary>
    /// A trip that lost its robot (offline, or its step asked for another robot) with nothing on board goes back to the
    /// queue by itself, so the next free robot takes it. With cargo on board it always waits for a person (recovery).
    /// </summary>
    public bool AutoRequeueWithoutCargo { get; set; } = true;

    public bool EnableTransferButton { get; set; }

    /// <summary>
    /// Payload recovery design: a second robot is sent only after a technician assessed the failed robot and confirmed it
    /// stands secured (SOURCE_SECURED). Off = the earlier flow (send a robot straight away), for older setups.
    /// </summary>
    public bool RequireSourceSecured { get; set; } = true;

    /// <summary>How many times a recovery MOVE may be sent again before the case asks for a person (INTERVENTION_REQUIRED).</summary>
    public int MaxRecoveryMoveAttempts { get; set; } = 3;

    /// <summary>No robot sent for this long (none fits, all busy or failed): the case goes to the Administrators (NO_ROBOT).</summary>
    public int EscalateNoRobotAfterSeconds { get; set; } = 120;

    /// <summary>
    /// A case where nobody did the next step (assess, unload, carry away, load the rescue robot, decide) for this long is
    /// reported to the Administrators, once per quiet spell (PR-U25). 0: never.
    /// </summary>
    public int EscalateIdleAfterMinutes { get; set; } = 15;

    /// <summary>No free queue / parking point for this long: the case goes to the Administrators (NO_POINT).</summary>
    public int EscalateNoPointAfterSeconds { get; set; } = 60;

    /// <summary>
    /// A Job PAUSED by its robot's fault with cargo on board opens a recovery case by itself after this long (0: never;
    /// a person asks for it). A pause a person caused never opens one.
    /// </summary>
    public int AutoOpenOnRobotFaultPauseSeconds { get; set; } = 60;

    /// <summary>
    /// N3, the whole fleet off the network at once (Wi-Fi or broker down, the Host still up): every working robot (at
    /// least two) went silent within this many seconds of each other. Then no payload recovery is opened and no trip is
    /// handed on: the robots stand still behind their traffic gate, nothing can rescue anything, and the trips go on by
    /// themselves when the robots come back. The Administrators get one alert per Job. 0: off.
    /// </summary>
    public int FleetOutageWindowSeconds { get; set; } = 60;

    /// <summary>A fleet outage still going on after this long is reported again (once).</summary>
    public int FleetOutageEscalateAfterSeconds { get; set; } = 600;

    /// <summary>When no robot can take all the cargo, the system plans several trips of the same request by itself up to this many; more need an Administrator.</summary>
    public int AutoSplitMaxTrips { get; set; } = 2;

    /// <summary>Several trips for one recovery at all (a continuation Job carries the rest). Off: an Administrator decides by hand.</summary>
    public bool AllowSplitTransfer { get; set; } = true;
}
