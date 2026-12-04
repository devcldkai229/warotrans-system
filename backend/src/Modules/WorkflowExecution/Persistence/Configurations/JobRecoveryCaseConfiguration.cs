using System.Text.Json;
using Microsoft.EntityFrameworkCore;
using Microsoft.EntityFrameworkCore.ChangeTracking;
using Microsoft.EntityFrameworkCore.Metadata.Builders;
using WaroTrans.WorkflowExecution.Entities;

namespace WaroTrans.WorkflowExecution.Persistence.Configurations;

public sealed class JobRecoveryCaseConfiguration : IEntityTypeConfiguration<JobRecoveryCase>
{
    public void Configure(EntityTypeBuilder<JobRecoveryCase> builder)
    {
        builder.ToTable("job_recovery_cases");
        builder.HasKey(x => x.Id);
        builder.Property(x => x.Status).HasMaxLength(30).IsRequired();
        builder.Property(x => x.Reason).HasMaxLength(500).IsRequired();
        builder.Property(x => x.Note).HasMaxLength(500);
        builder.Property(x => x.Phase).HasMaxLength(40);
        builder.Property(x => x.RecoveryMode).HasMaxLength(30);
        builder.Property(x => x.FaultErrorCode).HasMaxLength(100);
        builder.Property(x => x.AssessmentResult).HasMaxLength(40);
        builder.Property(x => x.AssessmentChecklistJson).HasColumnType("jsonb");
        builder.Property(x => x.AssessmentNote).HasMaxLength(1000);
        builder.Property(x => x.RescueMode).HasMaxLength(20);
        builder.Property(x => x.Version).IsConcurrencyToken();
        builder.Property(x => x.ContainerIds)
            .HasColumnType("jsonb")
            .HasConversion(
                v => JsonSerializer.Serialize(v, (JsonSerializerOptions?)null),
                v => JsonSerializer.Deserialize<List<Guid>>(v, (JsonSerializerOptions?)null)!,
                new ValueComparer<List<Guid>>(
                    (a, b) => a!.SequenceEqual(b!),
                    v => v.Aggregate(0, (h, g) => HashCode.Combine(h, g)),
                    v => v.ToList()))
            .IsRequired();

        builder.Property(x => x.Priority).HasMaxLength(10).IsRequired().HasDefaultValue(RecoveryPriorities.Normal);
        builder.Property(x => x.WaitingReason).HasMaxLength(200);
        builder.Property(x => x.EscalationReason).HasMaxLength(500);
        builder.Property(x => x.ExceptionKind).HasMaxLength(30);
        builder.Property(x => x.Decision).HasMaxLength(30);
        builder.Property(x => x.DecisionNote).HasMaxLength(500);
        builder.Property(x => x.TripNo).HasDefaultValue(1);
        builder.Property(x => x.TripContainerIds)
            .HasColumnType("jsonb")
            .HasConversion(
                v => v == null ? null : JsonSerializer.Serialize(v, (JsonSerializerOptions?)null),
                v => v == null ? null : JsonSerializer.Deserialize<List<Guid>>(v, (JsonSerializerOptions?)null),
                new ValueComparer<List<Guid>?>(
                    (a, b) => a == null ? b == null : b != null && a.SequenceEqual(b),
                    v => v == null ? 0 : v.Aggregate(0, (h, g) => HashCode.Combine(h, g)),
                    v => v == null ? null : v.ToList()));

        builder.HasIndex(x => x.JobId).IsUnique().HasFilter("resolved_at IS NULL").HasDatabaseName("ux_job_recovery_cases_open_job");
        builder.HasIndex(x => x.ToRobotId);
        builder.HasOne(x => x.Job).WithMany().HasForeignKey(x => x.JobId).OnDelete(DeleteBehavior.Cascade);
    }
}
