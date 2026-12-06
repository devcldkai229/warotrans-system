namespace WaroTrans.Fleet.Features.RobotOperatingLimits;

/// <summary>
/// The highest cruise speed each robot may be given. <see cref="FleetMaxMps"/> is the fleet ceiling (operator decision
/// 2026-12-06); a robot whose drive must stay lower is listed in <see cref="MaxMpsByRobot"/> by code.
/// RBT-002: 8 V motors on a 12 V pack, never above 70 % of the motor = 70 % of the rated 1.5 rps = 1.05 rps, about
/// 0.31 m/s on its 97 mm wheels, so 0.30 m/s (operator 2026-12-06). The robot enforces the same figure itself
/// (robot_gateway_rbt002.yaml cruise_speed_max_mps and the base's max_wheel_rps); the firmware is not changed for it.
/// </summary>
public sealed class RobotSpeedOptions
{
    public const string SectionName = "Fleet:Speed";
    public const double FleetMaxMps = 0.4;

    public Dictionary<string, double> MaxMpsByRobot { get; set; } =
        new(StringComparer.OrdinalIgnoreCase) { ["RBT-002"] = 0.30 };

    /// <summary>The robot's own ceiling, never above the fleet's.</summary>
    public double CeilingFor(string robotCode) =>
        MaxMpsByRobot.TryGetValue(robotCode, out var max) && max > 0 ? Math.Min(max, FleetMaxMps) : FleetMaxMps;

    /// <summary>The speed actually sent: a stored value above a ceiling lowered later is cut to it.</summary>
    public double? Effective(string robotCode, double? stored) =>
        stored is { } s ? Math.Min(s, CeilingFor(robotCode)) : null;
}
