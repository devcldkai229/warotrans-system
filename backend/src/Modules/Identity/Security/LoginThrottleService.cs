using System.Security.Cryptography;
using System.Text;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Options;
using WaroTrans.Identity.Entities;
using WaroTrans.Identity.Persistence;

namespace WaroTrans.Identity.Security;

/// <summary>
/// Account lockout: <see cref="LoginProtectionOptions.MaxFailures"/> failed sign-ins of a username within the window
/// lock it for <see cref="LoginProtectionOptions.LockoutMinutes"/>. The lock ends by itself; a successful sign-in clears
/// the count and an Admin password reset unlocks at once. Unknown usernames are counted the same way.
/// </summary>
internal sealed class LoginThrottleService(
    IdentityDbContext dbContext,
    IOptions<LoginProtectionOptions> options,
    TimeProvider timeProvider,
    ILogger<LoginThrottleService> logger)
{
    public static string KeyOf(string username) =>
        Convert.ToHexStringLower(SHA256.HashData(Encoding.UTF8.GetBytes(username.Trim().ToUpperInvariant())));

    /// <summary>When the username is locked now, the time the lock ends; otherwise null.</summary>
    public async Task<DateTimeOffset?> LockedUntilAsync(string username, CancellationToken cancellationToken)
    {
        var key = KeyOf(username);
        var row = await dbContext.Set<LoginThrottle>().AsNoTracking().SingleOrDefaultAsync(x => x.Key == key, cancellationToken);
        var now = timeProvider.GetUtcNow();
        return row?.LockedUntil is { } until && until > now ? until : null;
    }

    /// <summary>Counts one failure; true when this failure locked the username.</summary>
    public async Task<bool> RecordFailureAsync(string username, CancellationToken cancellationToken)
    {
        var o = options.Value;
        var key = KeyOf(username);
        var now = timeProvider.GetUtcNow();
        var window = TimeSpan.FromMinutes(Math.Max(1, o.FailureWindowMinutes));
        var set = dbContext.Set<LoginThrottle>();
        var row = await set.SingleOrDefaultAsync(x => x.Key == key, cancellationToken);
        if (row is null)
        {
            row = new LoginThrottle { Key = key, FailedCount = 0, WindowStartedAt = now };
            set.Add(row);
        }

        if (now - row.WindowStartedAt > window || row.LockedUntil is { } ended && ended <= now)
        {
            row.FailedCount = 0;
            row.WindowStartedAt = now;
            row.LockedUntil = null;
        }

        row.FailedCount++;
        row.UpdatedAt = now;
        var locked = false;
        if (o.MaxFailures > 0 && row.FailedCount >= o.MaxFailures && row.LockedUntil is null)
        {
            row.LockedUntil = now.AddMinutes(Math.Max(1, o.LockoutMinutes));
            locked = true;
        }

        try
        {
            await dbContext.SaveChangesAsync(cancellationToken);
        }
        catch (DbUpdateException ex)
        {
            // Two failures of the same new name at once: the other one inserted the row. The per-viewer rate limit
            // still bounds the attempts; the next failure counts on the existing row.
            logger.LogDebug(ex, "Login throttle row raced");
            dbContext.ChangeTracker.Clear();
        }

        if (locked)
        {
            // The key (a hash) only: what was typed as a username may be a password typed in the wrong box.
            logger.LogWarning("Sign-in locked for {LockMinutes} min after {Failures} failures (username key {Key})",
                o.LockoutMinutes, row.FailedCount, key[..12]);
        }

        return locked;
    }

    public async Task ClearAsync(string username, CancellationToken cancellationToken)
    {
        var key = KeyOf(username);
        await dbContext.Set<LoginThrottle>().Where(x => x.Key == key).ExecuteDeleteAsync(cancellationToken);
    }

    /// <summary>Drops rows untouched for a day whose lock (if any) has ended.</summary>
    public async Task PruneAsync(CancellationToken cancellationToken)
    {
        var now = timeProvider.GetUtcNow();
        var before = now.AddDays(-1);
        await dbContext.Set<LoginThrottle>()
            .Where(x => x.UpdatedAt < before && (x.LockedUntil == null || x.LockedUntil < now))
            .ExecuteDeleteAsync(cancellationToken);
    }
}
