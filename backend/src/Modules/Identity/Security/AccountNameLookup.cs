using Microsoft.EntityFrameworkCore;
using WaroTrans.BuildingBlocks.Abstractions;
using WaroTrans.Identity.Enums;
using WaroTrans.Identity.Persistence;

namespace WaroTrans.Identity.Security;

internal sealed class AccountNameLookup(IdentityDbContext db) : IAccountNameLookup
{
    public async Task<IReadOnlyDictionary<Guid, string>> GetNamesAsync(
        IReadOnlyCollection<Guid> accountIds,
        CancellationToken cancellationToken = default)
    {
        if (accountIds.Count == 0)
        {
            return new Dictionary<Guid, string>();
        }

        var accounts = await db.Accounts.AsNoTracking()
            .Where(a => accountIds.Contains(a.Id))
            .Select(a => new { a.Id, a.FullName, a.Username })
            .ToListAsync(cancellationToken);
        return accounts.ToDictionary(a => a.Id, a => string.IsNullOrWhiteSpace(a.FullName) ? a.Username : a.FullName);
    }

    public async Task<AccountFacts?> GetFactsAsync(Guid accountId, CancellationToken cancellationToken = default) =>
        (await FactsAsync(db.Accounts.AsNoTracking().Where(a => a.Id == accountId), cancellationToken)).FirstOrDefault();

    public async Task<IReadOnlyList<AccountFacts>> ListByRoleAsync(string role, CancellationToken cancellationToken = default) =>
        Enum.TryParse<AccountRole>(role, ignoreCase: true, out var parsed)
            ? await FactsAsync(db.Accounts.AsNoTracking().Where(a => a.Role == parsed && a.Status == AccountStatus.ACTIVE), cancellationToken)
            : [];

    private async Task<IReadOnlyList<AccountFacts>> FactsAsync(IQueryable<Entities.Account> query, CancellationToken cancellationToken)
    {
        var accounts = await query.Select(a => new { a.Id, a.FullName, a.Username, a.Role, a.Status }).ToListAsync(cancellationToken);
        var ids = accounts.Select(a => a.Id).ToList();
        var scopes = (await db.TechnicianRobotScopes.AsNoTracking().Where(s => ids.Contains(s.AccountId))
                .Select(s => new { s.AccountId, s.RobotId }).ToListAsync(cancellationToken))
            .GroupBy(s => s.AccountId).ToDictionary(g => g.Key, g => (IReadOnlyList<Guid>)g.Select(s => s.RobotId).ToList());
        return accounts
            .OrderBy(a => string.IsNullOrWhiteSpace(a.FullName) ? a.Username : a.FullName, StringComparer.OrdinalIgnoreCase)
            .Select(a => new AccountFacts(a.Id, string.IsNullOrWhiteSpace(a.FullName) ? a.Username : a.FullName, a.Role.ToString(),
                a.Status == AccountStatus.ACTIVE, scopes.GetValueOrDefault(a.Id) ?? []))
            .ToList();
    }
}
