using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Hosting;
using Microsoft.Extensions.Logging;

namespace WaroTrans.WorkflowExecution.Services;

/// <summary>
/// The deadlock breaker (<see cref="Execution.JobExecutionEngine.ResolveDeadlocksAsync"/>) on its own 1 s tick (lab
/// 2026-11-30: two robots that wait for each other are parted at the next look, not after the queue's 2 s tick plus
/// dispatch, maintenance and idle-robot care in the same loop).
/// </summary>
public sealed class DeadlockBreakerHostedService(
    IServiceScopeFactory scopeFactory,
    ILogger<DeadlockBreakerHostedService> logger) : BackgroundService
{
    public static readonly TimeSpan Tick = TimeSpan.FromSeconds(1);

    protected override async Task ExecuteAsync(CancellationToken stoppingToken)
    {
        using var timer = new PeriodicTimer(Tick);
        try
        {
            while (await timer.WaitForNextTickAsync(stoppingToken).ConfigureAwait(false))
            {
                await JobQueueHostedService.EngineTickGate.WaitAsync(stoppingToken).ConfigureAwait(false);
                try
                {
                    await using var scope = scopeFactory.CreateAsyncScope();
                    await scope.ServiceProvider.GetRequiredService<Execution.JobExecutionEngine>()
                        .ResolveDeadlocksAsync(stoppingToken).ConfigureAwait(false);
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
