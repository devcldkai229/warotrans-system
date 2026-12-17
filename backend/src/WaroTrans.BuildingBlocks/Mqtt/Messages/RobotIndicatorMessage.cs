namespace WaroTrans.BuildingBlocks.Mqtt.Messages;

/// <summary>
/// Backend → robot, on the interaction_request topic (no new topic for the cloud policy): what the robot cannot know
/// itself, for its signal tower only (never gates motion). <see cref="State"/> holds for <see cref="TtlSeconds"/> unless
/// renewed, so a Host that stops talking never leaves the tower stuck. A robot without this support logs it as an
/// unknown interaction and ignores it.
/// </summary>
public sealed class RobotIndicatorMessage
{
    public const string KindValue = "INDICATOR";

    /// <summary>The robot stands at a stop and a person must act (load, unload, inspect, plug the charger).</summary>
    public const string WaitingForPeople = "WAITING_FOR_PEOPLE";

    /// <summary>The robot's Job needs recovery: an operator must look at it.</summary>
    public const string Fault = "FAULT";

    public int SchemaVersion { get; set; } = 1;
    public string Kind { get; set; } = KindValue;
    public string RobotCode { get; set; } = string.Empty;

    /// <summary><see cref="WaitingForPeople"/>, <see cref="Fault"/>, or null (nothing to show from the Host).</summary>
    public string? State { get; set; }

    /// <summary>Why, for the log: the operation (PICKUP_CONFIRM, ...) or the Job status.</summary>
    public string? Reason { get; set; }

    public int TtlSeconds { get; set; }
    public DateTimeOffset SentAt { get; set; }
}
