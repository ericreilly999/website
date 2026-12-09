# ─────────────────────────────────────────────────────────────────────────────
# WS-4 (T-05): SES. The domain identity with Easy DKIM (SES v2 verifies the
# domain through the DKIM CNAMEs, so no _amazonses TXT record is needed), the
# receipt rule set (created and activated here unless the account already has
# an active one), and the forward rule: store to S3, then invoke the Lambda.
# No DNS record is written by this module; the root's mail_dns module writes
# the DKIM CNAMEs and the MX, MX last.
# ─────────────────────────────────────────────────────────────────────────────

locals {
  account_id = data.aws_caller_identity.current.account_id
  region     = data.aws_region.current.name
  partition  = data.aws_partition.current.partition

  create_rule_set = var.existing_rule_set_name == null
  rule_set_name   = local.create_rule_set ? "${var.name_prefix}-inbound" : var.existing_rule_set_name
  rule_name       = "${var.name_prefix}-forward"
  raw_prefix      = "inbound/"
  sender_address  = "${var.sender_local_part}@${var.domain}"

  # Built from names, not read from the rule: SES test-writes the bucket and
  # checks the invoke permission when the rule is created, so the bucket policy
  # and the Lambda permission must exist first.
  rule_arn = "arn:${local.partition}:ses:${local.region}:${local.account_id}:receipt-rule-set/${local.rule_set_name}:receipt-rule/${local.rule_name}"
}

resource "aws_sesv2_email_identity" "domain" {
  email_identity = var.domain

  dkim_signing_attributes {
    next_signing_key_length = "RSA_2048_BIT"
  }

  tags = var.tags
}

resource "aws_ses_receipt_rule_set" "this" {
  count = local.create_rule_set ? 1 : 0

  rule_set_name = local.rule_set_name
}

resource "aws_ses_active_receipt_rule_set" "this" {
  count = local.create_rule_set && var.activate_rule_set ? 1 : 0

  rule_set_name = aws_ses_receipt_rule_set.this[0].rule_set_name
}

# Without an `after`, SES inserts the rule at the top of the set, so a rule set
# that already exists keeps every rule it had, in order, after this one. The
# rule matches only var.recipients, so it changes nothing for other addresses.
resource "aws_ses_receipt_rule" "forward" {
  name          = local.rule_name
  rule_set_name = local.create_rule_set ? aws_ses_receipt_rule_set.this[0].rule_set_name : var.existing_rule_set_name
  recipients    = var.recipients
  enabled       = var.receipt_rule_enabled
  scan_enabled  = true
  tls_policy    = "Require"

  s3_action {
    bucket_name       = aws_s3_bucket.raw_mail.id
    object_key_prefix = local.raw_prefix
    position          = 1
  }

  lambda_action {
    function_arn    = aws_lambda_function.forwarder.arn
    invocation_type = "Event"
    position        = 2
  }

  depends_on = [
    aws_s3_bucket_policy.raw_mail,
    aws_lambda_permission.ses,
  ]
}

# The management account's active rule set is not known to the repo (T-04: no
# credential reached it). Activating our set switches off any other active set
# in the region, so the plan warns when one is active. A check block only
# warns: the runbook's first step reads the active set, and a set found there
# goes into existing_rule_set_name. With no set active at all the data source
# itself reports that no active rule set exists; that warning is the expected
# one for a fresh account.
check "active_receipt_rule_set" {
  data "aws_ses_active_receipt_rule_set" "current" {}

  assert {
    condition     = !local.create_rule_set || !var.activate_rule_set || data.aws_ses_active_receipt_rule_set.current.rule_set_name == local.rule_set_name
    error_message = "Another SES receipt rule set is active in this region (${data.aws_ses_active_receipt_rule_set.current.rule_set_name}). Applying would deactivate it. Stop, and either set existing_rule_set_name to it or get the owner's decision before replacing it."
  }
}
