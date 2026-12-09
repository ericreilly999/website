# Interim mail forwarder (WS-4). Ids only; the forwarding destination is never
# here (it lives only in the SSM SecureString named below, placed by the owner).
aws_account_id             = "290993374431"
zone_id                    = "Z09302003LDW15NJ86V5W"
domain                     = "ericreilly.com"
recipients                 = ["eric@ericreilly.com", "contact@ericreilly.com"]
destination_parameter_name = "/eric-reilly-website/prod/mail-forward-destination"

# Set from runbook step 1 (`aws ses describe-active-receipt-rule-set`):
# leave null when it prints no rule set; otherwise put the set's name here.
# existing_rule_set_name = "<active set name>"
