# Ids only. No secrets, no addresses. The management account and zone ids are
# already public in PR 74.
aws_account_id = "290993374431"
zone_id        = "Z09302003LDW15NJ86V5W"

# README step 1: aws iam list-open-id-connect-providers.
#   no GitHub provider listed -> create_oidc_provider = true
#   one listed                -> create_oidc_provider = false and set oidc_provider_arn
# Left unset on purpose: the plan fails until the owner has read the account.
# create_oidc_provider = true
# oidc_provider_arn    = "arn:aws:iam::290993374431:oidc-provider/token.actions.githubusercontent.com"
