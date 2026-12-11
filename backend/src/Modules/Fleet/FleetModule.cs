using FluentValidation;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Routing;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.DependencyInjection;
using WaroTrans.BuildingBlocks.Mqtt;
using WaroTrans.Fleet.Contracts;
using WaroTrans.Fleet.Features.DisableRobot;
using WaroTrans.Fleet.Features.EnableRobot;
using WaroTrans.Fleet.Features.ChangeRobotMap;
using WaroTrans.Fleet.Features.PutRobotInService;
using WaroTrans.Fleet.Features.GetRobot;
using WaroTrans.Fleet.Features.GetRobotStatistics;
using WaroTrans.Fleet.Features.IssueCancelCommand;
using WaroTrans.Fleet.Features.IssueNavigateCommand;
using WaroTrans.Fleet.Features.ListRobots;
using WaroTrans.Fleet.Features.ProcessRobotCommandAck;
using WaroTrans.Fleet.Features.ProcessRobotCommandResult;
using WaroTrans.Fleet.Features.ProcessRobotHeartbeat;
using WaroTrans.Fleet.Features.ProcessRobotInteractionConfirm;
using WaroTrans.Fleet.Features.ProcessRobotTelemetry;
using WaroTrans.Fleet.Features.GetTrafficSnapshot;
using WaroTrans.Fleet.Features.ReconcileTrafficRobot;
using WaroTrans.Fleet.Features.RegisterRobot;
using WaroTrans.Fleet.Features.StreamRobotCamera;
using WaroTrans.Fleet.Features.TeleopRobot;
using WaroTrans.Fleet.Mqtt;
using WaroTrans.Fleet.Persistence;
using WaroTrans.Fleet.Services;
using WaroTrans.Fleet.Traffic;
using WaroTrans.Navigation.Traffic;

namespace WaroTrans.Fleet;

public static class FleetModule
{
    public static IServiceCollection AddFleetModule(this IServiceCollection services, IConfiguration configuration)
    {
        services.AddDbContext<FleetDbContext>(options =>
            options.UseNpgsql(configuration.GetConnectionString("PostgreSQL")));

        services.Configure<TrafficOptions>(configuration.GetSection(TrafficOptions.SectionName));
        services.Configure<TrafficFootprintOptions>(configuration.GetSection(TrafficFootprintOptions.SectionName));

        services.AddValidatorsFromAssembly(typeof(FleetModule).Assembly);

        services.AddHostedService<Services.RobotHistoryRetentionHostedService>();
        services.AddScoped<RegisterRobotHandler>();
        services.AddScoped<Features.ReconcileTrafficRobot.ReleaseAfterClearanceHandler>();
        services.AddScoped<GetRobotHandler>();
        services.AddScoped<ListRobotsHandler>();
        services.AddScoped<GetRobotStatisticsHandler>();
        services.AddScoped<Features.RobotAvailability.GetRobotAvailabilityHandler>();
        services.AddScoped<Features.RobotReport.RobotReportReader>();
        services.AddScoped<EnableRobotHandler>();
        services.AddScoped<DisableRobotHandler>();
        services.AddScoped<PutRobotInServiceHandler>();
        services.AddScoped<ChangeRobotMapHandler>();
        services.AddScoped<WaroTrans.Navigation.Contracts.IMapPublishGuard, FleetMapPublishGuard>();
        services.AddScoped<ProcessRobotHeartbeatHandler>();
        services.AddScoped<Services.InFlightCommandAborter>();
        services.AddScoped<ProcessRobotTelemetryHandler>();
        services.Configure<Features.PoseHistory.RobotHistoryOptions>(configuration.GetSection(Features.PoseHistory.RobotHistoryOptions.SectionName));
        services.AddSingleton<Features.PoseHistory.RobotPoseTrail>();
        services.AddScoped<Features.PoseHistory.RobotPoseHistoryRecorder>();
        services.AddScoped<Features.PoseHistory.GetRobotPoseHistoryHandler>();
        services.AddScoped<ProcessRobotCommandAckHandler>();
        services.AddScoped<ProcessRobotCommandResultHandler>();
        services.AddScoped<ProcessRobotInteractionConfirmHandler>();
        services.AddScoped<IssueNavigateCommandHandler>();
        services.AddScoped<IFleetModule, WaroTrans.Fleet.Services.FleetModuleApi>();
        services.AddScoped<IFleetDeploymentSummary, Features.Deployment.FleetDeploymentSummary>();
        services.AddScoped<WaroTrans.BuildingBlocks.Abstractions.IWarehouseRobotLookup, WarehouseRobotLookup>();
        services.AddScoped<IssueCancelCommandHandler>();
        services.AddScoped<TeleopRobotHandler>();
        services.Configure<ManualDriveOptions>(configuration.GetSection(ManualDriveOptions.SectionName));
        services.AddScoped<WaroTrans.Fleet.Features.RobotControl.RobotControlService>();
        services.AddScoped<WaroTrans.Fleet.Features.TechnicalTickets.TechnicalTicketService>();
        services.Configure<WaroTrans.Fleet.Features.RobotControl.AutoLocalizeOptions>(
            configuration.GetSection(WaroTrans.Fleet.Features.RobotControl.AutoLocalizeOptions.SectionName));
        services.AddHostedService<WaroTrans.Fleet.Features.RobotControl.AutoLocalizeHostedService>();
        // Map building from the web (START_MAPPING / STOP_MAPPING, live view, finished map → DRAFT map version).
        services.AddSingleton<WaroTrans.Fleet.Features.Mapping.MappingLiveStore>();
        services.AddScoped<WaroTrans.Fleet.Features.Mapping.MappingService>();
        services.AddHostedService<WaroTrans.Fleet.Features.Mapping.MappingSessionMonitor>();
        services.AddSingleton<WaroTrans.Fleet.Features.RobotHealth.RobotHealthStore>();
        services.AddScoped<WaroTrans.Fleet.Features.RobotHealth.ProcessRobotHealthHandler>();
        services.Configure<RobotCameraOptions>(configuration.GetSection(RobotCameraOptions.SectionName));
        services.Configure<Features.Dispatch.BatteryOptions>(configuration.GetSection(Features.Dispatch.BatteryOptions.SectionName));
        services.Configure<Features.RobotOperatingLimits.RobotSpeedOptions>(
            configuration.GetSection(Features.RobotOperatingLimits.RobotSpeedOptions.SectionName));
        services.Configure<Features.Dispatch.DispatchOptions>(configuration.GetSection(Features.Dispatch.DispatchOptions.SectionName));
        services.AddScoped<Features.Dispatch.DispatchService>();
        services.Configure<Features.Dispatch.LocalizationCheckOptions>(configuration.GetSection(Features.Dispatch.LocalizationCheckOptions.SectionName));
        services.AddSingleton<Features.Dispatch.LocalizationVerificationStore>();
        services.AddHostedService<Features.Dispatch.LocalizationVerificationHostedService>();
        services.AddScoped<Features.Positioning.RobotPositioningService>();
        services.AddHttpClient(StreamRobotCameraHandler.HttpClientName, client => client.Timeout = Timeout.InfiniteTimeSpan);
        services.AddScoped<StreamRobotCameraHandler>();
        services.AddScoped<IRobotMqttIngress, RobotMqttIngress>();

        services.AddSingleton<TrafficReadySignal>();
        services.AddSingleton<ShadowSingleMoverGuard>();
        services.AddSingleton<TrafficEventOutbox>();
        services.AddSingleton<ITrafficOpsLog, TrafficOpsLog>();
        services.AddSingleton<ITrafficCoordinator>(sp =>
            new TrafficCoordinator(sp.GetRequiredService<TrafficReadySignal>()));
        services.AddSingleton<RoutePlanner>();
        services.AddSingleton<SegmentedTrafficCoordinator>();
        services.AddSingleton<ISegmentedTrafficCoordinator>(sp => sp.GetRequiredService<SegmentedTrafficCoordinator>());
        services.AddSingleton<TrafficShadowObserver>();
        services.AddScoped<TrafficProgressIngress>();
        services.AddHostedService(sp => sp.GetRequiredService<SegmentedTrafficCoordinator>());
        services.AddHostedService<TrafficReconciliationHostedService>();
        services.AddHostedService<TrafficAuthorityPublisher>();
        services.AddHostedService<TrafficAuthorityRenewHostedService>();
        services.AddHostedService<RobotConnectivityMonitorHostedService>();
        services.AddScoped<WaroTrans.Fleet.Features.Charging.RobotChargingService>();
        services.AddHostedService<WaroTrans.Fleet.Features.Charging.ChargeReminderHostedService>();
        services.AddHostedService<RobotCommandTimeoutMonitorHostedService>();
        services.AddHostedService<TrafficGrantHostedService>();
        services.AddHostedService<SemanticPolicyBootstrapHostedService>();
        services.AddHostedService<TrafficCoordinatorLeaseHostedService>();
        services.AddHostedService<Services.FleetPosesBroadcastHostedService>();
        // Fault Injection Lab (test benches only; Lab:Enabled).
        services.Configure<Features.Lab.LabOptions>(configuration.GetSection(Features.Lab.LabOptions.SectionName));
        services.AddSingleton<Features.Lab.LabInjectionService>();
        services.AddHostedService<Features.Lab.LabExpiryHostedService>();

        return services;
    }

    public static IEndpointRouteBuilder MapFleetEndpoints(this IEndpointRouteBuilder endpoints)
    {
        var group = endpoints.MapGroup("/api/fleet");
        group.MapGet("/ping", () => Results.Ok(new { module = "fleet" })).AllowAnonymous();
        group.MapRegisterRobot();
        group.MapGetRobot();
        group.MapListRobots();
        group.MapGetRobotStatistics();
        Features.RobotAvailability.GetRobotAvailabilityEndpoint.MapGetRobotAvailability(group);
        group.MapEnableRobot();
        group.MapDisableRobot();
        group.MapPutRobotInService();
        Features.RobotCapacity.RobotCapacityEndpoint.MapSetRobotCapacity(group);
        Features.RobotOperatingLimits.RobotOperatingLimitsEndpoint.MapSetRobotOperatingLimits(group);
        Features.RobotHistory.RobotHistoryEndpoints.MapRobotHistory(group);
        Features.PoseHistory.GetRobotPoseHistoryEndpoint.MapGetRobotPoseHistory(group);
        group.MapChangeRobotMap();
        group.MapIssueNavigateCommand();
        group.MapIssueCancelCommand();
        group.MapTeleopRobot();
        WaroTrans.Fleet.Features.RobotControl.RobotControlEndpoints.MapRobotControl(group);
        Features.Dispatch.LocalizationCheckEndpoint.MapLocalizationCheck(group);
        WaroTrans.Fleet.Features.Mapping.MappingEndpoints.MapMapping(group);
        WaroTrans.Fleet.Features.RobotHealth.RobotHealthEndpoint.MapRobotHealth(group);
        group.MapStreamRobotCamera();
        group.MapGetTrafficSnapshot();
        WaroTrans.Fleet.Features.GetSemanticLayers.Endpoint.MapGetSemanticLayers(group);
        group.MapTrafficOperatorEndpoints();
        Features.TechnicalTickets.TechnicalTicketEndpoints.MapTechnicalTickets(group);
        var lab = endpoints.ServiceProvider.GetRequiredService<Microsoft.Extensions.Options.IOptions<Features.Lab.LabOptions>>();
        Features.Lab.LabEndpoints.MapLab(endpoints, lab.Value.Enabled, lab.Value.AllowInProduction);
        return endpoints;
    }
}
