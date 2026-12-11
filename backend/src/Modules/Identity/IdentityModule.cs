using FluentValidation;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Identity;
using Microsoft.AspNetCore.Routing;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Options;
using System.Threading.RateLimiting;
using WaroTrans.BuildingBlocks.Http;
using WaroTrans.BuildingBlocks.Authorization;
using WaroTrans.Identity.Entities;
using WaroTrans.Identity.Features.ChangeAccountStatus;
using WaroTrans.Identity.Features.ChangeOwnPassword;
using WaroTrans.Identity.Features.CreateAccount;
using WaroTrans.Identity.Features.GetAccount;
using WaroTrans.Identity.Features.GetCurrentAccount;
using WaroTrans.Identity.Features.GetMyCapabilities;
using WaroTrans.Identity.Features.Introspect;
using WaroTrans.Identity.Features.ListAccounts;
using WaroTrans.Identity.Features.Login;
using WaroTrans.Identity.Features.Logout;
using WaroTrans.Identity.Features.RefreshSession;
using WaroTrans.Identity.Features.ResetAccountPassword;
using WaroTrans.Identity.Features.RobotScope;
using WaroTrans.Identity.Features.UpdateAccount;
using WaroTrans.Identity.Persistence;
using WaroTrans.Identity.Security;

namespace WaroTrans.Identity;

public static class IdentityModule
{
    public static IServiceCollection AddIdentityModule(this IServiceCollection services, IConfiguration configuration)
    {
        services.AddDbContext<IdentityDbContext>(options =>
            options.UseNpgsql(configuration.GetConnectionString("PostgreSQL")));

        services.AddSingleton<IPasswordHasher<Account>, PasswordHasher<Account>>();
        services.AddSingleton<TokenIssuer>();
        services.Configure<LoginProtectionOptions>(configuration.GetSection(LoginProtectionOptions.SectionName));
        services.Configure<ReverseProxyOptions>(configuration.GetSection(ReverseProxyOptions.SectionName));
        services.AddScoped<LoginThrottleService>();
        services.AddRateLimiter(options =>
        {
            options.RejectionStatusCode = StatusCodes.Status429TooManyRequests;
            options.OnRejected = async (context, cancellationToken) =>
            {
                context.HttpContext.Response.Headers.RetryAfter = "60";
                await context.HttpContext.Response.WriteAsJsonAsync(
                    new { title = "too_many_requests", code = "too_many_requests", status = 429, detail = "Too many requests. Wait a minute and try again." },
                    cancellationToken);
            };
            options.AddPolicy(IdentityRateLimits.Login, http => ViewerPartition(http, o => o.LoginRequestsPerMinute));
            options.AddPolicy(IdentityRateLimits.Refresh, http => ViewerPartition(http, o => o.RefreshRequestsPerMinute));
        });
        services.AddScoped<IdentityDevelopmentSeeder>();

        services.AddScoped<IValidator<LoginRequest>, LoginValidator>();
        services.AddScoped<LoginHandler>();
        services.AddScoped<RefreshSessionHandler>();
        services.AddScoped<LogoutHandler>();
        services.AddScoped<GetCurrentAccountHandler>();
        services.AddScoped<ListAccountsHandler>();

        services.AddScoped<IValidator<CreateAccountRequest>, CreateAccountValidator>();
        services.AddScoped<CreateAccountHandler>();
        services.AddScoped<IValidator<UpdateAccountRequest>, UpdateAccountValidator>();
        services.AddScoped<UpdateAccountHandler>();
        services.AddScoped<IValidator<ChangeAccountStatusRequest>, ChangeAccountStatusValidator>();
        services.AddScoped<ChangeAccountStatusHandler>();
        services.AddScoped<IValidator<ChangeOwnPasswordRequest>, ChangeOwnPasswordValidator>();
        services.AddScoped<ChangeOwnPasswordHandler>();
        services.AddScoped<ResetAccountPasswordHandler>();
        services.AddScoped<IValidator<SetAccountRobotScopeRequest>, SetAccountRobotScopeValidator>();
        services.AddScoped<AccountRobotScopeHandler>();
        services.AddScoped<IRobotAccessScope, RobotAccessScope>();
        services.AddScoped<WaroTrans.BuildingBlocks.Abstractions.IAccountNameLookup, AccountNameLookup>();
        services.AddScoped<WaroTrans.BuildingBlocks.Abstractions.IStaffWorkZones, StaffWorkZones>();

        return services;
    }

    /// <summary>
    /// Per-viewer fixed window (design S1). The viewer is CloudFront's <c>CloudFront-Viewer-Address</c> on a request
    /// that carries the secret origin header, otherwise the TCP peer; IPv6 viewers are limited per /64.
    /// </summary>
    private static RateLimitPartition<string> ViewerPartition(HttpContext http, Func<LoginProtectionOptions, int> limit)
    {
        var permits = limit(http.RequestServices.GetRequiredService<IOptions<LoginProtectionOptions>>().Value);
        if (permits <= 0)
        {
            return RateLimitPartition.GetNoLimiter("unlimited");
        }

        var proxy = http.RequestServices.GetRequiredService<IOptions<ReverseProxyOptions>>().Value;
        var key = ViewerAddress.PartitionKey(ViewerAddress.Resolve(http, proxy));
        return RateLimitPartition.GetFixedWindowLimiter(key, _ => new FixedWindowRateLimiterOptions
        {
            PermitLimit = permits,
            Window = TimeSpan.FromMinutes(1),
            QueueLimit = 0,
            AutoReplenishment = true
        });
    }

    public static IEndpointRouteBuilder MapIdentityEndpoints(this IEndpointRouteBuilder endpoints)
    {
        var group = endpoints.MapGroup("/api/identity");
        group.MapGet("/ping", () => Results.Ok(new { module = "identity" })).AllowAnonymous();

        group.MapLogin();
        group.MapRefreshSession();
        group.MapLogout();
        group.MapGetCurrentAccount();
        group.MapGetMyCapabilities();
        group.MapIntrospect();
        group.MapChangeOwnPassword();
        group.MapListAccounts();
        group.MapGetAccount();
        group.MapCreateAccount();
        group.MapUpdateAccount();
        group.MapChangeAccountStatus();
        group.MapResetAccountPassword();
        group.MapAccountRobotScope();

        return endpoints;
    }

    /// <summary>Inserts the Development accounts if they are missing. The Host calls this in Development only.</summary>
    public static Task SeedIdentityDevelopmentDataAsync(
        this IServiceProvider scopedServices,
        CancellationToken cancellationToken = default) =>
        scopedServices.GetRequiredService<IdentityDevelopmentSeeder>().SeedAsync(cancellationToken);
}
