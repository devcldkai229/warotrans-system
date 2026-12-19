namespace WaroTrans.BuildingBlocks;

/// <summary>
/// How many Containers a robot carries at once. A robot does not count what is on it, so the system enforces this:
/// trips are planned to it, dispatch refuses a robot that cannot take the trip, and a pickup that would go over it is
/// refused.
/// </summary>
public static class RobotLoad
{
    /// <summary>
    /// The most that can be entered as a robot's capacity. It only guards against a typing mistake (30 for 3): the real
    /// limit is each robot's own capacity.
    /// </summary>
    public const int MaxContainers = 10;

    /// <summary>What a robot carries while nobody has entered its capacity.</summary>
    public const int DefaultMaxContainers = 3;

    /// <summary>What one robot carries: its own capacity when set, else <see cref="DefaultMaxContainers"/>; never above <see cref="MaxContainers"/>.</summary>
    public static int EffectiveMaxContainers(int? robotMaxContainers) =>
        Math.Min(robotMaxContainers is > 0 ? robotMaxContainers.Value : DefaultMaxContainers, MaxContainers);
}
