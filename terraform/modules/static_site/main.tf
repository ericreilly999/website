variable "bucket_name" {
  type        = string
  description = "Name of the S3 bucket to create for website content."
}

variable "domain_aliases" {
  type        = list(string)
  description = "List of domain aliases configured on the CloudFront distribution."
}

variable "certificate_arn" {
  type        = string
  description = "ARN of the ACM certificate used by the CloudFront distribution (must be in us-east-1)."
}

variable "tags" {
  type        = map(string)
  description = "Tags applied to all resources created by this module."
}

variable "enable_versioning" {
  type        = bool
  description = "Enable S3 versioning (and a noncurrent-version expiry rule) on the content bucket. Defaults to false so existing instantiations plan with no change."
  default     = false
}

variable "noncurrent_version_expiry_days" {
  type        = number
  description = "Days after which noncurrent object versions are expired. Only used when enable_versioning is true."
  default     = 30

  validation {
    condition     = var.noncurrent_version_expiry_days >= 1
    error_message = "noncurrent_version_expiry_days must be at least 1."
  }
}

data "aws_iam_policy_document" "website_bucket_policy" {
  statement {
    sid    = "PublicReadGetObject"
    effect = "Allow"

    principals {
      type        = "*"
      identifiers = ["*"]
    }

    actions = ["s3:GetObject"]
    resources = [
      "${aws_s3_bucket.website.arn}/*",
    ]
  }
}

resource "aws_s3_bucket" "website" {
  bucket        = var.bucket_name
  force_destroy = false
  tags          = var.tags

  # Guard-rail: refuse any plan that would destroy or replace the content
  # bucket. This is the live site's origin — losing it means losing the
  # deployed artifact and (for prod) taking ericreilly.com offline.
  #
  # NOTE: `prevent_destroy` only accepts literal values (lifecycle settings are
  # evaluated during dependency-graph construction, before expressions can be
  # resolved), so it cannot be driven by a per-environment variable. This module
  # is instantiated twice — `module.static_site` (prod) and
  # `module.staging_static_site` (staging) — so the guard necessarily applies to
  # both. That is additive safety, not a behaviour change: it blocks destroys
  # and replacements only. To intentionally replace either bucket, remove this
  # block in a deliberate, reviewed commit.
  lifecycle {
    prevent_destroy = true
  }
}

resource "aws_s3_bucket_public_access_block" "website" {
  bucket = aws_s3_bucket.website.id

  block_public_acls       = false
  ignore_public_acls      = false
  block_public_policy     = false
  restrict_public_buckets = false
}

resource "aws_s3_bucket_ownership_controls" "website" {
  bucket = aws_s3_bucket.website.id

  rule {
    object_ownership = "BucketOwnerEnforced"
  }
}

resource "aws_s3_bucket_server_side_encryption_configuration" "website" {
  bucket = aws_s3_bucket.website.id

  rule {
    apply_server_side_encryption_by_default {
      sse_algorithm = "AES256"
    }

    bucket_key_enabled = false
  }
}

resource "aws_s3_bucket_versioning" "website" {
  count  = var.enable_versioning ? 1 : 0
  bucket = aws_s3_bucket.website.id

  versioning_configuration {
    status = "Enabled"
  }
}

resource "aws_s3_bucket_lifecycle_configuration" "website" {
  count  = var.enable_versioning ? 1 : 0
  bucket = aws_s3_bucket.website.id

  rule {
    id     = "expire-noncurrent-versions"
    status = "Enabled"

    filter {}

    noncurrent_version_expiration {
      noncurrent_days = var.noncurrent_version_expiry_days
    }

    abort_incomplete_multipart_upload {
      days_after_initiation = 7
    }
  }

  depends_on = [aws_s3_bucket_versioning.website]
}

resource "aws_s3_bucket_website_configuration" "website" {
  bucket = aws_s3_bucket.website.id

  index_document {
    suffix = "index.html"
  }

  error_document {
    key = "404.html"
  }
}

resource "aws_s3_bucket_policy" "website" {
  bucket = aws_s3_bucket.website.id
  policy = data.aws_iam_policy_document.website_bucket_policy.json
}

resource "aws_cloudfront_distribution" "website" {
  enabled             = true
  is_ipv6_enabled     = true
  comment             = ""
  default_root_object = "index.html"
  http_version        = "http2"
  price_class         = "PriceClass_All"
  aliases             = var.domain_aliases
  tags                = var.tags

  # Guard-rail: refuse any plan that would destroy or replace the
  # distribution. A replacement issues a new distribution domain name and a
  # fresh cert association, which breaks the Route 53 alias records and the
  # deploy pipeline's hard-coded distribution ID until both are updated.
  # Same literal-only / shared-module caveat as the bucket above: this applies
  # to the staging instantiation as well.
  lifecycle {
    prevent_destroy = true
  }

  origin {
    domain_name = aws_s3_bucket_website_configuration.website.website_endpoint
    origin_id   = "S3-${var.bucket_name}"

    connection_attempts = 3
    connection_timeout  = 10

    custom_origin_config {
      http_port                = 80
      https_port               = 443
      origin_keepalive_timeout = 5
      origin_protocol_policy   = "http-only"
      origin_read_timeout      = 30
      origin_ssl_protocols     = ["TLSv1.2"]
    }
  }

  default_cache_behavior {
    target_origin_id       = "S3-${var.bucket_name}"
    viewer_protocol_policy = "redirect-to-https"
    compress               = true
    min_ttl                = 0
    default_ttl            = 3600
    max_ttl                = 86400
    allowed_methods        = ["DELETE", "GET", "HEAD", "OPTIONS", "PATCH", "POST", "PUT"]
    cached_methods         = ["GET", "HEAD"]

    forwarded_values {
      query_string = false

      cookies {
        forward = "none"
      }
    }
  }

  # Unknown paths keep their 404 status and show the site's own 404 page.
  # Every bucket this module serves must hold a 404.html at its root.
  custom_error_response {
    error_code            = 404
    response_code         = 404
    response_page_path    = "/404.html"
    error_caching_min_ttl = 0
  }

  restrictions {
    geo_restriction {
      restriction_type = "none"
    }
  }

  viewer_certificate {
    acm_certificate_arn      = var.certificate_arn
    ssl_support_method       = "sni-only"
    minimum_protocol_version = "TLSv1.2_2021"
  }
}

output "bucket_name" {
  value       = aws_s3_bucket.website.bucket
  description = "Name of the S3 website bucket."
}

output "bucket_arn" {
  value       = aws_s3_bucket.website.arn
  description = "ARN of the S3 website bucket."
}

output "cloudfront_distribution_id" {
  value       = aws_cloudfront_distribution.website.id
  description = "CloudFront distribution ID."
}

output "cloudfront_distribution_arn" {
  value       = aws_cloudfront_distribution.website.arn
  description = "ARN of the CloudFront distribution."
}

output "cloudfront_distribution_domain_name" {
  value       = aws_cloudfront_distribution.website.domain_name
  description = "Domain name of the CloudFront distribution (e.g. d1234abcd.cloudfront.net)."
}
