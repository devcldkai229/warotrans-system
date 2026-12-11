namespace WaroTrans.Identity.Entities;

/// <summary>
/// Failed sign-ins of one username (normalized), known account or not: an unknown name locks exactly like a real one,
/// so a lockout says nothing about which accounts exist. Kept in the database so a Host restart (every deploy) does not
/// reset an attack in progress.
/// </summary>
public sealed class LoginThrottle
{
    /// <summary>SHA-256 hex of the trimmed, upper-cased username: the table never holds what people typed.</summary>
    public string Key { get; set; } = string.Empty;

    public int FailedCount { get; set; }
    public DateTimeOffset WindowStartedAt { get; set; }
    public DateTimeOffset? LockedUntil { get; set; }
    public DateTimeOffset UpdatedAt { get; set; }
}
