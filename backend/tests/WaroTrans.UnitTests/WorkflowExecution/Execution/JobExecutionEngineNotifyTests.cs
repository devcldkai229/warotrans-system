using System.Text.Json;
using Microsoft.EntityFrameworkCore;
using WaroTrans.Fleet.Contracts;
using WaroTrans.WorkflowExecution.Enums;
using WaroTrans.WorkflowExecution.Execution;
using WaroTrans.WorkflowExecution.Registry;

namespace WaroTrans.UnitTests.WorkflowExecution.Execution;

/// <summary>NOTIFY: an advisory, fire-and-forget announcement. It never holds or fails the Job and is never sent twice for one step run.</summary>
public sealed partial class JobExecutionEngineTests
{
    /// <summary>Turns the workflow step <paramref name="stepKey"/> into NOTIFY of <paramref name="purpose"/>.</summary>
    private async Task MakeNotifyStepAsync(string stepKey, string purpose)
    {
        var workflowStep = await _db.WorkflowSteps.FirstAsync(w => w.StepKey == stepKey);
        workflowStep.StepType = StepType.NOTIFY;
        workflowStep.Config = new WaroTrans.WorkflowExecution.ValueObjects.WorkflowStepConfig { OperationCode = purpose };
        workflowStep.InputBindings = [];
        foreach (var jobStep in await _db.JobSteps.Where(s => s.WorkflowStepId == workflowStep.Id).ToListAsync())
        {
            jobStep.StepType = StepType.NOTIFY;
        }

        await _db.SaveChangesAsync();
    }

    private async Task<WaroTrans.WorkflowExecution.Entities.JobStep> NotifyStepAsync() =>
        await _db.JobSteps.SingleAsync(s => s.StepType == StepType.NOTIFY);

    [Fact]
    public async Task A_notify_step_sends_the_catalog_sentence_and_the_job_goes_on_at_once()
    {
        var jobId = await ProvisionAsync();
        await MakeNotifyStepAsync("CHECK_REQUEST", NotifyPurposeCatalog.QualityInspection);

        await Engine().StartAsync(jobId, null);

        var (_, request) = Assert.Single(_fleet.Notifies);
        Assert.Equal(NotifyPurposeCatalog.QualityInspection, request.Purpose);
        Assert.Equal("I have arrived at the quality inspection point.", request.Text);
        Assert.Equal("1", request.CatalogVersion);
        Assert.Equal("en-US", request.Locale);
        Assert.Equal(_fleet.RobotId, request.RobotId);
        Assert.Equal(JobExecutionEngine.NotifyPlaybackTimeoutMs, request.TimeoutMs);
        var step = await NotifyStepAsync();
        Assert.Equal(JobStepStatus.COMPLETED, step.Status);
        Assert.Equal("SENT", step.OutputValues["notificationStatus"].GetString());
        Assert.Equal("DISPATCHED", step.OutputValues["completionEvidence"].GetString());
        Assert.Single(_fleet.Commands); // MOVE_PICKUP issued while the robot speaks
    }

    [Fact]
    public void The_longest_clip_fits_the_playback_timeout()
    {
        // RBT-002 WonderEcho firmware 2026-12-15: DROPOFF lasts 17.9 s.
        Assert.True(JobExecutionEngine.NotifyPlaybackTimeoutMs >= 18_000);
        Assert.True(JobExecutionEngine.NotifyResultDeadlineSeconds > JobExecutionEngine.NotifyPlaybackTimeoutMs / 1000.0);
    }

    [Fact]
    public async Task A_played_announcement_is_written_onto_the_finished_step()
    {
        var jobId = await ProvisionAsync();
        await MakeNotifyStepAsync("CHECK_REQUEST", NotifyPurposeCatalog.QualityInspection);
        await Engine().StartAsync(jobId, null);
        var (commandId, _) = Assert.Single(_fleet.Notifies);

        // Still playing: nothing settled yet, nothing sent again.
        _fleet.CommandResults[commandId] = new RobotCommandResultSummary("ACKED", null, null, null);
        Assert.Equal(0, await Engine().SettleNotifyOutcomesAsync());
        Assert.Equal("SENT", (await NotifyStepAsync()).OutputValues["notificationStatus"].GetString());

        _fleet.CommandResults[commandId] = new RobotCommandResultSummary("COMPLETED", "SUCCEEDED", null,
            """{"purpose":"QUALITY_INSPECTION","provider":"WONDER_ECHO","completionEvidence":"ESTIMATED_COMPLETED"}""");
        Assert.Equal(1, await Engine().SettleNotifyOutcomesAsync());

        _db.ChangeTracker.Clear();
        var step = await NotifyStepAsync();
        Assert.Equal(JobStepStatus.COMPLETED, step.Status);
        Assert.Equal("COMPLETED", step.OutputValues["notificationStatus"].GetString());
        Assert.Equal("ESTIMATED_COMPLETED", step.OutputValues["completionEvidence"].GetString());
        Assert.Equal("WONDER_ECHO", step.OutputValues["provider"].GetString());
        Assert.Single(_fleet.Notifies); // played once
        Assert.Equal(0, await Engine().SettleNotifyOutcomesAsync()); // settled once
    }

    [Theory]
    [InlineData("REJECTED", null, "BUSY", "robot_rejected:BUSY")]
    [InlineData("TIMEOUT", null, null, "robot_did_not_acknowledge")]
    [InlineData("FAILED", "FAILED", "VOICE_UNAVAILABLE", "voice_unavailable")]
    public async Task An_audio_failure_is_recorded_as_skipped_and_never_touches_the_job(
        string status, string? outcome, string? errorCode, string warning)
    {
        var jobId = await ProvisionAsync();
        await MakeNotifyStepAsync("CHECK_REQUEST", NotifyPurposeCatalog.QualityInspection);
        await Engine().StartAsync(jobId, null);
        var (commandId, _) = Assert.Single(_fleet.Notifies);

        _fleet.CommandResults[commandId] = new RobotCommandResultSummary(status, outcome, errorCode, null);
        Assert.Equal(1, await Engine().SettleNotifyOutcomesAsync());

        _db.ChangeTracker.Clear();
        var step = await NotifyStepAsync();
        Assert.Equal(JobStepStatus.COMPLETED, step.Status);
        Assert.Equal("SKIPPED", step.OutputValues["notificationStatus"].GetString());
        Assert.Equal(warning, step.OutputValues["warning"].GetString());
        Assert.Equal(JobStatus.RUNNING, (await _db.Jobs.SingleAsync(j => j.Id == jobId)).Status);
        Assert.Single(_fleet.Commands); // cargo flow went on
    }

    [Fact]
    public void No_answer_in_time_is_unknown_and_an_answer_still_due_is_waited_for()
    {
        var sentAt = DateTimeOffset.UtcNow;
        Assert.Null(JobExecutionEngine.NotifyOutcome(null, sentAt, sentAt.AddSeconds(5)));
        Assert.Null(JobExecutionEngine.NotifyOutcome(new RobotCommandResultSummary("ACKED", null, null, null), sentAt, sentAt.AddSeconds(20)));

        var late = JobExecutionEngine.NotifyOutcome(new RobotCommandResultSummary("ACKED", null, null, null), sentAt,
            sentAt.AddSeconds(JobExecutionEngine.NotifyResultDeadlineSeconds + 1));
        Assert.NotNull(late);
        Assert.False(late!.Played);
        Assert.Equal("UNKNOWN", late.Evidence);
        Assert.Equal("notify_result_timeout", late.Warning);
    }

    [Fact]
    public async Task A_robot_that_cannot_be_reached_skips_the_announcement_at_once()
    {
        var jobId = await ProvisionAsync();
        await MakeNotifyStepAsync("CHECK_REQUEST", NotifyPurposeCatalog.QualityInspection);
        _fleet.RefuseNotify = true;

        await Engine().StartAsync(jobId, null);

        var step = await NotifyStepAsync();
        Assert.Equal(JobStepStatus.SKIPPED, step.Status);
        Assert.Equal("notify_not_sent", step.OutputValues["warning"].GetString());
        Assert.Single(_fleet.Commands); // MOVE_PICKUP issued right away
    }
}
