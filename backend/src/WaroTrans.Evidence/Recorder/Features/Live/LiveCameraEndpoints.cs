using System.Globalization;
using System.Security.Claims;
using WaroTrans.Evidence.Recorder.Services;

namespace WaroTrans.Evidence.Recorder.Features.Live;

/// <summary>
/// Cloud Live Camera relay (design §10): the robot only ever connects out (HTTPS), no camera port is reachable.
/// <list type="bullet">
///   <item>Robot (its Evidence credential): <c>GET /api/evidence/edge/live/demand</c>, <c>POST /api/evidence/edge/live/frame</c>
///   (one JPEG body). The robot code comes from the credential, never from the request.</item>
///   <item>Host (service token): <c>POST /api/evidence/integrations/live/{robotCode}/lease</c> and
///   <c>GET /api/evidence/integrations/live/{robotCode}/frame</c>; the Host checks the viewer's rights first.</item>
/// </list>
/// </summary>
internal static class LiveCameraEndpoints
{
    public const string CapturedAtHeader = "X-Frame-Captured-At";
    public const string SequenceHeader = "X-Frame-Sequence";

    public static void MapEdge(RouteGroupBuilder live)
    {
        live.MapGet("/demand", (ClaimsPrincipal robot, LiveFrameRegistry registry) =>
            {
                var code = robot.RobotCode()!;
                var o = registry.Options;
                return Results.Ok(new LiveDemandResponse(registry.IsWanted(code), o.MaxFps, o.MaxFrameBytes, o.DemandPollSeconds));
            })
            .WithName("EdgeLiveDemand");

        live.MapPost("/frame", async (HttpContext http, ClaimsPrincipal robot, LiveFrameRegistry registry, CancellationToken ct) =>
            {
                var code = robot.RobotCode()!;
                var max = registry.Options.MaxFrameBytes;
                if (!string.Equals(http.Request.ContentType?.Split(';')[0].Trim(), "image/jpeg", StringComparison.OrdinalIgnoreCase))
                {
                    return Results.Problem(statusCode: StatusCodes.Status415UnsupportedMediaType, title: "image/jpeg only");
                }

                if (http.Request.ContentLength is > 0 and var length && length > max)
                {
                    return Results.Problem(statusCode: StatusCodes.Status413PayloadTooLarge, title: $"A frame is at most {max} bytes");
                }

                var jpeg = await ReadBoundedAsync(http.Request.Body, max, ct);
                if (jpeg is null)
                {
                    return Results.Problem(statusCode: StatusCodes.Status413PayloadTooLarge, title: $"A frame is at most {max} bytes");
                }

                if (jpeg.Length < 4 || jpeg[0] != 0xFF || jpeg[1] != 0xD8)
                {
                    return Results.Problem(statusCode: StatusCodes.Status400BadRequest, title: "not a JPEG");
                }

                DateTimeOffset? captured = DateTimeOffset.TryParse(http.Request.Headers[CapturedAtHeader].ToString(),
                    CultureInfo.InvariantCulture, DateTimeStyles.AssumeUniversal, out var c) ? c : null;
                return registry.Accept(code, jpeg, captured) switch
                {
                    LiveFrameRegistry.AcceptResult.Accepted => Results.NoContent(),
                    // The robot stops sending and goes back to polling the demand.
                    LiveFrameRegistry.AcceptResult.NoViewer => Results.Problem(statusCode: StatusCodes.Status409Conflict, title: "no_viewer"),
                    _ => Results.Problem(statusCode: StatusCodes.Status429TooManyRequests, title: "too_fast")
                };
            })
            .WithName("EdgeLiveFrame");
    }

    public static void MapIntegration(RouteGroupBuilder api)
    {
        api.MapPost("/integrations/live/{robotCode}/lease", (string robotCode, LiveFrameRegistry registry) =>
            {
                var until = registry.Lease(robotCode);
                return Results.Ok(new LiveLeaseResponse(robotCode, until, registry.Latest(robotCode)?.CapturedAtUtc));
            })
            .AllowAnonymous()
            .AddEndpointFilter<ServiceTokenFilter>()
            .WithName("LiveCameraLease");

        api.MapGet("/integrations/live/{robotCode}/frame", (string robotCode, HttpContext http, LiveFrameRegistry registry) =>
            {
                http.Response.Headers.CacheControl = "no-store";
                if (registry.Latest(robotCode) is not { } frame)
                {
                    return Results.NoContent();
                }

                http.Response.Headers[SequenceHeader] = frame.Sequence.ToString(CultureInfo.InvariantCulture);
                http.Response.Headers[CapturedAtHeader] = frame.CapturedAtUtc.ToString("O", CultureInfo.InvariantCulture);
                return Results.Bytes(frame.Jpeg, "image/jpeg");
            })
            .AllowAnonymous()
            .AddEndpointFilter<ServiceTokenFilter>()
            .WithName("LiveCameraFrame");
    }

    private static async Task<byte[]?> ReadBoundedAsync(Stream body, int max, CancellationToken ct)
    {
        using var buffer = new MemoryStream();
        var chunk = new byte[16 * 1024];
        int read;
        while ((read = await body.ReadAsync(chunk, ct)) > 0)
        {
            if (buffer.Length + read > max)
            {
                return null;
            }

            buffer.Write(chunk, 0, read);
        }

        return buffer.ToArray();
    }
}

internal sealed record LiveDemandResponse(bool Wanted, double MaxFps, int MaxFrameBytes, int PollSeconds);

internal sealed record LiveLeaseResponse(string RobotCode, DateTimeOffset LeaseUntilUtc, DateTimeOffset? LatestFrameAtUtc);
