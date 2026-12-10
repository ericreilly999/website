# Mail forwarder (WS-4, T-05): provider requirements only. The calling root
# configures the provider and its account pin. Adapted (copied, not referenced)
# from GenCast's modules/support-forwarder, moved from AWS provider ~> 6.0 to the
# ~> 5.0 this repo pins (data.aws_region.current.name, not .region).
terraform {
  required_version = ">= 1.9.0"

  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "~> 5.0"
    }
    archive = {
      source  = "hashicorp/archive"
      version = "~> 2.4"
    }
  }
}

data "aws_caller_identity" "current" {}

data "aws_region" "current" {}

data "aws_partition" "current" {}
