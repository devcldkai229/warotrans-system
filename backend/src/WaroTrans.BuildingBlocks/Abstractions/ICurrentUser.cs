using WaroTrans.BuildingBlocks.Authorization;

namespace WaroTrans.BuildingBlocks.Abstractions;

public interface ICurrentUser
{
    Guid? AccountId { get; }
    string? Username { get; }
    string? Role { get; }
    bool IsAuthenticated { get; }

    /// <summary>Whether the caller's role is one of <paramref name="roles"/> (the same rule the endpoints enforce).</summary>
    bool IsIn(params string[] roles) => Role is not null && roles.Contains(Role, StringComparer.Ordinal);

    bool IsAdmin => Role == AppRoles.Admin;
    bool IsStaff => Role == AppRoles.Staff;
    bool IsTechnician => Role == AppRoles.Technician;
}
