# Offline plan tests for the interim mail forwarder root (WS-4, T-05).
# Mock providers only: no AWS credentials, no state, no backend. Run from the
# root after `terraform init -backend=false`:
#   terraform test
# Proves the wiring (MX after the rule, rule-set choice, rollback toggles), the
# hard gate on the active rule set (active_rule_set_observed), and lets
# `terraform test -verbose` print the full planned resource list. Variables set
# here override terraform.tfvars, whose placeholder would fail every run.

mock_provider "aws" {
  mock_data "aws_caller_identity" {
    defaults = {
      account_id = "123456789012"
    }
  }

  mock_data "aws_region" {
    defaults = {
      name = "us-east-1"
    }
  }

  mock_data "aws_partition" {
    defaults = {
      partition = "aws"
    }
  }

  mock_data "aws_route53_zone" {
    defaults = {
      name         = "ericreilly.com"
      private_zone = false
    }
  }

  mock_data "aws_ses_active_receipt_rule_set" {
    defaults = {
      rule_set_name = "eric-reilly-website-mail-inbound"
    }
  }

  mock_data "aws_iam_policy_document" {
    defaults = {
      json = "{}"
    }
  }
}

variables {
  aws_account_id             = "123456789012"
  zone_id                    = "Z0000000000EXAMPLE"
  domain                     = "ericreilly.com"
  recipients                 = ["eric@ericreilly.com", "contact@ericreilly.com"]
  destination_parameter_name = "/eric-reilly-website/prod/mail-forward-destination"
  active_rule_set_observed   = "None"
  existing_rule_set_name     = null
  sandbox_recipient_grant    = false
  mx_record_enabled          = false
  receipt_rule_enabled       = true
}

# Apply 1 (runbook step 3): no set active, everything but the MX.
run "apply1_creates_and_activates_rule_set_without_mx" {
  command = plan

  assert {
    condition     = output.rule_set_name == "eric-reilly-website-mail-inbound"
    error_message = "the root should create its own rule set when none is active"
  }

  assert {
    condition     = output.rule_set_activated_here == true
    error_message = "activation should default to true when none is active"
  }

  assert {
    condition     = output.mx_record == null
    error_message = "apply 1 must not write the MX"
  }

  assert {
    condition     = length(output.dkim_record_names) == 3
    error_message = "apply 1 should write the 3 DKIM CNAMEs so DKIM can verify before the MX"
  }

  assert {
    condition = output.receipt_rule_actions == [
      { position = 1, action = "s3" },
      { position = 2, action = "lambda" },
      { position = 3, action = "stop:RuleSet" },
    ]
    error_message = "the forward rule should store to S3 (1), invoke the Lambda (2), then stop the rule set (3), so no later rule in a shared set processes eric@ or contact@ mail"
  }

  assert {
    condition     = output.sender_address == "forwarder@ericreilly.com"
    error_message = "forwarded copies should come from forwarder@ericreilly.com"
  }

  assert {
    condition     = output.destination_parameter_name == "/eric-reilly-website/prod/mail-forward-destination"
    error_message = "the Lambda should read the agreed SecureString name"
  }
}

# Apply 2 (runbook step 6): the MX alone is switched on.
run "apply2_adds_the_mx" {
  command = plan

  variables {
    mx_record_enabled = true
  }

  assert {
    condition     = output.mx_record == "10 inbound-smtp.us-east-1.amazonaws.com"
    error_message = "the apex MX should point at SES inbound in us-east-1 with preference 10"
  }

  assert {
    condition     = output.rule_set_activated_here == true
    error_message = "the MX toggle must not touch the rule set"
  }
}

run "existing_active_set_is_reused_not_replaced" {
  command = plan

  variables {
    active_rule_set_observed = "already-active-set"
    existing_rule_set_name   = "already-active-set"
  }

  assert {
    condition     = output.rule_set_name == "already-active-set"
    error_message = "the rule should go into the existing active set"
  }

  assert {
    condition     = output.rule_set_activated_here == false
    error_message = "no set may be activated when one is already active"
  }

  # In a shared set a rule below ours (a catch-all with no recipients) would
  # otherwise also process eric@ and contact@ mail.
  assert {
    condition     = contains(output.receipt_rule_actions, { position = 3, action = "stop:RuleSet" })
    error_message = "in an existing set the forward rule must end with a RuleSet stop at position 3"
  }
}

# The dangerous path: another set was observed active, but the plan would
# create and activate a new one. It must fail, not warn.
run "another_active_set_blocks_create_and_activate" {
  command = plan

  variables {
    active_rule_set_observed = "drinkup-legacy-inbound"
    existing_rule_set_name   = null
  }

  expect_failures = [
    var.active_rule_set_observed,
  ]
}

run "observed_and_existing_names_must_agree" {
  command = plan

  variables {
    active_rule_set_observed = "drinkup-legacy-inbound"
    existing_rule_set_name   = "some-other-set"
  }

  expect_failures = [
    var.active_rule_set_observed,
  ]
}

run "existing_set_with_none_observed_fails" {
  command = plan

  variables {
    active_rule_set_observed = "None"
    existing_rule_set_name   = "already-active-set"
  }

  expect_failures = [
    var.active_rule_set_observed,
  ]
}

# The committed placeholder fails the plan until step 1 is read.
run "unread_placeholder_fails_the_plan" {
  command = plan

  variables {
    active_rule_set_observed = "UNREAD-run-runbook-step-1"
  }

  expect_failures = [
    var.active_rule_set_observed,
  ]
}

# After apply 1, step 1 prints this root's own set; that is not "another set".
run "own_set_observed_keeps_the_root_unchanged" {
  command = plan

  variables {
    active_rule_set_observed = "eric-reilly-website-mail-inbound"
  }

  assert {
    condition     = output.rule_set_activated_here == true
    error_message = "observing our own active set must keep the root's own set and activation"
  }
}

run "receipt_rule_lever_keeps_the_rule_set" {
  command = plan

  variables {
    receipt_rule_enabled = false
  }

  assert {
    condition     = output.rule_set_activated_here == true
    error_message = "the receipt-rule lever must not touch the rule set"
  }
}
