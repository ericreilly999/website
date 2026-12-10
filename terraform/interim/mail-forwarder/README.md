# Interim mail forwarder (WS-4, T-05)

Forwards mail for `eric@ericreilly.com` and `contact@ericreilly.com` to the owner's mailbox through SES inbound, a private S3 bucket and a Python forwarder Lambda. Built in the management account (`290993374431`), where the `ericreilly.com` zone and the live site are today. Owner-applied from a workstation, plan first, in two applies (everything but the MX, then the MX once the destination is placed and DKIM is verified): **[docs/runbooks/mail-forwarder.md](../../../docs/runbooks/mail-forwarder.md)**.

Interim: when `website-prod` and the new platform zone exist, the inbound module (`terraform/modules/mail_forwarder`) moves to `envs/prod` and the four records to platform `roots/platform-dns` (T-04 findings section 6). Retiring this root drops the activation from state first (below).

## Before the first plan: the active rule set

SES allows one active receipt rule set per region, and activating a set switches off the one that was active. The management account's active set is unknown to the repo (T-04 had no management credential). **The owner's first command is read-only (runbook step 1):**

```sh
aws ses describe-active-receipt-rule-set --region us-east-1 --profile eric-mgmt-readonly-tf --query 'Metadata.Name' --output text
```

Its output goes into the committed `terraform.tfvars` (runbook step 2), never `-var`:

- `None`: `active_rule_set_observed = "None"`, `existing_rule_set_name = null`. The root creates rule set `eric-reilly-website-mail-inbound` and activates it.
- A name: both variables set to that name. The forward rule is added to that set; no set is created or activated (WS-4: nothing replaces it).

`active_rule_set_observed` is required. The committed placeholder `UNREAD-run-runbook-step-1` fails every plan, and a cross-variable validation fails any plan that would create and activate a set while another was observed active (`tests/plan.tftest.hcl` covers both with `expect_failures`). The module's `check` block re-reads SES at plan time as a second layer; it can only warn, so do not apply over it.

## The activation is never deleted by Terraform

With AWS provider 5.x, deleting `aws_ses_active_receipt_rule_set` switches off whichever set is active at that moment, not just ours. The resource therefore has `prevent_destroy` and ignores later changes. Any path that would remove it (a recovery that moves the rule into another set, the teardown, the move to website-prod) first runs `terraform state rm 'module.mail_forwarder.aws_ses_active_receipt_rule_set.this[0]'`, or lands a `removed { lifecycle { destroy = false } }` block in the PR that deletes the resource block. Runbook step 8 has the order.

## Layout

| Path | What |
|---|---|
| `versions.tf` | Terraform and providers (AWS `~> 5.0`), S3 backend (existing bucket and lock table, key `interim/mail-forwarder/terraform.tfstate`), provider pinned to the account |
| `main.tf` | Module calls only |
| `terraform.tfvars` | Account id, zone id, domain, recipients, parameter name, and every plan input (observed active set, sandbox grant, MX and rule levers). Never the destination |
| `tests/plan.tftest.hcl` | Offline plan tests with mock providers |
| `../../modules/mail_forwarder/` | SES identity, rule set, rule, bucket, Lambda, IAM, DLQ; `src/forwarder.py`; `tests/test_forwarder.py` |
| `../../modules/mail_dns/` | 3 DKIM CNAMEs and the apex MX, create-only, MX last |

## The destination

The forwarding address lives only in the SSM SecureString `/eric-reilly-website/prod/mail-forward-destination`, which the owner places after the first apply (runbook step 4). Terraform has no resource and no data source for it, so the value never reaches tfvars, state, a plan, a log or git. The Lambda reads it at run time and logs only message ids and outcomes.

## Local checks (no AWS)

From the repo root. Terraform:

```sh
terraform -chdir=terraform/interim/mail-forwarder init -backend=false -input=false
terraform fmt -check -recursive terraform/interim/mail-forwarder terraform/modules/mail_forwarder terraform/modules/mail_dns
terraform -chdir=terraform/interim/mail-forwarder validate
terraform -chdir=terraform/interim/mail-forwarder test
```

The Lambda handler (standard library only; pytest also collects these):

```sh
python3 -m unittest discover -s terraform/modules/mail_forwarder/tests
```

`terraform test -verbose` shows apply 1 (MX off) as 20 to add with no active set and 18 when an active set is reused; switching the MX on afterwards adds 1.
