# Ids only. No secrets, no addresses. The management account and zone ids are
# already public in PR 74.
aws_account_id = "290993374431"
zone_id        = "Z09302003LDW15NJ86V5W"

# Read 2026-12-09 (aws iam list-open-id-connect-providers): the GitHub provider already exists.
create_oidc_provider = false
oidc_provider_arn    = "arn:aws:iam::290993374431:oidc-provider/token.actions.githubusercontent.com"
