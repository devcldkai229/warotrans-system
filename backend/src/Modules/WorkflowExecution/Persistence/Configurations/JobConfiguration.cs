using System.Text.Json;
using Microsoft.EntityFrameworkCore;
using Microsoft.EntityFrameworkCore.Metadata.Builders;
using WaroTrans.WorkflowExecution.Entities;

namespace WaroTrans.WorkflowExecution.Persistence.Configurations;

public sealed class JobConfiguration : IEntityTypeConfiguration<Job>
{
    public void Configure(EntityTypeBuilder<Job> builder)
    {
        builder.ToTable("jobs");
        builder.HasKey(x => x.Id);

        builder.Property(x => x.JobNo).HasMaxLength(100).IsRequired();
        builder.Property(x => x.ProvisioningKey).HasMaxLength(200).IsRequired();
        builder.Property(x => x.Status).HasConversion<string>().HasMaxLength(50).IsRequired();
        builder.Property(x => x.FailureCode).HasMaxLength(50);
        builder.Property(x => x.FailureMessage).HasMaxLength(500);
        builder.Property(x => x.OperatorPausedAt).IsConcurrencyToken();
        builder.Property(x => x.BlockingReason).HasMaxLength(500);
        builder.HasIndex(x => x.ReservedRobotId);

        builder.Property(x => x.ContextValues)
            .HasColumnType("jsonb")
            .HasConversion(
                v => JsonSerializer.Serialize(v, (JsonSerializerOptions?)null),
                v => JsonSerializer.Deserialize<Dictionary<string, JsonElement>>(v, (JsonSerializerOptions?)null)!)
            .IsRequired();

        builder.HasIndex(x => x.JobNo).IsUnique();
        builder.HasIndex(x => x.ProvisioningKey).IsUnique();
        builder.HasIndex(x => x.Status);
        builder.HasIndex(x => new { x.Status, x.QueuedAt });

        builder.HasMany(x => x.JobTasks)
            .WithOne(x => x.Job)
            .HasForeignKey(x => x.JobId)
            .OnDelete(DeleteBehavior.Cascade);

        builder.HasMany(x => x.JobContainers)
            .WithOne(x => x.Job)
            .HasForeignKey(x => x.JobId)
            .OnDelete(DeleteBehavior.Cascade);
    }
}
