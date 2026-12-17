using WaroTrans.WorkflowExecution.Registry;
using WaroTrans.WorkflowExecution.Validation;

namespace WaroTrans.UnitTests.WorkflowExecution.Fixtures;

/// <summary>
/// The fixtures still hold CHECK steps: they model versions published before CHECK and WAIT were retired, which the
/// engine still runs. A workflow saved or published today may not have them, so publish tests take them out.
/// </summary>
public static class RetiredStepTypes
{
    public static WorkflowDefinitionModel WithoutRetiredSteps(this WorkflowDefinitionModel model)
    {
        foreach (var task in model.Tasks)
        {
            task.Steps.RemoveAll(s => StepTypeRegistry.Retired.Contains(s.StepType));
            var sequence = 1;
            foreach (var step in task.Steps.OrderBy(s => s.SequenceNo))
            {
                step.SequenceNo = sequence++;
            }
        }

        return model;
    }
}
