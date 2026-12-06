using Microsoft.EntityFrameworkCore;
using Microsoft.EntityFrameworkCore.Metadata.Builders;
using WaroTrans.WorkflowExecution.Entities;

namespace WaroTrans.WorkflowExecution.Persistence.Configurations;

public sealed class RecoveryCaseEventConfiguration : IEntityTypeConfiguration<RecoveryCaseEvent>
{
    public void Configure(EntityTypeBuilder<RecoveryCaseEvent> builder)
    {
        builder.ToTable("recovery_case_events");
        builder.HasKey(x => x.Id);
        builder.Property(x => x.Kind).HasMaxLength(40).IsRequired();
        builder.Property(x => x.ActorRole).HasMaxLength(20);
        builder.Property(x => x.Detail).HasMaxLength(1000);
        builder.HasIndex(x => new { x.CaseId, x.At });
        builder.HasIndex(x => x.JobId);
    }
}

public sealed class RecoveryDiscrepancyConfiguration : IEntityTypeConfiguration<RecoveryDiscrepancy>
{
    public void Configure(EntityTypeBuilder<RecoveryDiscrepancy> builder)
    {
        builder.ToTable("recovery_discrepancies");
        builder.HasKey(x => x.Id);
        builder.Property(x => x.Kind).HasMaxLength(20).IsRequired();
        builder.Property(x => x.Note).HasMaxLength(500);
        builder.Property(x => x.Decision).HasMaxLength(30);
        builder.HasIndex(x => new { x.CaseId, x.ContainerId }).IsUnique();
    }
}
