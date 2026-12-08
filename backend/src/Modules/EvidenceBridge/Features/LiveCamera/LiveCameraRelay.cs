using System.Globalization;
using System.Net;
using System.Net.Http.Json;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Routing;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Options;
using WaroTrans.BuildingBlocks.Abstractions;
using WaroTrans.BuildingBlocks.Authorization;
using WaroTrans.EvidenceBridge.Features.Relay;
using WaroTrans.EvidenceBridge.Services;
using WaroTrans.Fleet.Contracts;

namespace WaroTrans.EvidenceBridge.Features.LiveCamera;

/// <summary>
/// Cloud Live Camera for viewers (design §10, <c>LiveCamera:Provider=CloudRelay</c>). The Host keeps the authority:
/// it checks the viewer's role and robot scope, then asks the Recorder (service token) for a lease or the latest frame.
/// No bearer token in a URL (the web fetches with its Authorization header), no-store, a frame older than the
/// Recorder's TTL is never returned. With another provider these routes answer 404 live_relay_off and the web uses
/// the LAN MJPEG stream (development).
/// </summary>
internal static class LiveCameraRelayEndpoints
{
    public const string ProviderKey = "LiveCamera:Provider";
    public const string CloudRelay = "CloudRelay";

    public static void Map(IEndpointRouteBuilder app)
    {
        var group = app.MapGroup("/api/fleet/robots/{id:guid}/camera").WithTags("Fleet");

        group.MapPost("/live-lease", async (
                Guid id,
                IConfiguration configuration,
                IFleetModule fleet,
                LiveCameraRelayClient relay,
                ICurrentUser user,
                ILoggerFactory loggers,
                CancellationToken ct) =>
            {
                if (!IsOn(configuration))
                {
                    return Off();
                }

                var robot = await fleet.GetRobotAsync(id, ct);
                if (robot is null)
                {
                    return Results.Problem(statusCode: 404, title: "robot_not_found");
                }

                var lease = await relay.LeaseAsync(robot.Code, ct);
                if (lease is null)
                {
                    return Results.Problem(statusCode: 503, title: "live_relay_unavailable");
                }

                // Audit of who watched which robot; never the image or a token.
                loggers.CreateLogger("WaroTrans.LiveCamera").LogInformation(
                    "Live camera lease of {Robot} for account {Account}", robot.Code, user.AccountId);
                return Results.Ok(new LiveLeaseView(robot.Code, lease.LeaseUntilUtc, lease.LatestFrameAtUtc, PollMilliseconds: 400));
            })
            .RequireRoles(AppRoles.Everyone)
            .RequireRobotScope()
            .WithName("LeaseRobotLiveCamera");

        group.MapGet("/live-frame", async (
                Guid id,
                HttpContext http,
                IConfiguration configuration,
                IFleetModule fleet,
                LiveCameraRelayClient relay,
                CancellationToken ct) =>
            {
                if (!IsOn(configuration))
                {
                    return Off();
                }

                var robot = await fleet.GetRobotAsync(id, ct);
                if (robot is null)
                {
                    return Results.Problem(statusCode: 404, title: "robot_not_found");
                }

                http.Response.Headers.CacheControl = "no-store";
                var frame = await relay.FrameAsync(robot.Code, ct);
                if (frame is null)
                {
                    return Results.NoContent();
                }

                http.Response.Headers["X-Frame-Sequence"] = frame.Sequence;
                http.Response.Headers["X-Frame-Captured-At"] = frame.CapturedAt;
                return Results.Bytes(frame.Jpeg, "image/jpeg");
            })
            .RequireRoles(AppRoles.Everyone)
            .RequireRobotScope()
            .WithName("GetRobotLiveFrame");
    }

    private static bool IsOn(IConfiguration configuration) =>
        string.Equals(configuration[ProviderKey], CloudRelay, StringComparison.OrdinalIgnoreCase);

    private static IResult Off() =>
        Results.Problem(statusCode: 404, title: "live_relay_off", extensions: new Dictionary<string, object?> { ["code"] = "live_relay_off" });

    internal sealed record LiveLeaseView(string RobotCode, DateTimeOffset LeaseUntilUtc, DateTimeOffset? LatestFrameAtUtc, int PollMilliseconds);
}

internal sealed record RecorderLease(string RobotCode, DateTimeOffset LeaseUntilUtc, DateTimeOffset? LatestFrameAtUtc);

internal sealed record RelayedFrame(byte[] Jpeg, string Sequence, string CapturedAt);

/// <summary>The Recorder's live relay over the EvidenceBridge HTTP client (service token, through CloudFront in AWS).</summary>
internal sealed class LiveCameraRelayClient(
    IHttpClientFactory http,
    IOptions<EvidenceBridgeOptions> options,
    ILogger<LiveCameraRelayClient> logger)
{
    public async Task<RecorderLease?> LeaseAsync(string robotCode, CancellationToken ct)
    {
        try
        {
            using var request = Request(HttpMethod.Post, $"api/evidence/integrations/live/{Uri.EscapeDataString(robotCode)}/lease");
            using var response = await http.CreateClient(EvidenceOutboxRelay.HttpClientName).SendAsync(request, ct);
            return response.IsSuccessStatusCode ? await response.Content.ReadFromJsonAsync<RecorderLease>(ct) : null;
        }
        catch (Exception ex) when (ex is HttpRequestException or TaskCanceledException && !ct.IsCancellationRequested)
        {
            logger.LogWarning("Live camera lease failed: {Error}", ex.GetType().Name);
            return null;
        }
    }

    public async Task<RelayedFrame?> FrameAsync(string robotCode, CancellationToken ct)
    {
        try
        {
            using var request = Request(HttpMethod.Get, $"api/evidence/integrations/live/{Uri.EscapeDataString(robotCode)}/frame");
            using var response = await http.CreateClient(EvidenceOutboxRelay.HttpClientName).SendAsync(request, ct);
            if (response.StatusCode != HttpStatusCode.OK)
            {
                return null;
            }

            var bytes = await response.Content.ReadAsByteArrayAsync(ct);
            string Header(string name) => response.Headers.TryGetValues(name, out var v) ? string.Join(",", v) : "";
            return new RelayedFrame(bytes, Header("X-Frame-Sequence"), Header("X-Frame-Captured-At"));
        }
        catch (Exception ex) when (ex is HttpRequestException or TaskCanceledException && !ct.IsCancellationRequested)
        {
            logger.LogDebug("Live camera frame failed: {Error}", ex.GetType().Name);
            return null;
        }
    }

    private HttpRequestMessage Request(HttpMethod method, string path)
    {
        var request = new HttpRequestMessage(method, path);
        request.Headers.Add(ServiceTokenEndpointFilter.HeaderName, options.Value.ServiceToken);
        return request;
    }
}
