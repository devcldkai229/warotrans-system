using Microsoft.Extensions.Configuration;
using WaroTrans.BuildingBlocks.Configuration;

namespace WaroTrans.UnitTests.BuildingBlocks.Configuration;

public sealed class ProductionGuardTests
{
    private const string GoodSecret = "Zq8!r2Lp0vXw7Kc4Ny6Hb1Ms9Td3Fg5Ja";

    private static ProductionGuard Guard(params (string Key, string? Value)[] values) =>
        new(new ConfigurationBuilder()
            .AddInMemoryCollection(values.Select(v => new KeyValuePair<string, string?>(v.Key, v.Value)))
            .Build());

    [Fact]
    public void A_complete_production_configuration_passes()
    {
        var guard = Guard(
                ("Lab:Enabled", "false"),
                ("Mqtt:Host", "abc123-ats.iot.ap-southeast-1.amazonaws.com"),
                ("Mqtt:UseTls", "true"),
                ("EvidenceBridge:RecorderBaseUrl", "https://synctis.in"),
                ("Jwt:Key", GoodSecret),
                ("ConnectionStrings:Postgres", "Host=warotrans-prod.abc.ap-southeast-1.rds.amazonaws.com;Database=w"),
                ("MapAssetStorage:Provider", "S3"))
            .RequireFalse("Lab:Enabled")
            .RequirePublicOrCloudHost("Mqtt:Host")
            .RequireTrue("Mqtt:UseTls")
            .RequirePublicHttpsUrl("EvidenceBridge:RecorderBaseUrl")
            .RequireSecret("Jwt:Key")
            .RequireCloudConnectionString("ConnectionStrings:Postgres")
            .RequireEquals("MapAssetStorage:Provider", "S3");

        Assert.Empty(guard.Problems);
        guard.ThrowIfInvalid("Host");
    }

    [Fact]
    public void Lab_enabled_is_refused_and_a_missing_flag_counts_as_off()
    {
        Assert.Single(Guard(("Lab:Enabled", "true")).RequireFalse("Lab:Enabled").Problems);
        Assert.Empty(Guard().RequireFalse("Lab:Enabled").Problems);
        Assert.Single(Guard().RequireTrue("Mqtt:UseTls").Problems);
    }

    [Theory]
    [InlineData("localhost")]
    [InlineData("LAPTOP-Q0QAV6GM.local")]
    [InlineData("192.168.1.10")]
    [InlineData("10.0.0.5")]
    [InlineData("172.20.1.1")]
    [InlineData("169.254.1.1")]
    [InlineData("127.0.0.1")]
    [InlineData("::1")]
    [InlineData("fd00::5")]
    [InlineData("host.docker.internal")]
    [InlineData("mosquitto.internal")]
    public void Local_and_lan_hosts_are_refused(string host)
    {
        Assert.True(ProductionGuard.IsLocalHost(host));
        Assert.Single(Guard(("Mqtt:Host", host)).RequirePublicOrCloudHost("Mqtt:Host").Problems);
    }

    [Theory]
    [InlineData("abc-ats.iot.ap-southeast-1.amazonaws.com")]
    [InlineData("synctis.in")]
    [InlineData("ip-10-0-1-5.ap-southeast-1.compute.internal")]
    [InlineData("172.32.0.1")]
    [InlineData("8.8.8.8")]
    public void Cloud_hosts_are_accepted(string host)
    {
        Assert.False(ProductionGuard.IsLocalHost(host));
    }

    [Theory]
    [InlineData("http://synctis.in")]
    [InlineData("https://localhost:5095")]
    [InlineData("https://192.168.137.1:5095")]
    [InlineData("https://LAPTOP-Q0QAV6GM.local")]
    [InlineData("not a url")]
    [InlineData("")]
    public void Recorder_url_must_be_public_https(string url)
    {
        Assert.Single(Guard(("U", url)).RequirePublicHttpsUrl("U").Problems);
    }

    [Theory]
    [InlineData("short")]
    [InlineData("change-me-change-me-change-me-change-me")]
    [InlineData("warotrans-dev-signing-key-0123456789abcdef")]
    [InlineData("development-only-secret-value-1234567890")]
    [InlineData("this-is-an-example-secret-1234567890abcdef")]
    public void Development_or_short_secrets_are_refused(string secret)
    {
        Assert.Single(Guard(("Jwt:Key", secret)).RequireSecret("Jwt:Key").Problems);
    }

    [Theory]
    [InlineData("Host=localhost;Database=warotrans")]
    [InlineData("Host=127.0.0.1;Port=5433")]
    [InlineData("mongodb://host.docker.internal:27017")]
    public void Local_databases_are_refused(string connection)
    {
        Assert.Single(Guard(("C", connection)).RequireCloudConnectionString("C").Problems);
    }

    [Fact]
    public void The_error_names_settings_but_never_values()
    {
        const string leaked = "warotrans-dev-signing-key-0123456789abcdef";
        var guard = Guard(("Jwt:Key", leaked), ("Lab:Enabled", "true"))
            .RequireSecret("Jwt:Key")
            .RequireFalse("Lab:Enabled");

        var error = Assert.Throws<InvalidOperationException>(() => guard.ThrowIfInvalid("Host"));
        Assert.Contains("Jwt:Key", error.Message);
        Assert.Contains("Lab:Enabled", error.Message);
        Assert.DoesNotContain(leaked, error.Message);
    }
}
