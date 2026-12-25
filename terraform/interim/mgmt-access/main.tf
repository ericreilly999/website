locals {
  account_id = var.aws_account_id
  region     = var.aws_region

  forwarder_name = "${var.name_prefix}-forwarder"

  forwarder_role_arn = "arn:aws:iam::${local.account_id}:role/${local.forwarder_name}"
  function_arn       = "arn:aws:lambda:${local.region}:${local.account_id}:function:${local.forwarder_name}"
  dlq_arn            = "arn:aws:sqs:${local.region}:${local.account_id}:${local.forwarder_name}-dlq"
  mail_bucket_arn    = "arn:aws:s3:::${var.name_prefix}-raw-mail-${local.account_id}"
  log_group_arn      = "arn:aws:logs:${local.region}:${local.account_id}:log-group:/aws/lambda/${local.forwarder_name}"
  identity_arn       = "arn:aws:ses:${local.region}:${local.account_id}:identity/${var.domain}"
  zone_arn           = "arn:aws:route53:::hostedzone/${var.zone_id}"
  state_bucket_arn   = "arn:aws:s3:::${var.state_bucket}"
  state_object_arn   = "arn:aws:s3:::${var.state_bucket}/${var.forwarder_state_key}"
  lock_table_arn     = "arn:aws:dynamodb:${local.region}:${local.account_id}:table/${var.lock_table}"
  ssm_path_arn       = "arn:aws:ssm:${local.region}:${local.account_id}:parameter${var.ssm_path}/*"
  destination_arn    = "arn:aws:ssm:${local.region}:${local.account_id}:parameter${var.destination_parameter_name}"
  boundary_name      = "${var.name_prefix}-forwarder-boundary"
  boundary_arn       = "arn:aws:iam::${local.account_id}:policy/${local.boundary_name}"

  oidc_host         = "token.actions.githubusercontent.com"
  oidc_provider_arn = var.create_oidc_provider ? aws_iam_openid_connect_provider.github[0].arn : var.oidc_provider_arn
}

# ── GitHub OIDC provider ──────────────────────────────────────────────────────
resource "aws_iam_openid_connect_provider" "github" {
  count = var.create_oidc_provider ? 1 : 0

  url            = "https://${local.oidc_host}"
  client_id_list = ["sts.amazonaws.com"]
  # AWS validates GitHub's chain with its own trust store; these are the
  # published values and are kept only because older provider versions require one.
  thumbprint_list = [
    "6938fd4d98bab03faadb97b34396831e3780aea1",
    "1c58a3a8518e8759bf075b76b750d4f2df264fcd",
  ]
}

# ── Trust: this repository, one GitHub environment per role ───────────────────
# The sub claim for a job that uses an environment is
# repo:<owner>/<repo>:environment:<name>. Nothing else (no branch or PR
# subject) matches, so a workflow that does not run in the named environment
# cannot assume the role. The apply environment's required reviewer is the
# approval gate.
locals {
  plan_trust = {
    Version = "2012-10-17"
    Statement = [{
      Sid       = "GitHubOidcPlanEnvironment"
      Effect    = "Allow"
      Principal = { Federated = local.oidc_provider_arn }
      Action    = "sts:AssumeRoleWithWebIdentity"
      Condition = {
        StringEquals = {
          "${local.oidc_host}:aud" = "sts.amazonaws.com"
          "${local.oidc_host}:sub" = "repo:${var.github_repository}:environment:${var.plan_environment}"
        }
      }
    }]
  }

  apply_trust = {
    Version = "2012-10-17"
    Statement = [{
      Sid       = "GitHubOidcApplyEnvironment"
      Effect    = "Allow"
      Principal = { Federated = local.oidc_provider_arn }
      Action    = "sts:AssumeRoleWithWebIdentity"
      Condition = {
        StringEquals = {
          "${local.oidc_host}:aud" = "sts.amazonaws.com"
          "${local.oidc_host}:sub" = "repo:${var.github_repository}:environment:${var.apply_environment}"
        }
      }
    }]
  }
}

# ── Read statements (plan role; the apply role includes them too) ─────────────
locals {
  read_statements = [
    {
      Sid      = "StateObjectRead"
      Effect   = "Allow"
      Action   = ["s3:GetObject"]
      Resource = [local.state_object_arn]
    },
    {
      Sid      = "StateBucketList"
      Effect   = "Allow"
      Action   = ["s3:ListBucket"]
      Resource = [local.state_bucket_arn]
    },
    {
      Sid      = "LockTableRead"
      Effect   = "Allow"
      Action   = ["dynamodb:GetItem", "dynamodb:DescribeTable"]
      Resource = [local.lock_table_arn]
    },
    {
      Sid      = "ZoneRead"
      Effect   = "Allow"
      Action   = ["route53:GetHostedZone", "route53:ListResourceRecordSets", "route53:ListTagsForResource"]
      Resource = [local.zone_arn]
    },
    {
      Sid      = "ZoneDiscoveryAndChangeStatus"
      Effect   = "Allow"
      Action   = ["route53:ListHostedZones", "route53:ListHostedZonesByName", "route53:GetChange"]
      Resource = ["*"]
    },
    {
      # SES v1 receipt-rule reads have no resource-level scoping in IAM.
      # Region is pinned by the DenyOtherRegions statement.
      Sid    = "SesReceiptReads"
      Effect = "Allow"
      Action = [
        "ses:DescribeActiveReceiptRuleSet",
        "ses:DescribeReceiptRuleSet",
        "ses:DescribeReceiptRule",
        "ses:ListReceiptRuleSets",
      ]
      Resource = ["*"]
    },
    {
      Sid      = "SesIdentityRead"
      Effect   = "Allow"
      Action   = ["ses:GetEmailIdentity", "sesv2:GetEmailIdentity", "sesv2:ListTagsForResource"]
      Resource = [local.identity_arn]
    },
    {
      Sid      = "SesAccountRead"
      Effect   = "Allow"
      Action   = ["sesv2:GetAccount", "sesv2:ListEmailIdentities"]
      Resource = ["*"]
    },
    {
      Sid    = "ForwarderLambdaRead"
      Effect = "Allow"
      Action = [
        "lambda:GetFunction",
        "lambda:GetFunctionConfiguration",
        "lambda:GetFunctionCodeSigningConfig",
        "lambda:GetFunctionConcurrency",
        "lambda:GetFunctionEventInvokeConfig",
        "lambda:GetPolicy",
        "lambda:ListVersionsByFunction",
        "lambda:ListTags",
      ]
      Resource = [local.function_arn]
    },
    {
      Sid      = "LambdaAccountLimits"
      Effect   = "Allow"
      Action   = ["lambda:GetAccountSettings"]
      Resource = ["*"]
    },
    {
      Sid    = "ForwarderRoleRead"
      Effect = "Allow"
      Action = [
        "iam:GetRole",
        "iam:GetRolePolicy",
        "iam:ListRolePolicies",
        "iam:ListAttachedRolePolicies",
        "iam:ListRoleTags",
      ]
      Resource = [local.forwarder_role_arn]
    },
    {
      Sid      = "BoundaryPolicyRead"
      Effect   = "Allow"
      Action   = ["iam:GetPolicy", "iam:GetPolicyVersion", "iam:ListPolicyVersions"]
      Resource = [local.boundary_arn]
    },
    {
      Sid      = "ForwarderQueueRead"
      Effect   = "Allow"
      Action   = ["sqs:GetQueueAttributes", "sqs:GetQueueUrl", "sqs:ListQueueTags"]
      Resource = [local.dlq_arn]
    },
    {
      # Bucket configuration only. No object read: the raw mail is never readable here.
      Sid    = "MailBucketConfigRead"
      Effect = "Allow"
      Action = [
        "s3:ListBucket",
        "s3:GetBucketLocation",
        "s3:GetBucketPolicy",
        "s3:GetBucketPolicyStatus",
        "s3:GetBucketPublicAccessBlock",
        "s3:GetBucketOwnershipControls",
        "s3:GetEncryptionConfiguration",
        "s3:GetLifecycleConfiguration",
        "s3:GetBucketTagging",
        "s3:GetBucketVersioning",
        "s3:GetBucketAcl",
        "s3:GetBucketCORS",
        "s3:GetBucketWebsite",
        "s3:GetBucketLogging",
        "s3:GetBucketObjectLockConfiguration",
        "s3:GetReplicationConfiguration",
        "s3:GetAccelerateConfiguration",
        "s3:GetBucketRequestPayment",
      ]
      Resource = [local.mail_bucket_arn]
    },
    {
      Sid      = "LogGroupDiscovery"
      Effect   = "Allow"
      Action   = ["logs:DescribeLogGroups"]
      Resource = ["*"]
    },
    {
      Sid    = "ForwarderLogsRead"
      Effect = "Allow"
      Action = [
        "logs:ListTagsForResource",
        "logs:ListTagsLogGroup",
        "logs:DescribeLogStreams",
        "logs:GetLogEvents",
        "logs:FilterLogEvents",
      ]
      Resource = [local.log_group_arn, "${local.log_group_arn}:*"]
    },
    {
      # Parameter metadata only; the API cannot scope this to a path.
      Sid      = "SsmParameterMetadata"
      Effect   = "Allow"
      Action   = ["ssm:DescribeParameters"]
      Resource = ["*"]
    },
    {
      Sid    = "SsmPathRead"
      Effect = "Allow"
      Action = [
        "ssm:GetParameter",
        "ssm:GetParameters",
        "ssm:GetParametersByPath",
        "ssm:GetParameterHistory",
        "ssm:ListTagsForResource",
      ]
      Resource = [local.ssm_path_arn]
    },
  ]

  # Applies to both roles. The forward-to address is never readable, writable
  # or deletable by either role, and no role may decrypt through SSM.
  guard_statements = [
    {
      Sid      = "DenyDestinationParameter"
      Effect   = "Deny"
      Action   = ["ssm:*"]
      Resource = [local.destination_arn]
    },
    {
      Sid      = "DenyDecryptThroughSsm"
      Effect   = "Deny"
      Action   = ["kms:Decrypt"]
      Resource = ["*"]
      Condition = {
        StringEquals = { "kms:ViaService" = "ssm.${local.region}.amazonaws.com" }
      }
    },
    {
      Sid       = "DenyOtherRegions"
      Effect    = "Deny"
      NotAction = ["iam:*", "route53:*", "sts:*"]
      Resource  = ["*"]
      Condition = {
        StringNotEquals = { "aws:RequestedRegion" = [local.region] }
      }
    },
  ]

  plan_policy = {
    Version   = "2012-10-17"
    Statement = concat(local.read_statements, local.guard_statements)
  }
}

# ── Write statements (apply role only) ────────────────────────────────────────
locals {
  create_role_condition = var.require_forwarder_permissions_boundary ? {
    Condition = { StringEquals = { "iam:PermissionsBoundary" = local.boundary_arn } }
  } : {}

  write_statements = concat(
    [
      {
        Sid      = "StateWrite"
        Effect   = "Allow"
        Action   = ["s3:PutObject", "s3:DeleteObject"]
        Resource = [local.state_object_arn]
      },
      {
        Sid      = "LockTableWrite"
        Effect   = "Allow"
        Action   = ["dynamodb:PutItem", "dynamodb:DeleteItem", "dynamodb:UpdateItem"]
        Resource = [local.lock_table_arn]
      },
      {
        # Only MX and CNAME, only the apex and *._domainkey.<domain>, only
        # CREATE and DELETE (no UPSERT, so an existing record is never
        # overwritten). Every other record in the zone is out of reach.
        Sid      = "ZoneMailRecordChanges"
        Effect   = "Allow"
        Action   = ["route53:ChangeResourceRecordSets"]
        Resource = [local.zone_arn]
        Condition = {
          "ForAllValues:StringEquals" = {
            "route53:ChangeResourceRecordSetsActions"     = ["CREATE", "DELETE"]
            "route53:ChangeResourceRecordSetsRecordTypes" = ["MX", "CNAME"]
          }
          "ForAllValues:StringLike" = {
            "route53:ChangeResourceRecordSetsNormalizedRecordNames" = [var.domain, "*._domainkey.${var.domain}"]
          }
        }
      },
      {
        # SES v1 receipt-rule writes cannot be limited to one rule set by IAM
        # resource. Gated by the apply environment's reviewer and the region pin.
        Sid    = "SesReceiptRuleWrites"
        Effect = "Allow"
        Action = [
          "ses:CreateReceiptRuleSet",
          "ses:DeleteReceiptRuleSet",
          "ses:CreateReceiptRule",
          "ses:UpdateReceiptRule",
          "ses:DeleteReceiptRule",
          "ses:SetActiveReceiptRuleSet",
        ]
        Resource = ["*"]
      },
      {
        # The domain identity only. Email-address identities (sandbox
        # verification of the destination) stay an owner action.
        Sid    = "SesDomainIdentityWrites"
        Effect = "Allow"
        Action = [
          "ses:CreateEmailIdentity",
          "ses:DeleteEmailIdentity",
          "sesv2:CreateEmailIdentity",
          "sesv2:DeleteEmailIdentity",
          "sesv2:PutEmailIdentityDkimAttributes",
          "sesv2:PutEmailIdentityDkimSigningAttributes",
          "sesv2:PutEmailIdentityFeedbackAttributes",
          "sesv2:PutEmailIdentityMailFromAttributes",
          "sesv2:PutEmailIdentityConfigurationSetAttributes",
          "sesv2:TagResource",
          "sesv2:UntagResource",
        ]
        Resource = [local.identity_arn]
      },
      {
        Sid    = "ForwarderLambdaWrites"
        Effect = "Allow"
        Action = [
          "lambda:CreateFunction",
          "lambda:DeleteFunction",
          "lambda:UpdateFunctionCode",
          "lambda:UpdateFunctionConfiguration",
          "lambda:AddPermission",
          "lambda:RemovePermission",
          "lambda:PutFunctionEventInvokeConfig",
          "lambda:UpdateFunctionEventInvokeConfig",
          "lambda:DeleteFunctionEventInvokeConfig",
          "lambda:PutFunctionConcurrency",
          "lambda:DeleteFunctionConcurrency",
          "lambda:TagResource",
          "lambda:UntagResource",
        ]
        Resource = [local.function_arn]
      },
      {
        # No iam:AttachRolePolicy: the forwarder's permissions are inline only.
        Sid    = "ForwarderRoleWrites"
        Effect = "Allow"
        Action = [
          "iam:DeleteRole",
          "iam:UpdateRole",
          "iam:UpdateRoleDescription",
          "iam:UpdateAssumeRolePolicy",
          "iam:PutRolePolicy",
          "iam:DeleteRolePolicy",
          "iam:TagRole",
          "iam:UntagRole",
        ]
        Resource = [local.forwarder_role_arn]
      },
      merge({
        Sid      = "ForwarderRoleCreate"
        Effect   = "Allow"
        Action   = ["iam:CreateRole"]
        Resource = [local.forwarder_role_arn]
      }, local.create_role_condition),
      {
        Sid      = "PassForwarderRoleToLambda"
        Effect   = "Allow"
        Action   = ["iam:PassRole"]
        Resource = [local.forwarder_role_arn]
        Condition = {
          StringEquals = { "iam:PassedToService" = "lambda.amazonaws.com" }
        }
      },
      {
        Sid      = "ForwarderQueueWrites"
        Effect   = "Allow"
        Action   = ["sqs:CreateQueue", "sqs:DeleteQueue", "sqs:SetQueueAttributes", "sqs:TagQueue", "sqs:UntagQueue"]
        Resource = [local.dlq_arn]
      },
      {
        # Bucket configuration only. No object read or write on the raw mail.
        Sid    = "MailBucketConfigWrites"
        Effect = "Allow"
        Action = [
          "s3:CreateBucket",
          "s3:DeleteBucket",
          "s3:PutBucketPolicy",
          "s3:DeleteBucketPolicy",
          "s3:PutBucketPublicAccessBlock",
          "s3:PutBucketOwnershipControls",
          "s3:PutEncryptionConfiguration",
          "s3:PutLifecycleConfiguration",
          "s3:PutBucketTagging",
          "s3:PutBucketVersioning",
        ]
        Resource = [local.mail_bucket_arn]
      },
      {
        Sid    = "ForwarderLogGroupWrites"
        Effect = "Allow"
        Action = [
          "logs:CreateLogGroup",
          "logs:DeleteLogGroup",
          "logs:PutRetentionPolicy",
          "logs:DeleteRetentionPolicy",
          "logs:TagResource",
          "logs:UntagResource",
          "logs:TagLogGroup",
          "logs:UntagLogGroup",
        ]
        Resource = [local.log_group_arn, "${local.log_group_arn}:*"]
      },
      {
        Sid      = "SsmPathWrites"
        Effect   = "Allow"
        Action   = ["ssm:PutParameter", "ssm:DeleteParameter", "ssm:AddTagsToResource", "ssm:RemoveTagsFromResource"]
        Resource = [local.ssm_path_arn]
      },
    ],
    var.require_forwarder_permissions_boundary ? [{
      Sid    = "DenyBoundaryRemoval"
      Effect = "Deny"
      Action = [
        "iam:DeleteRolePermissionsBoundary",
        "iam:PutRolePermissionsBoundary",
        "iam:CreatePolicyVersion",
        "iam:DeletePolicy",
        "iam:DeletePolicyVersion",
        "iam:SetDefaultPolicyVersion",
      ]
      Resource = ["*"]
    }] : [],
  )

  apply_policy = {
    Version   = "2012-10-17"
    Statement = concat(local.read_statements, local.write_statements, local.guard_statements)
  }
}

# ── Permissions boundary for the forwarder's role ─────────────────────────────
# The most the Lambda may ever be given, whatever the pipeline writes into its
# inline policy. Mirrors the rights PR 74 grants it today. The destination
# parameter is readable here, and only here: by the Lambda, at runtime.
locals {
  boundary_policy = {
    Version = "2012-10-17"
    Statement = [
      {
        Sid      = "ReadRawMail"
        Effect   = "Allow"
        Action   = ["s3:GetObject"]
        Resource = ["${local.mail_bucket_arn}/inbound/*"]
      },
      {
        Sid      = "ReadDestination"
        Effect   = "Allow"
        Action   = ["ssm:GetParameter"]
        Resource = [local.destination_arn]
      },
      {
        Sid      = "DecryptDestinationViaSsm"
        Effect   = "Allow"
        Action   = ["kms:Decrypt"]
        Resource = ["arn:aws:kms:${local.region}:${local.account_id}:key/*"]
        Condition = {
          StringEquals = {
            "kms:ViaService"                      = "ssm.${local.region}.amazonaws.com"
            "kms:EncryptionContext:PARAMETER_ARN" = local.destination_arn
          }
        }
      },
      {
        Sid      = "SendForwardedMail"
        Effect   = "Allow"
        Action   = ["ses:SendRawEmail"]
        Resource = ["arn:aws:ses:${local.region}:${local.account_id}:identity/*"]
      },
      {
        Sid      = "WriteOwnLogs"
        Effect   = "Allow"
        Action   = ["logs:CreateLogStream", "logs:PutLogEvents"]
        Resource = ["${local.log_group_arn}:*"]
      },
      {
        Sid      = "SendToDlq"
        Effect   = "Allow"
        Action   = ["sqs:SendMessage"]
        Resource = [local.dlq_arn]
      },
    ]
  }
}

resource "aws_iam_policy" "forwarder_boundary" {
  count = var.require_forwarder_permissions_boundary ? 1 : 0

  name        = local.boundary_name
  description = "Upper bound for the mail-forwarder Lambda role. Applied as a permissions boundary."
  policy      = jsonencode(local.boundary_policy)
}

# ── Roles ─────────────────────────────────────────────────────────────────────
resource "aws_iam_role" "plan" {
  name                 = "${var.name_prefix}-tf-plan"
  description          = "Read-only terraform plan for the mail forwarder. Trusted only by ${var.github_repository} in the ${var.plan_environment} environment."
  max_session_duration = 3600
  assume_role_policy   = jsonencode(local.plan_trust)
}

resource "aws_iam_role_policy" "plan" {
  name   = "plan-read-only"
  role   = aws_iam_role.plan.id
  policy = jsonencode(local.plan_policy)
}

resource "aws_iam_role" "apply" {
  name                 = "${var.name_prefix}-tf-apply"
  description          = "Terraform apply for the mail forwarder. Trusted only by ${var.github_repository} in the ${var.apply_environment} environment (owner approval)."
  max_session_duration = 3600
  assume_role_policy   = jsonencode(local.apply_trust)
}

resource "aws_iam_role_policy" "apply" {
  name   = "apply-mail-forwarder"
  role   = aws_iam_role.apply.id
  policy = jsonencode(local.apply_policy)
}
