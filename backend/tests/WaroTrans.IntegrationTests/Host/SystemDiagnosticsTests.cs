using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.Logging;
using WaroTrans.Host.Diagnostics;
using Xunit;

namespace WaroTrans.IntegrationTests.Host;

/// <summary>What the AI reads about the running backend: config without secrets, and the Host's own warnings.</summary>
public sealed class SystemDiagnosticsTests
{
    [Fact]
    public void Effective_configuration_hides_secrets_and_long_values()
    {
        var configuration = new ConfigurationBuilder().AddInMemoryCollection(new Dictionary<string, string?>
        {
            ["Recovery:AutoOpenOnRobotFaultPauseSeconds"] = "60",
            ["Mqtt:HeartbeatTimeoutSeconds"] = "5",
            ["Mqtt:Password"] = "hunter2",
            ["EvidenceBridge:ServiceToken"] = "abc",
            ["Traffic:SemanticBundleJson"] = new string('x', 5000),
            ["ConnectionStrings:Postgres"] = "Host=db;Password=p",
        }).Build();

        var values = SystemInfoEndpoints.EffectiveConfiguration(configuration);

        Assert.Equal("60", values["Recovery:AutoOpenOnRobotFaultPauseSeconds"]);
        Assert.Equal("5", values["Mqtt:HeartbeatTimeoutSeconds"]);
        Assert.Equal("(set, hidden)", values["Mqtt:Password"]);
        Assert.Equal("(set, hidden)", values["EvidenceBridge:ServiceToken"]);
        Assert.Equal("(5000 characters)", values["Traffic:SemanticBundleJson"]);
        Assert.False(values.ContainsKey("ConnectionStrings:Postgres"));       // not a robot section at all
        Assert.DoesNotContain(values.Values, v => v is not null && (v.Contains("hunter2") || v.Contains("abc")));
    }

    [Fact]
    public async Task Host_warnings_are_written_and_read_back_by_time()
    {
        var dir = Path.Combine(Path.GetTempPath(), "waro-hostlog-" + Guid.NewGuid().ToString("N"));
        using (var file = new HostLogFile(dir))
        {
            var provider = new HostLogFileProvider(file);
            var logger = provider.CreateLogger("WaroTrans.Fleet.Mqtt");
            logger.LogInformation("not kept");
            logger.LogWarning("MQTT link to the broker lost: {Reason}", "keep-alive timeout");
            logger.LogError(new InvalidOperationException("boom"), "Command {Id} failed", 42);

            var deadline = DateTime.UtcNow.AddSeconds(5);
            IReadOnlyList<HostLogLine> lines = [];
            while (DateTime.UtcNow < deadline)
            {
                lines = file.Read(DateTimeOffset.UtcNow.AddMinutes(-1), DateTimeOffset.UtcNow.AddMinutes(1), null, 100);
                if (lines.Count == 2)
                {
                    break;
                }

                await Task.Delay(50);
            }

            Assert.Equal(2, lines.Count);
            Assert.Contains(lines, l => l.Level == "Warning" && l.Message.Contains("keep-alive timeout"));
            Assert.Contains(lines, l => l.Level == "Error" && l.Exception == "InvalidOperationException: boom");
            Assert.Single(file.Read(DateTimeOffset.UtcNow.AddMinutes(-1), DateTimeOffset.UtcNow.AddMinutes(1), "boom", 100));

            var old = Path.Combine(dir, "host-2026-01-01.jsonl");
            await File.WriteAllTextAsync(old, "{}\n");
            File.SetLastWriteTimeUtc(old, DateTime.UtcNow.AddDays(-8));
            Assert.Equal(1, file.Prune(DateTimeOffset.UtcNow));
        }

        Directory.Delete(dir, recursive: true);
    }
}
