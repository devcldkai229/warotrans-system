using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Builder;
using Microsoft.EntityFrameworkCore;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Routing;
using Microsoft.Extensions.Hosting;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Options;
using WaroTrans.BuildingBlocks.Authorization;
using WaroTrans.BuildingBlocks.Abstractions;
using WaroTrans.Fleet.Persistence;

namespace WaroTrans.Fleet.Features.Lab;

/// <summary>
/// /api/lab: the Fault Injection Lab. Mapped only when Lab:Enabled (otherwise every route is a 404), and only for an
/// Admin or Technician (2026-12-08: was anonymous). A Production Host refuses to start with Lab:Enabled (fail closed):
/// it can stop or disturb robots, so it never runs on a Host that drives real work.
/// </summary>
public static class LabEndpoints
{
    public static IEndpointRouteBuilder MapLab(this IEndpointRouteBuilder endpoints, bool enabled, bool allowInProduction = false)
    {
        if (!enabled)
        {
            return endpoints;
        }

        var environment = endpoints.ServiceProvider.GetService<IHostEnvironment>();
        if (environment?.IsProduction() == true && !allowInProduction)
        {
            throw new InvalidOperationException(
                "Lab:Enabled=true is refused in Production: the Fault Injection Lab can stop or disturb robots.");
        }

        var group = endpoints.MapGroup("/api/lab").RequireRoles(AppRoles.AdminOrTechnician);
        group.MapGet("/scenarios", () => Results.Ok(LabCatalog.All)).WithName("ListLabScenarios");
        group.MapGet("/injections", (LabInjectionService lab) => Results.Ok(lab.List())).WithName("ListLabInjections");
        group.MapGet("/robots", async (FleetDbContext db, CancellationToken ct) => Results.Ok(await db.Robots.AsNoTracking()
                .OrderBy(r => r.Code)
                .Select(r => new LabRobotView(r.Code, r.Name, r.IsOnline, r.Status.ToString(), r.ErrorCode))
                .ToListAsync(ct)))
            .WithName("ListLabRobots")
            .WithDescription("The robots a fault can be injected on (Admin or Technician).");
        group.MapPost("/injections", async (LabInjectRequest request, LabInjectionService lab, ICurrentUser user, CancellationToken ct) =>
                Results.Ok(await lab.InjectAsync(request, user.Username ?? "unknown", ct)))
            .WithName("InjectLabFault")
            .WithDescription("Injects one fault (test robots only). Robot faults end by themselves after ttlSeconds.");
        group.MapPost("/injections/{id:guid}/stop", async (Guid id, LabInjectionService lab, CancellationToken ct) =>
                Results.Ok(await lab.StopAsync(id, "STOPPED", ct)))
            .WithName("StopLabFault");
        return endpoints;
    }
}

public sealed record LabRobotView(string Code, string Name, bool IsOnline, string Status, string? ErrorCode);

/// <summary>Ends lab faults whose TTL has passed, once a second.</summary>
internal sealed class LabExpiryHostedService(
    LabInjectionService lab,
    IOptions<LabOptions> options,
    TimeProvider clock,
    ILogger<LabExpiryHostedService> logger) : BackgroundService
{
    protected override async Task ExecuteAsync(CancellationToken stoppingToken)
    {
        if (!options.Value.Enabled)
        {
            return;
        }

        logger.LogWarning("Fault Injection Lab is ENABLED on this Host (test bench only)");
        while (!stoppingToken.IsCancellationRequested)
        {
            try
            {
                await lab.ExpireAsync(stoppingToken);
            }
            catch (Exception ex) when (ex is not OperationCanceledException)
            {
                logger.LogWarning(ex, "Lab expiry pass failed");
            }

            await Task.Delay(TimeSpan.FromSeconds(1), clock, stoppingToken);
        }
    }
}
