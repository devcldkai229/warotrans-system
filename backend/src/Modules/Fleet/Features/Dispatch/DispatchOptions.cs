namespace WaroTrans.Fleet.Features.Dispatch;

/// <summary>HW-04 battery policy (Fleet:Battery). Percentages are of the estimated state of charge.</summary>
public sealed class BatteryOptions
{
    public const string SectionName = "Fleet:Battery";

    public decimal LowPercent { get; set; } = 20m;
    public decimal CriticalPercent { get; set; } = 10m;

    /// <summary>Manual charging: at this level Admins and the robot's Technicians are told to unplug the charger.</summary>
    public decimal ChargeFullPercent { get; set; } = 90m;

    /// <summary>Remind them once when the charger is still in this long after the battery was full.</summary>
    public int UnplugReminderMinutes { get; set; } = 30;

    /// <summary>Below this a robot is not given new work.</summary>
    public decimal MinDispatchPercent { get; set; } = 30m;

    /// <summary>A reading older than this is stale: the robot may have drained since.</summary>
    public int StaleSeconds { get; set; } = 15;

    /// <summary>
    /// Whether a robot that never reported a battery value (no sensor yet) may be dispatched automatically.
    /// Off by default: an operator can still dispatch it with an override and a reason.
    /// </summary>
    public bool AllowUnknownBatteryDispatch { get; set; }
}

/// <summary>FL-01 scoring weights (Fleet:Dispatch). Lower score = better candidate.</summary>
public sealed class DispatchOptions
{
    public const string SectionName = "Fleet:Dispatch";

    /// <summary>Score per metre between the robot and the pickup endpoint.</summary>
    public double DistanceWeight { get; set; } = 1.0;

    /// <summary>Score per missing battery percent (100 − SoC).</summary>
    public double BatteryWeight { get; set; } = 0.05;

    /// <summary>Score subtracted for a robot that has been idle for <see cref="IdleCapSeconds"/> or longer.</summary>
    public double IdleBonus { get; set; } = 0.5;

    public int IdleCapSeconds { get; set; } = 600;

    /// <summary>
    /// No map bundle to plan on: the distance is the straight line times this, so it is not mistaken for a real way
    /// (a way between shelves and one-way lanes is rarely shorter than 1.4 times the straight line).
    /// </summary>
    public double StraightLineDetourFactor { get; set; } = 1.4;
}
