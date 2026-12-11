using System.Net;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.Hosting;

namespace WaroTrans.BuildingBlocks.Configuration;

/// <summary>
/// Fail-fast check of a Production process's configuration (design §6.1, S2): a Production task that would quietly use
/// a Local provider, a laptop URL, a development secret or the Fault Injection Lab refuses to start, so ECS shows the
/// reason instead of a half-working deployment. Values are never echoed, only the setting names.
/// Runs only when the environment is Production; <c>Production:Guard:Enabled=false</c> turns it off (a break-glass for
/// an operator, logged by the caller).
/// </summary>
public sealed class ProductionGuard(IConfiguration configuration)
{
    private static readonly string[] DevelopmentMarkers = ["change-me", "changeme", "dev-", "-dev", "development", "test-", "example"];
    private readonly List<string> _problems = [];

    public IReadOnlyList<string> Problems => _problems;

    public static bool Applies(IHostEnvironment environment, IConfiguration configuration) =>
        environment.IsProduction() && configuration.GetValue("Production:Guard:Enabled", true);

    public ProductionGuard Require(string key)
    {
        if (string.IsNullOrWhiteSpace(configuration[key]))
        {
            _problems.Add($"{key} is required");
        }

        return this;
    }

    public ProductionGuard RequireEquals(string key, string expected)
    {
        if (!string.Equals(configuration[key]?.Trim(), expected, StringComparison.OrdinalIgnoreCase))
        {
            _problems.Add($"{key} must be {expected}");
        }

        return this;
    }

    public ProductionGuard RequireTrue(string key) => RequireBool(key, true);

    public ProductionGuard RequireFalse(string key) => RequireBool(key, false);

    private ProductionGuard RequireBool(string key, bool expected)
    {
        // A missing boolean reads as false: RequireFalse accepts it, RequireTrue does not.
        if (configuration.GetValue(key, false) != expected)
        {
            _problems.Add($"{key} must be {(expected ? "true" : "false")}");
        }

        return this;
    }

    public ProductionGuard RequireOneOf(string key, params string[] allowed)
    {
        var value = configuration[key]?.Trim();
        if (value is null || !allowed.Contains(value, StringComparer.OrdinalIgnoreCase))
        {
            _problems.Add($"{key} must be one of {string.Join(", ", allowed)}");
        }

        return this;
    }

    /// <summary>A public HTTPS URL: not localhost, not a private/LAN address, not mDNS (.local).</summary>
    public ProductionGuard RequirePublicHttpsUrl(string key)
    {
        var value = configuration[key];
        if (string.IsNullOrWhiteSpace(value)
            || !Uri.TryCreate(value, UriKind.Absolute, out var uri)
            || uri.Scheme != Uri.UriSchemeHttps
            || IsLocalHost(uri.Host))
        {
            _problems.Add($"{key} must be a public https URL");
        }

        return this;
    }

    /// <summary>A host name that is not localhost, LAN or mDNS (MQTT broker, database host).</summary>
    public ProductionGuard RequirePublicOrCloudHost(string key)
    {
        var value = configuration[key];
        if (string.IsNullOrWhiteSpace(value) || IsLocalHost(value.Trim()))
        {
            _problems.Add($"{key} must not be localhost, a LAN address or a .local name");
        }

        return this;
    }

    /// <summary>A connection string whose Host/Server/URL host is not the laptop.</summary>
    public ProductionGuard RequireCloudConnectionString(string key)
    {
        var value = configuration[key];
        if (string.IsNullOrWhiteSpace(value))
        {
            _problems.Add($"{key} is required");
            return this;
        }

        var lowered = value.ToLowerInvariant();
        if (lowered.Contains("localhost", StringComparison.Ordinal)
            || lowered.Contains("127.0.0.1", StringComparison.Ordinal)
            || lowered.Contains("host.docker.internal", StringComparison.Ordinal))
        {
            _problems.Add($"{key} points at a local database");
        }

        return this;
    }

    /// <summary>A secret of at least <paramref name="minimumLength"/> characters that is not a development value.</summary>
    public ProductionGuard RequireSecret(string key, int minimumLength = 32)
    {
        var value = configuration[key];
        if (string.IsNullOrEmpty(value) || value.Length < minimumLength)
        {
            _problems.Add($"{key} must be a secret of at least {minimumLength} characters");
        }
        else if (DevelopmentMarkers.Any(m => value.Contains(m, StringComparison.OrdinalIgnoreCase)))
        {
            _problems.Add($"{key} looks like a development value");
        }

        return this;
    }

    public ProductionGuard Check(bool ok, string problem)
    {
        if (!ok)
        {
            _problems.Add(problem);
        }

        return this;
    }

    /// <summary>Throws with every problem found (setting names only, never values).</summary>
    public void ThrowIfInvalid(string process)
    {
        if (_problems.Count > 0)
        {
            throw new InvalidOperationException(
                $"{process} refuses to start in Production: " + string.Join("; ", _problems) + ".");
        }
    }

    public static bool IsLocalHost(string host)
    {
        var h = host.Trim().TrimEnd('.').ToLowerInvariant();
        if (h is "localhost" or "host.docker.internal" || h.EndsWith(".local", StringComparison.Ordinal)
            || h.EndsWith(".localhost", StringComparison.Ordinal) || h.EndsWith(".internal", StringComparison.Ordinal) && !h.EndsWith(".compute.internal", StringComparison.Ordinal))
        {
            return true;
        }

        if (!IPAddress.TryParse(h.Trim('[', ']'), out var ip))
        {
            return false;
        }

        if (IPAddress.IsLoopback(ip) || ip.IsIPv6LinkLocal || ip.IsIPv6SiteLocal || ip.IsIPv6UniqueLocal)
        {
            return true;
        }

        var b = ip.MapToIPv4().GetAddressBytes();
        return ip.AddressFamily == System.Net.Sockets.AddressFamily.InterNetwork
               && (b[0] == 10 || (b[0] == 172 && b[1] is >= 16 and <= 31) || (b[0] == 192 && b[1] == 168) || (b[0] == 169 && b[1] == 254));
    }
}
