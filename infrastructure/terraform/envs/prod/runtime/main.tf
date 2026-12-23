# envs/prod/runtime: what is billed per hour (deployment plan §6, §14): NAT Gateway, ECR interface endpoints, the ALB
# (HTTPS 443, regional certificate of the dns stack), origin.synctis.in, the ECS cluster with its two node pools, the
# services (Host, Recorder, Worker, AI API + worker) and the migration task definition. Holds no data.
#   operating mode "lab-hours":  scripts/prod-stop.sh destroys THIS stack after the deployment guard says the fleet is
#                                idle and the footage is uploaded; prod-start.sh applies it again.
#   operating mode "always-on":  it stays (envs/prod/prod.env OPERATING_MODE); prod-stop.sh refuses.
# Images: the release manifest /warotrans-prod/release (scripts/prod-deploy.sh). Evidence settings: the prod/evidence
# outputs (no SSM copy, no demo parameter).
#
#   terraform init -backend-config="bucket=<state bucket>"; terraform apply -var state_bucket=<state bucket>

terraform {
  required_version = ">= 1.10.0"
  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "~> 5.80"
    }
  }
  backend "s3" {
    key          = "warotrans/prod/runtime.tfstate"
    region       = "ap-southeast-1"
    encrypt      = true
    use_lockfile = true
  }
}

provider "aws" {
  region = "ap-southeast-1"
  default_tags {
    tags = { Project = "WaroTrans", Environment = "prod", Stack = "runtime", ManagedBy = "Terraform" }
  }
}

variable "state_bucket" {
  type = string
}

variable "images" {
  description = "Override of the release images (repository@sha256:digest) for system, evidence-recorder, evidence-worker, ai."
  type        = map(string)
  default     = null
}

variable "semantic_bundle_s3_uri" {
  description = "Semantic bundle of the map the robots run (same files and fingerprint as the robots' BUNDLE)."
  type        = string
  default     = "s3://warotrans-ob-storage/semantic/map_one_v039/" # scripts/upload-semantic-bundle.sh
}

variable "enable_ai" {
  description = "Run WaroTrans.AI (API + worker, OpenAI spend). Needs the image \"ai\" in the release and the ai secret."
  type        = bool
  default     = true
}

variable "ai_total_usd_budget" {
  description = "Hard cap of all OpenAI spend (table ai.model_spend, survives restarts)."
  type        = string
  default     = "1000"
}

variable "business_instance_type" {
  type    = string
  default = "t4g.medium"
}

variable "evidence_instance_type" {
  type    = string
  default = "t4g.small"
}

data "terraform_remote_state" "persistent" {
  backend = "s3"
  config  = { bucket = var.state_bucket, key = "warotrans/prod/persistent.tfstate", region = "ap-southeast-1" }
}

data "terraform_remote_state" "edge" {
  backend = "s3"
  config  = { bucket = var.state_bucket, key = "warotrans/prod/edge.tfstate", region = "ap-southeast-1" }
}

data "terraform_remote_state" "evidence" {
  backend = "s3"
  config  = { bucket = var.state_bucket, key = "warotrans/prod/evidence.tfstate", region = "ap-southeast-1" }
}

data "terraform_remote_state" "dns" {
  backend = "s3"
  config  = { bucket = var.state_bucket, key = "warotrans/prod/dns.tfstate", region = "ap-southeast-1" }
}

data "aws_ssm_parameter" "release" {
  name = data.terraform_remote_state.persistent.outputs.release_parameter
}

locals {
  images            = coalesce(var.images, jsondecode(data.aws_ssm_parameter.release.insecure_value).images) # String parameter: digests only, no secret
  evidence_settings = data.terraform_remote_state.evidence.outputs.evidence_settings
}

# A plan without images or with a mutable tag never starts production (§11.2: immutable digests of one release).
resource "terraform_data" "release_images" {
  input = local.images
  lifecycle {
    precondition {
      condition = alltrue([for k in concat(["system", "evidence-recorder", "evidence-worker"], var.enable_ai ? ["ai"] : []) :
      can(local.images[k]) && can(regex("@sha256:[0-9a-f]{64}$", local.images[k]))])
      error_message = "The release needs system, evidence-recorder, evidence-worker (and ai) as repository@sha256:<digest>: run scripts/prod-deploy.sh publish first."
    }
  }
}

locals {
  p       = data.terraform_remote_state.persistent.outputs
  dns     = data.terraform_remote_state.dns.outputs
  web_url = data.terraform_remote_state.edge.outputs.web_url
  region  = local.p.region
  s       = local.p.secret_arns
  # ECS secret reference to one JSON key of a Secrets Manager secret
  ref = { for k, arn in local.s : k => "${arn}:%s::" }
  # Every .NET process runs as Production: the fail-fast configuration guards apply (no Local provider, no laptop URL,
  # no Lab, fresh secrets).
  production = { ASPNETCORE_ENVIRONMENT = "Production", DOTNET_ENVIRONMENT = "Production" }
}

module "nat" {
  source                  = "../../../modules/nat"
  name                    = local.p.name
  public_subnet_id        = local.p.public_subnet_ids[0]
  private_route_table_ids = local.p.private_route_table_ids
}

module "ecr_endpoints" {
  source            = "../../../modules/ecr-endpoints"
  name              = local.p.name
  region            = local.region
  vpc_id            = local.p.vpc_id
  subnet_ids        = [local.p.app_subnet_ids[0]]
  security_group_id = local.p.security_groups.vpce
}

module "alb" {
  source              = "../../../modules/alb"
  name                = local.p.name
  vpc_id              = local.p.vpc_id
  public_subnet_ids   = local.p.public_subnet_ids
  security_group_id   = local.p.security_groups.alb
  origin_verify_value = data.terraform_remote_state.edge.outputs.origin_verify_value
  certificate_arn     = local.dns.alb_certificate_arn # origin.synctis.in + synctis.in (CloudFront forwards Host)
}

# CloudFront's origin. Exists only while the runtime runs: with the runtime off the name does not resolve and the API
# answers 502 (the web still loads from S3).
resource "aws_route53_record" "origin" {
  zone_id = local.dns.zone_id
  name    = local.dns.origin_domain
  type    = "A"
  alias {
    name                   = module.alb.dns_name
    zone_id                = module.alb.zone_id
    evaluate_target_health = true
  }
}

module "cluster" {
  source                = "../../../modules/ecs-cluster"
  name                  = local.p.name
  subnet_ids            = local.p.app_subnet_ids
  instance_profile_name = local.p.iam.node_instance_profile
  pools = {
    business = {
      instance_type     = var.business_instance_type
      security_group_id = local.p.security_groups.business
      min_size          = 1
      max_size          = 1 # 2 only after multi-replica safety tests (design §5)
      desired_capacity  = 1
    }
    evidence = {
      instance_type     = var.evidence_instance_type
      security_group_id = local.p.security_groups.evidence
      min_size          = 1
      max_size          = 1
      desired_capacity  = 1
    }
  }
  depends_on = [module.nat, module.ecr_endpoints] # nodes need egress to join the cluster
}

locals {
  # Traffic as tested on the lab robots (RealRobot profile): Semantic + Zones, footprints, queue points, corridors, homes.
  # Without it the Host falls back to appsettings.json (Traffic:Mode Active). scripts/check-system-settings.py keeps it
  # in step with the profile.
  system_lab_settings = jsondecode(file("${path.module}/system-settings.json")).settings
  system_environment = merge(local.system_lab_settings, local.production, {
    ASPNETCORE_FORWARDEDHEADERS_ENABLED = "true"
    # Fault Injection Lab on production: owner decision 2026-12-09 (defence demo). Both flags are needed.
    Lab__Enabled           = "true"
    Lab__AllowInProduction = "true"
    # A robot that boots (systemd autostart) comes online unlocalized: the Host asks it to scan-match itself against
    # its last pose / home / endpoints, standing still (no spin); an unsure match is left to a person.
    FleetLocalization__AutoOnConnect           = "true"
    FleetLocalization__AutoAllowSpin           = "false"
    LiveCamera__Provider                       = "CloudRelay"
    ReverseProxy__TrustCloudFrontProto         = "true"
    ReverseProxy__TrustCloudFrontViewerAddress = "true"
    Mqtt__Host                                 = local.p.iot_endpoint
    Mongo__DatabaseName                        = "warotrans_operations"
    EvidenceBridge__RecorderBaseUrl            = local.web_url # through CloudFront: it adds the origin header
    Cors__AllowedOrigins__0                    = local.web_url
    Traffic__SemanticMapS3Uri                  = var.semantic_bundle_s3_uri
    Traffic__SemanticMapS3Region               = local.region
    MapAssetStorage__S3__BucketName            = local.p.evidence_bucket
    MapAssetStorage__S3__Region                = local.region
    Jira__WebBaseUrl                           = local.web_url # links in the tickets
  })
  system_secrets = {
    ConnectionStrings__PostgreSQL   = format(local.ref["connection-strings"], "system_postgres")
    Postgres__ConnectionString      = format(local.ref["connection-strings"], "system_postgres")
    ConnectionStrings__MongoDB      = format(local.ref["connection-strings"], "mongo")
    Mongo__ConnectionString         = format(local.ref["connection-strings"], "mongo")
    Authentication__Jwt__Key        = format(local.ref["app"], "jwt_key")
    EvidenceBridge__ServiceToken    = format(local.ref["app"], "evidence_service_token")
    Mqtt__ClientCertificatePem      = format(local.ref["iot-host"], "cert_pem")
    Mqtt__ClientPrivateKeyPem       = format(local.ref["iot-host"], "private_key_pem")
    ReverseProxy__OriginVerifyValue = format(local.ref["origin-verify"], "value")
    Deployment__OperatorToken       = format(local.ref["app"], "deploy_operator_token")
    # Issue reports -> Jira tickets (scripts/jira-secrets.sh sets the four keys; they must exist before the apply).
    Jira__BaseUrl    = format(local.ref["app"], "jira_base_url")
    Jira__Email      = format(local.ref["app"], "jira_email")
    Jira__ApiToken   = format(local.ref["app"], "jira_api_token")
    Jira__ProjectKey = format(local.ref["app"], "jira_project_key")
  }
  evidence_environment = merge(local.evidence_settings, local.production, {
    ASPNETCORE_FORWARDEDHEADERS_ENABLED = "true"
    Evidence__CoreBaseUrl               = local.web_url
    Evidence__MigrateOnStartup          = "true" # the Recorder is the only owner of the Evidence migrations (ADR 0012)
  })
  evidence_secrets = {
    ConnectionStrings__Evidence = format(local.ref["connection-strings"], "evidence_postgres")
    Evidence__ServiceToken      = format(local.ref["app"], "evidence_service_token")
    Authentication__Jwt__Key    = format(local.ref["app"], "jwt_key")
  }
}

module "system" {
  source             = "../../../modules/ecs-service"
  name               = "warotrans-system"
  cluster_arn        = module.cluster.cluster_arn
  capacity_provider  = module.cluster.capacity_providers["business"]
  image              = local.images["system"]
  container_port     = 5090
  cpu                = 512
  memory_reservation = 1024
  memory             = 2560
  environment        = local.system_environment
  secrets            = local.system_secrets
  execution_role_arn = local.p.iam.execution_role_arn
  task_role_arn      = local.p.iam.task_role_arns.system
  log_group          = local.p.log_groups.system
  region             = local.region
  target_group_arn   = module.alb.target_group_arns.system
  depends_on         = [module.cluster]
}

# One-off: scripts/prod-deploy.sh migrate (after a manual RDS snapshot; the release may drop a column).
module "migrate" {
  source             = "../../../modules/ecs-service"
  name               = "warotrans-system-migrate"
  create_service     = false
  cluster_arn        = module.cluster.cluster_arn
  capacity_provider  = module.cluster.capacity_providers["business"]
  image              = local.images["system"]
  command            = ["--migrate"]
  cpu                = 256
  memory_reservation = 384
  memory             = 768
  environment        = merge(local.production, { Mongo__DatabaseName = "warotrans_operations" })
  secrets = {
    ConnectionStrings__PostgreSQL = format(local.ref["connection-strings"], "system_postgres_migrator")
    Postgres__ConnectionString    = format(local.ref["connection-strings"], "system_postgres_migrator")
    ConnectionStrings__MongoDB    = format(local.ref["connection-strings"], "mongo")
    Mongo__ConnectionString       = format(local.ref["connection-strings"], "mongo")
    Authentication__Jwt__Key      = format(local.ref["app"], "jwt_key")
    EvidenceBridge__ServiceToken  = format(local.ref["app"], "evidence_service_token") # validated at start
  }
  execution_role_arn = local.p.iam.execution_role_arn
  task_role_arn      = local.p.iam.task_role_arns.system
  log_group          = local.p.log_groups.migrate
  region             = local.region
}

module "recorder" {
  source             = "../../../modules/ecs-service"
  name               = "warotrans-evidence-recorder"
  cluster_arn        = module.cluster.cluster_arn
  capacity_provider  = module.cluster.capacity_providers["evidence"]
  image              = local.images["evidence-recorder"]
  container_port     = 5095
  cpu                = 256
  memory_reservation = 384
  memory             = 768
  environment        = local.evidence_environment
  secrets            = local.evidence_secrets
  execution_role_arn = local.p.iam.execution_role_arn
  task_role_arn      = local.p.iam.task_role_arns.recorder
  log_group          = local.p.log_groups["evidence-recorder"]
  region             = local.region
  target_group_arn   = module.alb.target_group_arns.recorder
  depends_on         = [module.cluster]
}

module "worker" {
  source             = "../../../modules/ecs-service"
  name               = "warotrans-evidence-worker"
  cluster_arn        = module.cluster.cluster_arn
  capacity_provider  = module.cluster.capacity_providers["evidence"]
  image              = local.images["evidence-worker"]
  cpu                = 256
  memory_reservation = 512
  memory             = 896
  environment        = local.evidence_environment
  secrets            = { ConnectionStrings__Evidence = format(local.ref["connection-strings"], "evidence_postgres") }
  execution_role_arn = local.p.iam.execution_role_arn
  task_role_arn      = local.p.iam.task_role_arns.worker
  log_group          = local.p.log_groups["evidence-worker"]
  region             = local.region
  depends_on         = [module.cluster]
}

# WaroTrans.AI: reads the System API and the Recorder through https://synctis.in (CloudFront adds the origin header), its
# own schema `ai` in the System database (role warotrans_ai, scripts/db-bootstrap.sh), OpenAI over the NAT. Read-only
# toward WaroTrans: no MQTT, no robot command (its CLAUDE.md).
locals {
  ai_environment = {
    AI_HOST_URL         = local.web_url
    AI_RECORDER_URL     = local.web_url
    AI_WEB_BASE_URL     = local.web_url
    AI_PATH_PREFIX      = "/api/ai"
    AI_SVC_USER         = "svc-ai"
    AI_SPEND_STORE      = "db"
    AI_TOTAL_USD_BUDGET = var.ai_total_usd_budget
    AI_MAX_USD_PER_RUN  = "0"
    AI_MAX_TOKENS       = "0"
    AI_MAX_RUN_SECONDS  = "3600"
    AI_MAX_TOOL_CALLS   = "200"
    AI_MAX_AGENT_TURNS  = "14"
    # Same models as the laptop (2026-12-19, about 0.5 USD per investigation; gpt-5.5 + pro cost 6). Without them the defaults (gpt-4.1-mini) run.
    AI_MODEL_FAST            = "gpt-4.1-mini"
    AI_MODEL_REASONING       = "gpt-5.4-mini"
    AI_MODEL_JUDGE           = "gpt-5.4-mini"
    AI_REASONING_EFFORT      = "medium"
    AI_MODEL_TIMEOUT_SECONDS = "900"
    AI_MAX_RECHECK_TURNS     = "3"
    # Nothing is examined or paid for until a person presses "Investigate with AI" on a trip.
    AI_AUTO_DETECT      = "false"
    AI_AUTO_INVESTIGATE = "false"
    # A chat answer is one HTTP request: CloudFront gives up after 60 s (origin_read_timeout), the ALB after 120 s.
    AI_CHAT_REASONING_EFFORT = "low"
    AI_CHAT_MAX_TURNS        = "4"
  }
  ai_secrets = {
    OPENAI_API_KEY  = format(local.ref["ai"], "openai_api_key")
    AI_SVC_PASSWORD = format(local.ref["ai"], "svc_password")
    AI_DB_URL       = format(local.ref["connection-strings"], "ai_postgres")
  }
}

module "ai_api" {
  count              = var.enable_ai ? 1 : 0
  source             = "../../../modules/ecs-service"
  name               = "warotrans-ai-api"
  cluster_arn        = module.cluster.cluster_arn
  capacity_provider  = module.cluster.capacity_providers["business"]
  image              = local.images["ai"]
  container_port     = 8090
  cpu                = 256
  memory_reservation = 384
  memory             = 768
  environment        = local.ai_environment
  secrets            = local.ai_secrets
  execution_role_arn = local.p.iam.execution_role_arn
  task_role_arn      = local.p.iam.task_role_arns.ai
  log_group          = local.p.log_groups["ai-api"]
  region             = local.region
  target_group_arn   = module.alb.target_group_arns.ai
  depends_on         = [module.cluster]
}

module "ai_worker" {
  count              = var.enable_ai ? 1 : 0
  source             = "../../../modules/ecs-service"
  name               = "warotrans-ai-worker"
  cluster_arn        = module.cluster.cluster_arn
  capacity_provider  = module.cluster.capacity_providers["business"]
  image              = local.images["ai"]
  command            = ["python", "-m", "warotrans_ai.interfaces.worker.main"]
  cpu                = 256
  memory_reservation = 384
  memory             = 768
  environment        = local.ai_environment
  secrets            = local.ai_secrets
  execution_role_arn = local.p.iam.execution_role_arn
  task_role_arn      = local.p.iam.task_role_arns.ai
  log_group          = local.p.log_groups["ai-worker"]
  region             = local.region
  depends_on         = [module.cluster]
}

output "alb_dns_name" {
  value = module.alb.dns_name
}

output "cluster_name" {
  value = module.cluster.cluster_name
}

output "services" {
  value = {
    system    = module.system.service_name
    recorder  = module.recorder.service_name
    worker    = module.worker.service_name
    ai_api    = var.enable_ai ? module.ai_api[0].service_name : null
    ai_worker = var.enable_ai ? module.ai_worker[0].service_name : null
  }
}

output "migrate_task_family" {
  value = module.migrate.family
}

output "nat_public_ip" {
  value = module.nat.public_ip
}

output "app_subnet_ids" {
  value = local.p.app_subnet_ids
}

output "business_sg_id" {
  value = local.p.security_groups.business
}

output "origin_fqdn" {
  value = aws_route53_record.origin.fqdn
}

output "images" {
  value = local.images
}
