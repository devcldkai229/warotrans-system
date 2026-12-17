using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Hosting;
using Microsoft.Extensions.Logging;
using WaroTrans.WorkflowExecution.Execution;

namespace WaroTrans.WorkflowExecution.Services;

/// <summary>FL-06: a Job whose robot went silent with no command in flight would otherwise stay RUNNING for ever.</summary>
public sealed class RobotOfflineJobHostedService(
    IServiceScopeFactory scopeFactory,
    ILogger<RobotOfflineJobHostedService> logger) : BackgroundService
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
                    await engine.HandleOfflineRobotsAsync(stoppingToken).ConfigureAwait(false);
                    // A robot back after a short outage with its cargo: its trip goes on (no payload recovery).
                    await engine.ResumeJobsOfReconnectedRobotsAsync(stoppingToken).ConfigureAwait(false);
                    // N1: a battery that runs low mid-trip (critical: trip stopped, cargo handed over by payload recovery).
                    await engine.HandleLowBatteryRobotsAsync(stoppingToken).ConfigureAwait(false);
                    // A robot that reports a fault with no command running (waiting for a zone, at a stop): trip stopped,
                    // cargo to payload recovery.
                    await engine.HandleFaultedRobotsAsync(stoppingToken).ConfigureAwait(false);
                }
                catch (Exception ex) when (ex is not OperationCanceledException)
                {
                    logger.LogWarning(ex, "Offline robot scan failed");
                }
            }
        }
        catch (OperationCanceledException) when (stoppingToken.IsCancellationRequested)
        {
        }
    }
}
