using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Hosting;
using Microsoft.Extensions.Logging;
using WaroTrans.WorkflowExecution.Execution;

namespace WaroTrans.WorkflowExecution.Services;

/// <summary>
/// Payload recovery, the system's part: a Job its robot's fault stopped with cargo on board gets its case by itself, and
/// a case that waited too long for a robot or a transfer point goes to the Administrators.
/// </summary>
public sealed class RecoveryCoordinatorHostedService(
    IServiceScopeFactory scopeFactory,
    ILogger<RecoveryCoordinatorHostedService> logger) : BackgroundService
{
    protected override async Task ExecuteAsync(CancellationToken stoppingToken)
    {
        using var timer = new PeriodicTimer(TimeSpan.FromSeconds(5));
        try
        {
            while (await timer.WaitForNextTickAsync(stoppingToken).ConfigureAwait(false))
            {
                try
                {
                    await using var scope = scopeFactory.CreateAsyncScope();
                    var engine = scope.ServiceProvider.GetRequiredService<JobExecutionEngine>();
                    await engine.OpenRecoveriesForFaultedJobsAsync(stoppingToken).ConfigureAwait(false);
                    await engine.EscalateWaitingRecoveriesAsync(stoppingToken).ConfigureAwait(false);
                    await engine.EscalateIdleRecoveriesAsync(stoppingToken).ConfigureAwait(false);
                }
                catch (Exception ex) when (ex is not OperationCanceledException)
                {
                    logger.LogWarning(ex, "Recovery coordination scan failed");
                }
            }
        }
        catch (OperationCanceledException) when (stoppingToken.IsCancellationRequested)
        {
        }
    }
}
