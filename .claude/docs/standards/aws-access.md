# AWS access standards

Accounts, how pipelines and agents get credentials, cloud users, key rotation and the root-key lane. Read with [aws-multi-account](../agent-conventions/aws-multi-account.md) (Stage 0 setup), [cloud-environment](../cloud-environment.md) (cloud secrets) and the IAM tiers in [autonomy-bar](../agent-conventions/autonomy-bar.md). Rule format and waivers: [README](README.md).

### AWS-01 · One account per environment; the management account is billing-only

Each project MUST run dev, staging and prod in their own member accounts under the one Organization, and the management account MUST hold no workloads and no Terraform state; shared tooling goes in the platform account.

- **Why:** an account is the only hard blast-radius boundary AWS offers (aws-multi-account.md; drinkupapp D-019; owner 2026-10-24, Q-39/PL-63; platform D-100). Whether agent IAM users (`{project}-devops` from Stage 0, `fleet-cloud-*`) must also leave the management account is not settled; see Proposed.
- **Reference:** GenCast dev, staging and prod accounts, each with its own state and deploy role; `scripts/lib/aws_accounts.py resolve` reads the layout live.
- **Exception (owner PL-175 A, 2026-12-24, as platform reports; platform D-1543):** platform's approved-apply runner (`modules/approved-apply`, pipeline `approved-apply`) runs in the management account, because it applies six of that account's own roots. This exception covers no other workload. The runner holds no application and no customer data.
- **Enforced by:** review. Known gaps: website runs staging and prod in the management account; odds-analysis is one account by owner decision and keeps state in the management account; platform keeps the Terraform state of its management roots, the approved-apply runner's included, in the management account (bucket `platform-org-tfstate-290993374431`).

### AWS-02 · Pipelines assume a role through OIDC

Every workflow that calls AWS MUST use `aws-actions/configure-aws-credentials` with `role-to-assume` (GitHub OIDC), built from `vars.*`, and MUST NEVER pass `aws-access-key-id`, `aws-secret-access-key` or `AWS_ACCESS_KEY_ID`/`AWS_SECRET_ACCESS_KEY` from secrets.

- **Why:** a static key in GitHub secrets is a long-lived credential nobody rotates (FL-6 item 1, 2026-09-23; [cloud-environment](../cloud-environment.md) "Deploy credentials never go here").
- **Reference:** GenCast `deploy-staging.yml` (`role-to-assume: arn:aws:iam::${{ vars.STAGING_AWS_ACCOUNT_ID }}:role/${{ vars.STAGING_DEPLOY_ROLE_NAME }}`, `permissions: id-token: write`).
- **Enforced by:** `standards-check AWS-02`.

### AWS-03 · Deploy-role trust names one repo and one environment

Each environment's deploy role MUST trust only that account's own GitHub OIDC provider, with `aud = sts.amazonaws.com` and `sub` matched by `StringEquals` to the exact repository and `environment:<env>-deploy`; NEVER a wildcard, branch or pull-request subject. The GitHub Environment is restricted to `main`.

- **Why:** a wildcard subject lets any branch or fork workflow deploy (gencast ADR-015 §4.3, D-209; odds-analysis `modules/github_oidc`).
- **Reference:** GenCast `backend/terraform/modules/github-oidc-deploy-role`; Environments `staging-deploy`, `prod-deploy`. Prefer the immutable `repo:<owner>@<id>/<repo>@<id>` subject form.
- **Enforced by:** review. A new OIDC deploy role or widened trust is Tier 3 (AWS-08).

### AWS-04 · Each project has its own cloud user

Each project's cloud environment MUST use its own IAM user `fleet-cloud-<slug>` that can only assume its own `/fleet/*` roles (dev write, staging and prod read-only), with one active key held only in the environment's network secret; agents NEVER share or read back another project's key.

- **Why:** one shared key gave every routine every project's access (FL-14, owner chat 2026-10-21; platform D-098).
- **Reference:** [cloud-environment](../cloud-environment.md) Per-project environments; `scripts/sync-project-definitions.js` writes `.claude/aws-profiles.json` from the project's own rows; platform `modules/fleet-agent-access`.
- **Enforced by:** review. `sync-project-definitions.js` writes `.claude/aws-profiles.json` from the project's own rows (profiles by slug prefix); it is a generator, and its `--check` (drift) runs only when someone runs it. Nothing in this repo checks the IAM user, what it can assume, or that it holds one active key.

### AWS-05 · Cloud-user keys rotate within 90 days

Every `fleet-cloud-*` access key MUST be rotated at least every 90 days, and the daily cost scan MUST report any key older than that.

- **Why:** the cloud keys are the fleet's only long-lived agent credentials (owner, Q-40/PL-67, 2026-10-24).
- **Reference:** none yet: the key-age check is open work (Q-40).
- **Enforced by:** not enforced. No check reads key ages: `fleet/scripts/cost-scan.js` has no key-age code, so the report this rule requires does not exist and review has nothing to read. Open work (Q-40).

### AWS-06 · The root key is a bootstrap lane only

The management-account root key MAY be used only for platform bootstrapping: plan first, apply only a plan that matches an owner-approved item, one `.project/deployment-log.md` entry per use; NEVER for workloads, data or everyday reads. The lane closes when the root keys are retired.

- **Why:** root bypasses every guardrail the fleet builds (FL-13, owner chat 2026-10-12, page-recorded 2026-10-16; platform D-078, D-096 to D-098).
- **Reference:** platform `.project/deployment-log.md` (per-use entries); GenCast D-325 keeps a use count.
- **Enforced by:** review.

### AWS-07 · Named, non-root profiles only

Every AWS call MUST use a named non-root profile; the root or `[default]` profile MUST NOT be a workstation default, and scripts MUST refuse `default` and `OrganizationAccountAccessRole` by name and by caller ARN.

- **Why:** a stray call fell through to the root `[default]` profile in a test run (owner PL-45, PL-31, 2026-10-13; platform D-005, D-088).
- **Reference:** fleet-console cost scan refuses `default` and the org-access role before any request (fleet-console D-052); platform test runners force a neutral AWS environment.
- **Enforced by:** review.

### AWS-08 · Prod IAM writes, cross-account grants and prod reads of customer data are Tier 3; other read-only and tightening are P-1

Every IAM write in prod MUST go to the owner (Tier 3): a new principal with write access, or a write grant to an existing principal, whether on data, infrastructure or IAM itself. The only exceptions are P-11 (b)'s read-only roles, deny rules and create-time exceptions for the agents' own pipeline roles. Any cross-account write grant (one that lets one environment's or account's role write in another) MUST go to the owner in every environment. Read-only, least-privilege and tightening changes at $0 are P-1, except a read-only grant in a prod account that reads customer data (table items holding user records, user content in S3, log groups carrying user content): that MUST go to the owner (Tier 3, `architecture`, a card with `reversible: false`); read-only on configuration, metrics and non-customer metadata stays covered. Plan-checked IAM applies in dev and staging are P-11 (b) when code-reviewer reviewed the plan and the roles come from reviewed platform modules. P-10 never covers an IAM change. Owner identity and root are `owner_action` items.

- **Why:** write grants are how an agent widens its own reach ([autonomy-bar](../agent-conventions/autonomy-bar.md) P-1 and IAM by environment, 2026-10-20; platform D-001, D-004). FL-26 A (2026-11-06) made non-prod and read-only IAM agent calls after 18 such owner cards, and kept prod IAM write grants with the owner; relay R-platform-20261205-2 narrowed the read-only part: a new prod read-only grant that reads customer data goes to the owner.
- **Reference:** [autonomy-bar](../agent-conventions/autonomy-bar.md); staging and prod IAM still go through the pipeline (CI-05).
- **Enforced by:** review.

### AWS-09 · Staging and prod are read-only for agents

In staging and prod, agents MUST be read-only: writes go through the pipeline, cloud sessions MAY run read-only `terraform plan` through plan roles but NEVER apply, and an owner write outside the pipeline uses the MFA elevation role (one hour, alerted) with a break-glass entry in `.project/deployment-log.md` within 24 hours.

- **Why:** staging and prod change only through reviewed plans (owner GC-200, 2026-10-24; Q-42; owner PL-31, PL-5, PL-14; platform ADR-0005 rules 6-8).
- **Reference:** GenCast `backend/terraform/scripts/gc54-verify-agent-access.sh` (non-mutating probe of the agent roles); platform `elevation-alerts` module.
- **Exception (owner PL-145 A, 2026-12-11; owner chat 2026-12-21; platform D-751, D-1499):** the owner has given agents on the owner's Mac direct write access to named accounts, including some this rule covers, and never the management account. Which accounts, the `agent-*` profiles and their rules are in platform `docs/runbooks/agent-aws-profiles.md`. Use the narrowest profile that does the job. Planned changes and releases still go through the pipeline; a direct write is for repair, unblocking the pipeline, or one-off work the pipeline cannot do, and is logged the same day in `.project/deployment-log.md`. AWS-08 still applies: a prod IAM write goes to the owner. Cloud sessions keep read-only staging and prod roles.
- **Exception, management account (owner PL-175 A, 2026-12-24, as platform reports; platform D-1543):** agents on the owner's Mac MAY upload a request to platform's approved-apply runner: profile `agent-mgmt-request`, bucket `approved-apply-requests-290993374431`, object key `request.zip`. That upload is their only write in that account. Three written rules that neither IAM nor the runner checks: only through platform's `scripts/approved-apply/submit.py`; only for a change the owner has decided; and no request before the result of step R-1 (who else could approve) is merged in platform. The runner itself refuses code that is not merged on main. The pipeline `approved-apply` plans the named commit, the owner approves that saved plan in AWS, and only then the pipeline applies it. An approved request can also change the agents' or the owner's access, within the limits in D-1543. The decision id in a request is a label, not a check. Merged code runs in the plan step, which has open internet access, before the owner sees the plan. Its role reads organization, access and budget settings, the state of the six roots the runner serves, and platform's code; in AWS it writes only the runner's own plan files and logs. It can also use the runner's GitHub connection, whose app can write to the platform repository (platform's R-3). The runner's check of the code's text is what stands in the way. The owner accepted that merged code runs there before the approval (platform's R-8, D-1543 item 18, 2026-12-24). Agents can read the plan log (`/approved-apply/plan`: old and new values of changed settings, names, account ids and mail addresses, no passwords or keys, only the last four characters of key ids) and the apply log (`/approved-apply/apply`: progress, names, and the reason for a refusal or error). Agents NEVER get round an approval (AWS-12): they NEVER approve, reject, retry, roll back or change a run, or start one other than by the upload, NEVER open the approval page in a browser they drive, and NEVER run `terraform apply` on a management root. Not live until the owner has applied `roots/mgmt-approved-apply`. Every apply is logged the same day in `.project/deployment-log.md`. Rules: platform `docs/runbooks/approved-apply.md`.
- **Enforced by:** review, with one part checked: `standards-check CI-04` fails a pull-request job that holds `id-token: write` unless every role it assumes is a read-only plan role by the spec's names and it has no deploy step ([ci-cd](ci-cd.md) CI-04; platform's `terraform-pipeline.yml` job `plan`). That a role is in fact read-only, and that no session applies in staging or prod, is review.

### AWS-10 · Grants are simulated before deploy

A role's required actions MUST be listed in `.project/checks.json` and pass `simulate-principal-policy` before a deploy is done.

- **Why:** missing grants otherwise surface as runtime 403s in staging (existing convention: `docs/agent-conventions/verification-checks.md` When each check is required; `agents/devops-engineer.md` Release smoke).
- **Reference:** `scripts/checks/iam-simulate.sh`.
- **Enforced by:** `iam-simulate.sh` in release smoke, which the verifier and the devops-engineer run because their definitions say so. No hook, merge gate or pipeline step requires that it ran.

### AWS-11 · No unprompted writes to money or messaging connectors

Agents MUST NOT hold write access to money or communication connectors (trades, email send, Drive share, calendar edit); those tools are denied, reads are kept.

- **Why:** a connector write acts in the owner's name and cannot be rolled back (owner PL-44, PL-66, 2026-10-11; PL-65 removed the Stripe MCP).
- **Reference:** Claude Code `permissions.deny` rules for the connector write tools, kept in a workstation's own `~/.claude/settings.json`. None is defined in this repo.
- **Enforced by:** the `tools:` allowlist every definition in `agents/` carries; none names a money or messaging connector write tool. For a session's own calls and the built-in agent types nothing in this repo denies one: `hooks/settings.fragment.json` holds hooks and no `permissions`, and neither `scripts/sync-project-definitions.js` nor `scripts/install-links.js` writes a deny rule, so a cloud session (which does not read `~/.claude/settings.json`, [cloud-environment](../cloud-environment.md)) has none. On a workstation it rests on that machine's settings, which no check reads. Beyond the allowlists: not enforced.

### AWS-12 · An agent never answers a pipeline approval

An agent MUST NOT approve, reject, retry or roll back an AWS pipeline stage, in any account and with any profile: only the owner does, in AWS. Nor may it get round an approval: override a stage condition, open or close a stage transition, report a job's success, or create, change or delete a pipeline by a direct call (that goes through reviewed Terraform). An agent MUST NOT open the approval page (the CodePipeline console, or an approval link from an email or chat message) in a browser it drives, or ask another agent or tool to do any of this. It gives the owner the pipeline name and execution id, and carries on with other work.

- **Why:** an approval by an agent, or a retry or rollback that runs a stage again, would put the agent in the owner's place (fleet-coordination, 2026-12-24). This rule only adds a limit: it sets up no pipeline and grants no access.
- **Reference:** [hooks](../agent-conventions/hooks.md) pipeline approvals row.
- **Enforced by:** `git-guard.js` (`pipeline_approval`) for the eleven calls `put-approval-result`, `retry-stage-execution`, `rollback-stage`, `override-stage-condition`, `update-pipeline`, `create-pipeline`, `delete-pipeline`, `enable-stage-transition`, `disable-stage-transition`, `put-job-success-result` and `put-third-party-job-success-result` in a Bash or PowerShell command, in sessions that load the hooks. **Written rule only, no hook checks it:** the approval page in a browser, a script file that makes the call, a program piped in or given as a here-string, a command whose service and operation are both variables, an MCP tool that calls AWS, and asking another agent.

## Proposed (needs owner)

- **Agent principals live in the platform account, not the management account.** Platform D-100 records the owner putting "agent principals and the pipeline" in the platform account, but aws-multi-account.md Stage 0 still creates `{project}-devops` there and the `fleet-cloud-*` users sit there today.
- **An owner-MFA lane for anchor applies** (platform-account and management-account IAM, member trust anchors): saved plan, page card verified, MFA session primed within 15 minutes, post-apply plan exit 0. Platform FA-FR-62 (PL-62 was decided A on 2026-10-24, platform D-108; not yet promoted to a rule here).
- **Two-hop cloud plan access** (user key assumes a per-project hub, the hub assumes the spoke, 900-second sessions, `plan -lock=false`). Platform FA-FR-47 (PL-62 was decided A on 2026-10-24, platform D-108; not yet promoted to a rule here). `standards-check CI-04` already accepts the hub role by name (`role/fleet/FleetPlanHub-<project>`).
- **Fixed agent role tiers** (`FleetAgentDev`, `FleetTriageReadOnly`, `FleetCostRead`) at `/fleet/`, a Deny-only guardrail, trust listing only IAM users. Platform FA-FR-01 to 06, 26-32.
- **Anchor changes never applied by the pipeline**; staging, prod and IAM-class dev changes need a page card with the change hash. Platform FA-FR-53 (PL-62 was decided A on 2026-10-24, platform D-108; not yet promoted to a rule here). Its staging part no longer holds: FL-20 B (owner, 2026-10-24) lets a staging deploy go ahead with no card once the dev integration suite has passed at the same commit ([cloud-releases](../agent-conventions/cloud-releases.md)).
- **A fixed access ladder for agents on third-party services**, with USD-only, cart-hashed spend gates. Platform D-062 to D-068 (PL4, not built). The purchase rule itself is already owner-decided (PL-35, PL-46, PL-47: no purchase without a page item showing cart, total and screenshot) and is not an engineering standard.
