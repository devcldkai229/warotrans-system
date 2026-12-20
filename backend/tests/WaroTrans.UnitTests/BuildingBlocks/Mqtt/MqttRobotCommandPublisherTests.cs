using System.Net;
using System.Net.Sockets;
using Microsoft.Extensions.Logging.Abstractions;
using Microsoft.Extensions.Options;
using WaroTrans.BuildingBlocks.Exceptions;
using WaroTrans.BuildingBlocks.Mqtt;
using WaroTrans.BuildingBlocks.Mqtt.Messages;
using WaroTrans.BuildingBlocks.Options;

namespace WaroTrans.UnitTests.Mqtt;

/// <summary>
/// Prod 2026-12-20: one PUBACK that never came held the single send queue, and no robot got a command for 17 minutes.
/// The broker here is a bare socket: it answers CONNECT, and PUBLISH only when told to.
/// </summary>
public sealed class MqttRobotCommandPublisherTests
{
    private static MqttRobotCommandPublisher Publisher(FakeBroker broker) => new(
        Options.Create(new MqttOptions { Host = "127.0.0.1", Port = broker.Port, PublishTimeoutSeconds = 1, ConnectTimeoutSeconds = 2 }),
        NullLogger<MqttRobotCommandPublisher>.Instance);

    private static RobotCommandMessage Command() => new()
    {
        SchemaVersion = 1, MessageId = Guid.NewGuid(), CommandId = Guid.NewGuid(), RobotCode = "RBT-001", Type = "STOP",
        IssuedAt = DateTimeOffset.UtcNow, Payload = System.Text.Json.JsonSerializer.SerializeToElement(new { mode = "PAUSE" })
    };

    [Fact(Timeout = 20_000)]
    public async Task A_command_the_broker_never_takes_is_sent_again_on_a_new_connection()
    {
        await using var broker = new FakeBroker(connection => connection > 1);
        await using var publisher = Publisher(broker);

        await publisher.PublishAsync(Command());

        Assert.Equal(2, broker.Connections);
        Assert.Equal(2, broker.Published);
    }

    [Fact(Timeout = 30_000)]
    public async Task A_silent_broker_fails_the_send_and_the_next_one_goes_through()
    {
        var answers = false;
        await using var broker = new FakeBroker(_ => Volatile.Read(ref answers));
        await using var publisher = Publisher(broker);

        await Assert.ThrowsAsync<MqttBrokerUnavailableException>(() => publisher.PublishAsync(Command()));
        Volatile.Write(ref answers, true);

        await publisher.PublishAsync(Command());
    }

    [Fact(Timeout = 20_000)]
    public async Task A_caller_that_gives_up_does_not_break_the_send_under_way()
    {
        await using var broker = new FakeBroker(_ => true, answerDelay: TimeSpan.FromMilliseconds(400));
        await using var publisher = Publisher(broker);
        using var givesUp = new CancellationTokenSource();

        var send = publisher.PublishAsync(Command(), givesUp.Token);
        await Task.Delay(150);
        givesUp.Cancel();
        await send;
        await publisher.PublishAsync(Command());

        Assert.Equal(1, broker.Connections);
        Assert.Equal(2, broker.Published);
    }

    /// <summary>MQTT 3.1.1 over a bare socket: CONNACK, PUBACK when <c>answers(connection)</c>, PINGRESP.</summary>
    private sealed class FakeBroker : IAsyncDisposable
    {
        private readonly TcpListener _listener = new(IPAddress.Loopback, 0);
        private readonly CancellationTokenSource _stop = new();
        private readonly Func<int, bool> _answers;
        private readonly TimeSpan _delay;
        private int _connections;
        private int _published;

        public FakeBroker(Func<int, bool> answers, TimeSpan answerDelay = default)
        {
            _answers = answers;
            _delay = answerDelay;
            _listener.Start();
            _ = AcceptAsync();
        }

        public int Port => ((IPEndPoint)_listener.LocalEndpoint).Port;
        public int Connections => Volatile.Read(ref _connections);
        public int Published => Volatile.Read(ref _published);

        private async Task AcceptAsync()
        {
            try
            {
                while (true)
                {
                    var client = await _listener.AcceptTcpClientAsync(_stop.Token);
                    _ = ServeAsync(client, Interlocked.Increment(ref _connections));
                }
            }
            catch (Exception)
            {
                // stopped
            }
        }

        private async Task ServeAsync(TcpClient client, int connection)
        {
            using var _ = client;
            var stream = client.GetStream();
            try
            {
                while (true)
                {
                    var first = new byte[1];
                    await stream.ReadExactlyAsync(first, _stop.Token);
                    int length = 0, shift = 0;
                    var digit = new byte[1];
                    do
                    {
                        await stream.ReadExactlyAsync(digit, _stop.Token);
                        length |= (digit[0] & 0x7F) << shift;
                        shift += 7;
                    } while ((digit[0] & 0x80) != 0);

                    var body = new byte[length];
                    await stream.ReadExactlyAsync(body, _stop.Token);
                    switch (first[0] >> 4)
                    {
                        case 1: // CONNECT; byte 6 of the body is the protocol level (5 = MQTT 5: CONNACK carries properties)
                            await stream.WriteAsync(body[6] == 5 ? new byte[] { 0x20, 3, 0, 0, 0 } : [0x20, 2, 0, 0], _stop.Token);
                            break;
                        case 3: // PUBLISH (QoS 1): topic length, topic, packet id
                            Interlocked.Increment(ref _published);
                            if (!_answers(connection)) break;
                            await Task.Delay(_delay, _stop.Token);
                            var at = 2 + (body[0] << 8 | body[1]);
                            await stream.WriteAsync(new byte[] { 0x40, 2, body[at], body[at + 1] }, _stop.Token);
                            break;
                        case 12:
                            await stream.WriteAsync(new byte[] { 0xD0, 0 }, _stop.Token);
                            break;
                    }
                }
            }
            catch (Exception)
            {
                // the client left
            }
        }

        public ValueTask DisposeAsync()
        {
            _stop.Cancel();
            _listener.Stop();
            return ValueTask.CompletedTask;
        }
    }
}
