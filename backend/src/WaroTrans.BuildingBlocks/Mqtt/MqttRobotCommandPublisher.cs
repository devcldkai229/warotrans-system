using System.Text.Json;
using System.Text.Json.Serialization;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Options;
using MQTTnet;
using MQTTnet.Protocol;
using WaroTrans.BuildingBlocks.Exceptions;
using WaroTrans.BuildingBlocks.Mqtt.Messages;
using WaroTrans.BuildingBlocks.Options;

namespace WaroTrans.BuildingBlocks.Mqtt;

/// <summary>
/// Publishes robot commands (QoS1), teleop (QoS0), and HUMAN_INTERACTION arming/result (QoS1)
/// on one reconnecting client.
/// </summary>
public sealed class MqttRobotCommandPublisher
    : IMqttRobotCommandPublisher, IMqttRobotTeleopPublisher, IMqttRobotInteractionPublisher, IMqttTrafficEpochPublisher,
        IMqttLabPublisher, IAsyncDisposable
{
    private static readonly JsonSerializerOptions JsonOptions = new()
    {
        PropertyNamingPolicy = JsonNamingPolicy.CamelCase,
        DefaultIgnoreCondition = JsonIgnoreCondition.WhenWritingNull
    };

    private readonly IOptions<MqttOptions> _options;
    private readonly ILogger<MqttRobotCommandPublisher> _logger;
    private readonly SemaphoreSlim _gate = new(1, 1);
    private readonly MqttClientFactory _factory = new();
    private IMqttClient? _client;
    private int _disposeOnce; // 0 = live, 1 = disposing/disposed (DI may DisposeAsync once per interface alias)

    public MqttRobotCommandPublisher(
        IOptions<MqttOptions> options,
        ILogger<MqttRobotCommandPublisher> logger)
    {
        _options = options;
        _logger = logger;
    }

    public async Task PublishAsync(RobotCommandMessage message, CancellationToken cancellationToken = default)
    {
        var mqtt = _options.Value;
        var topic = RobotMqttTopics.Command(mqtt.TopicPrefix, message.RobotCode);
        var json = JsonSerializer.Serialize(message, JsonOptions);

        await _gate.WaitAsync(cancellationToken).ConfigureAwait(false);
        try
        {
            var client = await EnsureConnectedAsync(cancellationToken).ConfigureAwait(false);
            var appMessage = new MqttApplicationMessageBuilder()
                .WithTopic(topic)
                .WithPayload(json)
                .WithQualityOfServiceLevel(MqttQualityOfServiceLevel.AtLeastOnce)
                .Build();

            await client.PublishAsync(appMessage, cancellationToken).ConfigureAwait(false);
            _logger.LogInformation(
                "Published MQTT command {CommandType} commandId={CommandId} robot={RobotCode}",
                message.Type,
                message.CommandId,
                message.RobotCode);
        }
        finally
        {
            _gate.Release();
        }
    }

    public async Task PublishAsync(RobotTeleopMessage message, CancellationToken cancellationToken = default)
    {
        var topic = RobotMqttTopics.Teleop(_options.Value.TopicPrefix, message.RobotCode);
        var json = JsonSerializer.Serialize(message, JsonOptions);

        await _gate.WaitAsync(cancellationToken).ConfigureAwait(false);
        try
        {
            var client = await EnsureConnectedAsync(cancellationToken).ConfigureAwait(false);
            // QoS 0: a lost setpoint is replaced by the next one (~200 ms); the robot deadman covers gaps.
            var appMessage = new MqttApplicationMessageBuilder()
                .WithTopic(topic)
                .WithPayload(json)
                .WithQualityOfServiceLevel(MqttQualityOfServiceLevel.AtMostOnce)
                .Build();

            await client.PublishAsync(appMessage, cancellationToken).ConfigureAwait(false);
            _logger.LogDebug(
                "Published MQTT teleop robot={RobotCode} linear={Linear} angular={Angular}",
                message.RobotCode,
                message.Linear,
                message.Angular);
        }
        finally
        {
            _gate.Release();
        }
    }

    public async Task PublishRequestAsync(
        RobotInteractionRequestMessage message,
        CancellationToken cancellationToken = default)
    {
        var topic = RobotMqttTopics.InteractionRequest(_options.Value.TopicPrefix, message.RobotCode);
        var json = JsonSerializer.Serialize(message, JsonOptions);

        await _gate.WaitAsync(cancellationToken).ConfigureAwait(false);
        try
        {
            var client = await EnsureConnectedAsync(cancellationToken).ConfigureAwait(false);
            var appMessage = new MqttApplicationMessageBuilder()
                .WithTopic(topic)
                .WithPayload(json)
                .WithQualityOfServiceLevel(MqttQualityOfServiceLevel.AtLeastOnce)
                .Build();

            await client.PublishAsync(appMessage, cancellationToken).ConfigureAwait(false);
            _logger.LogInformation(
                "Published MQTT interaction_request {InteractionType} jobStepId={JobStepId} robot={RobotCode}",
                message.InteractionType,
                message.JobStepId,
                message.RobotCode);
        }
        finally
        {
            _gate.Release();
        }
    }

    public async Task PublishResultAsync(
        RobotInteractionResultMessage message,
        CancellationToken cancellationToken = default)
    {
        var topic = RobotMqttTopics.InteractionResult(_options.Value.TopicPrefix, message.RobotCode);
        var json = JsonSerializer.Serialize(message, JsonOptions);

        await _gate.WaitAsync(cancellationToken).ConfigureAwait(false);
        try
        {
            var client = await EnsureConnectedAsync(cancellationToken).ConfigureAwait(false);
            var appMessage = new MqttApplicationMessageBuilder()
                .WithTopic(topic)
                .WithPayload(json)
                .WithQualityOfServiceLevel(MqttQualityOfServiceLevel.AtLeastOnce)
                .Build();

            await client.PublishAsync(appMessage, cancellationToken).ConfigureAwait(false);
            _logger.LogInformation(
                "Published MQTT interaction_result accepted={Accepted} reason={ReasonCode} jobStepId={JobStepId} robot={RobotCode}",
                message.Accepted,
                message.ReasonCode,
                message.JobStepId,
                message.RobotCode);
        }
        finally
        {
            _gate.Release();
        }
    }

    public async Task PublishIndicatorAsync(RobotIndicatorMessage message, CancellationToken cancellationToken = default)
    {
        var topic = RobotMqttTopics.InteractionRequest(_options.Value.TopicPrefix, message.RobotCode);
        var json = JsonSerializer.Serialize(message, JsonOptions);

        await _gate.WaitAsync(cancellationToken).ConfigureAwait(false);
        try
        {
            var client = await EnsureConnectedAsync(cancellationToken).ConfigureAwait(false);
            // Best effort: renewed every few seconds while it holds, and it expires on the robot by itself.
            var appMessage = new MqttApplicationMessageBuilder()
                .WithTopic(topic)
                .WithPayload(json)
                .WithQualityOfServiceLevel(MqttQualityOfServiceLevel.AtMostOnce)
                .Build();

            await client.PublishAsync(appMessage, cancellationToken).ConfigureAwait(false);
        }
        finally
        {
            _gate.Release();
        }
    }

    public async Task PublishEpochAsync(TrafficEpochMessage message, CancellationToken cancellationToken = default)
    {
        var topic = RobotMqttTopics.TrafficEpoch(_options.Value.TopicPrefix);
        var json = JsonSerializer.Serialize(message, JsonOptions);

        await _gate.WaitAsync(cancellationToken).ConfigureAwait(false);
        try
        {
            var client = await EnsureConnectedAsync(cancellationToken).ConfigureAwait(false);
            // Retained: a robot that (re)connects later still learns which epoch is in charge.
            var appMessage = new MqttApplicationMessageBuilder()
                .WithTopic(topic)
                .WithPayload(json)
                .WithQualityOfServiceLevel(MqttQualityOfServiceLevel.AtLeastOnce)
                .WithRetainFlag()
                .Build();

            await client.PublishAsync(appMessage, cancellationToken).ConfigureAwait(false);
            _logger.LogInformation("Published MQTT traffic epoch {Epoch} coordinator={CoordinatorId}", message.Epoch, message.CoordinatorId);
        }
        finally
        {
            _gate.Release();
        }
    }

    public async Task PublishFleetPosesAsync(object message, CancellationToken cancellationToken = default)
    {
        var topic = RobotMqttTopics.FleetPoses(_options.Value.TopicPrefix);
        var json = JsonSerializer.Serialize(message, JsonOptions);
        await _gate.WaitAsync(cancellationToken).ConfigureAwait(false);
        try
        {
            var client = await EnsureConnectedAsync(cancellationToken).ConfigureAwait(false);
            // At most once and not retained: a pose is only worth something fresh; the next one follows shortly.
            var appMessage = new MqttApplicationMessageBuilder()
                .WithTopic(topic)
                .WithPayload(json)
                .WithQualityOfServiceLevel(MqttQualityOfServiceLevel.AtMostOnce)
                .Build();
            await client.PublishAsync(appMessage, cancellationToken).ConfigureAwait(false);
        }
        finally
        {
            _gate.Release();
        }
    }

    public async Task PublishLabAsync(string robotCode, object body, CancellationToken cancellationToken = default)
    {
        var topic = RobotMqttTopics.Lab(_options.Value.TopicPrefix, robotCode);
        var json = JsonSerializer.Serialize(body, JsonOptions);
        await _gate.WaitAsync(cancellationToken).ConfigureAwait(false);
        try
        {
            var client = await EnsureConnectedAsync(cancellationToken).ConfigureAwait(false);
            var appMessage = new MqttApplicationMessageBuilder()
                .WithTopic(topic)
                .WithPayload(json)
                .WithQualityOfServiceLevel(MqttQualityOfServiceLevel.AtLeastOnce)
                .Build();
            await client.PublishAsync(appMessage, cancellationToken).ConfigureAwait(false);
            _logger.LogWarning("Lab message to {RobotCode}: {Json}", robotCode, json);
        }
        finally
        {
            _gate.Release();
        }
    }

    public async Task PublishPlanRejectAsync(
        string robotCode,
        long planRevision,
        string? reason,
        string? waitingReason,
        string? blocker,
        CancellationToken cancellationToken = default)
    {
        var topic = RobotMqttTopics.TrafficPlanReject(_options.Value.TopicPrefix, robotCode);
        var json = JsonSerializer.Serialize(new
        {
            schemaVersion = 1,
            robotCode,
            planRevision,
            reason,
            waitingReason,
            blocker,
            sentAt = DateTimeOffset.UtcNow
        }, JsonOptions);

        await _gate.WaitAsync(cancellationToken).ConfigureAwait(false);
        try
        {
            var client = await EnsureConnectedAsync(cancellationToken).ConfigureAwait(false);
            var appMessage = new MqttApplicationMessageBuilder()
                .WithTopic(topic)
                .WithPayload(json)
                .WithQualityOfServiceLevel(MqttQualityOfServiceLevel.AtLeastOnce)
                .Build();
            await client.PublishAsync(appMessage, cancellationToken).ConfigureAwait(false);
            _logger.LogInformation(
                "Published traffic_plan_reject robot={RobotCode} rev={Rev} reason={Reason}",
                robotCode, planRevision, reason);
        }
        finally
        {
            _gate.Release();
        }
    }

    /// <summary>
    /// Opens the connection ahead of the first command (called at startup), so a command never pays for it while its
    /// ACK timeout runs. Throws when the broker cannot be reached within ConnectTimeoutSeconds.
    /// </summary>
    public async Task ConnectAsync(CancellationToken cancellationToken = default)
    {
        await _gate.WaitAsync(cancellationToken).ConfigureAwait(false);
        try
        {
            await EnsureConnectedAsync(cancellationToken).ConfigureAwait(false);
        }
        finally
        {
            _gate.Release();
        }
    }

    private async Task<IMqttClient> EnsureConnectedAsync(CancellationToken cancellationToken)
    {
        if (_client is { IsConnected: true })
        {
            return _client;
        }

        if (_client is not null)
        {
            _client.Dispose();
            _client = null;
        }

        var mqtt = _options.Value;
        var connectTimeout = TimeSpan.FromSeconds(Math.Max(1, mqtt.ConnectTimeoutSeconds));
        var client = _factory.CreateMqttClient();
        var builder = MqttConnection.Configure(new MqttClientOptionsBuilder(), mqtt, MqttConnection.PublisherRole)
            .WithTimeout(connectTimeout);

        // Bounded: a broker that does not answer (e.g. "localhost" → ::1 while it listens on IPv4 only) fails the
        // publish after connectTimeout instead of holding every queued command for ~21 s.
        using var timeout = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken);
        timeout.CancelAfter(connectTimeout);
        try
        {
            await client.ConnectAsync(builder.Build(), timeout.Token).ConfigureAwait(false);
        }
        catch (Exception ex) when (!cancellationToken.IsCancellationRequested)
        {
            client.Dispose();
            _logger.LogWarning(ex, "MQTT command publisher could not connect to {Host}:{Port}", mqtt.Host, mqtt.Port);
            throw new MqttBrokerUnavailableException(
                $"MQTT broker {mqtt.Host}:{mqtt.Port} did not accept a connection within {connectTimeout.TotalSeconds:0} s.");
        }

        _client = client;
        _logger.LogInformation("MQTT command publisher connected to {Host}:{Port}", mqtt.Host, mqtt.Port);
        return client;
    }

    public async ValueTask DisposeAsync()
    {
        // Registered once as concrete + three interface aliases; the container may call DisposeAsync
        // for each registration. Second+ calls must be no-ops (SemaphoreSlim is already disposed).
        if (Interlocked.Exchange(ref _disposeOnce, 1) != 0)
        {
            return;
        }

        try
        {
            await _gate.WaitAsync().ConfigureAwait(false);
        }
        catch (ObjectDisposedException)
        {
            return;
        }

        try
        {
            if (_client is not null)
            {
                try
                {
                    if (_client.IsConnected)
                    {
                        await _client.DisconnectAsync().ConfigureAwait(false);
                    }
                }
                catch
                {
                    // ignore
                }

                _client.Dispose();
                _client = null;
            }
        }
        finally
        {
            _gate.Release();
            _gate.Dispose();
        }
    }
}
