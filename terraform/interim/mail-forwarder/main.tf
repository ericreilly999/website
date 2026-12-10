# Calls modules only; no resource blocks in a root.

locals {
  tags = {
    Project     = var.project
    Environment = var.environment
    ManagedBy   = "terraform"
    Purpose     = "mail-forwarder-ws4"
  }
}

module "mail_forwarder" {
  source = "../../modules/mail_forwarder"

  name_prefix                = "${var.project}-mail"
  domain                     = var.domain
  recipients                 = var.recipients
  sender_local_part          = var.sender_local_part
  destination_parameter_name = var.destination_parameter_name
  existing_rule_set_name     = var.existing_rule_set_name
  activate_rule_set          = var.activate_rule_set
  receipt_rule_enabled       = var.receipt_rule_enabled
  sandbox_recipient_grant    = var.sandbox_recipient_grant
  tags                       = local.tags
}

module "mail_dns" {
  source = "../../modules/mail_dns"

  zone_id     = var.zone_id
  domain      = var.domain
  dkim_tokens = module.mail_forwarder.dkim_tokens
  mx_enabled  = var.mx_record_enabled
  # Depends on the receipt rule (output depends_on), so the MX is written last.
  mx_target = module.mail_forwarder.inbound_mx_target
}
