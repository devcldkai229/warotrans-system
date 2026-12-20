using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Routing;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.DependencyInjection;
using MongoDB.Bson;
using MongoDB.Bson.Serialization;
using MongoDB.Bson.Serialization.Conventions;
using MongoDB.Bson.Serialization.Serializers;
using MongoDB.Driver;
using FluentValidation;
using WaroTrans.BuildingBlocks.Abstractions;
using WaroTrans.BuildingBlocks.Options;
using WaroTrans.Operations.Contracts;
using WaroTrans.Operations.Features.IssueReports;
using WaroTrans.Operations.Features.ListAuditLogs;
using WaroTrans.Operations.Features.ListNotifications;
using WaroTrans.Operations.Features.MarkAllNotificationsRead;
using WaroTrans.Operations.Features.MarkNotificationRead;
using WaroTrans.Operations.Services;
using WaroTrans.Operations.Persistence;

namespace WaroTrans.Operations;

public static class OperationsModule
{
    private static readonly object ConventionLock = new();
    private static bool _conventionsRegistered;

    public static IServiceCollection AddOperationsModule(this IServiceCollection services, IConfiguration configuration)
    {
        RegisterCamelCaseConventions();

        var connectionString =
            configuration.GetConnectionString("MongoDB")
            ?? configuration.GetSection(MongoOptions.SectionName)["ConnectionString"]
            ?? throw new InvalidOperationException("ConnectionStrings:MongoDB or Mongo:ConnectionString is required.");

        var databaseName =
            configuration.GetSection(MongoOptions.SectionName)["DatabaseName"]
            ?? "warotrans_operations";

        services.AddSingleton<IMongoClient>(_ => new MongoClient(connectionString));
        services.AddSingleton<IMongoDatabase>(sp =>
            sp.GetRequiredService<IMongoClient>().GetDatabase(databaseName));
        services.AddSingleton<OperationsMongoContext>();
        services.AddSingleton<OperationsIndexInitializer>();

        services.AddScoped<INotificationService, NotificationService>();
        services.AddScoped<ListNotificationsHandler>();
        services.AddScoped<MarkNotificationReadHandler>();
        services.AddScoped<MarkAllNotificationsReadHandler>();

        // Audit trail (SY-05 / OPS-02): any module records through BuildingBlocks' IAuditTrail.
        services.Configure<AuditOptions>(configuration.GetSection(AuditOptions.SectionName));
        services.AddScoped<IAuditTrail, MongoAuditTrail>();
        services.AddScoped<ListAuditLogsHandler>();

        // Issue reports (OPS-01); WorkflowExecution raises them through IIssueReporter (WFX-05).
        services.AddScoped<IssueService>();
        services.Configure<Features.IssueReports.JiraOptions>(configuration.GetSection(Features.IssueReports.JiraOptions.SectionName));
        services.AddHttpClient(Features.IssueReports.JiraExportService.HttpClientName, c => c.Timeout = TimeSpan.FromSeconds(20));
        services.AddScoped<Features.IssueReports.JiraExportService>();
        services.AddScoped<IIssueReporter>(sp => sp.GetRequiredService<IssueService>());
        services.AddScoped<IInspectionIssues>(sp => sp.GetRequiredService<IssueService>());
        services.AddScoped<IValidator<CreateIssueRequest>, CreateIssueValidator>();
        services.AddScoped<IValidator<CreateHazardRequest>, CreateHazardValidator>();
        services.AddScoped<IValidator<TransitionIssueRequest>, TransitionIssueValidator>();
        services.AddScoped<IValidator<ResolveOwnHandoverIssueRequest>, ResolveOwnHandoverIssueValidator>();
        services.AddScoped<IValidator<AddEvidenceRequest>, AddEvidenceValidator>();

        return services;
    }

    public static IEndpointRouteBuilder MapOperationsEndpoints(this IEndpointRouteBuilder endpoints)
    {
        var group = endpoints.MapGroup("/api/operations");
        group.MapGet("/ping", () => Results.Ok(new { module = "operations" })).AllowAnonymous();
        group.MapListNotifications();
        group.MapMarkNotificationRead();
        group.MapMarkAllNotificationsRead();
        group.MapListAuditLogs();
        group.MapIssueReports();
        return endpoints;
    }

    private static void RegisterCamelCaseConventions()
    {
        lock (ConventionLock)
        {
            if (_conventionsRegistered)
            {
                return;
            }

            var pack = new ConventionPack { new CamelCaseElementNameConvention() };
            ConventionRegistry.Register("WaroTrans.Operations.CamelCase", pack, _ => true);

            // Driver 3.x refuses to write a Guid until it is told how to store it. Standard is the representation
            // other Mongo tools read; the documents here (_id, ReceiverAccountId, related entity ids) are all Guids.
            BsonSerializer.TryRegisterSerializer(new GuidSerializer(GuidRepresentation.Standard));
            _conventionsRegistered = true;
        }
    }
}
