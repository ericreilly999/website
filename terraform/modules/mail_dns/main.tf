# Mail DNS (WS-4, T-05): the three Easy DKIM CNAMEs and the apex MX for a
# domain whose mail SES receives. Nothing else: no SPF, no DMARC, no
# _amazonses TXT (SES v2 verifies the domain through DKIM). Every record is
# create-only (allow_overwrite = false), so an apply that would replace an
# existing record of the same name and type fails instead.

terraform {
  required_version = ">= 1.9.0"

  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "~> 5.0"
    }
  }
}

variable "zone_id" {
  description = "Route 53 public hosted zone id of var.domain."
  type        = string

  validation {
    condition     = can(regex("^Z[A-Z0-9]{5,31}$", var.zone_id))
    error_message = "zone_id must be a Route 53 hosted zone id (Z followed by upper-case letters and digits)."
  }
}

variable "domain" {
  description = "The apex domain the records belong to, without a trailing dot."
  type        = string
}

variable "dkim_tokens" {
  description = "The three Easy DKIM tokens of the domain's SES identity (mail_forwarder output dkim_tokens)."
  type        = list(string)
}

variable "mx_enabled" {
  description = "Whether the apex MX exists. False removes only the MX (mail is no longer routed to SES); the DKIM records stay. The rollback lever in the runbook."
  type        = bool
  default     = true
}

variable "mx_target" {
  description = "The SES inbound SMTP host for the MX (mail_forwarder output inbound_mx_target, which is ready only after the receipt rule exists)."
  type        = string
}

variable "mx_priority" {
  description = "MX preference value."
  type        = number
  default     = 10
}

variable "dkim_ttl" {
  description = "TTL of the DKIM CNAMEs, in seconds."
  type        = number
  default     = 1800
}

variable "mx_ttl" {
  description = "TTL of the MX, in seconds. Short, so a rollback takes effect quickly."
  type        = number
  default     = 300
}

data "aws_route53_zone" "this" {
  zone_id = var.zone_id
}

locals {
  zone_matches = trimsuffix(data.aws_route53_zone.this.name, ".") == var.domain && !coalesce(data.aws_route53_zone.this.private_zone, false)
}

resource "aws_route53_record" "dkim" {
  count = 3

  zone_id         = var.zone_id
  name            = "${var.dkim_tokens[count.index]}._domainkey.${var.domain}"
  type            = "CNAME"
  ttl             = var.dkim_ttl
  records         = ["${var.dkim_tokens[count.index]}.dkim.amazonses.com"]
  allow_overwrite = false

  lifecycle {
    precondition {
      condition     = local.zone_matches
      error_message = "zone_id is not the public hosted zone of the domain."
    }
  }
}

resource "aws_route53_record" "mx" {
  count = var.mx_enabled ? 1 : 0

  zone_id         = var.zone_id
  name            = var.domain
  type            = "MX"
  ttl             = var.mx_ttl
  records         = ["${var.mx_priority} ${var.mx_target}"]
  allow_overwrite = false

  lifecycle {
    precondition {
      condition     = local.zone_matches
      error_message = "zone_id is not the public hosted zone of the domain."
    }
  }

  # MX last: the DKIM records go in first, so SES can start verifying the
  # identity in the same apply.
  depends_on = [aws_route53_record.dkim]
}

output "dkim_record_names" {
  description = "FQDNs of the three DKIM CNAMEs."
  value       = aws_route53_record.dkim[*].fqdn
}

output "mx_record" {
  description = "The apex MX value, or null when mx_enabled is false."
  value       = var.mx_enabled ? "${var.mx_priority} ${var.mx_target}" : null
}
