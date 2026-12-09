# Interim mail forwarder (WS-4, T-05)

Forwards mail for `eric@ericreilly.com` and `contact@ericreilly.com` to the owner's mailbox through SES inbound, a private S3 bucket and a Python forwarder Lambda. Built in the management account (`290993374431`), where the `ericreilly.com` zone and the live site are today. Owner-applied from a workstation, plan first: **[docs/runbooks/mail-forwarder.md](../../../docs/runbooks/mail-forwarder.md)**.

Interim: when `website-prod` and the new platform zone exist, the inbound module (`terraform/modules/mail_forwarder`) moves to `envs/prod` and the four records to platform `roots/platform-dns` (T-04 findings section 6).

## Before the first plan: the active rule set

SES allows one active receipt rule set per region, and the management account's is unknown to the repo (T-04 had no management credential). **The owner's first command is read-only:**

```sh
aws ses describe-active-receipt-rule-set --region us-east-1 --profile eric-mgmt-readonly-tf --query 'Metadata.Name' --output text
```

- `None`: plan as is. The root creates rule set `eric-reilly-website-mail-inbound` and activates it (`activate_rule_set`, default `true`).
- A name: plan with `-var 'existing_rule_set_name=<that name>'`. The forward rule is added to that set, and no set is created or activated.

The plan also carries a `check` block that warns when a set other than ours is active and activation is on. It warns; it does not block. Read the warning, and do not apply over it.

## Layout

| Path | What |
|---|---|
| `versions.tf` | Terraform and providers (AWS `~> 5.0`), S3 backend (existing bucket and lock table, key `interim/mail-forwarder/terraform.tfstate`), provider pinned to the account |
| `main.tf` | Module calls only |
| `terraform.tfvars` | Account id, zone id, domain, recipients, parameter name. Never the destination |
| `tests/plan.tftest.hcl` | Offline plan tests with mock providers |
| `../../modules/mail_forwarder/` | SES identity, rule set, rule, bucket, Lambda, IAM, DLQ; `src/forwarder.py`; `tests/test_forwarder.py` |
| `../../modules/mail_dns/` | 3 DKIM CNAMEs and the apex MX, create-only, MX last |

## The destination

The forwarding address lives only in the SSM SecureString `/eric-reilly-website/prod/mail-forward-destination`, which the owner places after the first apply (runbook step 4). Terraform has no resource and no data source for it, so the value never reaches tfvars, state, a plan, a log or git. The Lambda reads it at run time and logs only message ids and outcomes.

## Local checks (no AWS)

```sh
# Terraform
terraform -chdir=terraform/interim/mail-forwarder init -backend=false -input=false
terraform fmt -check -recursive terraform/interim/mail-forwarder terraform/modules/mail_forwarder terraform/modules/mail_dns
terraform -chdir=terraform/interim/mail-forwarder validate
terraform -chdir=terraform/interim/mail-forwarder test

# Lambda handler (standard library only; pytest also collects these)
python3 -m unittest discover -s terraform/modules/mail_forwarder/tests
```

The plan tests show `21 to add, 0 to change, 0 to destroy` for the default case, `19` when an active set is reused, and `20` with the MX switched off (`terraform test -verbose`).
