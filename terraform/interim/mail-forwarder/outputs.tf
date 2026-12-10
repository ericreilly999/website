output "dkim_tokens" {
  description = "The three Easy DKIM tokens (relayed to the zone-move copy and, later, platform roots/platform-dns). Not secret."
  value       = module.mail_forwarder.dkim_tokens
}

output "dkim_record_names" {
  description = "FQDNs of the three DKIM CNAMEs this root wrote."
  value       = module.mail_dns.dkim_record_names
}

output "mx_record" {
  description = "The apex MX value this root wrote, or null when mx_record_enabled is false."
  value       = module.mail_dns.mx_record
}

output "rule_set_name" {
  description = "The receipt rule set holding the forward rule."
  value       = module.mail_forwarder.rule_set_name
}

output "rule_set_activated_here" {
  description = "True when this root created and activated the rule set."
  value       = module.mail_forwarder.rule_set_activated_here
}

output "receipt_rule_name" {
  description = "Name of the forward receipt rule."
  value       = module.mail_forwarder.receipt_rule_name
}

output "receipt_rule_actions" {
  description = "The forward rule's actions with their positions (s3, lambda, stop:RuleSet)."
  value       = module.mail_forwarder.receipt_rule_actions
}

output "sender_address" {
  description = "The address forwarded copies are sent from."
  value       = module.mail_forwarder.sender_address
}

output "destination_parameter_name" {
  description = "Name of the SecureString the owner places (runbook step 4). The name only."
  value       = module.mail_forwarder.destination_parameter_name
}

output "function_name" {
  description = "Name of the forwarder Lambda."
  value       = module.mail_forwarder.function_name
}

output "log_group_name" {
  description = "The forwarder's log group."
  value       = module.mail_forwarder.log_group_name
}

output "raw_mail_bucket_name" {
  description = "The private raw-mail bucket."
  value       = module.mail_forwarder.raw_mail_bucket_name
}

output "dlq_url" {
  description = "The forwarder's dead-letter queue."
  value       = module.mail_forwarder.dlq_url
}
