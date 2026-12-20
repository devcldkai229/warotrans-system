using System.Text.Json;
using Microsoft.EntityFrameworkCore;
using Microsoft.EntityFrameworkCore.ChangeTracking;
using Microsoft.EntityFrameworkCore.Metadata.Builders;
using WaroTrans.Transportation.Entities;

namespace WaroTrans.Transportation.Persistence.Configurations;

public sealed class InspectionCaseConfiguration : IEntityTypeConfiguration<InspectionCase>
{
    public void Configure(EntityTypeBuilder<InspectionCase> builder)
    {
        builder.ToTable("inspection_cases");
        builder.HasKey(x => x.Id);

        builder.Property(x => x.Status).HasMaxLength(32).IsRequired();
        builder.Property(x => x.JobNo).HasMaxLength(100).IsRequired();
        builder.Property(x => x.StepKey).HasMaxLength(100);
        builder.Property(x => x.FailureNote).HasMaxLength(500).IsRequired();
        builder.Property(x => x.Disposition).HasMaxLength(32);
        builder.Property(x => x.GoodQuantity).HasPrecision(18, 3);
        builder.Property(x => x.ReportNote).HasMaxLength(1000);
        builder.Property(x => x.ScannedBarcode).HasMaxLength(200);
        builder.Property(x => x.RejectionReason).HasMaxLength(500);
        builder.Property(x => x.RedeliveryJobNo).HasMaxLength(100);
        builder.Property(x => x.Outcome).HasMaxLength(32);
        builder.Property(x => x.Version).IsConcurrencyToken();
        builder.Ignore(x => x.IsOpen);
        builder.Ignore(x => x.WasBoundForShelf);
        builder.Ignore(x => x.AllowedDispositions);

        builder.Property(x => x.Defects)
            .HasColumnType("jsonb")
            .HasConversion(
                v => JsonSerializer.Serialize(v, (JsonSerializerOptions?)null),
                v => JsonSerializer.Deserialize<List<string>>(v, (JsonSerializerOptions?)null) ?? new List<string>(),
                new ValueComparer<List<string>>(
                    (a, b) => a != null && b != null && a.SequenceEqual(b),
                    v => v.Aggregate(0, (h, s) => HashCode.Combine(h, s)),
                    v => v.ToList()));

        // One case per failure, and one open case per container of a request.
        builder.HasIndex(x => new { x.JobId, x.ContainerId }).IsUnique();
        builder.HasIndex(x => new { x.TransportRequestId, x.ContainerId })
            .IsUnique()
            .HasFilter("status <> 'CLOSED'")
            .HasDatabaseName("ux_inspection_cases_open_per_container");
        builder.HasIndex(x => x.Status);
        builder.HasIndex(x => x.IssueId);

        builder.HasOne<TransportRequestDetail>()
            .WithMany()
            .HasForeignKey(x => x.DetailId)
            .OnDelete(DeleteBehavior.Cascade);
    }
}
