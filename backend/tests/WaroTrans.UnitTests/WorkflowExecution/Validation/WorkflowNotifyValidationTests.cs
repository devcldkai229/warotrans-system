using WaroTrans.UnitTests.WorkflowExecution.Fixtures;
using WaroTrans.WorkflowExecution.Enums;
using WaroTrans.WorkflowExecution.Registry;
using WaroTrans.WorkflowExecution.Validation;

namespace WaroTrans.UnitTests.WorkflowExecution.Validation;

/// <summary>NOTIFY speaks a fixed sentence, so publish only allows it where that sentence is true.</summary>
public class WorkflowNotifyValidationTests
{
    private static WorkflowStepModel Notify(string key, string purpose, int sequence) =>
        new() { StepKey = key, Name = key, StepType = StepType.NOTIFY, OperationCode = purpose, SequenceNo = sequence };

    /// <summary>Puts <paramref name="step"/> into task <paramref name="taskKey"/> right after <paramref name="afterKey"/>.</summary>
    private static WorkflowDefinitionModel With(string taskKey, string? afterKey, WorkflowStepModel step)
    {
        var model = InternalRelocationWorkflowFactory.CreatePublishable();
        var task = model.Tasks.Single(t => t.TaskKey == taskKey);
        var after = afterKey is null ? 0 : task.Steps.Single(s => s.StepKey == afterKey).SequenceNo;
        foreach (var s in task.Steps.Where(s => s.SequenceNo > after))
        {
            s.SequenceNo++;
        }

        step.SequenceNo = after + 1;
        task.Steps.Add(step);
        return model;
    }

    private static string Errors(WorkflowDefinitionValidationResult r) =>
        string.Join("; ", r.Errors.Select(e => $"{e.Path}: {e.Message}"));

    [Fact]
    public void The_catalog_has_exactly_the_four_v1_sentences()
    {
        Assert.Equal("1", NotifyPurposeCatalog.CatalogVersion);
        Assert.Equal("en-US", NotifyPurposeCatalog.Locale);
        Assert.Equal(
            new Dictionary<string, string>
            {
                ["PICKUP"] = "I have arrived at the pickup point. Please load the containers onto the robot.",
                ["DROPOFF"] = "I have arrived at the delivery point. Please unload the containers from the robot.",
                ["QUALITY_INSPECTION"] = "I have arrived at the quality inspection point.",
                ["JOB_COMPLETED"] = "I have completed the job."
            },
            NotifyPurposeCatalog.All.ToDictionary(p => p.Code, p => p.Text));
        Assert.Equal(
            NotifyPurposeCatalog.All.Select(p => p.Code).Order(),
            StepTypeRegistry.Get(StepType.NOTIFY).Operations.Select(o => o.Code).Order());
        Assert.All(StepTypeRegistry.Get(StepType.NOTIFY).Operations, o => Assert.Empty(o.Inputs));
    }

    [Theory]
    [InlineData("PICKUP", ExecutionScope.ONCE_PER_STOP)]
    [InlineData("DROPOFF", ExecutionScope.ONCE_PER_STOP)]
    [InlineData("QUALITY_INSPECTION", ExecutionScope.ONCE_PER_JOB)]
    [InlineData("JOB_COMPLETED", ExecutionScope.ONCE_PER_JOB)]
    public void Each_purpose_has_its_execution_scope(string purpose, ExecutionScope scope)
    {
        Assert.True(OperationExecutionScopeCatalog.TryGet(StepType.NOTIFY, purpose, out var def));
        Assert.Equal(scope, def.Scope);
    }

    [Fact]
    public void Pickup_and_dropoff_announcements_after_their_move_publish()
    {
        var model = With("PICKUP", "MOVE_PICKUP", Notify("SAY_PICKUP", "PICKUP", 0));
        var delivery = model.Tasks.Single(t => t.TaskKey == "DELIVERY");
        foreach (var s in delivery.Steps.Where(s => s.SequenceNo > 1)) s.SequenceNo++;
        delivery.Steps.Add(Notify("SAY_DROPOFF", "DROPOFF", 2));

        var result = WorkflowDefinitionValidator.ValidateForPublish(model);

        Assert.True(result.IsValid, Errors(result));
    }

    [Fact]
    public void A_pickup_announcement_before_the_robot_arrives_is_refused()
    {
        var model = With("PICKUP", null, Notify("SAY_PICKUP", "PICKUP", 0));

        var result = WorkflowDefinitionValidator.ValidateForPublish(model);

        Assert.Contains(result.Errors, e => e.Message.Contains("must come after MOVE.PICKUP", StringComparison.Ordinal));
    }

    [Fact]
    public void A_dropoff_announcement_in_the_pickup_task_is_refused()
    {
        var model = With("PICKUP", "MOVE_PICKUP", Notify("SAY_DROPOFF", "DROPOFF", 0));

        Assert.False(WorkflowDefinitionValidator.ValidateForPublish(model).IsValid);
    }

    [Fact]
    public void Job_completed_publishes_only_as_the_last_step_in_a_closing_task()
    {
        var model = InternalRelocationWorkflowFactory.CreatePublishable();
        model.Tasks.Add(new WorkflowTaskModel
        {
            TaskKey = "CLOSE",
            Name = "Close",
            SequenceNo = 3,
            Steps = [Notify("SAY_DONE", "JOB_COMPLETED", 1)]
        });
        var ok = WorkflowDefinitionValidator.ValidateForPublish(model);
        Assert.True(ok.IsValid, Errors(ok));

        // At the end of the delivery task it would be said before the per-container handovers run.
        var inDelivery = With("DELIVERY", "DROPOFF_CONFIRM", Notify("SAY_DONE", "JOB_COMPLETED", 0));
        Assert.Contains(WorkflowDefinitionValidator.ValidateForPublish(inDelivery).Errors,
            e => e.Message.Contains("JOB_COMPLETED must be the last step", StringComparison.Ordinal));

        var notLast = With("PICKUP", null, Notify("SAY_DONE", "JOB_COMPLETED", 0));
        Assert.False(WorkflowDefinitionValidator.ValidateForPublish(notLast).IsValid);
    }

    [Fact]
    public void An_unknown_purpose_is_refused()
    {
        var model = With("PICKUP", "MOVE_PICKUP", Notify("SAY_HELLO", "HELLO", 0));

        Assert.Contains(WorkflowDefinitionValidator.ValidateForPublish(model).Errors,
            e => e.Message.Contains("not allowed for NOTIFY", StringComparison.Ordinal));
    }
}
