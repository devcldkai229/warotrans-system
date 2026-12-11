# Read by envs/prod/runtime (Recorder/Worker settings) and envs/prod/edge (media.synctis.in record). No secret here.

output "bucket_name" {
  value = module.storage.bucket_name
}

output "queue_urls" {
  value = module.queues.queue_urls
}

output "mediaconvert_queue_arn" {
  value = module.mediaconvert.queue_arn
}

output "mediaconvert_role_arn" {
  value = module.mediaconvert.role_arn
}

output "playback_domain" {
  description = "The signer's hostname (signatures are bound to it)."
  value       = local.playback_domain
}

output "playback_distribution" {
  description = "Target of the media.<domain> alias records (edge stack)."
  value = {
    id          = module.cdn.distribution_id
    domain_name = module.cdn.domain_name
    zone_id     = "Z2FDTNDATAQYW2" # every CloudFront distribution
  }
}

output "cloudfront_key_pair_id" {
  value = module.cdn.public_key_id
}

output "iam_users" {
  value = { recorder = module.iam.recorder_user, worker = module.iam.worker_user }
}

output "cloudtrail_arn" {
  value = var.enable_cloudtrail ? aws_cloudtrail.management[0].arn : null
}

# The Recorder's and Worker's Evidence__* settings (envs/prod/runtime injects them; no SSM copy, no demo parameter).
output "evidence_settings" {
  value = {
    "Evidence__Storage__Provider"                 = "S3"
    "Evidence__Storage__RawBucket"                = module.storage.bucket_name
    "Evidence__Storage__PlaybackBucket"           = module.storage.bucket_name
    "Evidence__Storage__Region"                   = var.region
    "Evidence__Queues__Provider"                  = "Sqs"
    "Evidence__Queues__Region"                    = var.region
    "Evidence__Queues__Urls__segment-ingest"      = module.queues.queue_urls["segment-ingest"]
    "Evidence__Queues__Urls__media-process"       = module.queues.queue_urls["media-process"]
    "Evidence__Queues__Urls__media-result"        = module.queues.queue_urls["media-result"]
    "Evidence__Media__Provider"                   = "MediaConvert"
    "Evidence__Media__Region"                     = var.region
    "Evidence__Media__MediaConvertQueueArn"       = module.mediaconvert.queue_arn
    "Evidence__Media__MediaConvertRoleArn"        = module.mediaconvert.role_arn
    "Evidence__Playback__Provider"                = "CloudFront"
    "Evidence__Playback__GrantMode"               = "Query"
    "Evidence__Playback__CloudFrontDomain"        = local.playback_domain
    "Evidence__Playback__CloudFrontKeyPairId"     = module.cdn.public_key_id
    "Evidence__Playback__PrivateKeyParameterName" = var.signing_key_parameter_name
    "Evidence__Playback__Region"                  = var.region
    "Evidence__Playback__GrantMinutes"            = "10"
  }
}
