namespace WaroTrans.Fleet.Enums;

public enum RobotCommandType
{
    NAVIGATE_TO_POSE,
    CANCEL,
    EXTEND_AUTHORITY,
    RENEW_AUTHORITY,
    REVOKE_AUTHORITY,
    /// <summary>Cancel the active goal and hold every motion until RESUME (RB-03). payload.mode STOP or PAUSE.</summary>
    STOP,
    RESUME,
    /// <summary>RESTART_STACK / REBOOT / SHUTDOWN of the robot computer (RB-09).</summary>
    SYSTEM_ACTION,
    /// <summary>Re-localize: the robot sets its pose estimate to a map endpoint where an operator says it stands.</summary>
    LOCALIZE,
    /// <summary>
    /// The robot finds where it stands by itself: scan matching against candidate poses, then (only when allowed) a
    /// global localization with a turn on the spot. It takes a pose only when sure; otherwise it returns suggestions.
    /// </summary>
    AUTO_LOCALIZE,
    START_MAPPING,
    STOP_MAPPING,
    /// <summary>
    /// Back straight off along the robot's heading (payload distanceM, speedMps): two robots stopped too close to part
    /// ("Zones" traffic). The robot proposes the reverse line as a plan, waits for its grant, checks rear clearance.
    /// </summary>
    STEP_BACK,

    /// <summary>Manual rescue on/off: the robot drops its goal and takes manual drive (forced Drive Assist) until it ends.</summary>
    MANUAL_RESCUE,

    /// <summary>
    /// Play one fixed voice announcement (payload purpose, catalogVersion). Advisory: never moves the robot, never
    /// changes custody; the robot answers PLAYED / NOT_TRIGGERED in its result.
    /// </summary>
    NOTIFY
}
