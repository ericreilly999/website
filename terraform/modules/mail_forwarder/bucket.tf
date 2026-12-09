# ─────────────────────────────────────────────────────────────────────────────
# WS-4 (T-05): the raw-mail bucket. SSE-S3 (AES256), not a customer-managed KMS
# key: SES writes with the service principal and a CMK would need its own key
# policy and cost $1 a month for a mailbox that receives a few messages a day.
# Private, BucketOwnerEnforced, unversioned (a delete marker would defeat the
# expiry), TLS only, expiry after var.raw_mail_retention_days (default 7). The
# policy names no principal but SES, scoped to this account (aws:SourceAccount)
# and to the one receipt rule (aws:SourceArn), and only under inbound/.
# ─────────────────────────────────────────────────────────────────────────────

resource "aws_s3_bucket" "raw_mail" {
  bucket        = "${var.name_prefix}-raw-mail-${local.account_id}"
  force_destroy = false

  tags = var.tags

  # IAC-04: a data bucket. Rollback is the MX and rule toggles in the runbook;
  # a full teardown removes this line in a reviewed change first.
  lifecycle {
    prevent_destroy = true
  }
}

resource "aws_s3_bucket_public_access_block" "raw_mail" {
  bucket = aws_s3_bucket.raw_mail.id

  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}

resource "aws_s3_bucket_server_side_encryption_configuration" "raw_mail" {
  bucket = aws_s3_bucket.raw_mail.id

  rule {
    apply_server_side_encryption_by_default {
      sse_algorithm = "AES256"
    }
  }
}

resource "aws_s3_bucket_ownership_controls" "raw_mail" {
  bucket = aws_s3_bucket.raw_mail.id

  rule {
    object_ownership = "BucketOwnerEnforced"
  }
}

resource "aws_s3_bucket_lifecycle_configuration" "raw_mail" {
  bucket = aws_s3_bucket.raw_mail.id

  rule {
    id     = "expire-raw-mail"
    status = "Enabled"

    filter {}

    expiration {
      days = var.raw_mail_retention_days
    }

    abort_incomplete_multipart_upload {
      days_after_initiation = 1
    }
  }
}

resource "aws_s3_bucket_policy" "raw_mail" {
  bucket = aws_s3_bucket.raw_mail.id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Sid       = "DenyInsecureTransport"
        Effect    = "Deny"
        Principal = "*"
        Action    = "s3:*"
        Resource  = [aws_s3_bucket.raw_mail.arn, "${aws_s3_bucket.raw_mail.arn}/*"]
        Condition = { Bool = { "aws:SecureTransport" = "false" } }
      },
      {
        Sid       = "AllowSesPutInbound"
        Effect    = "Allow"
        Principal = { Service = "ses.amazonaws.com" }
        Action    = "s3:PutObject"
        Resource  = "${aws_s3_bucket.raw_mail.arn}/${local.raw_prefix}*"
        Condition = {
          StringEquals = { "aws:SourceAccount" = local.account_id }
          ArnLike      = { "aws:SourceArn" = local.rule_arn }
        }
      },
    ]
  })

  # The public access block and the policy are both PutBucket* calls; serialize them.
  depends_on = [aws_s3_bucket_public_access_block.raw_mail]
}
