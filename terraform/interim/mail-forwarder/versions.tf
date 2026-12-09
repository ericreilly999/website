# ─────────────────────────────────────────────────────────────────────────────
# Interim mail forwarder root (WS-4 build, WS-19 release; T-05).
#
# Standalone root in the management account, where the ericreilly.com zone and
# the live site are today. Not part of terraform/legacy (frozen) or envs/prod
# (website-prod does not exist yet). Applied by the owner from a workstation,
# plan first: docs/runbooks/mail-forwarder.md. When website-prod and the new
# zone exist, the inbound module moves to envs/prod and the four records to
# platform roots/platform-dns (T-04 findings section 6).
#
# State: the existing management-account state bucket and lock table under a
# NEW key, never the legacy key (website/terraform.tfstate). Known gap against
# IAC-02 (management holds state), the same gap the legacy root already has;
# it closes when this root moves to website-prod.
# ─────────────────────────────────────────────────────────────────────────────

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

  backend "s3" {
    bucket         = "ericreilly-website-tfstate"
    key            = "interim/mail-forwarder/terraform.tfstate"
    region         = "us-east-1"
    dynamodb_table = "ericreilly-website-tfstate-lock"
    encrypt        = true
  }
}

# Pinned to the management account, so a credential for any other account
# fails the plan instead of building the stack there.
provider "aws" {
  region              = var.aws_region
  allowed_account_ids = [var.aws_account_id]

  default_tags {
    tags = local.tags
  }
}
