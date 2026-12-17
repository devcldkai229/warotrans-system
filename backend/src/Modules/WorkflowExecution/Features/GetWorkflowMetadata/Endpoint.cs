using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Routing;
using WaroTrans.BuildingBlocks.Enums;
using WaroTrans.WorkflowExecution.Enums;
using WaroTrans.WorkflowExecution.Registry;
using WaroTrans.BuildingBlocks.Authorization;

namespace WaroTrans.WorkflowExecution.Features.GetWorkflowMetadata;

public static class GetWorkflowMetadataEndpoint
{
    public static RouteGroupBuilder MapGetWorkflowMetadata(this RouteGroupBuilder group)
    {
        group.MapGet("/metadata/step-types", () =>
        {
            var response = new WorkflowMetadataResponse(
                StepTypeRegistry.Offered.Select(st => new StepTypeMetadataDto(
                    st.StepType.ToString(),
                    st.Description,
                    st.OperationFieldName,
                    st.Operations.Select(op =>
                    {
                        OperationExecutionScopeCatalog.TryGet(st.StepType, op.Code, out var scopeDef);
                        return new OperationMetadataDto(
                            op.Code,
                            op.Description,
                            scopeDef?.Scope.ToString(),
                            scopeDef?.StopActionFilter?.ToString(),
                            op.Inputs.Select(i => new FieldMetadataDto(
                                i.Key,
                                i.DataType.ToString(),
                                i.Required,
                                i.Description,
                                i.AllowedValues)).ToList(),
                            op.Outputs.Select(o => new FieldMetadataDto(
                                o.Key,
                                o.DataType.ToString(),
                                false,
                                o.Description,
                                o.AllowedValues)).ToList(),
                            st.StepType == StepType.NOTIFY && NotifyPurposeCatalog.TryGet(op.Code, out var spoken)
                                ? spoken.Text
                                : null);
                    }).ToList())).ToList(),
                Enum.GetNames<BindingSourceType>(),
                Enum.GetNames<WorkflowVariableSource>(),
                Enum.GetNames<WorkflowDataType>(),
                Enum.GetNames<StepFailurePolicy>(),
                SystemVariableCatalog.All.Select(s => new CatalogFieldDto(
                    s.Key,
                    s.DataType.ToString(),
                    s.Key,
                    s.Description,
                    RequiredCapable: false)).ToList(),
                CurrentMovementCatalog.All.Select(m => new CatalogFieldDto(
                    m.Path,
                    m.DataType.ToString(),
                    m.Label,
                    m.Description,
                    m.IsRequiredCapable)).ToList());

            return Results.Ok(response);
        })
            .RequireRoles(AppRoles.Everyone);

        return group;
    }
}

public sealed record WorkflowMetadataResponse(
    IReadOnlyList<StepTypeMetadataDto> StepTypes,
    IReadOnlyList<string> BindingSources,
    IReadOnlyList<string> VariableSources,
    IReadOnlyList<string> DataTypes,
    IReadOnlyList<string> FailurePolicies,
    IReadOnlyList<CatalogFieldDto> SystemVariables,
    IReadOnlyList<CatalogFieldDto> CurrentMovementFields);

public sealed record StepTypeMetadataDto(
    string StepType,
    string Description,
    string OperationFieldName,
    IReadOnlyList<OperationMetadataDto> Operations);

public sealed record OperationMetadataDto(
    string Code,
    string Description,
    string? ExecutionScope,
    string? StopActionFilter,
    IReadOnlyList<FieldMetadataDto> Inputs,
    IReadOnlyList<FieldMetadataDto> Outputs,
    string? SpokenText = null);

public sealed record FieldMetadataDto(
    string Key,
    string DataType,
    bool Required,
    string Description,
    IReadOnlyList<string>? AllowedValues);

public sealed record CatalogFieldDto(
    string Key,
    string DataType,
    string Label,
    string Description,
    bool RequiredCapable = false);
