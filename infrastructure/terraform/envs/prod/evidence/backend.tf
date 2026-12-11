# Remote state in the existing bootstrap bucket (warotrans-tfstate-<account>), native S3 locking (Terraform >= 1.10).
#   terraform init -backend-config="bucket=warotrans-tfstate-<account id>"     (scripts/prod-lib.sh does this)
# This stack OWNS the Evidence resources that envs/dev created (bucket warotrans-ob-storage and its bucket-wide policy,
# lifecycle and notification, the SQS queues, MediaConvert, EventBridge, the playback CloudFront). Their state moves
# here once with scripts/prod-migrate-state.sh; envs/dev is then retired and refuses to plan.
terraform {
  backend "s3" {
    key          = "warotrans/prod/evidence.tfstate"
    region       = "ap-southeast-1"
    encrypt      = true
    use_lockfile = true
  }
}
