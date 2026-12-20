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

        var appMessage = new MqttApplicationMessageBuilder()
            .WithTopic(topic)
            .WithPayload(json)
            .WithQualityOfServiceLevel(MqttQualityOfServiceLevel.AtLeastOnce)
            .Build();
        await SendAsync(appMessage, cancellationToken).ConfigureAwait(false);
        _logger.LogInformation(
            "Published MQTT command {CommandType} commandId={CommandId} robot={RobotCode}",
            message.Type,
            message.CommandId,
            message.RobotCode);
    }

    public async Task PublishAsync(RobotTeleopMessage message, CancellationToken cancellationToken = default)
    {
        var topic = RobotMqttTopics.Teleop(_options.Value.TopicPrefix, message.RobotCode);
        var json = JsonSerializer.Serialize(message, JsonOptions);

        // QoS 0: a lost setpoint is replaced by the next one (~200 ms); the robot deadman covers gaps.
        var appMessage = new MqttApplicationMessageBuilder()
            .WithTopic(topic)
            .WithPayload(json)
            .WithQualityOfServiceLevel(MqttQualityOfServiceLevel.AtMostOnce)
            .Build();
        await SendAsync(appMessage, cancellationToken).ConfigureAwait(false);
        _logger.LogDebug(
            "Published MQTT teleop robot={RobotCode} linear={Linear} angular={Angular}",
            message.RobotCode,
            message.Linear,
            message.Angular);
    }

    public async Task PublishRequestAsync(
        RobotInteractionRequestMessage message,
        CancellationToken cancellationToken = default)
    {
        var topic = RobotMqttTopics.InteractionRequest(_options.Value.TopicPrefix, message.RobotCode);
        var json = JsonSerializer.Serialize(message, JsonOptions);

        var appMessage = new MqttApplicationMessageBuilder()
            .WithTopic(topic)
            .WithPayload(json)
            .WithQualityOfServiceLevel(MqttQualityOfServiceLevel.AtLeastOnce)
            .Build();
        await SendAsync(appMessage, cancellationToken).ConfigureAwait(false);
        _logger.LogInformation(
            "Published MQTT interaction_request {InteractionType} jobStepId={JobStepId} robot={RobotCode}",
            message.InteractionType,
            message.JobStepId,
            message.RobotCode);
    }

    public async Task PublishResultAsync(
        RobotInteractionResultMessage message,
        CancellationToken cancellationToken = default)
    {
        var topic = RobotMqttTopics.InteractionResult(_options.Value.TopicPrefix, message.RobotCode);
        var json = JsonSerializer.Serialize(message, JsonOptions);

        var appMessage = new MqttApplicationMessageBuilder()
            .WithTopic(topic)
            .WithPayload(json)
            .WithQualityOfServiceLevel(MqttQualityOfServiceLevel.AtLeastOnce)
            .Build();
        await SendAsync(appMessage, cancellationToken).ConfigureAwait(false);
        _logger.LogInformation(
            "Published MQTT interaction_result accepted={Accepted} reason={ReasonCode} jobStepId={JobStepId} robot={RobotCode}",
            message.Accepted,
            message.ReasonCode,
            message.JobStepId,
            message.RobotCode);
    }

    public async Task PublishIndicatorAsync(RobotIndicatorMessage message, CancellationToken cancellationToken = default)
    {
        var topic = RobotMqttTopics.InteractionRequest(_options.Value.TopicPrefix, message.RobotCode);
        var json = JsonSerializer.Serialize(message, JsonOptions);

        // Best effort: renewed every few seconds while it holds, and it expires on the robot by itself.
        var appMessage = new MqttApplicationMessageBuilder()
            .WithTopic(topic)
            .WithPayload(json)
            .WithQualityOfServiceLevel(MqttQualityOfServiceLevel.AtMostOnce)
            .Build();
        await SendAsync(appMessage, cancellationToken).ConfigureAwait(false);
    }

    public async Task PublishEpochAsync(TrafficEpochMessage message, CancellationToken cancellationToken = default)
    {
        var topic = RobotMqttTopics.TrafficEpoch(_options.Value.TopicPrefix);
        var json = JsonSerializer.Serialize(message, JsonOptions);

        // Retained: a robot that (re)connects later still learns which epoch is in charge.
        var appMessage = new MqttApplicationMessageBuilder()
            .WithTopic(topic)
            .WithPayload(json)
            .WithQualityOfServiceLevel(MqttQualityOfServiceLevel.AtLeastOnce)
            .WithRetainFlag()
            .Build();
        await SendAsync(appMessage, cancellationToken).ConfigureAwait(false);
        _logger.LogInformation("Published MQTT traffic epoch {Epoch} coordinator={CoordinatorId}", message.Epoch, message.CoordinatorId);
    }

    public async Task PublishFleetPosesAsync(object message, CancellationToken cancellationToken = default)
    {
        var topic = RobotMqttTopics.FleetPoses(_options.Value.TopicPrefix);
        var json = JsonSerializer.Serialize(message, JsonOptions);
        // At most once and not retained: a pose is only worth something fresh; the next one follows shortly.
        var appMessage = new MqttApplicationMessageBuilder()
            .WithTopic(topic)
            .WithPayload(json)
            .WithQualityOfServiceLevel(MqttQualityOfServiceLevel.AtMostOnce)
            .Build();
        await SendAsync(appMessage, cancellationToken).ConfigureAwait(false);
    }

    public async Task PublishLabAsync(string robotCode, object body, CancellationToken cancellationToken = default)
    {
        var topic = RobotMqttTopics.Lab(_options.Value.TopicPrefix, robotCode);
        var json = JsonSerializer.Serialize(body, JsonOptions);
        var appMessage = new MqttApplicationMessageBuilder()
            .WithTopic(topic)
            .WithPayload(json)
            .WithQualityOfServiceLevel(MqttQualityOfServiceLevel.AtLeastOnce)
            .Build();
        await SendAsync(appMessage, cancellationToken).ConfigureAwait(false);
        _logger.LogWarning("Lab message to {RobotCode}: {Json}", robotCode, json);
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

        var appMessage = new MqttApplicationMessageBuilder()
            .WithTopic(topic)
            .WithPayload(json)
            .WithQualityOfServiceLevel(MqttQualityOfServiceLevel.AtLeastOnce)
            .Build();
        await SendAsync(appMessage, cancellationToken).ConfigureAwait(false);
        _logger.LogInformation(
            "Published traffic_plan_reject robot={RobotCode} rev={Rev} reason={Reason}",
            robotCode, planRevision, reason);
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

    /// <summary>
    /// The one way out to the robots. Every downlink shares one connection and one queue, so a send must always end: until
    /// 2026-12-20 a PUBACK that never came held the queue for good and no robot got a command for 17 minutes, while the
    /// uplink worked and the connection looked open. A send that does not end within PublishTimeoutSeconds drops the
    /// connection; a command (QoS 1) is sent once more on a new one (the robot drops a commandId it already has), a
    /// periodic sample (QoS 0) is not: the next one follows.
    /// </summary>
    /// <remarks>
    /// <paramref name="cancellationToken"/> only ends the wait for the queue. A send that has started is never cancelled by
    /// its caller (a web request given up half way, e.g. while driving by hand): that could cut a TLS write in two and leave
    /// a connection that says it is open and delivers nothing.
    /// </remarks>
    private async Task SendAsync(MqttApplicationMessage message, CancellationToken cancellationToken)
    {
        var limit = TimeSpan.FromSeconds(Math.Max(1, _options.Value.PublishTimeoutSeconds));
        var attempts = message.QualityOfServiceLevel == MqttQualityOfServiceLevel.AtMostOnce ? 1 : 2;
        await _gate.WaitAsync(cancellationToken).ConfigureAwait(false);
        try
        {
            for (var attempt = 1; ; attempt++)
            {
                var client = await EnsureConnectedAsync(CancellationToken.None).ConfigureAwait(false);
                try
                {
                    // WaitAsync as well: the limit holds even where the client itself does not look at its token.
                    using var timeout = new CancellationTokenSource(limit);
                    await client.PublishAsync(message, timeout.Token).WaitAsync(limit + TimeSpan.FromSeconds(1), CancellationToken.None)
                        .ConfigureAwait(false);
                    return;
                }
                catch (Exception ex)
                {
                    DropClient();
                    if (attempt < attempts)
                    {
                        _logger.LogWarning(ex, "MQTT send on {Topic} did not finish within {Limit} s: reconnecting and sending it again",
                            message.Topic, limit.TotalSeconds);
                        continue;
                    }

                    _logger.LogError(ex, "MQTT send on {Topic} failed after {Attempts} attempt(s): connection dropped", message.Topic, attempt);
                    throw new MqttBrokerUnavailableException(
                        $"The MQTT broker did not take the message on {message.Topic} within {limit.TotalSeconds:0} s.");
                }
            }
        }
        finally
        {
            _gate.Release();
        }
    }

    /// <summary>Forgets the connection so the next send opens a new one. Call with the gate held.</summary>
    private void DropClient()
    {
        var client = _client;
        _client = null;
        try
        {
            client?.Dispose();
        }
        catch (Exception ex)
        {
            _logger.LogDebug(ex, "Disposing a dropped MQTT client failed");
        }
    }

    private async Task<IMqttClient> EnsureConnectedAsync(CancellationToken cancellationToken)
    {
        if (_client is { IsConnected: true })
        {
            return _client;
        }

        DropClient();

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
