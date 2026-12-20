using System.Text.Json.Serialization;
using FluentValidation;
using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.StaticFiles;
using Microsoft.Extensions.FileProviders;
using MongoDB.Driver;
using WaroTrans.BuildingBlocks;
using WaroTrans.BuildingBlocks.Abstractions;
using WaroTrans.BuildingBlocks.Authorization;
using WaroTrans.EvidenceBridge;
using WaroTrans.Fleet;
using WaroTrans.BuildingBlocks.IntegrationEvents;
using WaroTrans.Fleet.Abstractions;
using WaroTrans.Fleet.Features.StreamRobotCamera;
using WaroTrans.Fleet.IntegrationEvents;
using WaroTrans.Operations.Contracts;
using WaroTrans.Transportation.IntegrationEvents;
using WaroTrans.Host.Diagnostics;
using WaroTrans.Host.Extensions;
using WaroTrans.Host.Hubs;
using WaroTrans.Host.Maintenance;
using WaroTrans.Host.Realtime;
using WaroTrans.Host.Reporting;
using WaroTrans.Identity;
using WaroTrans.Navigation;
using WaroTrans.Operations;
using WaroTrans.Transportation;
using WaroTrans.Warehouse;
using WaroTrans.WorkflowExecution;
using WaroTrans.WorkflowExecution.Contracts;

var builder = WebApplication.CreateBuilder(args);
var migrateOnly = args.Contains(DatabaseMigrationExtensions.MigrateSwitch, StringComparer.Ordinal);

// Production refuses Local/laptop settings, development secrets and the Fault Injection Lab before anything starts.
builder.ValidateProductionConfiguration(migrateOnly);

if (!migrateOnly)
{
    // Before any module binds Traffic options: a cloud Host gets its semantic bundle from S3.
    await SemanticBundleSource.FetchIntoConfigurationAsync(builder.Configuration);
}

builder.Services.ConfigureHttpJsonOptions(options =>
{
    options.SerializerOptions.Converters.Add(new JsonStringEnumConverter());
    options.SerializerOptions.PropertyNamingPolicy = System.Text.Json.JsonNamingPolicy.CamelCase;
});

// The Host's WARNING+ lines also go to logs/host-<day>.jsonl (7 days) for incident investigations (GET /api/system/logs).
var hostLogFile = new HostLogFile(Path.Combine(builder.Environment.ContentRootPath, "logs"));
builder.Services.AddSingleton(hostLogFile);
builder.Logging.AddProvider(new HostLogFileProvider(hostLogFile));

builder.Services.AddBuildingBlocks(builder.Configuration);
builder.Services.AddIdentityModule(builder.Configuration);
builder.Services.AddWarehouseModule(builder.Configuration);
builder.Services.AddTransportationModule(builder.Configuration);
builder.Services.AddWorkflowExecutionModule(builder.Configuration);
builder.Services.AddFleetModule(builder.Configuration);
builder.Services.AddNavigationModule(builder.Configuration);
builder.Services.AddOperationsModule(builder.Configuration);
builder.Services.AddEvidenceBridgeModule(builder.Configuration);

builder.Services.AddValidatorsFromAssemblyContaining<WaroTrans.BuildingBlocks.Abstractions.ICurrentUser>();

// Browsers cannot set the Authorization header on WebSocket requests (SignalR) or on an <img> (robot camera MJPEG
// stream, map occupancy images), so those send the token as ?access_token=.
builder.Services.AddWaroTransJwtAuthentication(builder.Configuration, context =>
{
    var path = context.Request.Path;
    return path.StartsWithSegments("/hubs")
           || path.StartsWithSegments(MapAssetsPath)
           || (path.StartsWithSegments("/api/fleet/robots")
               && path.Value!.EndsWith(StreamRobotCameraEndpoint.PathSuffix, StringComparison.Ordinal));
});

builder.Services.AddAuthorization(options =>
{
    // Secure by default: an endpoint without its own requirement still needs a signed-in user.
    // Public endpoints opt out with AllowAnonymous().
    options.FallbackPolicy = new AuthorizationPolicyBuilder()
        .RequireAuthenticatedUser()
        .Build();
});

var allowedOrigins = builder.Configuration.GetSection("Cors:AllowedOrigins").Get<string[]>() ?? [];
builder.Services.AddCors(options =>
    options.AddDefaultPolicy(policy => policy
        .WithOrigins(allowedOrigins)
        .AllowAnyHeader()
        .AllowAnyMethod()
        // Report downloads name their file here; a cross-origin page cannot read the header unless it is exposed.
        .WithExposedHeaders("Content-Disposition")
        // The web client keeps its refresh token in an HttpOnly cookie.
        .AllowCredentials()));

builder.Services.AddSignalR();
builder.Services.AddSingleton<IRobotRealtimeNotifier, SignalRRobotRealtimeNotifier>();
builder.Services.AddSingleton<WaroTrans.Fleet.Traffic.ITrafficRealtimeNotifier, SignalRTrafficRealtimeNotifier>();
builder.Services.AddScoped<IIntegrationEventHandler<JobStatusChanged>, SignalRJobRealtimeForwarder>();
builder.Services.AddScoped<IIntegrationEventHandler<JobStepStatusChanged>, SignalRJobRealtimeForwarder>();
builder.Services.AddScoped<IIntegrationEventHandler<NotificationCreated>, SignalRNotificationForwarder>();
builder.Services.AddScoped<WaroTrans.Host.Realtime.NotificationContext>();
builder.Services.AddScoped<IIntegrationEventHandler<JobStatusChanged>, AdminNotificationProducer>();
builder.Services.AddScoped<IIntegrationEventHandler<WaroTrans.WorkflowExecution.Contracts.RecoveryCaseChanged>, WaroTrans.Host.Realtime.RecoveryNotificationProducer>();
builder.Services.AddScoped<IIntegrationEventHandler<RobotConnectivityChanged>, AdminNotificationProducer>();
builder.Services.AddScoped<IIntegrationEventHandler<RobotCommandLifecycleChanged>, AdminNotificationProducer>();
builder.Services.AddScoped<IIntegrationEventHandler<RobotBatteryLow>, AdminNotificationProducer>();
builder.Services.AddScoped<IIntegrationEventHandler<RobotErrorReported>, AdminNotificationProducer>();
builder.Services.AddScoped<IIntegrationEventHandler<RobotChargeFull>, AdminNotificationProducer>();
builder.Services.AddScoped<IIntegrationEventHandler<RobotChargingStarted>, AdminNotificationProducer>();
builder.Services.AddScoped<IIntegrationEventHandler<RobotChargingEnded>, AdminNotificationProducer>();
builder.Services.AddScoped<IIntegrationEventHandler<JobStepStatusChanged>, AdminNotificationProducer>();
builder.Services.AddScoped<IIntegrationEventHandler<JobWaitingToStart>, AdminNotificationProducer>();
builder.Services.AddScoped<IIntegrationEventHandler<JobStepWaitingForPerson>, AdminNotificationProducer>();
builder.Services.AddScoped<IIntegrationEventHandler<HumanTaskOffered>, AdminNotificationProducer>();
builder.Services.AddScoped<IIntegrationEventHandler<HumanStepOverdue>, AdminNotificationProducer>();
builder.Services.AddScoped<IIntegrationEventHandler<HandoverStopNotice>, HandoverStopRealtime>();
builder.Services.AddScoped<IIntegrationEventHandler<HandoverStopQueueChanged>, HandoverStopRealtime>();
builder.Services.AddScoped<IIntegrationEventHandler<TransportRequestProgressed>, AdminNotificationProducer>();
builder.Services.AddScoped<IIntegrationEventHandler<TransportRequestClosedByOperator>, AdminNotificationProducer>();
builder.Services.AddScoped<IIntegrationEventHandler<RobotLocalizationUnverified>, AdminNotificationProducer>();
builder.Services.AddScoped<IIntegrationEventHandler<RobotLocalizationVerified>, AdminNotificationProducer>();
builder.Services.AddScoped<IIntegrationEventHandler<DispatchReservationDropped>, AdminNotificationProducer>();
builder.Services.AddScoped<IIntegrationEventHandler<TransportRequestProgressed>, SignalRJobRealtimeForwarder>();
builder.Services.AddScoped<IIntegrationEventHandler<TransportRequestClosedByOperator>, SignalRJobRealtimeForwarder>();
builder.Services.AddScoped<IIntegrationEventHandler<InspectionCaseChanged>, InspectionNotificationProducer>();
builder.Services.AddScoped<IIntegrationEventHandler<JobContainerStatusChanged>, AuditEventRecorder>();
builder.Services.AddScoped<PeriodReportBuilder>();
builder.Services.AddOpenApi();

var postgresConnection = builder.Configuration.GetConnectionString("PostgreSQL")
    ?? throw new InvalidOperationException("ConnectionStrings:PostgreSQL is required.");

builder.Services.AddHealthChecks()
    .AddNpgSql(postgresConnection, name: "postgresql")
    .AddMongoDb(sp => sp.GetRequiredService<IMongoClient>(), name: "mongodb");

var app = builder.Build();

if (migrateOnly)
{
    // The one-off migration task of a deployment: no web server, no hosted services, exit code says the outcome.
    await app.Services.MigrateDatabasesAsync(seedDevelopmentAccounts: false);
    return;
}

app.UseCloudFrontScheme();
app.UseExceptionHandler();

if (app.Environment.IsDevelopment())
{
    app.MapOpenApi().AllowAnonymous();
    await app.Services.ApplyDatabaseMigrationsAsync();
}

app.UseCors();

// Sign-in limits per viewer (Identity: login 10/min, refresh 60/min in Production).
app.UseRateLimiter();

app.UseAuthentication();

// A temporary password opens only "who am I", change password and sign out (IDN-01).
app.UsePasswordChangeGate();

// Map files (occupancy PGM/YAML and the preview PNG of the same occupancy) are warehouse layout data: they need a
// signed-in user with map.read (POL-04). <img> tags cannot send a header, so clients append ?access_token=.
app.UseWhen(
    context => context.Request.Path.StartsWithSegments(MapAssetsPath),
    branch => branch.Use(async (context, next) =>
    {
        if (context.User.Identity?.IsAuthenticated != true)
        {
            context.Response.StatusCode = StatusCodes.Status401Unauthorized;
            return;
        }

        if (!context.User.IsIn(AppRoles.Everyone))
        {
            context.Response.StatusCode = StatusCodes.Status403Forbidden;
            return;
        }

        await next(context);
    }));

var mapAssetsRoot = Path.GetFullPath(Path.Combine(app.Environment.ContentRootPath, "data", "maps"));
Directory.CreateDirectory(mapAssetsRoot);
var mapContentTypes = new FileExtensionContentTypeProvider();
mapContentTypes.Mappings[".pgm"] = "image/x-portable-graymap";
mapContentTypes.Mappings[".yaml"] = "text/yaml";
mapContentTypes.Mappings[".yml"] = "text/yaml";
app.UseStaticFiles(new StaticFileOptions
{
    FileProvider = new PhysicalFileProvider(mapAssetsRoot),
    RequestPath = MapAssetsPath,
    ContentTypeProvider = mapContentTypes,
    // Per user, never in a shared cache.
    OnPrepareResponse = context => context.Context.Response.Headers.CacheControl = "private, max-age=300"
});

app.UseAuthorization();

app.MapHealthChecks("/health").AllowAnonymous();
app.MapHub<NotificationsHub>("/hubs/notifications", options =>
    // Ends the connection when its access token expires; the client reconnects with a fresh one (RTM-01).
    options.CloseOnAuthenticationExpiration = true);

app.MapIdentityEndpoints();
app.MapWarehouseEndpoints();
app.MapTransportationEndpoints();
app.MapWorkflowExecutionEndpoints();
app.MapFleetEndpoints();
app.MapNavigationEndpoints();
app.MapOperationsEndpoints();
app.MapEvidenceBridgeEndpoints();
app.MapReportEndpoints();
app.MapContainerResetEndpoints();
app.MapSystemInfoEndpoints();
app.MapDeploymentEndpoints();

app.Run();

public partial class Program
{
    private const string MapAssetsPath = "/map-assets";
}
