using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.Logging.Abstractions;
using Microsoft.Extensions.Options;
using WaroTrans.Identity.Entities;
using WaroTrans.Identity.Persistence;
using WaroTrans.Identity.Security;

namespace WaroTrans.UnitTests.Identity;

/// <summary>Account lockout (S1): 10 failures in 15 minutes lock a username for 15 minutes; the lock ends by itself.</summary>
public sealed class LoginThrottleServiceTests
{
    private sealed class Clock : TimeProvider
    {
        public DateTimeOffset Now { get; set; } = new(2026, 12, 8, 9, 0, 0, TimeSpan.Zero);

        public override DateTimeOffset GetUtcNow() => Now;
    }

    private readonly Clock _clock = new();
    private readonly IdentityDbContext _db = new(new DbContextOptionsBuilder<IdentityDbContext>()
        .UseInMemoryDatabase(Guid.NewGuid().ToString()).Options);

    private LoginThrottleService Service(LoginProtectionOptions? options = null) =>
        new(_db, Options.Create(options ?? new LoginProtectionOptions()), _clock, NullLogger<LoginThrottleService>.Instance);

    private async Task<bool> FailTimes(LoginThrottleService service, string username, int times)
    {
        var locked = false;
        for (var i = 0; i < times; i++)
        {
            locked = await service.RecordFailureAsync(username, CancellationToken.None);
        }

        return locked;
    }

    [Fact]
    public async Task Nine_failures_do_not_lock_the_tenth_does()
    {
        var service = Service();
        Assert.False(await FailTimes(service, "staff01", 9));
        Assert.Null(await service.LockedUntilAsync("staff01", CancellationToken.None));

        Assert.True(await service.RecordFailureAsync("staff01", CancellationToken.None));
        Assert.Equal(_clock.Now.AddMinutes(15), await service.LockedUntilAsync("staff01", CancellationToken.None));
    }

    [Fact]
    public async Task The_lock_expires_by_itself_and_counting_starts_again()
    {
        var service = Service();
        await FailTimes(service, "staff01", 10);

        _clock.Now = _clock.Now.AddMinutes(15).AddSeconds(1);
        Assert.Null(await service.LockedUntilAsync("staff01", CancellationToken.None));

        // One more failure after the lock ended: a fresh window, not an immediate re-lock.
        Assert.False(await service.RecordFailureAsync("staff01", CancellationToken.None));
        Assert.Null(await service.LockedUntilAsync("staff01", CancellationToken.None));
    }

    [Fact]
    public async Task Failures_spread_beyond_the_window_never_lock()
    {
        var service = Service();
        for (var i = 0; i < 30; i++)
        {
            Assert.False(await service.RecordFailureAsync("staff01", CancellationToken.None));
            _clock.Now = _clock.Now.AddMinutes(2); // 8 failures per 16 minutes
        }
    }

    [Fact]
    public async Task Usernames_are_matched_case_and_space_insensitively()
    {
        var service = Service();
        await FailTimes(service, "Staff01", 5);
        await FailTimes(service, " STAFF01 ", 5);
        Assert.NotNull(await service.LockedUntilAsync("staff01", CancellationToken.None));
    }

    [Fact]
    public async Task Unknown_and_known_usernames_lock_the_same_way()
    {
        // The login handler counts a failure for a name that has no account as well: a 429 after ten tries says
        // nothing about whether the account exists.
        var service = Service();
        Assert.True(await FailTimes(service, "nobody-has-this-name", 10));
        Assert.NotNull(await service.LockedUntilAsync("nobody-has-this-name", CancellationToken.None));
    }

    [Fact]
    public async Task One_locked_username_does_not_lock_another()
    {
        var service = Service();
        await FailTimes(service, "staff01", 10);
        Assert.Null(await service.LockedUntilAsync("staff02", CancellationToken.None));
    }

    [Fact]
    public async Task The_stored_key_is_a_hash_not_the_username()
    {
        var service = Service();
        await service.RecordFailureAsync("staff01", CancellationToken.None);
        var row = await _db.Set<LoginThrottle>().SingleAsync();
        Assert.DoesNotContain("staff01", row.Key, StringComparison.OrdinalIgnoreCase);
        Assert.Equal(64, row.Key.Length);
        Assert.Equal(LoginThrottleService.KeyOf("STAFF01"), row.Key);
    }

    [Fact]
    public async Task Max_failures_zero_turns_lockout_off()
    {
        var service = Service(new LoginProtectionOptions { MaxFailures = 0 });
        Assert.False(await FailTimes(service, "staff01", 50));
        Assert.Null(await service.LockedUntilAsync("staff01", CancellationToken.None));
    }
}
