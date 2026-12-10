variable "name_prefix" {
  description = "Prefix for every resource name (bucket, Lambda, role, queue, rule set, rule). Lower-case letters, digits and hyphens."
  type        = string

  validation {
    condition     = can(regex("^[a-z0-9][a-z0-9-]{2,38}[a-z0-9]$", var.name_prefix))
    error_message = "name_prefix must be 4 to 40 characters of lower-case letters, digits and hyphens, starting and ending with a letter or digit."
  }
}

variable "domain" {
  description = "The mail domain: the SES domain identity (Easy DKIM) that receives the mail and signs the forwarded copy. Passed by the calling root; the module holds no hostname literal."
  type        = string

  validation {
    condition     = can(regex("^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$", var.domain))
    error_message = "domain must be a lower-case DNS name without a trailing dot, such as example.com."
  }
}

variable "recipients" {
  description = "Full addresses the receipt rule accepts and forwards, each under var.domain. Mail to any other address at the domain matches no rule and SES rejects it."
  type        = list(string)

  validation {
    condition     = length(var.recipients) > 0 && alltrue([for r in var.recipients : can(regex("^[a-z0-9._+-]+@", r)) && endswith(r, "@${var.domain}")])
    error_message = "recipients must be one or more lower-case addresses, each ending in @<domain>."
  }
}

variable "sender_local_part" {
  description = "Local part of the address the forwarded copy is sent from (<sender_local_part>@<domain>). The Lambda role may send only as this address (ses:FromAddress condition). It is not one of the recipients, so a reply to it is rejected rather than looped."
  type        = string
  default     = "forwarder"

  validation {
    condition     = can(regex("^[a-z0-9._-]{1,64}$", var.sender_local_part))
    error_message = "sender_local_part must be 1 to 64 lower-case letters, digits, dots, hyphens or underscores."
  }
}

variable "destination_parameter_name" {
  description = "Name of the SSM SecureString that holds the forwarding destination. Terraform never creates, reads or holds this parameter or its value; the owner places it after the first apply (runbook docs/runbooks/mail-forwarder.md). The name only."
  type        = string

  validation {
    condition     = can(regex("^/[A-Za-z0-9_./-]+$", var.destination_parameter_name))
    error_message = "destination_parameter_name must be an absolute SSM parameter path such as /project/env/name."
  }
}

variable "existing_rule_set_name" {
  description = "Name of a receipt rule set that is ALREADY ACTIVE in this account and region, to add the forward rule to. SES allows one active rule set per region. Null (default): the module creates its own rule set and, when activate_rule_set is true, makes it the active one. Set this when `aws ses describe-active-receipt-rule-set` returns a set, or activating ours would switch that set off."
  type        = string
  default     = null

  validation {
    condition     = var.existing_rule_set_name == null || can(regex("^[A-Za-z0-9._-]{1,64}$", coalesce(var.existing_rule_set_name, "-")))
    error_message = "existing_rule_set_name must be null or a rule set name (letters, digits, dots, hyphens, underscores; at most 64)."
  }
}

variable "activate_rule_set" {
  description = "Whether to make the module's own rule set the region's active one. Only used when existing_rule_set_name is null. Activating a set deactivates whichever set was active before; the calling root must gate this on what is actually active (the interim root's active_rule_set_observed), and the check block warns when another set is active. Once applied, the activation has prevent_destroy: turning this off later needs a terraform state rm first (see ses.tf)."
  type        = bool
  default     = true
}

variable "receipt_rule_enabled" {
  description = "Whether the forward receipt rule is enabled. False keeps every resource but stops SES from storing or forwarding mail for the recipients (a rollback lever that keeps the MX)."
  type        = bool
  default     = true
}

variable "sandbox_recipient_grant" {
  description = "While the account is in the SES sandbox, SES also authorizes SendRawEmail against the verified RECIPIENT identity, whose ARN holds the destination address and so cannot be named here. True adds a grant on identity/* in this account and region, still limited by the ses:FromAddress condition to the forwarder address. Leave false once the account has production access."
  type        = bool
  default     = false
}

variable "raw_mail_retention_days" {
  description = "Days the raw-mail bucket keeps each stored message before expiry. Also the DLQ's retention, so a failed forward can be replayed while its raw mail still exists."
  type        = number
  default     = 7

  validation {
    condition     = var.raw_mail_retention_days >= 1 && var.raw_mail_retention_days <= 14
    error_message = "raw_mail_retention_days must be between 1 and 14 (the DLQ's retention cap)."
  }
}

variable "log_retention_days" {
  description = "CloudWatch Logs retention for the forwarder's log group."
  type        = number
  default     = 30
}

variable "tags" {
  description = "Tags for every taggable resource (Project, Environment, ManagedBy at least)."
  type        = map(string)
}
