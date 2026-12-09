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

variable "active_rule_set_observed" {
  description = "What the owner saw at runbook step 1: the literal output of `aws ses describe-active-receipt-rule-set ... --query 'Metadata.Name' --output text`, so `None` or the active set's name. Required, no default, committed in terraform.tfvars. It is the hard gate on WS-4's term that the rule is added to an already active set and nothing replaces it: a plan that would create and activate a new set while another set was observed active fails validation."
  type        = string

  validation {
    condition     = var.active_rule_set_observed != "UNREAD-run-runbook-step-1"
    error_message = "active_rule_set_observed has not been filled in. Run runbook step 1 (docs/runbooks/mail-forwarder.md): aws ses describe-active-receipt-rule-set --region us-east-1 --profile eric-mgmt-readonly-tf --query 'Metadata.Name' --output text. Put its output (None, or the set's name) in terraform.tfvars as active_rule_set_observed; when it is a name, also set existing_rule_set_name to that same name. Then plan again."
  }

  validation {
    condition     = var.active_rule_set_observed == "None" || can(regex("^[A-Za-z0-9._-]{1,64}$", var.active_rule_set_observed))
    error_message = "active_rule_set_observed must be None or an SES receipt rule set name (letters, digits, dots, hyphens, underscores; at most 64), exactly as runbook step 1 printed it."
  }

  # Cross-variable (Terraform >= 1.9). None, or this root's own set (what step 1
  # prints once this root's set is active): no other set is active, so the root
  # creates and activates its own set. Any other name: the rule goes into that
  # set and nothing is created or activated.
  validation {
    condition = (
      contains(["None", "${var.project}-mail-inbound"], var.active_rule_set_observed)
      ? var.existing_rule_set_name == null
      : var.existing_rule_set_name == var.active_rule_set_observed
    )
    error_message = "existing_rule_set_name does not match active_rule_set_observed. Another SES receipt rule set was observed active; creating and activating a new set would switch it off (WS-4: the rule is added to it, nothing replaces it). When active_rule_set_observed is None (or this root's own set), existing_rule_set_name must be null; otherwise it must equal active_rule_set_observed. Fix terraform.tfvars, do not override with -var."
  }
}

variable "existing_rule_set_name" {
  description = "The already active rule set to add the forward rule to; no set is then created or activated. Null: create and activate this root's own set. Must agree with active_rule_set_observed (validated there). Committed in terraform.tfvars."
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
  description = "Whether the apex MX exists. Default false: apply 1 builds everything but the MX, and the owner sets it true in terraform.tfvars for apply 2 only once the destination is placed, the sandbox route is settled and DKIM shows SUCCESS (runbook step 6). Back to false is the rollback lever that removes only the MX."
  type        = bool
  default     = false
}

variable "sandbox_recipient_grant" {
  description = "True only while the account is in the SES sandbox and the destination is a verified identity (runbook step 5)."
  type        = bool
  default     = false
}
