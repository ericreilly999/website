# mgmt-access: GitHub OIDC roles for the website pipeline (management account)

Standing access so the website pipeline can **plan** and **apply** the interim mail
forwarder (`terraform/interim/mail-forwarder`, PR 74) in the management account
without the owner applying by hand each time.

| Role | Trusted subject | Can do |
|---|---|---|
| `eric-reilly-website-tf-plan` | `repo:ericreilly999/website:environment:mgmt-plan` | Read the forwarder's state, the zone, SES, the forwarder's Lambda/role/DLQ/log group/bucket **configuration**, SSM path **metadata**. No write. No raw-mail read. |
| `eric-reilly-website-tf-apply` | `repo:ericreilly999/website:environment:production` | Plan's reads plus the forwarder's writes (below). Needs the owner's approval on the `production` environment. |

Neither role can read, write or delete the forward-to SecureString
(`/eric-reilly-website/prod/mail-forward-destination`): both carry an explicit Deny on every
`ssm:*` action on it, plus a Deny on `kms:Decrypt` through SSM. Only the Lambda's own role
reads it at runtime. This root's own state key is not reachable from either role.

## What the apply role can write

- **Route 53**, zone `Z09302003LDW15NJ86V5W` only: `CREATE` and `DELETE` (never `UPSERT`, so an
  existing record is never overwritten) of `MX` and `CNAME` records named `ericreilly.com` or
  `*._domainkey.ericreilly.com`.
- **SES, us-east-1**: the `ericreilly.com` domain identity; receipt rule sets, rules and
  activation (see "Known limits").
- The forwarder's **Lambda** (`eric-reilly-website-forwarder`), its **IAM role** (inline policies
  only, no `AttachRolePolicy`), its **DLQ**, its **log group**.
- The **mail bucket** `eric-reilly-website-raw-mail-<account>`: bucket configuration only, no objects.
- **State**: read/write of the single object `interim/mail-forwarder/terraform.tfstate` and its lock rows.
- **SSM** `/eric-reilly-website/prod/*` except the destination parameter.

Region is pinned to us-east-1 by a Deny on every other region (IAM, Route 53 and STS are global and exempt).

## Permissions boundary (on by default)

The apply role can create the forwarder's IAM role **only with** the boundary policy
`eric-reilly-website-forwarder-boundary`, and cannot remove or edit it. Without this, anyone who can
run the apply role could write any inline policy into the Lambda's role. The boundary lists exactly
what PR 74 grants the Lambda today. **PR 74's `mail_forwarder` module must set
`permissions_boundary = <forwarder_permissions_boundary_arn>` on `aws_iam_role.forwarder`**; until it
does, the first apply fails at `iam:CreateRole` with AccessDenied. To run without the boundary, set
`require_forwarder_permissions_boundary = false` (not recommended).

## Known limits (read before approving)

1. SES v1 receipt-rule actions (`Create/Update/DeleteReceiptRule`, `Create/DeleteReceiptRuleSet`,
   `SetActiveReceiptRuleSet`) cannot be scoped to one rule set by IAM. The apply role could change
   any receipt rule set in us-east-1 of this account. The `production` approval is the control.
2. `ssm:DescribeParameters` cannot be scoped to a path (metadata of all parameters in the account).
3. DKIM CNAMEs: `*._domainkey.ericreilly.com` also matches an existing `s1._domainkey.ericreilly.com`-style
   name, so a `DELETE` of one is permitted. The first apply is the integration test: an AccessDenied
   names the missing action, and the owner decides whether to widen the policy.
4. `ericreilly.com` apex `MX` `DELETE` is permitted (needed for rollback).

## Owner steps (once, in your own terminal; never an agent session)

Follow the platform owner runbook: use `PlatformOwnerAdmin` with fresh MFA, and do not leave a cached
admin session where agents can reach it (platform `roots/mgmt-owner-portal/README.md`, "Before apply").

```bash
# 1. Read the account (read-only role). Decide create_oidc_provider.
aws iam list-open-id-connect-providers --profile eric-mgmt-readonly-tf
#   no token.actions.githubusercontent.com entry -> create_oidc_provider = true
#   one exists -> create_oidc_provider = false and oidc_provider_arn = that ARN
#   Put the choice in terraform.tfvars (commit it in a PR).

# 2. Init and plan (read-only role; the lock table is not written).
cd terraform/interim/mgmt-access
AWS_PROFILE=eric-mgmt-readonly-tf terraform init -input=false
AWS_PROFILE=eric-mgmt-readonly-tf terraform plan -lock=false -input=false -out=mgmt-access.tfplan
#   Expect: 2 roles, 2 role policies, 1 boundary policy, (+1 OIDC provider if creating). No changes to anything else.

# 3. Apply (admin role, MFA fresh, within 15 minutes of the TOTP).
AWS_PROFILE=eric-mgmt-admin-tf terraform apply -input=false mgmt-access.tfplan
rm -f mgmt-access.tfplan
terraform output
```

## After the apply: GitHub side

```bash
# Environments. production already exists; confirm it has you as required reviewer
# and a main-only deployment branch policy. Create mgmt-plan: no reviewers, main only.
gh api -X PUT repos/ericreilly999/website/environments/mgmt-plan \
  -F deployment_branch_policy[protected_branches]=false -F deployment_branch_policy[custom_branch_policies]=true
gh api -X POST repos/ericreilly999/website/environments/mgmt-plan/deployment-branch-policies -f name=main

# Role ARNs. The repo is PUBLIC, so these go in as environment SECRETS (masked in logs), which is
# what terraform-plan.yml and terraform-apply.yml already read. A plain variable would print the
# account id and role ARNs in public run logs.
gh secret set TF_PLAN_ROLE_ARN  --env mgmt-plan  --repo ericreilly999/website --body "$(terraform output -raw plan_role_arn)"
gh secret set TF_APPLY_ROLE_ARN --env production --repo ericreilly999/website --body "$(terraform output -raw apply_role_arn)"
```

## What the website session still has to change

- Plan with `-lock=false` for this root: the plan role cannot write the lock table.
- The existing `terraform-plan.yml` / `terraform-apply.yml` target `terraform/envs/*`. They need a
  mail-forwarder mode that runs `terraform/interim/mail-forwarder` in `mgmt-plan` (plan) and
  `production` (apply), with the plan-then-apply artifact flow they already have.
- `mail_forwarder` module: set `permissions_boundary` on the forwarder role (above).
- Runbook step 6 / post-checks use `aws ssm get-parameter` to confirm the destination exists. These
  roles cannot call it by design. Use
  `aws ssm describe-parameters --parameter-filters Key=Name,Option=Equals,Values=/eric-reilly-website/prod/mail-forward-destination`.
- Owner-only steps stay owner-only: placing the destination (`put-parameter`), SES sandbox identity
  and production-access request, DLQ replay.

## Revoking

`terraform destroy` here (owner), or delete the two roles. Disabling the `production` environment's
deployment branches also stops the apply role from being assumed.

## Tests

`terraform init -backend=false && terraform test` (offline, mock provider, 8 runs): trust subjects,
destination-parameter denial, plan role is read-only, apply role is confined, boundary, input validation.
