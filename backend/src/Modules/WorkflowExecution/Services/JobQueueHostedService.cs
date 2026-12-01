using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Hosting;
using Microsoft.Extensions.Logging;

namespace WaroTrans.WorkflowExecution.Services;

/// <summary>FL-07: runs the queue. See <see cref="JobQueueProcessor"/>.</summary>
public sealed class JobQueueHostedService(
    IServiceScopeFactory scopeFactory,
    ILogger<JobQueueHostedService> logger) : BackgroundService
{
    /// <summary>
    /// The queue tick and the deadlock breaker never run at the same time: both move robots and Jobs (a retreat or a step
    /// back while the same Job is dispatched / advanced), and before 2026-11-30 they were one loop.
    /// </summary>
    public static readonly SemaphoreSlim EngineTickGate = new(1, 1);

    protected override async Task ExecuteAsync(CancellationToken stoppingToken)
    {
        using var timer = new PeriodicTimer(TimeSpan.FromSeconds(2)); // lab 2026-11-29: dispatch every 2 s (was 5)
        try
        {
            while (await timer.WaitForNextTickAsync(stoppingToken).ConfigureAwait(false))
            {
                await EngineTickGate.WaitAsync(stoppingToken).ConfigureAwait(false);
                try
                {
                    await using var scope = scopeFactory.CreateAsyncScope();
                    var t0 = System.Diagnostics.Stopwatch.GetTimestamp();
                    await scope.ServiceProvider.GetRequiredService<JobQueueProcessor>().TickAsync(stoppingToken).ConfigureAwait(false);
                    var dispatch = System.Diagnostics.Stopwatch.GetElapsedTime(t0);
                    var care = scope.ServiceProvider.GetRequiredService<Features.RobotCare.RobotCareService>();
                    await care.RunNextMaintenanceAsync(stoppingToken).ConfigureAwait(false);
                    await care.ReturnIdleRobotsAsync(stoppingToken).ConfigureAwait(false);
                    await care.YieldIdleBlockersAsync(stoppingToken).ConfigureAwait(false);
                    var total = System.Diagnostics.Stopwatch.GetElapsedTime(t0);
                    // The deadlock breaker (0.5 s tick) waits for this gate: a long tick delays it.
                    if (total.TotalMilliseconds > 500)
                    {
                        logger.LogWarning("Job queue tick took {Ms:F0} ms (dispatch {Dispatch:F0} ms, robot care {Care:F0} ms)",
                            total.TotalMilliseconds, dispatch.TotalMilliseconds, (total - dispatch).TotalMilliseconds);
                    }
                }
                catch (Exception ex) when (ex is not OperationCanceledException)
                {
                    logger.LogError(ex, "Job queue tick failed");
                }
                finally
                {
                    EngineTickGate.Release();
                }
            }
        }
        catch (OperationCanceledException) when (stoppingToken.IsCancellationRequested)
        {
        }
    }
}
