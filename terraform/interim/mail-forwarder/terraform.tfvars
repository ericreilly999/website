# Interim mail forwarder (WS-4). Names and ids only; the forwarding destination
# is never here (it lives only in the SSM SecureString named below, placed by
# the owner). Every input a plan depends on is in this file, never in -var, so
# no later plan can leave one out. Change a value here, plan, apply, and get
# the change merged.
aws_account_id             = "290993374431"
zone_id                    = "Z09302003LDW15NJ86V5W"
domain                     = "ericreilly.com"
recipients                 = ["eric@ericreilly.com", "contact@ericreilly.com"]
destination_parameter_name = "/eric-reilly-website/prod/mail-forward-destination"

# Runbook steps 1 and 2. Replace the placeholder with the literal output of
#   aws ses describe-active-receipt-rule-set --region us-east-1 --profile eric-mgmt-readonly-tf --query 'Metadata.Name' --output text
# (None, or the active set's name). The placeholder fails every plan on purpose.
# When it printed a name, set existing_rule_set_name to that same name; when it
# printed None, leave existing_rule_set_name null. The plan fails if they disagree.
active_rule_set_observed = "UNREAD-run-runbook-step-1"
existing_rule_set_name   = null

# Runbook steps 2 and 5: true only while the account is in the SES sandbox and the
# destination is a verified address (route A). Back to false once production
# access is granted.
sandbox_recipient_grant = false

# Runbook step 6: false for apply 1. Set true for apply 2 only after the
# destination is placed (step 4), the sandbox route is settled (step 5) and
# DKIM shows SUCCESS. Back to false is the MX rollback lever (step 8).
mx_record_enabled = false

# Runbook step 8, rollback lever: false stops SES storing or forwarding mail
# for the recipients, keeping everything else.
receipt_rule_enabled = true
