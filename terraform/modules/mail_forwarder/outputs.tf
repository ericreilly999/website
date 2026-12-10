output "dkim_tokens" {
  description = "The three Easy DKIM tokens of the domain identity. Each becomes a <token>._domainkey.<domain> CNAME to <token>.dkim.amazonses.com. Not secret."
  value       = aws_sesv2_email_identity.domain.dkim_signing_attributes[0].tokens
}

output "identity_arn" {
  description = "ARN of the SES domain identity the forwarder sends through."
  value       = aws_sesv2_email_identity.domain.arn
}

output "inbound_mx_target" {
  description = "The SES inbound SMTP endpoint for this region, for the domain's MX record. It depends on the forward rule (and the rule set's activation), so an MX built from it is written only after mail can be received."
  value       = "inbound-smtp.${local.region}.amazonaws.com"

  depends_on = [
    aws_ses_receipt_rule.forward,
    aws_ses_active_receipt_rule_set.this,
  ]
}

output "rule_set_name" {
  description = "The receipt rule set that holds the forward rule."
  value       = local.rule_set_name
}

output "rule_set_activated_here" {
  description = "True when this module created and activated the rule set; false when the rule was added to an existing active set or activation is off."
  value       = local.create_rule_set && var.activate_rule_set
}

output "receipt_rule_name" {
  description = "Name of the forward receipt rule."
  value       = aws_ses_receipt_rule.forward.name
}

output "receipt_rule_actions" {
  description = "The forward rule's actions in position order: s3, lambda, then stop with its scope (stop:RuleSet keeps later rules in a shared set off this rule's recipients)."
  value = concat(
    [for a in aws_ses_receipt_rule.forward.s3_action : { position = a.position, action = "s3" }],
    [for a in aws_ses_receipt_rule.forward.lambda_action : { position = a.position, action = "lambda" }],
    [for a in aws_ses_receipt_rule.forward.stop_action : { position = a.position, action = "stop:${a.scope}" }],
  )
}

output "sender_address" {
  description = "The address forwarded copies are sent from."
  value       = local.sender_address
}

output "destination_parameter_name" {
  description = "Name of the SecureString that holds the forwarding destination. The name only; the value is placed by the owner and is never an output."
  value       = var.destination_parameter_name
}

output "function_name" {
  description = "Name of the forwarder Lambda."
  value       = aws_lambda_function.forwarder.function_name
}

output "log_group_name" {
  description = "The forwarder's CloudWatch log group (message ids and outcomes only)."
  value       = aws_cloudwatch_log_group.forwarder.name
}

output "raw_mail_bucket_name" {
  description = "Name of the private bucket that holds raw mail until expiry."
  value       = aws_s3_bucket.raw_mail.id
}

output "dlq_url" {
  description = "URL of the forwarder's dead-letter queue."
  value       = aws_sqs_queue.dlq.url
}
