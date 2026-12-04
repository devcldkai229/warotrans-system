using System.Security.Claims;
using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Builder;

namespace WaroTrans.BuildingBlocks.Authorization;

public static class RoleEndpointExtensions
{
    /// <summary>Only accounts whose role is one of <paramref name="roles"/> may call the endpoint.</summary>
    public static TBuilder RequireRoles<TBuilder>(this TBuilder builder, params string[] roles)
        where TBuilder : IEndpointConventionBuilder
    {
        if (roles.Length == 0 || roles.Any(role => !AppRoles.All.Contains(role)))
        {
            throw new ArgumentException($"Unknown or missing role in [{string.Join(',', roles)}].", nameof(roles));
        }

        return builder.RequireAuthorization(new AuthorizeAttribute { Roles = string.Join(',', roles.Distinct()) });
    }
}

public static class RoleClaimsExtensions
{
    /// <summary>
    /// Whether the caller is in one of <paramref name="roles"/>. Asks the identity itself, so it works whatever
    /// claim type the scheme uses for roles (JWT "role" in production, <see cref="ClaimTypes.Role"/> in tests).
    /// </summary>
    public static bool IsIn(this ClaimsPrincipal user, params string[] roles) => roles.Any(user.IsInRole);
}
