using System.Security.Cryptography;
using System.Text;
using WaroTrans.BuildingBlocks.Abstractions;
using WaroTrans.BuildingBlocks.Authorization;
using WaroTrans.EvidenceBridge.Contracts;
using WaroTrans.Fleet.Contracts;
using WaroTrans.WorkflowExecution.Contracts;

namespace WaroTrans.Host.Diagnostics;

/// <summary>
/// Deploy guard (design §11.2): before the Host is restarted or the runtime is stopped, an operator (or
/// <c>scripts/prod-deploy.sh</c>, <c>prod-stop.sh</c>) freezes dispatch and waits until this reports ready:
/// <list type="bullet">
///   <item>the freeze is on (no new Transport Request or Job is created or started);</item>
///   <item>no Job is running, paused, reassigning or in recovery, no container is ONBOARD (payload custody) and no
///   recovery case is open;</item>
///   <item>every robot is safe: no command in flight (motion authority), not navigating, not in manual drive;</item>
///   <item>Evidence: no recording still open and no segment registered but not uploaded (unless the caller accepts a
///   backlog: the robot spool keeps it and uploads later).</item>
/// </list>
/// Allowed for an Admin, or for the deploy scripts with the operator token (<c>Deployment:OperatorToken</c>, header
/// <c>X-Deploy-Token</c>, Secrets Manager). Nothing here moves a robot.
/// </summary>
public static class DeploymentEndpoints
{
    public const string TokenHeader = "X-Deploy-Token";
    public const int MinimumTokenLength = 32;

    public sealed record FreezeRequest(bool Frozen, string? Reason);

    public sealed record ReadinessResponse(
        bool Ready,
        IReadOnlyList<string> Blockers,
        DispatchFreezeState Freeze,
        WorkSafetySummary Work,
        IReadOnlyList<RobotDeploymentState> Robots,
        EvidenceUploadBacklog Evidence,
        DateTimeOffset CheckedAtUtc);

    public static IEndpointRouteBuilder MapDeploymentEndpoints(this IEndpointRouteBuilder endpoints)
    {
        var group = endpoints.MapGroup("/api/system/deployment")
            .AllowAnonymous() // the filter below decides: Admin, or the operator token
            .AddEndpointFilter<AdminOrDeployTokenFilter>()
            .WithTags("System");

        group.MapGet("/readiness", async (
                bool? allowEvidenceBacklog,
                IDispatchFreeze freeze,
                IWorkSafetySummary work,
                IFleetDeploymentSummary fleet,
                IEvidenceUploadBacklog evidence,
                TimeProvider clock,
                CancellationToken ct) =>
            {
                var state = await freeze.GetAsync(ct);
                var jobs = await work.GetAsync(ct);
                var robots = await fleet.GetAsync(ct);
                var uploads = await evidence.GetAsync(ct);
                var blockers = Blockers(state, jobs, robots, uploads, allowEvidenceBacklog == true);
                return Results.Ok(new ReadinessResponse(blockers.Count == 0, blockers, state, jobs, robots, uploads, clock.GetUtcNow()));
            })
            .WithName("GetDeploymentReadiness")
            .WithSummary("Whether the Host may be restarted or the runtime stopped now (deploy guard)");

        group.MapPost("/freeze", async (FreezeRequest request, IDispatchFreeze freeze, ICurrentUser user, HttpContext http, CancellationToken ct) =>
            {
                var by = user.Username ?? (http.Items.ContainsKey(AdminOrDeployTokenFilter.ViaTokenItem) ? "deploy-script" : "unknown");
                return Results.Ok(await freeze.SetAsync(request.Frozen, request.Reason, by, ct));
            })
            .WithName("SetDispatchFreeze")
            .WithSummary("Freeze or unfreeze dispatch for maintenance (no new work while frozen)");

        return endpoints;
    }

    public static List<string> Blockers(
        DispatchFreezeState freeze,
        WorkSafetySummary work,
        IReadOnlyList<RobotDeploymentState> robots,
        EvidenceUploadBacklog evidence,
        bool allowEvidenceBacklog)
    {
        var blockers = new List<string>();
        if (!freeze.Frozen)
        {
            blockers.Add("dispatch_not_frozen");
        }

        foreach (var job in work.ActiveJobs)
        {
            blockers.Add($"job_active:{job.JobNo}:{job.Status}");
        }

        if (work.OnboardContainers > 0)
        {
            blockers.Add($"cargo_onboard:{work.OnboardContainers}");
        }

        if (work.OpenRecoveryCases > 0)
        {
            blockers.Add($"recovery_open:{work.OpenRecoveryCases}");
        }

        foreach (var robot in robots.Where(r => !r.Safe))
        {
            blockers.Add($"robot_not_safe:{robot.Code}:{robot.Reason}");
        }

        if (evidence.Error is { } error && error != "evidence_disabled" && !allowEvidenceBacklog)
        {
            blockers.Add($"evidence_unknown:{error}");
        }

        if (!allowEvidenceBacklog && evidence.OpenRecordings > 0)
        {
            blockers.Add($"recording_open:{evidence.OpenRecordings}");
        }

        if (!allowEvidenceBacklog && evidence.PendingSegments > 0)
        {
            blockers.Add($"upload_pending:{evidence.PendingSegments}");
        }

        return blockers;
    }

    /// <summary>An Admin user, or the deploy token (fixed-time comparison; refused when the token is not configured).</summary>
    internal sealed class AdminOrDeployTokenFilter(IConfiguration configuration) : IEndpointFilter
    {
        public const string ViaTokenItem = "deploy-token";

        public async ValueTask<object?> InvokeAsync(EndpointFilterInvocationContext context, EndpointFilterDelegate next)
        {
            var http = context.HttpContext;
            if (http.User.Identity?.IsAuthenticated == true && http.User.IsInRole(AppRoles.Admin))
            {
                return await next(context);
            }

            var expected = configuration["Deployment:OperatorToken"] ?? string.Empty;
            var given = http.Request.Headers[TokenHeader].ToString();
            if (expected.Length >= MinimumTokenLength
                && CryptographicOperations.FixedTimeEquals(Encoding.UTF8.GetBytes(given), Encoding.UTF8.GetBytes(expected)))
            {
                http.Items[ViaTokenItem] = true;
                return await next(context);
            }

            return Results.Problem(statusCode: http.User.Identity?.IsAuthenticated == true ? 403 : 401, title: "Admin or deploy token required.");
        }
    }
}
