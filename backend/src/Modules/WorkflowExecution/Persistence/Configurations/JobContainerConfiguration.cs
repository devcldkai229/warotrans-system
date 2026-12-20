using Microsoft.EntityFrameworkCore;
using Microsoft.EntityFrameworkCore.Metadata.Builders;
using WaroTrans.WorkflowExecution.Entities;

namespace WaroTrans.WorkflowExecution.Persistence.Configurations;

public sealed class JobContainerConfiguration : IEntityTypeConfiguration<JobContainer>
{
    public void Configure(EntityTypeBuilder<JobContainer> builder)
    {
        builder.ToTable("job_containers");
        builder.HasKey(x => x.Id);

        builder.Property(x => x.Status).HasConversion<string>().HasMaxLength(50).IsRequired();

        builder.HasIndex(x => new { x.JobId, x.ContainerId }).IsUnique();
        builder.HasIndex(x => new { x.JobId, x.SequenceNo }).IsUnique();
        // WH-08: a Detail is carried by one Job at a time (matched by request + Container, rules/02). An attempt that
        // FAILED (the quality inspection) or was CANCELLED stays as history and may be followed by a new Job.
        builder.HasIndex(x => new { x.TransportRequestId, x.ContainerId })
            .IsUnique()
            .HasFilter("status NOT IN ('FAILED', 'CANCELLED')");
        builder.HasIndex(x => x.TransportRequestId);
        builder.HasIndex(x => x.ContainerId);
        builder.Property(x => x.FailureCode).HasMaxLength(100);
        builder.Property(x => x.FailureMessage).HasMaxLength(500);
        builder.HasIndex(x => x.Status);

        builder.HasOne(x => x.Job)
            .WithMany(x => x.JobContainers)
            .HasForeignKey(x => x.JobId)
            .OnDelete(DeleteBehavior.Cascade);
    }
}
