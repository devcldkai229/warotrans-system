using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Hosting;
using Microsoft.Extensions.Logging;
using WaroTrans.WorkflowExecution.Execution;

namespace WaroTrans.WorkflowExecution.Services;

/// <summary>WFX-01: wakes WAIT.DURATION steps once their stored deadline has passed (durable across restarts).</summary>
public sealed class WaitStepWakeupHostedService(
    IServiceScopeFactory scopeFactory,
    ILogger<WaitStepWakeupHostedService> logger) : BackgroundService
{
    /// <summary>
    /// Also wakes MOVEs waiting for an area / queue point / retreat hold (<see cref="JobExecutionEngine.WaitRecheckSeconds"/>):
    /// at 2 s a robot noticed a freed bay 1-3 s late (2026-12-01).
    /// </summary>
    public static readonly TimeSpan Interval = TimeSpan.FromSeconds(JobExecutionEngine.WaitRecheckSeconds);

    protected override async Task ExecuteAsync(CancellationToken stoppingToken)
    {
        while (!stoppingToken.IsCancellationRequested)
        {
            try
            {
                await using var scope = scopeFactory.CreateAsyncScope();
                var engine = scope.ServiceProvider.GetRequiredService<JobExecutionEngine>();
                var started = System.Diagnostics.Stopwatch.GetTimestamp();
                var n = await engine.WakeDueWaitStepsAsync(stoppingToken).ConfigureAwait(false);
                // NOTIFY is fire and forget: what became of each announcement is written onto its finished step here.
                await engine.SettleNotifyOutcomesAsync(stoppingToken).ConfigureAwait(false);
                var took = System.Diagnostics.Stopwatch.GetElapsedTime(started);
                if (n > 0)
                {
                    logger.LogDebug("Woke {Count} WAIT step(s) in {Ms:F0} ms", n, took.TotalMilliseconds);
                }

                if (took.TotalMilliseconds > 300)
                {
                    logger.LogWarning("Wait wake-up scan took {Ms:F0} ms ({Count} woken)", took.TotalMilliseconds, n);
                }
            }
            catch (OperationCanceledException) when (stoppingToken.IsCancellationRequested)
            {
                break;
            }
            catch (Exception ex)
            {
                logger.LogWarning(ex, "WAIT wake-up scan failed");
            }

            try
            {
                await Task.Delay(Interval, stoppingToken).ConfigureAwait(false);
            }
            catch (OperationCanceledException) when (stoppingToken.IsCancellationRequested)
            {
                break;
            }
        }
    }
}
