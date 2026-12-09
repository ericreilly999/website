variable "aws_account_id" {
  description = "The account this root may run in: the management account that holds the ericreilly.com zone today. Pins the provider (allowed_account_ids)."
  type        = string

  validation {
    condition     = can(regex("^[0-9]{12}$", var.aws_account_id))
    error_message = "aws_account_id must be a 12-digit AWS account id."
  }
}

variable "aws_region" {
  description = "Region for SES receiving, the Lambda and the bucket. SES inbound exists in only some regions; the MX target follows this region."
  type        = string
  default     = "us-east-1"
}

variable "project" {
  description = "Project name: the Project tag and the resource name prefix."
  type        = string
  default     = "eric-reilly-website"
}

variable "environment" {
  description = "Environment tag value."
  type        = string
  default     = "prod"
}

variable "domain" {
  description = "The mail domain (apex), without a trailing dot."
  type        = string
}

variable "zone_id" {
  description = "Route 53 public hosted zone id of var.domain, in this account."
  type        = string
}

variable "recipients" {
  description = "Addresses forwarded to the destination. Each must be under var.domain."
  type        = list(string)
}

variable "sender_local_part" {
  description = "Local part of the address forwarded copies are sent from."
  type        = string
  default     = "forwarder"
}

variable "destination_parameter_name" {
  description = "Name of the SSM SecureString holding the forwarding destination. Terraform never creates it or reads its value."
  type        = string
}

variable "existing_rule_set_name" {
  description = "Set to the name `aws ses describe-active-receipt-rule-set` returns when the account already has an active rule set; the forward rule is then added to that set and no set is created or activated. Null: create and activate a new set."
  type        = string
  default     = null
}

variable "activate_rule_set" {
  description = "Whether to activate the new rule set (only when existing_rule_set_name is null)."
  type        = bool
  default     = true
}

variable "receipt_rule_enabled" {
  description = "Whether the forward receipt rule is enabled (rollback lever)."
  type        = bool
  default     = true
}

variable "mx_record_enabled" {
  description = "Whether the apex MX exists (rollback lever: false removes only the MX)."
  type        = bool
  default     = true
}

variable "sandbox_recipient_grant" {
  description = "True only while the account is in the SES sandbox and the destination is a verified identity (runbook step 5)."
  type        = bool
  default     = false
}
