using System.Reflection;
using System.Text.RegularExpressions;
using WaroTrans.BuildingBlocks.Authorization;

namespace WaroTrans.Host.Diagnostics;

/// <summary>
/// What an incident investigation needs to know about the running backend (AI design §7.5 O6, O7, O14), read-only,
/// for Administrators and Technicians (the AI service account is one):
/// <list type="bullet">
///   <item><c>GET /api/system/info</c>: version, git commit, start time, environment, and the effective values of the
///   configuration sections that drive robots (Traffic, Recovery, Mqtt, FleetIdle, Dispatch…), secrets removed;</item>
///   <item><c>GET /api/system/logs</c>: the Host's own WARNING+ log lines of the last 7 days.</item>
/// </list>
/// </summary>
public static partial class SystemInfoEndpoints
{
    /// <summary>Configuration sections whose values explain robot and workflow behaviour.</summary>
    public static readonly string[] Sections =
    [
        "Traffic", "Recovery", "Mqtt", "FleetIdle", "Dispatch", "StalledWork", "NavigationBlockedAutoResume",
        "RobotConnectivity", "RobotCommands", "EvidenceBridge", "Lab",
    ];

    private const int MaxValueChars = 300;
    private static readonly DateTimeOffset StartedAt = DateTimeOffset.UtcNow;

    [GeneratedRegex("(password|secret|token|apikey|api_key|connectionstring|credential|privatekey|certificate|verifyvalue|signingkey)",
        RegexOptions.IgnoreCase)]
    private static partial Regex SecretKey();

    public static IEndpointRouteBuilder MapSystemInfoEndpoints(this IEndpointRouteBuilder endpoints)
    {
        var group = endpoints.MapGroup("/api/system").RequireRoles(AppRoles.AdminOrTechnician).WithTags("System");

        group.MapGet("/info", (IConfiguration configuration, IHostEnvironment environment) =>
                Results.Ok(new
                {
                    Version = HostVersion(),
                    GitSha = Environment.GetEnvironmentVariable("WARO_GIT_SHA") ?? GitShaFromVersion(),
                    StartedAtUtc = StartedAt,
                    Environment = environment.EnvironmentName,
                    Configuration = EffectiveConfiguration(configuration),
                }))
            .WithName("GetSystemInfo")
            .WithSummary("Running version and the effective robot/workflow configuration (no secrets)");

        group.MapGet("/logs", (DateTimeOffset? from, DateTimeOffset? to, string? contains, int? limit,
                HostLogFile file, TimeProvider clock) =>
            {
                var end = to ?? clock.GetUtcNow();
                var start = from ?? end.AddHours(-1);
                if (end - start > TimeSpan.FromDays(HostLogFile.RetentionDays))
                {
                    start = end.AddDays(-HostLogFile.RetentionDays);
                }

                var lines = file.Read(start, end, contains, Math.Clamp(limit ?? 200, 1, 1000));
                return Results.Ok(new { From = start, To = end, file.Dropped, Lines = lines });
            })
            .WithName("GetHostLogs")
            .WithSummary("The Host's WARNING+ log lines (7 days kept)");

        return endpoints;
    }

    /// <summary>Flattened key → value of <see cref="Sections"/>; secrets are removed, long values summarised.</summary>
    public static SortedDictionary<string, string?> EffectiveConfiguration(IConfiguration configuration)
    {
        var result = new SortedDictionary<string, string?>(StringComparer.Ordinal);
        foreach (var name in Sections)
        {
            foreach (var pair in configuration.GetSection(name).AsEnumerable(makePathsRelative: false))
            {
                if (pair.Value is null)
                {
                    continue;
                }

                result[pair.Key] = SecretKey().IsMatch(pair.Key) ? "(set, hidden)"
                    : pair.Value.Length > MaxValueChars ? $"({pair.Value.Length} characters)"
                    : pair.Value;
            }
        }

        return result;
    }

    private static string HostVersion() =>
        typeof(SystemInfoEndpoints).Assembly.GetCustomAttribute<AssemblyInformationalVersionAttribute>()?.InformationalVersion
        ?? typeof(SystemInfoEndpoints).Assembly.GetName().Version?.ToString() ?? "unknown";

    /// <summary>The SDK appends "+&lt;commit&gt;" to the informational version when the build knows the commit.</summary>
    private static string? GitShaFromVersion()
    {
        var version = HostVersion();
        var plus = version.IndexOf('+', StringComparison.Ordinal);
        return plus >= 0 ? version[(plus + 1)..] : null;
    }
}
