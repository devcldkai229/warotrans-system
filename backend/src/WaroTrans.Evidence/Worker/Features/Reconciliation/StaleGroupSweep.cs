using WaroTrans.Evidence.Persistence;
using WaroTrans.Evidence.Processing;

namespace WaroTrans.Evidence.Worker.Features.Reconciliation;

/// <summary>
/// Every 20 s: the open video chunk of a robot that stopped sending is sealed and processed (see
/// <see cref="StaleOpenGroups"/>), so a breakdown can be watched without waiting for the trip to end.
/// </summary>
public sealed class StaleGroupSweep(IServiceScopeFactory scopes, TimeProvider clock, ILogger<StaleGroupSweep> logger) : BackgroundService
{
    public static readonly TimeSpan Interval = TimeSpan.FromSeconds(20);

    protected override async Task ExecuteAsync(CancellationToken stoppingToken)
    {
        while (!stoppingToken.IsCancellationRequested)
        {
            try
            {
                await using var scope = scopes.CreateAsyncScope();
                var db = scope.ServiceProvider.GetRequiredService<EvidenceDbContext>();
                var sealedCount = await StaleOpenGroups.SealAsync(db, clock.GetUtcNow(), stoppingToken);
                if (sealedCount > 0)
                {
                    logger.LogInformation("Sealed {Count} video chunk(s) whose robot stopped sending", sealedCount);
                }
            }
            catch (Exception ex) when (ex is not OperationCanceledException || !stoppingToken.IsCancellationRequested)
            {
                logger.LogWarning(ex, "Stale video chunk sweep failed");
            }

            await Task.Delay(Interval, clock, stoppingToken);
        }
    }
}
