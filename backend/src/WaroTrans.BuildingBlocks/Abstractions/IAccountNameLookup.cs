namespace WaroTrans.BuildingBlocks.Abstractions;

/// <summary>What other modules may know of an account: its name, role, whether it may sign in, and (Technician) its robots.</summary>
/// <param name="RobotIds">The robots a Technician is assigned to; empty for the other roles (they see every robot).</param>
public sealed record AccountFacts(Guid Id, string Name, string Role, bool Active, IReadOnlyList<Guid> RobotIds);

/// <summary>Implemented by Identity: display names for the account ids other modules store as scalars (BOTH-06).</summary>
public interface IAccountNameLookup
{
    /// <returns>Name by account id; an account that no longer exists is simply missing.</returns>
    Task<IReadOnlyDictionary<Guid, string>> GetNamesAsync(
        IReadOnlyCollection<Guid> accountIds,
        CancellationToken cancellationToken = default);

    /// <summary>One account, for assigning people to work (role, active, robots); null when it does not exist.</summary>
    Task<AccountFacts?> GetFactsAsync(Guid accountId, CancellationToken cancellationToken = default) =>
        Task.FromResult<AccountFacts?>(null);

    /// <summary>Active accounts of a role (for pickers such as "assign a technician").</summary>
    Task<IReadOnlyList<AccountFacts>> ListByRoleAsync(string role, CancellationToken cancellationToken = default) =>
        Task.FromResult<IReadOnlyList<AccountFacts>>([]);
}
