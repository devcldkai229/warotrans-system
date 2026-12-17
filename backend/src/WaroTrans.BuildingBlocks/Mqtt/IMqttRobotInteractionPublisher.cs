using WaroTrans.BuildingBlocks.Mqtt.Messages;

namespace WaroTrans.BuildingBlocks.Mqtt;

/// <summary>
/// Publishes HUMAN_INTERACTION arming/result messages (not RobotCommand).
/// </summary>
public interface IMqttRobotInteractionPublisher
{
    Task PublishRequestAsync(RobotInteractionRequestMessage message, CancellationToken cancellationToken = default);
    Task PublishResultAsync(RobotInteractionResultMessage message, CancellationToken cancellationToken = default);

    /// <summary>Signal tower hint (best effort, QoS 0, on the interaction_request topic).</summary>
    Task PublishIndicatorAsync(RobotIndicatorMessage message, CancellationToken cancellationToken = default) =>
        Task.CompletedTask;
}
