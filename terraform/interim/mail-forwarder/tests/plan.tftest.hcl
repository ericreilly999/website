# Offline plan tests for the interim mail forwarder root (WS-4, T-05).
# Mock providers only: no AWS credentials, no state, no backend. Run from the
# root after `terraform init -backend=false`:
#   terraform test
# Proves the wiring (MX after the rule, rule-set choice, rollback toggles) and
# lets `terraform test -verbose` print the full planned resource list.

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
}

run "default_creates_and_activates_rule_set_and_mx" {
  command = plan

  assert {
    condition     = output.rule_set_name == "eric-reilly-website-mail-inbound"
    error_message = "the root should create its own rule set by default"
  }

  assert {
    condition     = output.rule_set_activated_here == true
    error_message = "activation should default to true"
  }

  assert {
    condition     = output.mx_record == "10 inbound-smtp.us-east-1.amazonaws.com"
    error_message = "the apex MX should point at SES inbound in us-east-1 with preference 10"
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

run "existing_active_set_is_reused_not_replaced" {
  command = plan

  variables {
    existing_rule_set_name = "already-active-set"
  }

  assert {
    condition     = output.rule_set_name == "already-active-set"
    error_message = "the rule should go into the existing active set"
  }

  assert {
    condition     = output.rule_set_activated_here == false
    error_message = "no set may be activated when one is already active"
  }
}

run "rollback_toggle_removes_only_the_mx" {
  command = plan

  variables {
    mx_record_enabled = false
  }

  assert {
    condition     = output.mx_record == null
    error_message = "mx_record_enabled = false should plan no MX"
  }

  assert {
    condition     = output.rule_set_activated_here == true
    error_message = "the MX toggle must not touch the rule set"
  }
}
