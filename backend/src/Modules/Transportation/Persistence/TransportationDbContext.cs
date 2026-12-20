using Microsoft.EntityFrameworkCore;
using WaroTrans.BuildingBlocks.Persistence;
using WaroTrans.Transportation.Entities;

namespace WaroTrans.Transportation.Persistence;

public sealed class TransportationDbContext(DbContextOptions<TransportationDbContext> options) : DbContext(options)
{
    public DbSet<StockPosting> StockPostings => Set<StockPosting>();
    public DbSet<TransportRequest> TransportRequests => Set<TransportRequest>();
    public DbSet<TransportRequestDetail> TransportRequestDetails => Set<TransportRequestDetail>();
    public DbSet<TransportCancellation> TransportCancellations => Set<TransportCancellation>();
    public DbSet<TransportCancellationItem> TransportCancellationItems => Set<TransportCancellationItem>();

    public DbSet<InspectionCase> InspectionCases => Set<InspectionCase>();

    protected override void OnModelCreating(ModelBuilder modelBuilder)
    {
        modelBuilder.HasDefaultSchema("transportation");
        modelBuilder.ApplyConfigurationsFromAssembly(typeof(TransportationDbContext).Assembly);
        modelBuilder.ApplySnakeCaseNamingConvention();
    }
}
