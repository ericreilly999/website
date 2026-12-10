# Management-account access for the website pipeline (GitHub OIDC).
#
# Two roles in the management account, both trusted only by the website repo
# through GitHub's OIDC provider:
#   - a read-only PLAN role (environment mgmt-plan: no reviewers, main only)
#   - an APPLY role (environment production: the owner approves each run)
# Scoped to the interim mail forwarder (terraform/interim/mail-forwarder) and
# nothing else. Applied ONCE, by the owner, in the owner's own terminal with
# PlatformOwnerAdmin. See README.md. No agent session applies this root.

terraform {
  required_version = ">= 1.9.0"

  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "~> 5.0"
    }
  }

  # Same management-account state bucket and lock table as the forwarder, but
  # a different key. Neither role below can read or write this key.
  backend "s3" {
    bucket         = "ericreilly-website-tfstate"
    key            = "interim/mgmt-access/terraform.tfstate"
    region         = "us-east-1"
    dynamodb_table = "ericreilly-website-tfstate-lock"
    encrypt        = true
  }
}

provider "aws" {
  region              = var.aws_region
  allowed_account_ids = [var.aws_account_id]

  default_tags {
    tags = {
      Project   = "eric-reilly-website"
      ManagedBy = "terraform-interim-mgmt-access"
    }
  }
}
