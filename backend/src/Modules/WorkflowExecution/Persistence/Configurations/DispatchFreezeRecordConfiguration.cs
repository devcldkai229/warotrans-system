using Microsoft.EntityFrameworkCore;
using Microsoft.EntityFrameworkCore.Metadata.Builders;
using WaroTrans.WorkflowExecution.Entities;

namespace WaroTrans.WorkflowExecution.Persistence.Configurations;

public sealed class DispatchFreezeRecordConfiguration : IEntityTypeConfiguration<DispatchFreezeRecord>
{
    public void Configure(EntityTypeBuilder<DispatchFreezeRecord> builder)
    {
        builder.ToTable("dispatch_freeze");
        builder.HasKey(x => x.Id);
        builder.Property(x => x.Id).ValueGeneratedNever();
        builder.Property(x => x.Reason).HasMaxLength(500);
        builder.Property(x => x.SetBy).HasMaxLength(200);
    }
}
