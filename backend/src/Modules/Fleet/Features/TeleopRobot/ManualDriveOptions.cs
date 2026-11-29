namespace WaroTrans.Fleet.Features.TeleopRobot;

public sealed class ManualDriveOptions
{
    public const string SectionName = "ManualDrive";

    /// <summary>Enable after the robot gateway supports sequenced setpoints through its motion authority and watchdog.</summary>
    public bool EnableSequencedLease { get; set; }

    /// <summary>
    /// Off by default (safe): a robot whose Job an operator paused keeps its STOP hold until the Job is resumed. On (lab
    /// only, operator's choice 2026-11-26): RESUME / manual lease release the hold anyway, so the operator can move a
    /// robot out of the way while its Job stays paused. The robot may then drive into the other one; the operator
    /// accepted that.
    /// </summary>
    public bool AllowMotionWhileJobPaused { get; set; }
}
