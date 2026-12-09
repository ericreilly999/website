# ─────────────────────────────────────────────────────────────────────────────
# WS-4 (T-05): the forwarder Lambda, its role, its DLQ and the destination
# parameter's name. The package is exactly src/forwarder.py (standard library
# plus the runtime's boto3).
# ─────────────────────────────────────────────────────────────────────────────

data "archive_file" "forwarder" {
  type        = "zip"
  source_file = "${path.module}/src/forwarder.py"
  output_path = "${path.module}/build/${var.name_prefix}-forwarder.zip"
}

resource "aws_cloudwatch_log_group" "forwarder" {
  name              = "/aws/lambda/${var.name_prefix}-forwarder"
  retention_in_days = var.log_retention_days

  tags = var.tags
}

# The destination address. Terraform does not create, hold or refresh the
# parameter: it has no `aws_ssm_parameter` resource and no data source, so the
# value never reaches tfvars, state, a plan or git. The owner places it after
# the first apply (runbook step 4). What stays here is the name and the ARN
# built from it, for the Lambda's environment and its one GetParameter grant.
locals {
  destination_param_arn = "arn:${local.partition}:ssm:${local.region}:${local.account_id}:parameter${var.destination_parameter_name}"
}

# Failed async invokes land here after the single retry. The raw mail stays in
# the bucket for the same number of days, so a failure can be replayed.
resource "aws_sqs_queue" "dlq" {
  name                      = "${var.name_prefix}-forwarder-dlq"
  message_retention_seconds = var.raw_mail_retention_days * 86400
  sqs_managed_sse_enabled   = true

  tags = var.tags
}

data "aws_iam_policy_document" "assume" {
  statement {
    effect  = "Allow"
    actions = ["sts:AssumeRole"]

    principals {
      type        = "Service"
      identifiers = ["lambda.amazonaws.com"]
    }
  }
}

resource "aws_iam_role" "forwarder" {
  name               = "${var.name_prefix}-forwarder"
  assume_role_policy = data.aws_iam_policy_document.assume.json

  tags = var.tags
}

# Least privilege: read the raw mail under inbound/, read the one parameter and
# decrypt it only through SSM for that parameter, send raw mail only as the
# forwarder address through the domain identity, write its own logs, and put
# failures on the DLQ.
data "aws_iam_policy_document" "forwarder" {
  statement {
    sid       = "ReadRawMail"
    effect    = "Allow"
    actions   = ["s3:GetObject"]
    resources = ["${aws_s3_bucket.raw_mail.arn}/${local.raw_prefix}*"]
  }

  statement {
    sid       = "ReadDestination"
    effect    = "Allow"
    actions   = ["ssm:GetParameter"]
    resources = [local.destination_param_arn]
  }

  # SecureString on the default aws/ssm key (or any key in this account): the
  # grant is usable only by SSM, and only for this parameter's encryption context.
  statement {
    sid       = "DecryptDestinationViaSsm"
    effect    = "Allow"
    actions   = ["kms:Decrypt"]
    resources = ["arn:${local.partition}:kms:${local.region}:${local.account_id}:key/*"]

    condition {
      test     = "StringEquals"
      variable = "kms:ViaService"
      values   = ["ssm.${local.region}.amazonaws.com"]
    }

    condition {
      test     = "StringEquals"
      variable = "kms:EncryptionContext:PARAMETER_ARN"
      values   = [local.destination_param_arn]
    }
  }

  statement {
    sid       = "SendForwarded"
    effect    = "Allow"
    actions   = ["ses:SendRawEmail"]
    resources = [aws_sesv2_email_identity.domain.arn]

    condition {
      test     = "StringEquals"
      variable = "ses:FromAddress"
      values   = [local.sender_address]
    }
  }

  # Sandbox only (var.sandbox_recipient_grant): SES also checks the verified
  # recipient identity, whose ARN holds the destination and so cannot be named.
  dynamic "statement" {
    for_each = var.sandbox_recipient_grant ? [1] : []

    content {
      sid       = "SendToVerifiedRecipientInSandbox"
      effect    = "Allow"
      actions   = ["ses:SendRawEmail"]
      resources = ["arn:${local.partition}:ses:${local.region}:${local.account_id}:identity/*"]

      condition {
        test     = "StringEquals"
        variable = "ses:FromAddress"
        values   = [local.sender_address]
      }
    }
  }

  statement {
    sid       = "WriteLogs"
    effect    = "Allow"
    actions   = ["logs:CreateLogStream", "logs:PutLogEvents"]
    resources = ["${aws_cloudwatch_log_group.forwarder.arn}:*"]
  }

  statement {
    sid       = "DeadLetter"
    effect    = "Allow"
    actions   = ["sqs:SendMessage"]
    resources = [aws_sqs_queue.dlq.arn]
  }
}

resource "aws_iam_role_policy" "forwarder" {
  name   = "forwarder"
  role   = aws_iam_role.forwarder.name
  policy = data.aws_iam_policy_document.forwarder.json
}

resource "aws_lambda_function" "forwarder" {
  function_name = "${var.name_prefix}-forwarder"
  description   = "WS-4: forwards mail for the domain's addresses to the owner. Reads the raw message SES stored, rewrites From, never replies to the sender."
  role          = aws_iam_role.forwarder.arn
  runtime       = "python3.12"
  handler       = "forwarder.handler"

  filename         = data.archive_file.forwarder.output_path
  source_code_hash = data.archive_file.forwarder.output_base64sha256

  timeout                        = 60
  memory_size                    = 256
  reserved_concurrent_executions = 2

  dead_letter_config {
    target_arn = aws_sqs_queue.dlq.arn
  }

  environment {
    variables = {
      FWD_BUCKET            = aws_s3_bucket.raw_mail.id
      FWD_PREFIX            = local.raw_prefix
      FWD_DESTINATION_PARAM = var.destination_parameter_name
      FWD_SENDER            = local.sender_address
    }
  }

  tags = var.tags

  depends_on = [aws_cloudwatch_log_group.forwarder, aws_iam_role_policy.forwarder]
}

# SES may invoke the function only for this account's one forward rule.
resource "aws_lambda_permission" "ses" {
  statement_id   = "AllowSesInvoke"
  action         = "lambda:InvokeFunction"
  function_name  = aws_lambda_function.forwarder.function_name
  principal      = "ses.amazonaws.com"
  source_account = local.account_id
  source_arn     = local.rule_arn
}

# One retry, then the DLQ (dead_letter_config above).
resource "aws_lambda_function_event_invoke_config" "forwarder" {
  function_name                = aws_lambda_function.forwarder.function_name
  maximum_retry_attempts       = 1
  maximum_event_age_in_seconds = 3600
}
