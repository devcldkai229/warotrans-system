using Microsoft.EntityFrameworkCore;
using WaroTrans.BuildingBlocks.Persistence;
using WaroTrans.WorkflowExecution.Entities;

namespace WaroTrans.WorkflowExecution.Persistence;

public sealed class WorkflowExecutionDbContext(DbContextOptions<WorkflowExecutionDbContext> options) : DbContext(options)
{
    public DbSet<Workflow> Workflows => Set<Workflow>();
    public DbSet<WorkflowTask> WorkflowTasks => Set<WorkflowTask>();
    public DbSet<WorkflowStep> WorkflowSteps => Set<WorkflowStep>();
    public DbSet<Job> Jobs => Set<Job>();
    public DbSet<JobContainer> JobContainers => Set<JobContainer>();
    public DbSet<JobTask> JobTasks => Set<JobTask>();
    public DbSet<JobStep> JobSteps => Set<JobStep>();
    public DbSet<HandoverConfirmation> HandoverConfirmations => Set<HandoverConfirmation>();
    internal DbSet<StockHandover> StockHandovers => Set<StockHandover>();
    public DbSet<JobRobotAssignment> JobRobotAssignments => Set<JobRobotAssignment>();
    public DbSet<JobRecoveryCase> JobRecoveryCases => Set<JobRecoveryCase>();
    public DbSet<CargoTransferRecord> CargoTransferRecords => Set<CargoTransferRecord>();
    public DbSet<RecoveryCaseEvent> RecoveryCaseEvents => Set<RecoveryCaseEvent>();
    public DbSet<RecoveryDiscrepancy> RecoveryDiscrepancies => Set<RecoveryDiscrepancy>();
    public DbSet<DispatchFreezeRecord> DispatchFreezes => Set<DispatchFreezeRecord>();

    protected override void OnModelCreating(ModelBuilder modelBuilder)
    {
        modelBuilder.HasDefaultSchema("execution");
        modelBuilder.ApplyConfigurationsFromAssembly(typeof(WorkflowExecutionDbContext).Assembly);
        modelBuilder.ApplySnakeCaseNamingConvention();
    }
}
