variable "aws_account_id" {
  description = "The management account. The provider refuses any other account."
  type        = string

  validation {
    condition     = can(regex("^[0-9]{12}$", var.aws_account_id))
    error_message = "aws_account_id must be a 12-digit account id."
  }
}

variable "aws_region" {
  type    = string
  default = "us-east-1"
}

variable "github_repository" {
  description = "owner/name. The only repository either role trusts."
  type        = string
  default     = "ericreilly999/website"
}

variable "create_oidc_provider" {
  description = "true: create the GitHub OIDC provider. false: reuse the one already in the account (only one is allowed per account). Read it first: aws iam list-open-id-connect-providers. No default on purpose."
  type        = bool
  default     = null

  validation {
    condition     = var.create_oidc_provider != null
    error_message = "Set create_oidc_provider in terraform.tfvars after README step 1 (aws iam list-open-id-connect-providers)."
  }
}

variable "oidc_provider_arn" {
  description = "ARN of the existing GitHub provider. Required when create_oidc_provider is false."
  type        = string
  default     = ""

  validation {
    condition     = var.create_oidc_provider != false || can(regex("^arn:aws:iam::[0-9]{12}:oidc-provider/token\\.actions\\.githubusercontent\\.com$", var.oidc_provider_arn))
    error_message = "oidc_provider_arn must be the token.actions.githubusercontent.com provider ARN when create_oidc_provider is false."
  }
}

variable "plan_environment" {
  description = "GitHub environment allowed to assume the plan role. Create it with no required reviewers and a main-only deployment branch policy."
  type        = string
  default     = "mgmt-plan"
}

variable "apply_environment" {
  description = "GitHub environment allowed to assume the apply role. Must have the owner as a required reviewer and a main-only deployment branch policy."
  type        = string
  default     = "production"

  validation {
    condition     = var.apply_environment != var.plan_environment
    error_message = "The apply environment must differ from the plan environment."
  }
}

variable "domain" {
  type    = string
  default = "ericreilly.com"
}

variable "zone_id" {
  description = "The ericreilly.com hosted zone."
  type        = string

  validation {
    condition     = can(regex("^Z[A-Z0-9]{8,32}$", var.zone_id))
    error_message = "zone_id must look like a Route 53 hosted zone id."
  }
}

variable "name_prefix" {
  description = "Prefix the mail_forwarder module uses for its resource names (PR 74: eric-reilly-website)."
  type        = string
  default     = "eric-reilly-website"
}

variable "state_bucket" {
  type    = string
  default = "ericreilly-website-tfstate"
}

variable "lock_table" {
  type    = string
  default = "ericreilly-website-tfstate-lock"
}

variable "forwarder_state_key" {
  description = "The one state object the roles may touch (apply: read/write, plan: read)."
  type        = string
  default     = "interim/mail-forwarder/terraform.tfstate"
}

variable "ssm_path" {
  description = "SSM path the roles may reach, without a trailing slash."
  type        = string
  default     = "/eric-reilly-website/prod"
}

variable "destination_parameter_name" {
  description = "The SecureString holding the forward-to address. Both roles are explicitly denied every ssm action on it. Only the forwarder Lambda's own role reads it."
  type        = string
  default     = "/eric-reilly-website/prod/mail-forward-destination"

  validation {
    condition     = startswith(var.destination_parameter_name, "/")
    error_message = "destination_parameter_name must start with /."
  }
}

variable "require_forwarder_permissions_boundary" {
  description = "true: the apply role may create the forwarder's IAM role only with the boundary policy this root creates (so a compromised pipeline cannot give the Lambda broader rights than the forwarder needs). The mail_forwarder module must then set permissions_boundary on its role."
  type        = bool
  default     = true
}
