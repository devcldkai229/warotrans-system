terraform {
  required_version = ">= 1.10.0" # S3 native state locking

  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "~> 5.80"
    }
  }
}

provider "aws" {
  region = var.region

  default_tags {
    tags = {
      Project     = "WaroTrans"
      Component   = "Evidence"
      Environment = "prod"
      Stack       = "evidence"
      ManagedBy   = "Terraform"
    }
  }
}
