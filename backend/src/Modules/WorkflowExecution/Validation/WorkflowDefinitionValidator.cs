using System.Text.Json;
using WaroTrans.BuildingBlocks.Enums;
using WaroTrans.WorkflowExecution.Contracts;
using WaroTrans.WorkflowExecution.Enums;
using WaroTrans.WorkflowExecution.Registry;
using WaroTrans.WorkflowExecution.ValueObjects;

namespace WaroTrans.WorkflowExecution.Validation;

public static class WorkflowDefinitionValidator
{
    private const int MaxStepAttempts = 20;
    private const int MaxRetryBackoffSeconds = 3600;

    public static WorkflowDefinitionValidationResult ValidateDraft(WorkflowDefinitionModel model)
    {
        var result = new WorkflowDefinitionValidationResult();
        ValidateStructure(model, result, full: false);
        return result;
    }

    public static WorkflowDefinitionValidationResult ValidateForPublish(WorkflowDefinitionModel model)
    {
        var result = new WorkflowDefinitionValidationResult();
        ValidateStructure(model, result, full: true);
        return result;
    }

    private static void ValidateStructure(
        WorkflowDefinitionModel model,
        WorkflowDefinitionValidationResult result,
        bool full)
    {
        if (string.IsNullOrWhiteSpace(model.Code))
        {
            result.Add("code", "Code is required.");
        }

        if (string.IsNullOrWhiteSpace(model.Name))
        {
            result.Add("name", "Name is required.");
        }

        ValidateVariables(model.Variables, result, full);
        ValidateTasks(model, result, full);
    }

    private static void ValidateVariables(
        List<WorkflowVariableDefinition> variables,
        WorkflowDefinitionValidationResult result,
        bool full)
    {
        var seen = new HashSet<string>(StringComparer.Ordinal);
        for (var i = 0; i < variables.Count; i++)
        {
            var path = $"variables[{i}]";
            var variable = variables[i];

            if (string.IsNullOrWhiteSpace(variable.Key))
            {
                result.Add($"{path}.key", "Variable key is required.");
                continue;
            }

            if (!seen.Add(variable.Key))
            {
                result.Add($"{path}.key", $"Duplicate variable key '{variable.Key}'.");
            }

            if (string.IsNullOrWhiteSpace(variable.Name))
            {
                result.Add($"{path}.name", "Variable name is required.");
            }

            if (!Enum.IsDefined(variable.DataType))
            {
                result.Add($"{path}.dataType", $"Unknown data type '{variable.DataType}'.");
            }

            if (variable.Format is not null
                && !(variable.Format is WorkflowVariableDefinition.WaypointFormat or WorkflowVariableDefinition.WaypointGroupFormat
                     && variable.DataType == WorkflowDataType.UUID))
            {
                result.Add($"{path}.format", $"Format '{variable.Format}' is only allowed as WAYPOINT or WAYPOINT_GROUP on a UUID variable.");
            }

            if (!Enum.IsDefined(variable.Source))
            {
                result.Add($"{path}.source", $"Unknown source '{variable.Source}'.");
            }

            if (!full)
            {
                continue;
            }

            switch (variable.Source)
            {
                case WorkflowVariableSource.ADMIN_INPUT:
                    if (variable.ConfiguredValue is null
                        || variable.ConfiguredValue.Value.ValueKind is JsonValueKind.Null or JsonValueKind.Undefined)
                    {
                        // An optional Admin setting may stay empty (e.g. no parking group: any PARK endpoint); a step
                        // input that needs it is checked in ValidateBinding.
                        if (variable.IsRequired)
                        {
                            result.Add($"{path}.configuredValue", "ADMIN_INPUT requires configuredValue.");
                        }
                    }
                    else if (!WorkflowDataTypeCompatibility.TryParse(
                                 variable.ConfiguredValue.Value,
                                 variable.DataType,
                                 out var adminError))
                    {
                        result.Add($"{path}.configuredValue", adminError ?? "Invalid configuredValue type.");
                    }

                    break;

                case WorkflowVariableSource.STAFF_INPUT:
                    if (HasJsonValue(variable.ConfiguredValue))
                    {
                        result.Add($"{path}.configuredValue", "STAFF_INPUT must not have configuredValue.");
                    }

                    break;

                case WorkflowVariableSource.SYSTEM_VALUE:
                    if (!SystemVariableCatalog.TryGet(variable.Key, out var systemDef))
                    {
                        result.Add($"{path}.key", $"Unknown SYSTEM_VALUE key '{variable.Key}'.");
                    }
                    else if (systemDef.DataType != variable.DataType)
                    {
                        result.Add(
                            $"{path}.dataType",
                            $"SYSTEM_VALUE '{variable.Key}' must be {systemDef.DataType}.");
                    }

                    if (HasJsonValue(variable.ConfiguredValue))
                    {
                        result.Add($"{path}.configuredValue", "SYSTEM_VALUE must not have configuredValue.");
                    }

                    break;
            }

            if (HasJsonValue(variable.DefaultValue)
                && !WorkflowDataTypeCompatibility.TryParse(
                    variable.DefaultValue!.Value,
                    variable.DataType,
                    out var defaultError))
            {
                result.Add($"{path}.defaultValue", defaultError ?? "Invalid defaultValue type.");
            }
        }
    }

    private static bool HasJsonValue(JsonElement? value) =>
        value is { } el && el.ValueKind is not JsonValueKind.Null and not JsonValueKind.Undefined;

    private static void ValidateTasks(
        WorkflowDefinitionModel model,
        WorkflowDefinitionValidationResult result,
        bool full)
    {
        var taskKeys = new HashSet<string>(StringComparer.Ordinal);
        var globalStepKeys = new HashSet<string>(StringComparer.Ordinal);
        var stepIndex = BuildStepExecutionIndex(model.Tasks);

        for (var ti = 0; ti < model.Tasks.Count; ti++)
        {
            var task = model.Tasks[ti];
            var taskPath = $"tasks[{ti}]";

            if (string.IsNullOrWhiteSpace(task.TaskKey))
            {
                result.Add($"{taskPath}.taskKey", "Task key is required.");
            }
            else if (!taskKeys.Add(task.TaskKey))
            {
                result.Add($"{taskPath}.taskKey", $"Duplicate task key '{task.TaskKey}'.");
            }

            if (string.IsNullOrWhiteSpace(task.Name))
            {
                result.Add($"{taskPath}.name", "Task name is required.");
            }

            if (task.RunCondition is { } cond)
            {
                if (string.IsNullOrWhiteSpace(cond.VariableKey))
                {
                    result.Add($"{taskPath}.runCondition.variableKey", "Run condition variableKey is required.");
                }
                else
                {
                    var condVar = model.Variables.FirstOrDefault(v => v.Key == cond.VariableKey);
                    if (condVar is null)
                    {
                        result.Add($"{taskPath}.runCondition.variableKey",
                            $"Run condition variable '{cond.VariableKey}' does not exist.");
                    }
                    else if (condVar.DataType != WorkflowDataType.BOOLEAN)
                    {
                        result.Add($"{taskPath}.runCondition.variableKey",
                            $"Run condition variable '{cond.VariableKey}' must have dataType BOOLEAN.");
                    }
                }
            }

            JobStopAction? taskAffinity = null;
            if (full)
            {
                taskAffinity = OperationExecutionScopeCatalog.ResolveTaskAffinity(
                    task.Steps.Select(s => (s.StepType, s.OperationCode)));

                // A task runs at the pickups or at the drop-offs, never both. This used to be caught only through a
                // CHECK.ENDPOINT_AVAILABLE in the task; with CHECK retired it is a rule of its own.
                var stopActions = task.Steps
                    .Select(s => OperationExecutionScopeCatalog.TryGet(s.StepType, s.OperationCode ?? string.Empty, out var d) ? d.StopActionFilter : null)
                    .OfType<JobStopAction>()
                    .Distinct()
                    .ToList();
                if (stopActions.Count > 1)
                {
                    result.Add(
                        $"{taskPath}.steps",
                        $"Task '{task.TaskKey}' mixes pickup and drop-off steps: a task needs one resolvable PICKUP/DROPOFF affinity (mixed affinity tasks are invalid).");
                }
            }

            for (var si = 0; si < task.Steps.Count; si++)
            {
                var step = task.Steps[si];
                var stepPath = $"{taskPath}.steps[{si}]";

                if (!string.IsNullOrWhiteSpace(step.StepKey) && !globalStepKeys.Add(step.StepKey))
                {
                    result.Add($"{stepPath}.stepKey", $"Duplicate step key '{step.StepKey}' within workflow.");
                }

                ValidateStep(step, stepPath, model.Variables, stepIndex, result, full, taskAffinity);
            }
        }

        if (full && model.Tasks.Count == 0)
        {
            result.Add("tasks", "Published workflow must have at least one task.");
        }

        if (full)
        {
            ValidateNotifyPlacement(model, result);
        }
    }

    /// <summary>
    /// NOTIFY speaks a fixed sentence ("I have arrived at ...", "I have completed the job"), so it may only stand
    /// where that sentence is true: after the robot reached that place, and the job sentence at the very end.
    /// </summary>
    private static void ValidateNotifyPlacement(WorkflowDefinitionModel model, WorkflowDefinitionValidationResult result)
    {
        // Runtime order is SequenceNo (JobRuntimeProvisioner), not list position.
        var tasks = model.Tasks.OrderBy(t => t.SequenceNo).ToList();
        var lastTask = tasks.Count - 1;
        var jobCompletedCount = 0;

        for (var ti = 0; ti < tasks.Count; ti++)
        {
            var steps = tasks[ti].Steps.OrderBy(s => s.SequenceNo).ToList();
            var seen = new HashSet<string>(StringComparer.Ordinal);
            var taskHasStopSteps = steps.Any(s =>
                OperationExecutionScopeCatalog.TryGet(s.StepType, s.OperationCode ?? string.Empty, out var d)
                && d.Scope is not ExecutionScope.ONCE_PER_JOB);

            for (var si = 0; si < steps.Count; si++)
            {
                var step = steps[si];
                if (step.StepType != StepType.NOTIFY || !NotifyPurposeCatalog.TryGet(step.OperationCode, out var purpose))
                {
                    continue;
                }

                var path = $"tasks[{model.Tasks.IndexOf(tasks[ti])}].steps[{tasks[ti].Steps.IndexOf(step)}].operationCode";
                if (!seen.Add(purpose.Code))
                {
                    result.Add(path, $"NOTIFY.{purpose.Code} appears more than once in this task.");
                }

                var earlier = steps.Take(si).ToList();
                switch (purpose.Code)
                {
                    case NotifyPurposeCatalog.Pickup:
                    case NotifyPurposeCatalog.Dropoff:
                        if (!earlier.Any(s => s.StepType == StepType.MOVE && s.OperationCode == purpose.Code))
                        {
                            result.Add(path, $"NOTIFY.{purpose.Code} must come after MOVE.{purpose.Code} in the same task.");
                        }

                        break;

                    case NotifyPurposeCatalog.QualityInspection:
                        if (taskHasStopSteps)
                        {
                            result.Add(path, "NOTIFY.QUALITY_INSPECTION must be in a task without pickup/dropoff steps.");
                        }
                        else if (!earlier.Any(s => s.StepType == StepType.MOVE))
                        {
                            result.Add(path, "NOTIFY.QUALITY_INSPECTION must come after the MOVE to the inspection point in the same task.");
                        }

                        break;

                    case NotifyPurposeCatalog.JobCompleted:
                        jobCompletedCount++;
                        if (ti != lastTask || si != steps.Count - 1 || taskHasStopSteps)
                        {
                            result.Add(path, "NOTIFY.JOB_COMPLETED must be the last step of the last task, in a task without pickup/dropoff steps.");
                        }

                        break;
                }
            }
        }

        if (jobCompletedCount > 1)
        {
            result.Add("tasks", "NOTIFY.JOB_COMPLETED may appear only once.");
        }
    }

    private static void ValidateStep(
        WorkflowStepModel step,
        string stepPath,
        List<WorkflowVariableDefinition> variables,
        IReadOnlyDictionary<string, (int TaskSeq, int StepSeq, StepType StepType, string OperationCode)> stepIndex,
        WorkflowDefinitionValidationResult result,
        bool full,
        JobStopAction? taskAffinity)
    {
        if (string.IsNullOrWhiteSpace(step.StepKey))
        {
            result.Add($"{stepPath}.stepKey", "Step key is required.");
        }

        if (string.IsNullOrWhiteSpace(step.Name))
        {
            result.Add($"{stepPath}.name", "Step name is required.");
        }

        if (!Enum.IsDefined(step.StepType))
        {
            result.Add($"{stepPath}.stepType", $"Unknown StepType '{step.StepType}'.");
            return;
        }

        // CHECK and WAIT are retired (2026-12-17): what they checked the engine checks on every Job anyway (dispatch,
        // every MOVE, traffic, the cancellation), so a workflow no longer carries them. Versions published before still run.
        if (StepTypeRegistry.Retired.Contains(step.StepType))
        {
            result.Add($"{stepPath}.stepType", $"{step.StepType} steps are no longer used: remove this step.");
            return;
        }

        if (!Enum.IsDefined(step.OnFailure))
        {
            result.Add($"{stepPath}.onFailure", $"Unknown failure policy '{step.OnFailure}'.");
        }

        if (!full)
        {
            return;
        }

        if (string.IsNullOrWhiteSpace(step.OperationCode))
        {
            result.Add($"{stepPath}.operationCode", "Operation code is required.");
            return;
        }

        if (!StepTypeRegistry.TryGetOperation(step.StepType, step.OperationCode, out var operation))
        {
            result.Add(
                $"{stepPath}.operationCode",
                $"Operation '{step.OperationCode}' is not allowed for {step.StepType}.");
            return;
        }

        if (step.MaxAttempts is < 1 or > MaxStepAttempts)
        {
            result.Add($"{stepPath}.maxAttempts", $"maxAttempts must be between 1 and {MaxStepAttempts}.");
        }

        if (step.RetryBackoffSeconds is < 0 or > MaxRetryBackoffSeconds)
        {
            result.Add($"{stepPath}.retryBackoffSeconds", $"retryBackoffSeconds must be between 0 and {MaxRetryBackoffSeconds}.");
        }

        if (step.TimeoutSeconds < 0)
        {
            result.Add($"{stepPath}.timeoutSeconds", "timeoutSeconds cannot be negative.");
        }

        if (!OperationExecutionScopeCatalog.TryGet(step.StepType, step.OperationCode, out var scopeDef))
        {
            result.Add(
                $"{stepPath}.operationCode",
                $"No execution scope registered for {step.StepType}.{step.OperationCode}.");
            return;
        }

        var resolvedStopAction = OperationExecutionScopeCatalog.TryResolveStopAction(scopeDef, taskAffinity);
        if (scopeDef.Scope is ExecutionScope.ONCE_PER_STOP or ExecutionScope.PER_CONTAINER_AT_STOP
            && resolvedStopAction is null)
        {
            result.Add(
                $"{stepPath}.operationCode",
                $"Stop-scoped step '{step.StepKey}' ({step.StepType}.{step.OperationCode}) requires a resolvable PICKUP/DROPOFF affinity (mixed affinity tasks are invalid).");
        }

        foreach (var binding in step.InputBindings)
        {
            var inputDef = operation.Inputs.FirstOrDefault(i =>
                string.Equals(i.Key, binding.Key, StringComparison.Ordinal));
            if (inputDef is null)
            {
                result.Add(
                    $"{stepPath}.inputBindings.{binding.Key}",
                    $"Input '{binding.Key}' is not defined for {step.StepType}/{step.OperationCode}.");
                continue;
            }

            ValidateBinding(
                binding.Key,
                binding.Value,
                inputDef,
                $"{stepPath}.inputBindings.{binding.Key}",
                variables,
                step,
                stepIndex,
                result,
                scopeDef,
                resolvedStopAction,
                full);
        }

        foreach (var required in operation.Inputs.Where(i => i.Required))
        {
            if (!step.InputBindings.ContainsKey(required.Key))
            {
                result.Add(
                    $"{stepPath}.inputBindings.{required.Key}",
                    $"Required input '{required.Key}' is missing a binding.");
            }
        }
    }

    private static void ValidateBinding(
        string inputKey,
        StepInputBinding binding,
        InputDefinition inputDef,
        string path,
        List<WorkflowVariableDefinition> variables,
        WorkflowStepModel currentStep,
        IReadOnlyDictionary<string, (int TaskSeq, int StepSeq, StepType StepType, string OperationCode)> stepIndex,
        WorkflowDefinitionValidationResult result,
        OperationExecutionScopeDefinition scopeDef,
        JobStopAction? resolvedStopAction,
        bool full = false)
    {
        if (!Enum.IsDefined(binding.SourceType))
        {
            result.Add($"{path}.sourceType", $"Unknown binding source '{binding.SourceType}'.");
            return;
        }

        switch (binding.SourceType)
        {
            case BindingSourceType.WORKFLOW_VAR:
            {
                if (string.IsNullOrWhiteSpace(binding.SourceReference))
                {
                    result.Add($"{path}.sourceReference", "WORKFLOW_VAR requires sourceReference.");
                    break;
                }

                var variable = variables.FirstOrDefault(v =>
                    string.Equals(v.Key, binding.SourceReference, StringComparison.Ordinal));
                if (variable is null)
                {
                    result.Add($"{path}.sourceReference", $"Unknown variable '{binding.SourceReference}'.");
                    break;
                }

                if (!WorkflowDataTypeCompatibility.AreCompatible(variable.DataType, inputDef.DataType))
                {
                    result.Add(
                        path,
                        $"Variable '{variable.Key}' type {variable.DataType} is incompatible with input {inputDef.DataType}.");
                }

                if (full && inputDef.Required && variable.Source == WorkflowVariableSource.ADMIN_INPUT && !HasJsonValue(variable.ConfiguredValue))
                {
                    result.Add(path, $"ADMIN_INPUT '{variable.Key}' is empty but required input '{inputKey}' uses it: set its value.");
                }

                break;
            }

            case BindingSourceType.CURRENT_MOVEMENT:
            {
                if (string.IsNullOrWhiteSpace(binding.SourceReference))
                {
                    result.Add($"{path}.sourceReference", "CURRENT_MOVEMENT requires sourceReference path.");
                    break;
                }

                if (!CurrentMovementCatalog.TryGet(binding.SourceReference, out var field))
                {
                    result.Add($"{path}.sourceReference", $"Unknown CURRENT_MOVEMENT path '{binding.SourceReference}'.");
                    break;
                }

                if (!WorkflowDataTypeCompatibility.AreCompatible(field.DataType, inputDef.DataType))
                {
                    result.Add(
                        path,
                        $"CURRENT_MOVEMENT '{field.Path}' type {field.DataType} is incompatible with input {inputDef.DataType}.");
                }

                if (inputDef.Required && !field.IsRequiredCapable)
                {
                    result.Add(
                        path,
                        $"CURRENT_MOVEMENT '{field.Path}' cannot bind to required input '{inputKey}' (optional-only path).");
                }

                if (scopeDef.Scope == ExecutionScope.ONCE_PER_JOB)
                {
                    result.Add(
                        path,
                        $"CURRENT_MOVEMENT '{field.Path}' cannot bind on ONCE_PER_JOB step '{currentStep.StepKey}'.");
                }
                else if (resolvedStopAction is not null
                         && !field.IsAvailableAt(scopeDef.Scope, resolvedStopAction))
                {
                    result.Add(
                        path,
                        $"CURRENT_MOVEMENT '{field.Path}' is not available at {scopeDef.Scope} with stop action {resolvedStopAction}.");
                }

                break;
            }

            case BindingSourceType.CONSTANT:
            {
                if (binding.ConstantValue is null
                    || binding.ConstantValue.Value.ValueKind is JsonValueKind.Null or JsonValueKind.Undefined)
                {
                    result.Add($"{path}.constantValue", "CONSTANT requires constantValue.");
                    break;
                }

                if (!WorkflowDataTypeCompatibility.TryParse(
                        binding.ConstantValue.Value,
                        inputDef.DataType,
                        out var parseError))
                {
                    result.Add($"{path}.constantValue", parseError ?? "Invalid constantValue type.");
                    break;
                }

                if (!WorkflowDataTypeCompatibility.IsAllowedValue(binding.ConstantValue.Value, inputDef.AllowedValues))
                {
                    result.Add(
                        $"{path}.constantValue",
                        $"constantValue is not in allowed values for '{inputKey}'.");
                }

                break;
            }

            case BindingSourceType.STEP_OUTPUT:
            {
                if (string.IsNullOrWhiteSpace(binding.SourceReference))
                {
                    result.Add($"{path}.sourceReference", "STEP_OUTPUT requires sourceReference (stepKey).");
                    break;
                }

                if (string.IsNullOrWhiteSpace(binding.OutputKey))
                {
                    result.Add($"{path}.outputKey", "STEP_OUTPUT requires outputKey.");
                    break;
                }

                if (!stepIndex.TryGetValue(binding.SourceReference, out var sourceStep))
                {
                    result.Add($"{path}.sourceReference", $"Unknown step '{binding.SourceReference}'.");
                    break;
                }

                if (!stepIndex.TryGetValue(currentStep.StepKey, out var current))
                {
                    result.Add(path, "Current step is not indexed for STEP_OUTPUT validation.");
                    break;
                }

                if (sourceStep.TaskSeq > current.TaskSeq
                    || (sourceStep.TaskSeq == current.TaskSeq && sourceStep.StepSeq >= current.StepSeq))
                {
                    result.Add(
                        path,
                        $"STEP_OUTPUT '{binding.SourceReference}.{binding.OutputKey}' must reference an earlier step.");
                    break;
                }

                var output = StepTypeRegistry.FindOutput(
                    sourceStep.StepType,
                    sourceStep.OperationCode,
                    binding.OutputKey);
                if (output is null)
                {
                    result.Add(
                        $"{path}.outputKey",
                        $"Output '{binding.OutputKey}' is not defined on step '{binding.SourceReference}'.");
                    break;
                }

                if (!WorkflowDataTypeCompatibility.AreCompatible(output.DataType, inputDef.DataType))
                {
                    result.Add(
                        path,
                        $"STEP_OUTPUT '{binding.OutputKey}' type {output.DataType} is incompatible with input {inputDef.DataType}.");
                }

                break;
            }
        }
    }

    private static Dictionary<string, (int TaskSeq, int StepSeq, StepType StepType, string OperationCode)>
        BuildStepExecutionIndex(List<WorkflowTaskModel> tasks)
    {
        var map = new Dictionary<string, (int, int, StepType, string)>(StringComparer.Ordinal);
        foreach (var task in tasks.OrderBy(t => t.SequenceNo))
        {
            foreach (var step in task.Steps.OrderBy(s => s.SequenceNo))
            {
                if (string.IsNullOrWhiteSpace(step.StepKey))
                {
                    continue;
                }

                // First wins; duplicates caught per-task; cross-task duplicates overwrite then validator may miss —
                // enforce uniqueness here by skipping if already present is wrong; store and let caller check.
                map[step.StepKey] = (task.SequenceNo, step.SequenceNo, step.StepType, step.OperationCode);
            }
        }

        return map;
    }
}
