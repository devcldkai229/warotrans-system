namespace WaroTrans.BuildingBlocks.Authorization;

/// <summary>
/// The three roles of an account, as they travel in the access token (must match Identity's <c>AccountRole</c>).
/// A role is all there is: what a role sees on its screens is what it may do, checked again on every endpoint.
/// </summary>
public static class AppRoles
{
    /// <summary>Supervises: accounts, maps, workflows, settings, and the exceptions nobody else may decide.</summary>
    public const string Admin = "ADMIN";

    /// <summary>Warehouse floor: goods, transport requests, handovers, and the cargo of a failed robot.</summary>
    public const string Staff = "STAFF";

    /// <summary>Diagnoses, stops and drives the robots assigned to the account; no warehouse or account rights.</summary>
    public const string Technician = "TECHNICIAN";

    public static IReadOnlyList<string> All { get; } = [Admin, Staff, Technician];

    /// <summary>Every signed-in role.</summary>
    public static readonly string[] Everyone = [Admin, Staff, Technician];

    /// <summary>The warehouse floor and its supervisor.</summary>
    public static readonly string[] AdminOrStaff = [Admin, Staff];

    /// <summary>The robot side and its supervisor.</summary>
    public static readonly string[] AdminOrTechnician = [Admin, Technician];

    /// <summary>Only a Technician is limited to the robots assigned to the account (IRobotAccessScope).</summary>
    public static bool IsRobotScoped(string role) => role == Technician;
}
