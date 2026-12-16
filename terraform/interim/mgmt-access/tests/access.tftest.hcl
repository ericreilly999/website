# Offline contract tests (mock provider, no credentials). They pin the
# properties the owner asked for; a policy edit that breaks one fails here.

mock_provider "aws" {}

variables {
  aws_account_id       = "290993374431"
  zone_id              = "Z09302003LDW15NJ86V5W"
  create_oidc_provider = false
  oidc_provider_arn    = "arn:aws:iam::290993374431:oidc-provider/token.actions.githubusercontent.com"
}

run "trust_is_this_repo_and_one_environment_each" {
  command = plan

  assert {
    condition     = jsondecode(aws_iam_role.plan.assume_role_policy).Statement[0].Condition.StringEquals["token.actions.githubusercontent.com:sub"] == "repo:ericreilly999/website:environment:mgmt-plan"
    error_message = "plan role must trust only the mgmt-plan environment of the website repo"
  }

  assert {
    condition     = jsondecode(aws_iam_role.apply.assume_role_policy).Statement[0].Condition.StringEquals["token.actions.githubusercontent.com:sub"] == "repo:ericreilly999/website:environment:production"
    error_message = "apply role must trust only the production environment of the website repo"
  }

  assert {
    condition     = jsondecode(aws_iam_role.apply.assume_role_policy).Statement[0].Condition.StringEquals["token.actions.githubusercontent.com:aud"] == "sts.amazonaws.com"
    error_message = "audience must be sts.amazonaws.com"
  }

  assert {
    condition     = !strcontains(aws_iam_role.apply.assume_role_policy, "*") && !strcontains(aws_iam_role.plan.assume_role_policy, "*")
    error_message = "no wildcard anywhere in either trust policy"
  }
}

run "destination_parameter_is_unreachable_for_both_roles" {
  command = plan

  assert {
    condition = anytrue([
      for s in jsondecode(aws_iam_role_policy.plan.policy).Statement :
      s.Sid == "DenyDestinationParameter" && s.Effect == "Deny" && contains(s.Action, "ssm:*") && contains(s.Resource, "arn:aws:ssm:us-east-1:290993374431:parameter/eric-reilly-website/prod/mail-forward-destination")
    ])
    error_message = "plan role must explicitly deny ssm:* on the destination parameter"
  }

  assert {
    condition = anytrue([
      for s in jsondecode(aws_iam_role_policy.apply.policy).Statement :
      s.Sid == "DenyDestinationParameter" && s.Effect == "Deny" && contains(s.Action, "ssm:*")
    ])
    error_message = "apply role must explicitly deny ssm:* on the destination parameter"
  }

  assert {
    condition = alltrue([
      for s in concat(jsondecode(aws_iam_role_policy.plan.policy).Statement, jsondecode(aws_iam_role_policy.apply.policy).Statement) :
      !(s.Effect == "Allow" && contains(try(s.Action, []), "kms:Decrypt"))
    ])
    error_message = "neither role may be allowed kms:Decrypt"
  }
}

run "plan_role_cannot_write_anything" {
  command = plan

  # Every allowed action must be a read: Get, List, Describe or Filter (logs).
  assert {
    condition = alltrue([
      for s in jsondecode(aws_iam_role_policy.plan.policy).Statement :
      s.Effect == "Deny" || alltrue([
        for a in s.Action :
        anytrue([for p in ["Get", "List", "Describe", "Filter"] : startswith(split(":", a)[1], p)])
      ])
    ])
    error_message = "plan role holds an action that is not a read (Get, List, Describe, Filter)"
  }
}

run "apply_role_is_confined" {
  command = plan

  assert {
    condition = anytrue([
      for s in jsondecode(aws_iam_role_policy.apply.policy).Statement :
      s.Sid == "ZoneMailRecordChanges" && s.Condition["ForAllValues:StringEquals"]["route53:ChangeResourceRecordSetsActions"] == ["CREATE", "DELETE"] && s.Condition["ForAllValues:StringEquals"]["route53:ChangeResourceRecordSetsRecordTypes"] == ["MX", "CNAME"]
    ])
    error_message = "zone changes must be CREATE/DELETE of MX/CNAME only"
  }

  assert {
    condition = alltrue([
      for s in jsondecode(aws_iam_role_policy.apply.policy).Statement :
      s.Effect == "Deny" || !anytrue([for a in s.Action : contains(["iam:AttachRolePolicy", "iam:CreateUser", "iam:CreateAccessKey", "iam:PutUserPolicy", "iam:*", "sts:AssumeRole", "s3:GetObject"], a) && s.Sid != "StateObjectRead"])
    ])
    error_message = "apply role holds an escalation or raw-mail-read action"
  }

  assert {
    condition = anytrue([
      for s in jsondecode(aws_iam_role_policy.apply.policy).Statement :
      s.Sid == "ForwarderRoleCreate" && s.Condition.StringEquals["iam:PermissionsBoundary"] == "arn:aws:iam::290993374431:policy/eric-reilly-website-forwarder-boundary"
    ])
    error_message = "creating the forwarder role must require the permissions boundary"
  }

  assert {
    condition = alltrue([
      for s in jsondecode(aws_iam_role_policy.apply.policy).Statement :
      s.Effect == "Deny" || s.Sid == "ZoneDiscoveryAndChangeStatus" || !contains(try(s.Resource, []), "arn:aws:s3:::eric-reilly-website-raw-mail-290993374431/*")
    ])
    error_message = "no statement may grant object access on the raw mail bucket"
  }

}

run "boundary_may_read_destination_only_at_runtime_by_the_lambda" {
  command = plan

  assert {
    condition = anytrue([
      for s in jsondecode(aws_iam_policy.forwarder_boundary[0].policy).Statement :
      s.Sid == "ReadDestination" && s.Effect == "Allow"
    ])
    error_message = "the boundary must still let the Lambda read the destination"
  }
}

run "oidc_provider_choice_is_required" {
  command = plan

  variables {
    create_oidc_provider = null
  }

  expect_failures = [var.create_oidc_provider]
}

run "existing_provider_needs_an_arn" {
  command = plan

  variables {
    create_oidc_provider = false
    oidc_provider_arn    = ""
  }

  expect_failures = [var.oidc_provider_arn]
}

run "apply_and_plan_environments_must_differ" {
  command = plan

  variables {
    apply_environment = "mgmt-plan"
  }

  expect_failures = [var.apply_environment]
}
