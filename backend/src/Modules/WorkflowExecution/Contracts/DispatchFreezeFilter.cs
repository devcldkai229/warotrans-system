namespace WaroTrans.WorkflowExecution.Contracts;

/// <summary>Refuses an endpoint (creating or starting work) with 409 dispatch_frozen while the freeze is on.</summary>
public sealed class DispatchFreezeFilter(IDispatchFreeze freeze) : Microsoft.AspNetCore.Http.IEndpointFilter
{
    public const string Code = "dispatch_frozen";

    public async ValueTask<object?> InvokeAsync(
        Microsoft.AspNetCore.Http.EndpointFilterInvocationContext context,
        Microsoft.AspNetCore.Http.EndpointFilterDelegate next)
    {
        var state = await freeze.GetAsync(context.HttpContext.RequestAborted);
        if (state.Frozen)
        {
            return Microsoft.AspNetCore.Http.Results.Problem(
                statusCode: Microsoft.AspNetCore.Http.StatusCodes.Status409Conflict,
                title: Code,
                detail: "The system is frozen for maintenance: no new work is created or started until an operator lifts the freeze.",
                extensions: new Dictionary<string, object?> { ["code"] = Code });
        }

        return await next(context);
    }
}
