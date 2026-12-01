using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Hosting;
using Microsoft.Extensions.Logging;

namespace WaroTrans.WorkflowExecution.Services;

/// <summary>
/// The deadlock breaker (<see cref="Execution.JobExecutionEngine.ResolveDeadlocksAsync"/>) on its own 0.5 s tick (lab
/// 2026-11-30: two robots that wait for each other are parted at the next look, not after the queue's 2 s tick plus
/// dispatch, maintenance and idle-robot care in the same loop).
/// </summary>
public sealed class DeadlockBreakerHostedService(
    IServiceScopeFactory scopeFactory,
    ILogger<DeadlockBreakerHostedService> logger) : BackgroundService
{
    public static readonly TimeSpan Tick = TimeSpan.FromMilliseconds(500); // 2026-12-01: was 1 s

    protected override async Task ExecuteAsync(CancellationToken stoppingToken)
    {
        using var timer = new PeriodicTimer(Tick);
        try
        {
            while (await timer.WaitForNextTickAsync(stoppingToken).ConfigureAwait(false))
            {
                var waited = System.Diagnostics.Stopwatch.GetTimestamp();
                await JobQueueHostedService.EngineTickGate.WaitAsync(stoppingToken).ConfigureAwait(false);
                var gate = System.Diagnostics.Stopwatch.GetElapsedTime(waited);
                var started = System.Diagnostics.Stopwatch.GetTimestamp();
                try
                {
                    await using var scope = scopeFactory.CreateAsyncScope();
                    await scope.ServiceProvider.GetRequiredService<Execution.JobExecutionEngine>()
                        .ResolveDeadlocksAsync(stoppingToken).ConfigureAwait(false);
                    var took = System.Diagnostics.Stopwatch.GetElapsedTime(started);
                    if (took.TotalMilliseconds > 300 || gate.TotalMilliseconds > 300)
                    {
                        // Latency budget: a tick should take well under its 500 ms period.
                        logger.LogWarning("Deadlock breaker tick took {Ms:F0} ms after waiting {Gate:F0} ms for the engine gate",
                            took.TotalMilliseconds, gate.TotalMilliseconds);
                    }
                }
                catch (Exception ex) when (ex is not OperationCanceledException)
                {
                    logger.LogError(ex, "Deadlock breaker tick failed");
                }
                finally
                {
                    JobQueueHostedService.EngineTickGate.Release();
                }
            }
        }
        catch (OperationCanceledException) when (stoppingToken.IsCancellationRequested)
        {
        }
    }
}
