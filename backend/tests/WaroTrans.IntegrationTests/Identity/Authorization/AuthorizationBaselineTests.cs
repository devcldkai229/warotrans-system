using System.Text.Json;
using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Routing;
using Microsoft.Extensions.DependencyInjection;
using WaroTrans.BuildingBlocks.Authorization;
using WaroTrans.IntegrationTests.Infrastructure;

namespace WaroTrans.IntegrationTests.Identity.Authorization;

/// <summary>
/// Which roles may call each endpoint, compared with authorization-baseline.json (taken from the permission matrix
/// before it was removed). A route whose roles change on purpose is listed in <see cref="IntentionalChanges"/>.
/// </summary>
[Collection(IntegrationCollection.Name)]
public sealed class AuthorizationBaselineTests(WaroTransWebApplicationFactory factory) : IntegrationTestBase(factory)
{
    private static readonly string BaselinePath = Path.Combine(
        AppContext.BaseDirectory, "Identity", "Authorization", "authorization-baseline.json");

    /// <summary>
    /// Routes whose roles were changed on purpose (2026-12-03, payload recovery: each actor keeps to its job). Staff: the
    /// cargo. Technician: the failed robot. Administrator: people, priority, robot override, decisions; no floor step.
    /// </summary>
    private static readonly Dictionary<string, string> IntentionalChanges = new(StringComparer.Ordinal)
    {
        ["GET /api/workflow-execution/jobs/{id:guid}/recovery/candidates"] = "ADMIN",
        // 2026-12-06: per-robot minimum battery and speed, set by Admins and the robot's Technicians.
        ["PUT /api/fleet/robots/{id:guid}/operating-limits"] = "ADMIN+TECHNICIAN",
        // 2026-12-09, production: live camera relay (robot scope), container reset, and the deployment guard, which is
        // anonymous to the role check only: AdminOrDeployTokenFilter asks for an Admin or the operator token.
        ["GET /api/fleet/robots/{id:guid}/camera/live-frame"] = "AUTHENTICATED",
        ["POST /api/fleet/robots/{id:guid}/camera/live-lease"] = "AUTHENTICATED",
        ["POST /api/admin/containers/reset"] = "ADMIN",
        // 2026-12-19: received Containers put on a shelf by hand.
        ["POST /api/warehouse/containers/put-away"] = "ADMIN",
        // 2026-12-20: containers held at the quality inspection; only an Administrator takes goods out of the stock.
        ["GET /api/transportation/inspection-cases"] = "AUTHENTICATED",
        ["GET /api/transportation/inspection-cases/{id:guid}"] = "AUTHENTICATED",
        ["POST /api/transportation/inspection-cases/{id:guid}/report"] = "ADMIN+STAFF",
        ["POST /api/transportation/inspection-cases/{id:guid}/approve"] = "ADMIN",
        ["POST /api/transportation/inspection-cases/{id:guid}/reject"] = "ADMIN",
        ["POST /api/transportation/inspection-cases/{id:guid}/hand-carry"] = "ADMIN+STAFF",
        ["POST /api/transportation/inspection-cases/redeliver"] = "ADMIN+STAFF",
        ["GET /api/system/deployment/readiness"] = "ANONYMOUS",
        ["POST /api/system/deployment/freeze"] = "ANONYMOUS",
        ["GET /api/workflow-execution/recovery/cases"] = "AUTHENTICATED",
        ["GET /api/workflow-execution/recovery/cases/{caseId:guid}/history"] = "ADMIN+TECHNICIAN",
        ["GET /api/workflow-execution/recovery/people"] = "ADMIN",
        ["GET /api/workflow-execution/recovery/schedule"] = "ADMIN",
        ["POST /api/workflow-execution/jobs/{id:guid}/recovery/request"] = "STAFF+TECHNICIAN",
        ["POST /api/workflow-execution/jobs/{id:guid}/recovery/arm-button"] = "STAFF",
        ["POST /api/workflow-execution/jobs/{id:guid}/recovery/claim"] = "STAFF",
        ["POST /api/workflow-execution/jobs/{id:guid}/recovery/release"] = "STAFF",
        ["POST /api/workflow-execution/jobs/{id:guid}/recovery/resolve-manually"] = "STAFF",
        ["POST /api/workflow-execution/jobs/{id:guid}/recovery/transfer-confirm"] = "STAFF",
        ["POST /api/workflow-execution/jobs/{id:guid}/recovery/unload-confirm"] = "STAFF",
        ["POST /api/workflow-execution/jobs/{id:guid}/recovery/discrepancy"] = "STAFF",
        ["POST /api/workflow-execution/jobs/{id:guid}/recovery/manual-delivery"] = "STAFF",
        ["POST /api/workflow-execution/jobs/{id:guid}/recovery/operator-handover/confirm"] = "STAFF",
        ["POST /api/workflow-execution/jobs/{id:guid}/recovery/assessment"] = "TECHNICIAN",
        ["POST /api/workflow-execution/jobs/{id:guid}/recovery/verify-location"] = "TECHNICIAN",
        ["POST /api/workflow-execution/jobs/{id:guid}/recovery/source-carried"] = "TECHNICIAN",
        ["POST /api/workflow-execution/jobs/{id:guid}/recovery/robot-recovered"] = "TECHNICIAN",
        ["POST /api/workflow-execution/jobs/{id:guid}/recovery/decision"] = "ADMIN",
        ["POST /api/workflow-execution/jobs/{id:guid}/recovery/escalate"] = "ADMIN",
        ["POST /api/workflow-execution/jobs/{id:guid}/recovery/operator"] = "ADMIN",
        ["POST /api/workflow-execution/jobs/{id:guid}/recovery/recall"] = "ADMIN",
        ["POST /api/workflow-execution/jobs/{id:guid}/recovery/rescue-robot"] = "ADMIN",
        ["POST /api/workflow-execution/jobs/{id:guid}/recovery/rescue-robot/clear"] = "ADMIN",
        ["POST /api/workflow-execution/jobs/{id:guid}/recovery/technician"] = "ADMIN",
        // 2026-12-05: build/config and log tail of the Host, read by the technician console and the AI investigator.
        ["GET /api/system/info"] = "ADMIN+TECHNICIAN",
        ["GET /api/system/logs"] = "ADMIN+TECHNICIAN",
    };

    internal static SortedDictionary<string, string> Current(IServiceProvider services)
    {
        var result = new SortedDictionary<string, string>(StringComparer.Ordinal);
        foreach (var endpoint in services.GetRequiredService<EndpointDataSource>().Endpoints.OfType<RouteEndpoint>())
        {
            var methods = endpoint.Metadata.GetMetadata<HttpMethodMetadata>()?.HttpMethods ?? [];
            var route = "/" + endpoint.RoutePattern.RawText?.TrimStart('/');
            var key = $"{string.Join(',', methods.Order(StringComparer.Ordinal))} {route}";
            if (endpoint.Metadata.GetMetadata<IAllowAnonymous>() is not null)
            {
                result[key] = "ANONYMOUS";
                continue;
            }

            IEnumerable<string> roles = AppRoles.All;
            var data = endpoint.Metadata.GetOrderedMetadata<IAuthorizeData>();
            foreach (var item in data)
            {
                if (!string.IsNullOrEmpty(item.Roles))
                {
                    roles = roles.Intersect(item.Roles.Split(',', StringSplitOptions.TrimEntries));
                }

                if (!string.IsNullOrEmpty(item.Policy))
                {
                    roles = roles.Intersect(RolesOfPolicy(item.Policy));
                }
            }

            var set = roles.Order(StringComparer.Ordinal).ToArray();
            result[key] = set.Length == AppRoles.All.Count ? "AUTHENTICATED" : string.Join('+', set);
        }

        return result;
    }

    private static IEnumerable<string> RolesOfPolicy(string policy) => policy switch
    {
        "AdminOnly" => [AppRoles.Admin],
        "StaffOrAdmin" => [AppRoles.Admin, AppRoles.Staff],
        _ => throw new InvalidOperationException($"Unknown policy '{policy}'.")
    };

    [Fact]
    public void Each_endpoint_keeps_the_roles_of_the_baseline()
    {
        var current = Current(Factory.Services);
        if (Environment.GetEnvironmentVariable("WARO_WRITE_AUTH_BASELINE") is { Length: > 0 } target)
        {
            File.WriteAllText(target, JsonSerializer.Serialize(current, new JsonSerializerOptions { WriteIndented = true }));
            return;
        }

        var baseline = JsonSerializer.Deserialize<Dictionary<string, string>>(File.ReadAllText(BaselinePath))!;
        var diffs = new List<string>();
        foreach (var (route, roles) in current)
        {
            var expected = IntentionalChanges.TryGetValue(route, out var changed) ? changed
                : baseline.TryGetValue(route, out var before) ? before
                : null;
            if (expected is null)
            {
                diffs.Add($"new route {route} = {roles} (add it to IntentionalChanges)");
            }
            else if (expected != roles)
            {
                diffs.Add($"{route}: expected {expected}, now {roles}");
            }
        }

        Assert.True(diffs.Count == 0, string.Join(Environment.NewLine, diffs));
    }
}
