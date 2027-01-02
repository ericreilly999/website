---
# Workflow State

## Route-to-Live
`main → staging → prod`, both by manual dispatch (updated 2026-12-23; in force since PR 40, 2026-10-24)

Nothing deploys on a push or a merge. `Deploy Staging` is started by hand, deploys `main` to `staging.ericreilly.com`, and runs the Playwright E2E gate. `Deploy Production` is started by hand with a semver tag and a verifier sign-off, and waits for the owner's review of the `production` environment. Older entries below describe the earlier automatic staging deploy.

## Current Stage
**Live / Ongoing Maintenance. Production is v0.4.2 (`73130b5`), released 2027-01-01. Staging is `ac4998e` (run 53214361777), with the same site pages.** Open milestones: M6 (mail forwarding) and M7 (own AWS accounts). The newest dated entry is at the end of this file; everything between here and there is history.

## CLD-13 — Production Promotion (2026-09-21)

**Shipped end-to-end: spec → tests → dev → staging DoD → human approval → prod tag → prod deploy → prod QA confirmation.**

- **Authorization:** Fleet Decisions page, decision `WS-2`, `answer.decided_by_owner === true`, decided `2026-09-21T16:57:51.703Z`. Full detail in `.project/decisions.md` (2026-09-21 entry).
- **Tag:** `v0.1.8` (annotated), cut from `main` @ `77951eb` (docs-only since staging sign-off `b23d4a9` — zero app-code drift). Semver reconciliation (chose `v0.1.8` over the orphaned `v1.0.0`–`v1.1.3` series from an April 2026 CI-debugging episode) recorded in `.project/decisions.md`.
- **Deploy:** Workflow run [35675110707](https://github.com/ericreilly999/website/actions/runs/35675110707) — `Deploy Production` ✅, `Deploy Prompted Production` ✅. Logged in `.project/deployment-log.md` (DevOps, commit `5f06f30`).
- **Prod QA validation:** 95/95 passing, run locally against `https://ericreilly.com` per ci-discipline (never via live-E2E CI). Toggle confirmed present/functional/persistent on all 3 main-site pages (`/`, `/projects`, `/contact`); dark remains default. `.project/test-signoff.md` commit `b38827e`.
- **Scope clarification:** `prompted.ericreilly.com` does not carry the toggle — it's a fully self-contained static page with no `shared.css`/theme JS, matching `spec/light-mode-toggle.md`'s scope (main site only, 3 pages). Not a gap; recorded for traceability since it wasn't obvious without checking.
- **Definition of Done: MET.** All three elements — QA sign-off, docs in the same merge (PR #17), human approval of the staging gate (then prod promotion) — are satisfied.

## Prior Rounds — Content Refresh (closed, `v0.1.7`)

Prior content-refresh story shipped to prod as `v0.1.5`. Five further rounds of copy edits were made 2026-09-12/13, all merged, staged, QA-signed-off, and now live in production:
- **Round 2** (PR #11, `9c76ac1`) — bio lede/paragraph, highlights list, skills grid.
- **Round 3** (PR #12, `6538352`) — hero tagline shortened, 3 highlight bullets reworded.
- **Round 4** (PR #13, `b99703f`) — hero sub-paragraph reworded (drops "Togetherwork"/"AI-native"), bio opener reworded, banking bullet reworded ("Appointed platform owner for..."), delivery & leadership skills cell reworded, tagline "i"→"I" capitalized.
- **Round 5** (PR #14, `f2266c7`) — CTA text "Get in touch" → "Work with me" (hero button, contact meta description, projects prose).
- **Round 6** (PR #15, `270558e`) — hero sub-paragraph ending reordered ("a portfolio of PE-backed SaaS products."), bio opener trimmed ("standardizing reliability across a big SaaS portfolio").

Human approved production promotion twice: 2026-09-13 for `v0.1.6` ("I think this is good to ship to production"), then again for `v0.1.7` ("ship to prod immediately"). Tag `v0.1.7` pushed from `main` @ `861910f`, `deploy-prod` + `deploy-prompted-prod` both green, live content independently verified via curl against `https://ericreilly.com`.

## Last Gate Cleared (prior prod story)
Prod Deploy — human explicitly approved ("ship the changes to prod"). Tagged and pushed `v0.1.5` from `main` tip `afac3632`.
- Workflow run [34302193693](https://github.com/ericreilly999/website/actions/runs/34302193693): `deploy-prod` ✅ `deploy-prompted-prod` ✅.
- Live production verified twice. No discrepancies.

## Active Route

**Round 2 (PR #11) — COMPLETE through Stage 5.** QA wrote/updated assertions → Frontend implemented → Docs (no impact) → Code Reviewer blocked once (missing independent QA re-validation) → QA independent pass (31/31) → Code Reviewer merged (`9c76ac1`) → staging deploy green (run 34702470524) → QA staging sign-off (31/31, `test-signoff.md` commit `92f2458`).

**Round 3 (PR #12) — COMPLETE through Stage 5.** QA wrote/updated assertions (`homepage.spec.js`, `about.spec.js`) → Frontend implemented → QA independent pass (58/58, built in proactively) → Docs (no impact) → Code Reviewer merged clean (`6538352`) → staging deploy green (run [34704340442](https://github.com/ericreilly999/website/actions/runs/34704340442)) → QA staging sign-off (58/58, `test-signoff.md` commit `cd03314`).

**Round 4 (PR #13) — COMPLETE through Stage 5.** QA located strings, wrote/updated assertions (5 checks, commit `ddfbf29`, confirmed 5 red/57 green) → Frontend implemented → QA independent pass (62/62, commit `9a4febf`) → PR #13 opened → Documentation Agent (no doc impact) → Code Reviewer merged clean (`b99703f`) → staging deploy green (run [34718497465](https://github.com/ericreilly999/website/actions/runs/34718497465)) → QA staging sign-off (62/62).

**Round 5 (PR #14) — COMPLETE through Stage 5.** QA located 3 "get in touch" occurrences, wrote assertions (commit `ccdb092`, confirmed 3 red/70 green) → Frontend implemented → QA independent pass (73/73, commit `cb283eb`) → PR #14 opened → Documentation Agent (no doc impact) → Code Reviewer merged clean (`f2266c7`) → staging deploy green (run [34763041660](https://github.com/ericreilly999/website/actions/runs/34763041660)) → QA staging sign-off (73/73, `test-signoff.md` commit `fc100b3`).

**Round 6 (PR #15) — COMPLETE through Stage 5.** QA located both strings, wrote assertions (commits `d487e1b`, `6a02850`, confirmed 2 red/72 green) → Frontend implemented → QA independent pass (74/74, commit `fb47468`) → PR #15 opened → Documentation Agent (no doc impact) → Code Reviewer merged clean (`270558e`) → staging deploy green (run [34795666261](https://github.com/ericreilly999/website/actions/runs/34795666261)) → QA staging sign-off (74/74, `test-signoff.md` commit `861910f`).

## Linear Onboarding — 2026-09-19
Onboarded to the fleet Linear dashboard per `~/.claude/docs/agent-conventions/linear.md`. Project `website` created under team `Claude's Projects` (CLD): https://linear.app/drinkupapp/project/website-b1cbb4812a78. `Linear project:` line recorded in `CLAUDE.md`. Three epics created (status per `list_issue_statuses`, no duplicate-name ambiguity hit for `Done`/`Planning`):
- `CLD-12` — `[100%] Content refresh — prose rounds 2-6` — **Done**
- `CLD-13` — `[0%] Light/dark theme toggle` — **Planning**
- `CLD-14` — `[0%] Ops & maintenance backlog` — **Planning**

Same session: recovered uncommitted PM/RA artifacts from an interrupted 2026-09-14 session (`.project/TODO.md` QA-07..09/DEV-05..06, `.project/decisions.md` Tier 2 record, new `spec/light-mode-toggle.md`) — verified genuine, committed to `main` (`08b2886`). This is the source scope behind `CLD-13`; not started this session (no QA test-writing dispatched) since this run's focus was Linear standardization, not new dev. Ready to pull next session via normal Stage 1 (QA Engineer).

## Active Route — CLD-13 Light/Dark Theme Toggle (2026-09-20)

Human direction this session (verbatim, recorded in `.project/decisions.md`): **"build the light/dark mode toggle and ship to staging."** Pulled `CLD-13` into the active sprint. Session-open ritual clean: `main` @ `a62d012` (PR #16, SES DKIM for gencast, merged same day, unrelated to this feature), no open PRs, no `deploy-failure` issues, no orphaned in-flight work.

Plan: Stage 1 (QA writes `e2e/theme-toggle.spec.js` for QA-07..QA-09 against `spec/light-mode-toggle.md`) → Stage 2 (Frontend implements DEV-05/DEV-06) → Stage 3 (Documentation Agent → Code Reviewer → merge) → Stage 4 (auto staging deploy, PM blocks on foreground until-loop) → Stage 5 (QA full E2E sign-off on `staging.ericreilly.com`). **Stops at staging** — prod tag push is Tier 3 (human explicitly deferred approval to after viewing staging); queued, not executed, this session.

Fleet-mode note: dispatched engineers use `isolation: "worktree"`, git-writing dispatches serialized (QA → Frontend → Docs → Code Reviewer, one at a time) per this run's override instructions.

**Stage 1 — COMPLETE.** QA Engineer wrote `e2e/theme-toggle.spec.js` (21 tests: QA-07 toggle presence/accessibility, QA-08 behavior/persistence/FOUC/storage-failure, QA-09 light-mode computed-style + hardcoded-hex regression) on branch `feature/light-dark-toggle` off `main` @ `042c982` (commits `7b7335b` spec file, `171d539` TODO.md). Confirmed RED for the right reason (19 failed/2 passed against prod, all "element not found"/`data-theme` unset — not broken selectors), and zero regression on the 5 pre-existing spec files (74/74 still green). `.project/TODO.md` QA-07/QA-08/QA-09 now `[x]`. Branch pushed to `origin/feature/light-dark-toggle`.

**Stage 2 — COMPLETE.** Frontend Engineer implemented DEV-05 (light theme CSS override block + new `--on-accent`/`--error`/`--error-text`/`--select-chevron` variables + hardcoded-hex fixes in `shared.css`) and DEV-06 (toggle button + synchronous head theme-init script + click handler on all 3 pages), commit `1f9b17d` on `feature/light-dark-toggle`. 95/95 tests passing locally (21 new + 74 pre-existing). Contrast independently re-verified against spec §5.4 (tightest margin 4.48:1, clears 3:1 UI-component minimum). PR **#17** opened against `main`: https://github.com/ericreilly999/website/pull/17. `.project/TODO.md` DEV-05/DEV-06 now `[x]`.

Documentation Agent updated `README.md` (dark-theme-only language was stale) on `feature/light-dark-toggle`, commit `be3fbd8`. No `docs/` directory exists in this repo; `docs/api/` not implicated. Flagged `CLAUDE.md`'s similar stale "shared dark-theme design system" line as a follow-up (out of Documentation Agent's `README.md`/`docs/` boundary — PM to action).

Code Reviewer reviewed PR #17 — **REQUEST CHANGES, not merged.** Implementation itself checked out clean (FOUC script synchronous in `<head>` on all 3 pages, `localStorage` failure fallback intact, all hardcoded-hex call sites now `var(...)`-driven, Tier 2 decisions matched). **Blocking finding:** no independent QA validation exists for this PR — only Frontend Engineer's self-reported "95/95 passing," no `test-signoff.md` entry, no QA PR comment. Every prior round (PR #11-#15) went through an independent QA re-validation pass between dev and merge; this round skipped it. Comment: https://github.com/ericreilly999/website/pull/17#issuecomment-5754269056

QA Engineer independent validation: **95/95 passing** (21 new theme-toggle tests + 74 pre-existing), confirmed independently on `feature/light-dark-toggle` @ `be3fbd8`. `test-signoff.md` entry committed `982a3b5` (direct-to-branch, matching this file's established precedent). PR comment: https://github.com/ericreilly999/website/pull/17#issuecomment-5754289600

**Stage 3 — COMPLETE.** Code Reviewer re-reviewed with independent QA corroboration in hand, verified the sign-off entry and PR comment directly, confirmed no implementation drift since first review, and merged PR #17 (squash `b23d4a9`, `feature/light-dark-toggle` retired). `main` now at `b23d4a9`.

**Stage 4 — COMPLETE.** Note: `deploy.yml` has no `paths:` filter (pre-existing known risk, see below), so each PM docs-only commit during Stage 3 re-triggered/cancelled the in-flight staging run until the final commit's run completed — the completed run (35551660561, "docs: log CLD-13 Stage 3 complete...") is downstream of `b23d4a9` and deploys the feature correctly. Workflow run [35551660561](https://github.com/ericreilly999/website/actions/runs/35551660561): `Deploy Staging` ✅, `Deploy Prompted Staging` ✅, `E2E Tests (Staging)` ✅ (CI's own smoke gate). `Deploy Production`/`Deploy Prompted Production` correctly skipped (no tag pushed). Staging live at `staging.ericreilly.com` / `staging.prompted.ericreilly.com`.

**Stage 5 — COMPLETE. QA sign-off GRANTED on staging.** 95/95 passing against live `https://staging.ericreilly.com` (21 new theme-toggle tests + 74 pre-existing), run locally per ci-discipline (never via the live-E2E CI workflow). `test-signoff.md` entry committed `68f10c2`. Non-blocking finding: pre-merge sign-off's "clean RULE-1" claim was inaccurate (3 `page.route()` mocks in the new spec, forced by `contact.html`'s hardcoded prod-only endpoint, a pre-existing constraint predating this feature) — did not withhold the gate; logged in `lessons-learned.md` (2026-09-20) and `project-status.md` risks for `CLD-14` triage.

## CLD-13 — Definition of Done: MET (staging and production)
Per PM skill Stage 5 gate: QA sign-off ✅ in `test-signoff.md`, docs in the same merge (PR #17) ✅, human approval of the staging gate ✅ (Fleet Decisions `WS-2`, 2026-09-21T16:57:51Z). Prod promotion executed same session — tag `v0.1.8`, both prod deploy jobs green, prod QA re-confirmed 95/95 live. Story closed.

## Tier 3 — resolved 2026-09-21
**Production tag push, `v0.1.8`.** Was queued pending human review of staging; resolved via Fleet Decisions `WS-2` (owner-approved 2026-09-21T16:57:51Z). Executed same session — see "CLD-13 — Production Promotion" above. No Tier 3 items open for this story.

## Active Route — CLD-14 Ops & Maintenance Backlog (2026-09-22)

Eric asked this morning (~11:30 ET): "do we have our website ops & maintenance backlog running?" — answer was no. Pulled `CLD-14` into the active session. Three items: (1) branch protection + required PR review on `main`, (2) `paths:`/`paths-ignore:` filter on `deploy.yml`'s staging trigger, (3) DEVOPS-04/05/06 Terraform follow-ups (prevent_destroy guards, prod-tag regex, bootstrap tags). Session-open ritual clean: no open PRs, no `deploy-failure` issues, working tree clean at `main` @ `eac8bfd`, no unanswered `decisions/{id}` questions for `website` on the Fleet Decisions page (WS-1, WS-2 both resolved).

Fleet-mode note: this run cannot block interactively — every Tier-3 stop is recorded and queued (Fleet Decisions page, `WS-` prefix) rather than asked in-session, per this run's override. One engineer at a time; worktree isolation unavailable on this repo (host `core.worktree` setting), so git-writing dispatches are serialized.

**Item 1 — COMPLETE.** DevOps enabled branch protection on `main` via `gh api` (`PUT .../branches/main/protection`): require PR before merge, `strict: true` (branch must be up to date), force-push/deletion blocked. **Required approving reviews deliberately set to 0** — verified empirically no bot/second-reviewer path exists on this solo-author repo (`GET .../collaborators` → one admin collaborator only, `GET .../installations` → 404); requiring ≥1 review would deadlock every future merge (GitHub rejects self-approval, already hit by a prior Code Reviewer dispatch). **Required status checks deliberately left empty (`contexts: []`)** — verified `deploy.yml` has no `pull_request` trigger (only `push` to `main`/tags), so none of its jobs ever report a PR-context status; requiring them would deadlock PRs the same way an unsatisfiable review would. `enforce_admins: false` preserves this repo's established direct-to-main `.project/`-tracking-commit pattern. Full rule set, rationale, and re-GET verification recorded in `.project/deployment-log.md` (commit `fd76e9f`). **Follow-up flagged by DevOps:** populating `required_status_checks.contexts` needs a `pull_request`-triggered check job added to `deploy.yml` first — that's a *new workflow trigger*, Tier 3 (GitHub Actions minutes) per the autonomy bar. Not built this session; queued as `WS-3` on the Fleet Decisions page rather than actioned, per this run's no-interactive-block override.

**Item 2 — COMPLETE.** DevOps added a `paths:` allowlist (`public/**`, `prompted/**`, `package.json`, `package-lock.json`, `.github/workflows/deploy.yml`) to `deploy.yml`'s `on.push:` trigger — PR #18, self-merged under the config-only GC-7 exception (merge `0d946db`), Code Reviewer post-merge comment sound/no-blocking (one non-blocking WARNING re: `e2e/**` not in the allowlist). Verified tag pushes are never path-filtered by GitHub (confirmed against GitHub's own docs pre-change, independently re-confirmed by Code Reviewer post-merge) — prod deploys unaffected. QA independently verified both directions live: docs-only commit `f24b770` → zero Actions runs; app-code probe `fe5f2d3` (inert HTML comment in `public/index.html`) → run `35750826990` triggered within 3s, all staging jobs green, prod jobs correctly skipped; probe reverted (`18f73b3`, byte-identical). Sign-off in `.project/test-signoff.md` (commit `7f05044`). QA's independent read on the `e2e/**` WARNING: not a gap — `e2e/**`-only changes alter no deployed artifact, excluding them from the allowlist is correct per the run brief's own scope (docs/test-only commits shouldn't redeploy); noted a distinct, smaller follow-up (spec-only merges get no post-merge staging E2E signal — mitigated by existing local-validation practice; a `workflow_dispatch` trigger would be a nice-to-have, out of CLD-14 item 2's scope, not actioned this session).

**Item 3 — COMPLETE.** All three DEVOPS-04/05/06 follow-ups landed, PR #19 (merge `d858c59`) + PR #20 (comment-only reviewer-suggestion follow-up, merge `fc322bd`). Code Reviewer: 0 BLOCKING, 1 WARNING (missing mutation trace, fixed same session), 2 SUGGESTION, all closed.
- **DEVOPS-04** (`prevent_destroy` on `aws_s3_bucket.website`, `aws_cloudfront_distribution.website` in `terraform/modules/static_site/main.tf`; `aws_route53_zone.website` in `terraform/modules/certificate_zone/main.tf`) — **no `terraform apply` needed or run.** `lifecycle` is a plan-time construct, not persisted in state; `terraform plan` against real remote state showed "No changes" post-merge, and a **plan-only** `terraform plan -destroy` demonstrated the guard actively blocks destroy (`Error: Instance cannot be destroyed ... prevent_destroy set`), confirmed correct by Code Reviewer. No `WS-` apply item needed — the anticipated Tier-3 apply was moot by design of the Terraform feature itself. **Scope note (flagged by DevOps, accepted):** `prevent_destroy` only accepts literal values and can't be module-conditional, so guarding prod's `modules/static_site` instantiation necessarily also guards the staging instantiation of the same shared module — `terraform/staging.tf` itself untouched, but a future forced-replace of the staging bucket/distribution will now also error until someone removes the block. Additive-safety-only (blocks destroy/replace, no attribute change), Code Reviewer agreed it's the right tradeoff over forking ~150 lines of near-duplicate HCL.
- **DEVOPS-05** (tighten `deploy-prod`/`deploy-prompted-prod`'s `if: startsWith(github.ref, 'refs/tags/')` → `refs/tags/v`) — workflow-file-only change, no apply. Validated via YAML parse + an 11-ref truth table (all real semver tags still pass; 6 non-semver shapes now blocked at both the guard and the trigger — no regression). Residual gap documented in-code: `v1.2.3-rc1` still passes `startsWith` since GH Actions expressions have no regex; the `on.push.tags` trigger pattern remains the actual precise check.
- **DEVOPS-06** (tag `ericreilly-website-tfstate` S3 bucket + `ericreilly-website-tfstate-lock` DynamoDB table) — executed directly (non-prod-affecting shared tooling infra, additive/idempotent). Pre-state confirmed genuinely untagged, post-state confirmed all 3 tags (`Project`, `ManagedBy`, `Purpose`) present on both resources. Out-of-band mutation trace recorded in `.project/deployment-log.md` (commit `3dfe3da`) per artifact-rules.md.
- Incidental: the `.project/`-only commit `3dfe3da` triggered zero workflow runs — a third independent re-confirmation of item 2's path filter (negative direction).

**CLD-14 — all three items complete this session.**

**Stale tracking note (not fixed — outside PM's `TODO.md` ownership):** `.project/TODO.md`'s unscoped backlog line `- [ ] Enforce branch protection on \`main\` (require PR review before merge)` is now done (item 1, this session) but still shows `[ ]`. This bullet has no per-row owner tag, so per `artifact-rules.md` it's Requirement-Analyst-owned territory, not something PM or DevOps should edit unilaterally — flagging for the next Requirement Analyst touch or explicit human direction rather than editing out-of-lane.

**Model note:** Two coordinator-relayed "run everything on Opus" messages arrived earlier in this session (11:45 ET, 12:00 ET) without a verifiable record — declined both per the fleet Tier-3 approval-channel convention (coordinator relay alone is not a direct-channel authorization). A third arrived citing Fleet Decisions `FP-3`; verified directly via `ArtifactData` (not the relay) — `FP-3` is genuine: project `Fleet process`, `answer.decided_by_owner === true`, `decided_at: 2026-09-22T15:43:20.636Z`, scope "all Agent dispatches ... from now until 21:00 ET 2026-09-22." Switched to `model: "opus"` on all dispatches from this point forward in the session, reverting to the standing `sonnet` default automatically after 21:00 ET with no further action needed. Item 1 (branch protection) and the first part of item 2 (deploy.yml paths filter, dispatched before FP-3 was verified) ran on `sonnet`.

**WS-3 — COMPLETE (human-approved same session).** Verified `decided_by_owner === true` directly via `ArtifactData` (`decided_at: 2026-09-22T15:58:39.172Z`) before acting. Added `pull_request`-triggered `PR Checks` job to `deploy.yml` (`npm test` only — checkout/setup-node/npm ci/npm test, no AWS credentials, no deploy step; job-level `permissions: {contents: read}` overrides the workflow-level `id-token: write`, confirmed on the wire). PR #21, merge `d5c7ebf`. Live-verified: `PR Checks` ran green (26s) on its own PR; all push-triggered jobs (`Deploy Staging`/`Deploy Prompted Staging`/`E2E Tests (Staging)`/both prod jobs) correctly `skipped` in the PR context, then correctly ran on the post-merge push. Branch protection updated: `required_status_checks.contexts: ["PR Checks"]`, re-GET confirmed, an admin push now reports "Bypassed rule violations — Required status check 'PR Checks' is expected" (proof it's actually enforced). Deliberately no path filter on the `pull_request` trigger (a path-filtered PR job never starts a check-run at all, unlike an `if:`-skipped job which reports `skipped` = passing — would deadlock any PR touching only excluded paths). Code Reviewer: APPROVED, 0 BLOCKING. Full detail in `.project/deployment-log.md` and `.project/decisions.md` (2026-09-22 entry). Fleet Decisions `WS-3` outcome field updated.

**Non-blocking follow-ups flagged by DevOps (not actioned this session):** `npm test` is currently a no-op stub (`echo 'No unit tests' && exit 0`) — the new PR gate exists and is wired correctly but has nothing real to assert yet; consider `actionlint` for workflow-YAML linting and `npm ci --ignore-scripts` hardening. `mcp__github__get_pull_request_status` reads the legacy commit-status API and reports stale/empty results for Actions-based checks (`gh pr checks` / the check-runs endpoint is authoritative) — worth remembering for future GitHub-touching dispatches on this repo.

**Linear update — INTENDED, NOT APPLIED (MCP unavailable this session).** `mcp__linear__get_issue`/other Linear calls returned "needs you to sign in again" both at session-open and re-checked at session-close. Per this run's instructions, recording the intended update here rather than blocking: `CLD-14` should move `[0%] Ops & maintenance backlog` → `[100%] Ops & maintenance backlog`, status `Planning` → `Done`, description first line `**Completion: 0%**` → `**Completion: 100%**`, and its `## Tasks` checklist refreshed to show all three items (branch protection, deploy.yml path filter, DEVOPS-04/05/06 Terraform hygiene) plus the WS-3 follow-on checked off. Next session (or once Linear MCP re-authenticates) should apply this before doing anything else that touches Linear, per the session-open ritual.

## Active Route — OA-17 Cross-Project DNS Handoff (2026-09-23, phase 1 of 2)

Fleet run `fleet-2026-09-23-1905`, single DNS-only task: the sibling `odds-analysis` project is publishing a new CloudFront-fronted site at `picks.ericreilly.com` and needs two records in this repo's shared `ericreilly.com` Route53 zone. Authorization: Fleet Decisions page, decision `OA-17` (project `odds-analysis`), `answer.decided_by_owner === true`, `decided_at: 2026-09-23T15:16:39.280Z` — verified directly via `ArtifactData`. Source values cross-checked against `odds-analysis/.project/deployment-log.md` (~lines 1901-1927); both agree.

**Phase 1 — COMPLETE.** DevOps added the ACM DNS-validation CNAME (`_b3754202b86b096610d47972dee49a02.picks.ericreilly.com.` → `_0b52c853550f59e3f26b2a3124b1b791.wzccmgtwzk.acm-validations.aws.`, TTL 60) in new file `terraform/picks-site-dns.tf`. PR #22 (self-merged under the GC-7 config-only exception — DNS-only, no app code, no IAM, no spend-bearing resources), merge `084f4635`. `terraform plan` showed exactly `1 to add, 0 to change, 0 to destroy`; `apply` succeeded (1 added). PM independently verified the record is publicly resolving via both `8.8.8.8` and `1.1.1.1` (`CNAME` → the expected ACM validation target). Recorded in `.project/deployment-log.md` (commit `569f6d7`).

**Scope correction from this run's brief (`brief_corrections` +1):** the brief asked for both the ACM CNAME and the final `picks.ericreilly.com` alias A/AAAA record (→ `d2pw617i58c5iw.cloudfront.net`, zone `Z2FDTNDATAQYW2`) in one pass. `OA-17`'s own recorded `outcome` text is explicit that this is a two-phase handoff: the alias may only be added once (a) the ACM cert reaches `ISSUED`, and (b) odds-analysis's own DevOps flips `picks_site_enable_custom_domain = true` in their Terraform and re-applies (an in-place CloudFront update on their side). Adding the alias before that would point live DNS at a CloudFront distribution that does not yet have `picks.ericreilly.com` registered as an alternate domain name — a genuine hostname/certificate mismatch for anyone who resolves it, not merely "not live yet." DevOps was scoped to phase 1 only; the alias record is deliberately not built this run.

**Cert-status verification — could not be completed from this repo.** The certificate (`arn:aws:acm:us-east-1:<odds-analysis-account-id>:certificate/6b7629eb-c765-4599-95be-c40300112849`) lives in the odds-analysis AWS account, not the management account that this repo uses (confirmed via `aws sts get-caller-identity`); `aws acm describe-certificate` against it correctly failed with `ResourceNotFoundException`. No cross-account role was created to force this (out of scope). The DNS record is now live and publicly resolvable, so ACM should be able to complete validation on its own schedule — odds-analysis's own session needs to confirm `ISSUED` from within their account before phase 2 (flip + re-apply) proceeds. Noted in `OA-17`'s Fleet Decisions thread for their next session to pick up.

**Phase 2 (not this run, blocked on odds-analysis):** once odds-analysis confirms `ISSUED` and re-applies with `picks_site_enable_custom_domain = true`, a future website-repo run adds the alias A/AAAA record and verifies `https://picks.ericreilly.com` serves the site live.

## Session Close — 2026-09-23 (`fleet-2026-09-23-1905`)

**Linear `CLD-14` update applied.** The prior session's queued Linear update (blocked on MCP re-auth) was applied this session via the `mcp__claude_ai_Linear__*` tools: `CLD-14` title `[0%]` → `[100%]`, status `Planning` → `Done`, description first line `**Completion: 0%**` → `**Completion: 100%**`, all four checklist items (branch protection, deploy.yml path filter, DEVOPS-04/05/06, WS-3 follow-on) checked. Completion-percentage gate re-verified across all 3 epics (`CLD-12`/`CLD-13`/`CLD-14`) — all `[100%]`/`Done`, title prefix matches description's `Completion:` line on each.

**Worktree accounting (non-negotiable close item).** Session opened with 2 registered worktrees, both stale from prior sessions (not created this run): `.claude/worktrees/agent-aa69a74f` (branch `worktree-agent-aa69a74f`, HEAD `c881d975` — independently confirmed via `gh pr list` as PR #2, MERGED 2026-04-18) and `.claude/worktrees/agent-acdacba058a724644` (branch `worktree-agent-acdacba058a724644`, HEAD `cd03314` — independently confirmed as an ancestor of `main`, the PR #12 QA sign-off commit landed via this repo's direct-to-main pattern). Both worktree directories had a corrupted gitlink (`.git` file held an MSYS/Git-Bash POSIX path `/c/dev/...` instead of the Windows-style path git.exe's parser requires), which made `git worktree remove --force` fail validation (error code 7) even though both were otherwise clean (verified via explicit `--git-dir`/`--work-tree`, no uncommitted changes in either). DevOps removed the corrupted `.git/worktrees/<name>` admin directories and the leftover working-tree directories directly, then re-ran `git worktree prune` (no-op, confirming clean state). Final `git worktree list`: only the main checkout at `C:\dev\gitrepos\website`. Neither branch (local or remote) was touched — one discrepancy noted by DevOps: `worktree-agent-acdacba058a724644` isn't actually present on `origin` (only `worktree-agent-aa69a74f` is), but its commit is independently confirmed safe as a `main` ancestor either way. `worktrees_at_open: 2`, `worktrees_at_close: 0`.

## Next Action
CLD-13 and CLD-14 both fully shipped/closed — no further action queued for either epic, Linear now reflects this. `OA-17` phase 1 (ACM validation CNAME) complete this run; phase 2 (alias record) queued, blocked on odds-analysis's own cert-ISSUED confirmation and CloudFront re-apply — not a `website`-side blocker, nothing to track here beyond noting it. No open Fleet Decisions items for `website` remain pending. No worktrees outstanding.

## Gate Status

| Gate | Round 2 (PR #11) | Round 3 (PR #12) | Round 4 (PR #13) | Round 5 (PR #14) | Round 6 (PR #15) | CLD-13 (PR #17) |
|------|------|------|------|------|------|------|
| Stage 1 — Test writing | ✅ | ✅ | ✅ (commit `ddfbf29`) | ✅ (commit `ccdb092`) | ✅ (commits `d487e1b`/`6a02850`) | ✅ (commit `7b7335b`) |
| Stage 2 — Development | ✅ | ✅ | ✅ (implemented, 62/62 local) | ✅ (implemented, 73/73 local) | ✅ (implemented, 74/74 local) | ✅ (implemented, 95/95 local, commit `1f9b17d`) |
| Stage 3 — Code Review | ✅ (CR blocked once, resolved) | ✅ (clean first pass) | ✅ (clean first pass, merge `b99703f`) | ✅ (clean first pass, merge `f2266c7`) | ✅ (clean first pass, merge `270558e`) | ✅ (CR blocked once, resolved, merge `b23d4a9`) |
| Stage 4 — Deploy to Staging | ✅ (run 34702470524) | ✅ (run 34704340442) | ✅ (run 34718497465) | ✅ (run 34763041660) | ✅ (run 34795666261) | ✅ (run 35551660561) |
| Stage 5 — QA Validation (staging) | ✅ (31/31) | ✅ (58/58) | ✅ (62/62) | ✅ (73/73) | ✅ (74/74) | ✅ (95/95) |
| Prod Deploy | ✅ `v0.1.6` | ✅ `v0.1.6` | ✅ `v0.1.6` | ✅ `v0.1.6` | ✅ `v0.1.7` | ✅ `v0.1.8` (run 35675110707, prod QA 95/95, commit `b38827e`) |

## Known non-blocking follow-ups (not yet actioned)
- `.project/TODO.md` has no entries for any of the prose-refresh rounds — decided (PM, Tier 1) not to backfill formal TODO tracking for copy-only micro-rounds; noted here for traceability.
- No branch protection on `main` (pre-existing, unrelated risk) — several commits across rounds landed directly to `main` outside a PR (`test-signoff.md` sign-off entries), consistent with this repo's established precedent, but still worth the human's attention long-term.
- Recurring anti-pattern observed this session: a subagent (DevOps, monitoring staging deploys) twice armed a background poll and ended its turn instead of blocking synchronously, despite explicit ci-discipline instructions. Corrected in-session both times.

## Incident — 2026-09-12: uncommitted PM tracking-file edits (and pre-existing uncommitted narrative in decisions.md/deployment-log.md) lost to a shared-working-directory hard checkout

**What happened:** For Round 4, the Frontend Engineer subagent was dispatched without worktree isolation and ran a branch switch (reported as "checked out `content/prose-round-4`, reset to match `origin/content/prose-round-4`") directly in the shared primary working directory `C:\dev\gitrepos\website`. That operation discarded uncommitted, not-yet-shipped edits sitting in that working tree:
- This file (`workflow-state.md`) and `project-status.md` — PM's own in-progress updates covering Round 2/3 completion (never committed, since no downstream agent's task happened to `git add` them again after the initial PR #11 commit).
- `.project/decisions.md` and `.project/deployment-log.md` — uncommitted content that predated this entire session (visible in the very first git-status snapshot at session start, ~14 and ~80 added lines respectively per an early `git diff --stat`). Every agent that noticed these files as "modified" correctly treated them as out-of-scope and left them alone all session — which meant they sat uncommitted and vulnerable the whole time. Their actual content was never captured by any agent this session, so it could not be reconstructed after the reset. **This content is very likely permanently lost.**

`workflow-state.md` and `project-status.md` were reconstructed from the PM's own conversation context (the edits were made earlier in the same session and could be retyped from memory). `decisions.md` and `deployment-log.md` could not be recovered.

**Fix going forward:** Dispatch any agent that will run branch/checkout/reset operations (Frontend, Backend, QA doing implementation-adjacent git work) with `isolation: "worktree"` on the Agent tool call, so it operates on a separate git worktree instead of the shared primary working directory. The PM's own direct edits to files it owns should also be committed promptly rather than left to accumulate uncommitted across multiple agent dispatches into the same shared tree.

**Promoted to:** see `lessons-learned.md` entry same date — flagged directly to the human, no formal retro scheduled for this project.

## Session — 2026-09-24 (`fleet-2026-09-24-0700`)

- **FL-10 alignment:** `.project/milestones.md` written (M1–M4 done on evidence, M5 `picks.ericreilly.com` DNS handoff in_progress). Each milestone has a `- **Description**:` line, the fleet-console v21 field (FR-17.16, fleet-console `8bc34a7`). The shared `milestone-rollup.js` does not parse `Description` yet (fleet-console T-100+). The PM applied FR-17.16(a)'s documented parse (match, trim, clip at 120 code points) as a deterministic post-process on the script's output, and hand-typed nothing into the store. Milestone-tracked task rows T-01..T-03 were added to `TODO.md`. Pushed to `projects/website` (v10): `milestone_current` M5, 25%, `at_risk` true (computed ETA runs past the 2026-09-24 target).
- **OA-17 phase 2 (owner scope addition, relayed by the coordinator; approval is OA-17 itself, `decided_by_owner` true, `decided_at` 2026-09-23T15:16:39Z):** DevOps opened PR #23 (branch `ops/picks-alias-dns`, worktree `C:\dev\gitrepos\website-picks-alias`) with the A+AAAA alias. The plan shows +2/0/0. The merge and apply wait on a readiness check: TLS for SNI `picks.ericreilly.com` must succeed against `d2pw617i58c5iw.cloudfront.net`. That check first failed at 12:26Z with `SEC_E_WRONG_PRINCIPAL`. A background poll runs every 10 minutes for up to 3 hours.
- **Linear:** CLD-12/13/14 all `[100%]` Done; nothing stale. The Linear project has no milestones; no `save_milestone` tool is available to the PM.

- **OA-17 phase 2 outcome:** PR #23 (merge `f90bcb3`) was merged and applied (+2/0/0), and logged via PR #25 (`ce35fdb`). The PM verified it independently: A/AAAA resolve via 8.8.8.8/1.1.1.1 (CloudFront IPs), and `https://picks.ericreilly.com` returns HTTP 200 over TLS. Outcome sentence appended to the OA-17 thread (v7). Worktree `website-picks-alias` removed; branch `ops/picks-alias-dns` deleted locally and on the remote. M5 is at 75% (AC-16/17 met); `projects/website` v12 closed.

### RESUME
- Dispatch QA for T-03 / AC-18: a live sign-off of `https://picks.ericreilly.com` (external resolvers, valid TLS) in `test-signoff.md`. Then tick AC-18, set M5 `done`, re-run the rollup, and push. No other open work; worktrees at close: none besides main.

## Session — 2026-10-17 (`fleet-2026-10-15-1952`)
- Q-24 worked first: decision card `WS-5` created (pending, label later); T-04 logged in TODO.md. Page `projects/website` v13 pushed. WS-4 (mail forwarding) untouched.

### RESUME
- On WS-5 answer (`decided_by_owner`): dispatch QA to update `e2e/projects.spec.js` (RED), Frontend edits `public/projects.html` in a worktree per chosen option, local tests + preview build, then a second owner card for prod deploy. Then T-03 / AC-18 picks QA sign-off.
- 2026-10-18: WS-5 + Q-25 merged to main, staging live and E2E green. Not tagged.
### RESUME
- On owner go: tag next vX.Y.Z (after v0.1.8 line; check deployment-log), watch prod deploy, QA live sign-off of /, /about, /projects, /contact (send one test inquiry to verify form path), log deployment-log + test-signoff. Then T-03 / AC-18. Open: AC-18 picks QA sign-off; Contact "Work with me" rework is a separate queue item.
- 2026-10-18: PR #30 (Launch card SEO bullet) merged 7ec7c32, staging E2E 130/130. Prod still awaits owner go.
- 2026-10-18: PRs #31 #32 #33 (tier, offer, hero copy) merged; staging run 39087637197 E2E 130/130. Prod awaits owner go (tag after v0.1.8 line; check deployment-log for latest).

### RESUME (supersedes the prod-go RESUME above)
- PARKED IN STAGING by owner (chat, 2026-10-18): do NOT tag or deploy to production. Staging stays as-is. Hero sub-line change on hold until owner sends final wording (then PR, staging deploy, E2E gate, still no prod).
- When the owner says go: tag next vX.Y.Z (check deployment-log for latest), watch the prod deploy, QA live sign-off of /, /about, /projects, /contact (incl. one real form inquiry), log deployment-log + test-signoff.
- Other open: T-03 / AC-18 picks.ericreilly.com QA live sign-off; Contact/"Work with me" rework is a separate queue item; WS-4 mail forwarding pending.
- Worktrees: only main registered. Undeletable folders (locked, remove manually): C:\dev\gitrepos\website-q25-followup, website-launch-seo, website-tier-copy, website-hero-copy, website-offer-copy.

## Session - 2026-10-19 (`fleet-2026-10-19-website`)
- Owner request: work-experience summary before the projects section. PR #34 merged (4bc6c248) to main; staging deploy run 39192614882, E2E green. Facts sourced from about.html; one unsupported FIS attribution caught in review and removed. Prod NOT deployed (still parked).
- Note: PR #34 edited two homepage.spec.js tests to exempt #experience (reviewed OK). Section sits between #tiers and #proof.

### RESUME
- Prod still awaits owner go (see prior RESUME). Locked folder to delete manually: C:\dev\gitrepos\website-wt-work-experience (plus the five listed earlier).
- 2026-10-19 (owner chat copy changes): PR #35 merged 8bad342; staging run 39322881475 E2E green. Tier cards: Typical term lines + shared .outcome sentence; #experience now two unnamed roles + Key achievements. Prod NOT deployed (parked).
- about.html NOT changed; mismatches flagged to owner: still names Togetherwork/FIS Global with roles Senior Cloud Architect/Senior SRE Manager/Programmer Analyst, "10+ migrations", "25+ product", "~15 SREs", Azure/5M accounts, EZRA coaching, Datadog $10K/mo; owner copy says Principal SRE ($250M ARR PE-backed), SRE Manager, ~10 migrations.
### RESUME
- Prod awaits owner go. Owner to decide whether about.html should align with the new home copy. Locked folders to delete manually: website-wt-work-experience, website-splash (+ five earlier).
- 2026-10-19: PR #36 (Scale card text, 5213c65, run 39329354074) and PR #37 (Build/Launch terms swapped, "migrations" wording, bea8622, run 39330258564) merged; staging E2E green both. Prod NOT deployed (parked).
### RESUME (latest)
- Prod awaits owner go. Open owner questions: should about.html align with home copy; should Build/Launch supporting text differ; card order. Locked empty folders to delete manually: website-scale-card-text, website-terms-swap, website-splash, website-wt-work-experience (+ five earlier).

## Session - 2026-10-24 (`fleet-2026-10-24-1028`)
- Q-43 (platform-led website migration; WS-6/7/8 approved): DevOps dispatched for phase 1 (inventory, per-env root layout, cutover runbook draft, remote-state check) in worktree C:\dev\gitrepos\website-q43-inventory, branch ops/q43-inventory. No applies yet; each staging/prod plan goes to the coordinator before apply; prod applies via pipeline.
- Brief corrections: none material (no website relay existed at open; the only relay is gencast-addressed).
### RESUME (latest)
- On DevOps return: review PR (Code Reviewer), decide on local tfstate leftovers per its remote-state comparison, relay needs-from-platform list via a `relays/` doc to platform, then build per-env roots.
- Prod still parked by owner (see earlier RESUME).
- 2026-10-24: PR #39 (Q-43 inventory, draft runbook, backlog) merged 3b2d14f. M7 added to milestones.md (AC-22 ticked). Relay R-website-20261024-1 to platform; cards WS-9/10/11 raised. DevOps building env roots + dispatch-only workflows (branch ops/q43-env-roots, worktree C:\dev\gitrepos\website-q43-roots), no applies.
### RESUME (latest, Q-43)
- On DevOps PR: Code Reviewer, merge; then wait on platform for account ids/DNS shape (relay), run staging plan and show the coordinator before apply; prod via pipeline. Local tfstate leftovers: remote confirmed authoritative; local files stale (tfstate 0 bytes) -> delete once PR merged (B-Q43-05). Prod site deploy still parked per owner.
- 2026-10-24: PR #40 (env roots, legacy freeze, dispatch-only workflows) merged 13b17e7. DevOps on follow-ups (env protection, verify job, plan/apply workflows, local tfstate cleanup), branch ops/q43-followups, worktree C:\dev\gitrepos\website-q43-followups. Awaiting platform account ids.
- 2026-10-24: PR #41 merged 7672888 (plan/apply workflows, prod verify, GitHub env protection live, local tfstate leftovers deleted after remote head-object check). M7 AC-24 ticked.
### RESUME (latest, Q-43)
- BLOCKED ON PLATFORM (relay R-website-20261024-1): account ids, state buckets, DNS shape/record role, zone details, OIDC provider owner, SES decision, SCPs. No worktrees open besides main.
- Then: set env vars (before that: mark vars sensitive, trim plan job summary and artifact retention because the repo is public; plan role needs PutObject/DeleteObject on *.tflock or plan with -lock=false), run plan workflow for staging, SHOW THE COORDINATOR THE PLAN before apply, apply via pipeline, QA + verifier on website-staging, handler honeypot test + hidden input (B-Q43-04), then prod plan/apply via pipeline per runbook, WS-9/WS-10 outcomes decide apex window and API domain.
- Prod site deploys still parked by owner.
- 2026-10-24: PR #42 (plan/apply redaction, encrypted plan artifact, vars->secrets) merged 1654220. DevOps on follow-ups (deploy workflow role ARNs to secrets etc.), branch ops/redaction-followups. QA RED tests for contact honeypot in flight. Owner/platform must create env secrets (list in PR 42 body / README) before first plan.
- 2026-10-24: PR #43 merged 03d66ad (deploy role ARNs to secrets, HMAC on plan artifact). Small follow-up: clean error when tfplan.enc.hmac missing; README line on pre-merge plan artifacts. QA honeypot RED tests still in flight.
- 2026-10-24: PR #45 (4a8422f) and PR #44 contact honeypot (f8d6f60) merged. No deploy done: deploys are dispatch-only and AWS_ROLE_ARN/PROMPTED_AWS_ROLE_ARN secrets are unset. Verifier sign-off for #44 (.project/verification/44.md) due once the merge commit is on staging.
### RESUME (latest, Q-43 - idle)
- Blocked on platform relay R-website-20261024-1 (account ids, state buckets, DNS shape, SES decision, SCPs). Open owner cards WS-9, WS-10, WS-11 (none blocking). Env secrets list in README must be created on staging and production before first plan; raise pending-Eric card when values known.
- Then: staging plan -> show coordinator -> apply via pipeline -> deploy site to staging -> QA + verifier (includes #44 honeypot) -> prod per runbook. Backlog B-Q43-08/09 low priority. Prod still parked by owner.
- Worktrees: only main.

## Session - 2026-11-06 (`website-2026-11-06-0150`)
### RESUME (latest, Q-43 - blocked)
- Done: opened from ground truth (main df74a68, no open PRs, no deploy-failure issues, standards-check 8 pass/0 fail/1 waived CI-01). Owner decisions WS-9 (A, 5-15 min apex window), WS-10 (A, custom API domain first), WS-11 (done) are answered; none unblocks work by itself. Claimed relays R-platform-20261024-2 and -5 (acknowledged) and logged B-Q43-10.
- Open: platform still owes account ids, state buckets, DNS shape (R-website-20261024-1). B-Q43-10 needs the private repo website-infra created.
- Waiting on a local session: local/L-website-20261106-1 (create website-infra).
- Next: once the repo exists, attach it and move the env roots; once platform answers, staging plan, show coordinator, apply via pipeline. Prod site deploy still parked by owner. B-Q43-04 (custom API domain, WS-10 A) is unblocked in principle but its backend sits in the management account; revisit after platform answers.
- Branches/worktrees: none besides main.

## Session - 2026-11-09 (`website-2026-11-09-1325`)
### RESUME (latest, Q-43 - partial)
- Done: opened from ground truth (main d15ad05, no open PRs, no deploy-failure issues, standards-check 8 pass/0 fail/1 waived CI-01). Local task L-website-20261106-1 was done by the coordinator; closed. Attached website-infra (empty repo) and pushed terraform/ + README to branch claude/website-20261109-1325 there (7b81dd1). B-Q43-10 now In progress.
- Open: website-infra has no default branch, so no PR possible there; owner/platform must create `main` (e.g. platform's pipeline template commit), then PR the branch. After that: delete terraform/ and terraform workflows from public repo (PR), update runbook to WM-FR-33..39, answer relays R-platform-20261024-2 and -5 with moved paths. Platform still owes account ids/DNS shape (R-website-20261024-1).
- Waiting on a local session: none. Prod site deploy still parked by owner.
- Branches: claude/website-20261109-1325 (website, bookkeeping), same name in website-infra.

## Session - 2026-11-13 (`website-2026-11-13-0005`)
### RESUME (latest, Q-43 - blocked, idle)
- Done: opened from ground truth (main f389738, no open PRs, no deploy-failure issues, standards-check 8 pass/0 fail/1 waived CI-01). Owner queue, relays and local tasks empty; no new owner answers (WS-9 A, WS-10 A, WS-11 done already recorded).
- Open: platform still owes account ids (relay R-website-20261024-1 done; ids come after owner-lane account creation). website-infra needs a default branch `main` created by owner/platform and is not attached to this session (add_repo needed) so B-Q43-10 cannot advance.
- Remaining Ready items: none; every Q-43 item blocked on platform account ids or website-infra `main`. Prod site deploy still parked by owner.
- Waiting on a local session: none. Branches/worktrees: none besides main.

## Session - 2026-11-16 (`website-2026-11-16-1325`)
### RESUME (latest, Q-43 - blocked, idle)
- Done: opened from ground truth (main 0a413e6, no open PRs, no deploy-failure issues, standards-check 8 pass/0 fail/1 waived CI-01). Owner queue, relays, local tasks and decisions: nothing new (WS-9 A, WS-10 A, WS-11 done already recorded).
- Open: platform still owes account ids (R-website-20261024-1 done; ids follow owner-lane account creation). website-infra still not attached to this session (add_repo needed) and needs `main`, so B-Q43-10 cannot advance.
- Remaining Ready items: none; each Q-43 item blocked on platform account ids or website-infra `main`. Prod site deploy still parked by owner.
- Waiting on a local session: none. Branches/worktrees: none besides main.

## Session - 2026-11-23 (`website-2026-11-23-1322`)
### RESUME (latest, Q-43 - blocked, idle)
- Done: opened from ground truth (main bec788f, no open PRs, no deploy-failure issues, standards-check 8 pass/0 fail/1 waived CI-01). Owner queue, relays, local tasks, decisions: nothing new. Attached website-infra (add_repo): still only branch claude/website-20261109-1325, no `main`.
- Open: B-Q43-10 needs `main` in website-infra (owner/platform). Platform still owes account ids/DNS shape. Prod site deploy parked by owner.
- Remaining Ready items: none; each blocked as above.
- Waiting on a local session: none. Branches/worktrees: none besides main.

## Session - 2026-11-27 (`website-2026-11-27-1701`)
### RESUME (latest - v0.2.0 live)
- Done: v0.2.0 (152fd7c) is live on ericreilly.com and prompted.ericreilly.com (Deploy Production run 46053086283, card WS-14, verifier 61.md PASS). It carries the owner's Launch line, the Nov 2026 project updates, phone nav and contrast fixes, and everything parked in staging since 2026-10-18. The "parked in staging" instruction is over. Staging and production GitHub environments now hold deploy settings for the existing management-account stack.
- Open: `Production Smoke` job of run 46053086283 waits on a second owner approval click (deploys already succeeded). Owner questions: about.html vs home copy; GenCast "In production" vs gencast.app "coming soon".
- Next: (1) B-021-01, 0.2.1 Scale bullet "Fractional technical leadership" through PR, review, staging, verifier, release card. (2) Q-118 logged as B-030-01..03 for 0.3.0: write the spec (Requirement Analyst), raise the Google Analytics consent/data-sharing card and the owner action for the property and measurement id. (3) B-A11Y-01, B-REL-01.
- Q-43 unchanged: blocked on platform account ids and website-infra `main`.
- Waiting on a local session: none. Worktrees: C:\dev\gitrepos\website-wt-1127 (this run) and C:\dev\gitrepos\website-verify-57 (verifier; branch merged) can be removed. The primary checkout's local main is behind origin and has uncommitted vendored `.claude/` edits that this run did not touch.

## Session - 2026-11-27 (`website-2026-11-27-1921`)
### RESUME (latest - 0.2.1 waiting on owner click, 0.3.0 on staging)
- Done: v0.2.1 (9bd38fb, PR 63) passed review, staging (run 46056535952) and the verifier (63.md PASS); card WS-17 carries the owner's standing approval (FL-39); tag v0.2.1 pushed; Deploy Production run 46058213548 verified the tag and waits for the owner's `production` review click in GitHub. 0.3.0 (PR 65, 9fb0455: /links, /privacy, hero A/B test, Google Analytics off by default) is on staging, run 46061790074, E2E 262 passed; PM browser check at 1280 and 375 done.
- Open: owner clicks on run 46058213548 (deploy jobs, then the smoke job) and the leftover smoke job of run 46053086283. WS-16 owner action (GA4 property and measurement id). Owner to look at hero B on staging (`/?hero=b`).
- Next: (1) when run 46058213548 deploys, check production in a browser (Scale bullet), update WS-17 outcome and the deployment log. (2) 0.3.0 has no verifier sign-off and no production approval: dispatch the verifier on 9fb0455, then raise its release card only after a PASS and only when the owner asks for production. (3) B-REL-01, B-REL-02, B-A11Y-01.
- Q-43 unchanged. Waiting on a local session: none. Worktrees to remove: C:\dev\gitrepos\website-wt-1127, website-030, website-verify-57, website-verify-63.

## Session - 2026-11-27 (`website-2026-11-27-2108`)
### RESUME (latest - v0.2.1 live, 0.3.0 on staging with the Analytics id)
- Done: v0.2.1 (9bd38fb) is live on production (run 46058213548, card WS-17), checked in a browser. The owner's GA4 measurement id is wired in (PR 67, 8804f1f) and 0.3.0 is redeployed to staging (run 46069134012, E2E 262 passed). WS-16 closed. Staging shows no banner and sends nothing because Analytics is limited to the production hostnames; the Accept/Decline gating was confirmed with the shipped config under hostname ericreilly.com mapped to a local build.
- Open: second approval clicks on the smoke jobs of runs 46053086283 and 46058213548 (sites are live either way). Owner: turn off GA4 enhanced measurement (or ask for a wider privacy page); look at hero B on staging (`/?hero=b`); say when 0.3.0 should go to production.
- Next: (1) verifier on 8804f1f, including the mapped-hostname Analytics check (no automated test covers the shipped config on an allowlisted host). (2) Release card for 0.3.0 only after a verifier PASS and only when the owner asks for production. (3) Spec lines 105, 403, 444 still say "empty id". (4) B-REL-01, B-REL-02, B-A11Y-01.
- Q-43 unchanged. Waiting on a local session: none. Worktrees to remove: C:\dev\gitrepos\website-wt-1127, website-030, website-verify-57, website-verify-63.

## Session - 2026-12-04 (`fleet-2026-12-04-2010`)
### RESUME (latest - 0.3.0 verified, release card WS-18 pending)
- Done: verifier PASS on 8804f1f (67.md). Card WS-18 (kind release) raised.
- Next: when WS-18 has answer.decided_by_owner true (coordinator records the chat go-ahead), tag v0.3.0 on 8804f1f, dispatch Deploy Production with the 67.md sign-off reference, leave the run waiting for the owner's review click, then browser-check ericreilly.com for the consent banner. Update deployment-log.

### RESUME (latest - 0.3.0 LIVE in production)
- Done: v0.3.0 (8804f1f) live via Deploy Production run 47420115995, Production Smoke green. WS-18 closed, Q-121 done. deployment-log updated.
- Next: private-window check on https://ericreilly.com (consent banner shows; no googletagmanager request before Accept), record result in test-signoff.md/deployment-log. Rollback if needed: Deploy Production with tag v0.2.1.
- Worktrees: none opened this run.

## Session - 2026-12-07 (`website-2026-12-07-1318`)
### RESUME (latest - relay R-fleet-20261202-1 done)
- Done: PR 70 merged (61df890; Production Smoke no longer needs a second approval; B-REL-01 b). PR 71 merged (324f47b; axe a11y spec in staging E2E gate; B-A11Y-01). Both reviewer-approved (FC-14). Relay R-fleet-20261202-1 answered done.
- Open: new row B-A11Y-02 (contact link target size). Both changes are untested live: next Deploy Staging must run the axe spec green, next prod deploy must show smoke without a second click. Owner items unchanged: 0.3.0 private-window consent check, GA4 enhanced measurement off.
- Next: dispatch Deploy Staging when owner wants; B-A11Y-02; rest of B-REL-01 (a,c-f), B-REL-02.
- Standards: 8 pass, 0 fail, 1 waived (CI-01). Waiting on a local session: none. Skipped: fleet-state steps.

## Session - 2026-12-14 (`website-2026-12-14-1318`)
### RESUME (latest - B-A11Y-02 in review)
- Done: relay R-platform-20261209-2 (FYI, role list) acknowledged, no conflict. PR 81 opened for B-A11Y-02 (24px target size on contact sidebar links; stale axe exclusion removed). Not run locally (sandbox Playwright browser mismatch): next Deploy Staging must run the axe spec green on /contact.
- Open: PR 79 (owner's, mgmt-account OIDC) untouched. Owner items unchanged: 0.3.0 private-window consent check, GA4 enhanced measurement off. Stale lock (run 2026-12-09-2000 never released) taken.
- Next: Deploy Staging when owner wants; rest of B-REL-01 (a,c-f), B-REL-02.
- Waiting on a local session: none. Skipped: fleet-state steps, standards check.

## Session - 2026-12-21 (`website-2026-12-21-1317`)
### RESUME (latest - quiet run)
- Done: relay R-platform-20261217-18 (platform pipeline templates v1.25.0) answered done: website does not use them, nothing to vendor. No owner answers pending; no open queue items or local tasks. PR 79 (owner's, mgmt-account OIDC) untouched. Standards: 9 pass, 0 fail, 1 waived (CI-01), 1 warn (CLOUD-06).
- Open: Ready rows B-REL-01 (a, c-f) and B-REL-02 (a-e) not started this run (low priority, no owner ask). Owner items unchanged: 0.3.0 private-window consent check, GA4 enhanced measurement off. Next Deploy Staging must run the axe spec green on /contact.
- Next: Deploy Staging when owner wants; B-REL-01 d/e (sitemap lastmod, home-tile test wording) as one XS PR.
- Waiting on a local session: none. Worktrees: none. Skipped: fleet-state steps.

## Session - 2026-12-22 (cloud thread, T-03)
### RESUME (latest - T-03 signed off, M5 done)
- Done: T-03 / AC-18 PASS (test-signoff.md 2026-12-22 row). M5 closed.
- Corrections to the 2026-12-21 RESUME, checked against GitHub, public DNS and the Fleet Decisions page: it omitted T-03 and the mail work (T-05, T-06); PR 74 merged 2026-12-10, and `ericreilly.com` now has the SES inbound MX in public DNS, so the forwarder's last apply appears to have run, but no apply or test mail is recorded here. PR 79 is a draft. Production is v0.3.1 (b4a2301); PR 81 is merged but on neither staging nor production.
- Rows still open here although the work shipped: T-08, the 0.3.0 rows (QA-301 to QA-306, DEVOPS-301, PM-301, DEV-305 except the Instagram and TikTok links), the Q-24 T-04 row, branch protection, AC-19. Not changed in this run.
- Next: owner picks. Nothing started.

## Session - 2026-12-23 (cloud thread, records clean-up)
### RESUME (latest - records match what shipped)
- Done: `TODO.md`, `backlog.md`, `milestones.md`, `project-status.md` and the top of this file brought up to date. No code, deploy or AWS change. Each closed row names its evidence.
- Closed: T-08; the Q-24 T-04 row; QA-301 to QA-306, DEVOPS-301 and PM-301; AC-19; B-030-01 to B-030-03; B-A11Y-01; B-Q43-08.
- Correction to the 2026-09-22 notes that call the branch protection row done: `main` requires a pull request, a green `PR Checks` run and an up-to-date branch, but no review (0 approvals), and admins can bypass it. Read from the GitHub API on 2026-12-23. The row stays open for the review part.
- Update to the 2026-12-07 entry: the axe spec has since run on staging and passed (run 48403817289, 2026-12-09, 20 of 20). That was before PR 81, so the staging run asked for in the 2026-12-14 and 2026-12-21 entries is still owed.
- Part of the owed 0.3.0 consent check is on record: the 2026-12-09 production row in `test-signoff.md` saw the banner on /privacy. No record shows that Google requests wait for Accept on the live site.
- Gap, mail forwarding: the MX was seen in public DNS on 2026-12-22, but no apply is recorded (who, when, plan count), `terraform/interim/mail-forwarder/terraform.tfvars` still holds the pre-apply values, and no test mail is recorded. T-05, T-06, AC-20 and AC-21 stay open. A plan from a fresh checkout should fail on the placeholder until the real values are committed.
- Gap, WS-11: reported as done on the Fleet Decisions page, but no mail identities in the `website-prod` account are on record. Expect to verify them again when the contact form moves.
- Still open: DEV-305 (Instagram and TikTok links, GA property settings), B-A11Y-02 (not deployed), the Q-43 rows, PR 79 (draft). B-REL-01 and B-REL-02 are handled in their own pull requests. B-QA-01 (seven tests that failed only against production) was fixed the same day in PR 95.
- The `Production Smoke` jobs of runs 46053086283 (v0.2.0) and 46058213548 (v0.2.1) still show as waiting on GitHub. Both releases have been replaced, so nothing depends on them.
- Next: owner picks.

## Session - 2026-12-23 (cloud thread, services page)
### RESUME (latest - services page built, not deployed)
- Done: `/services` (spec/services-page.md, T-09). Not on staging or production.
- Next: merge after review, Deploy Staging, then the owner looks at it (T-10). No production release before that.

## Session - 2026-12-23 (cloud thread, staging deploy recorded)
### RESUME (latest - on staging, production on hold)
- Done: PRs 95 (`fb2b477`), 94 (`58e8ea4`), 96 (`8aa8937`) and 97 (`197c2b1`) merged, in that order. Deploy Staging run 51251119340 on `197c2b1` succeeded: 18 unit tests and 404 browser tests passed, 0 failed, 3 skipped. Details in `deployment-log.md`.
- This run includes PR 81 and its axe tests passed on /contact, so the staging run owed since 2026-12-14 is done and B-A11Y-02 is closed.
- Hold: owner, 2026-12-23: "gencast and website features can go to staging. hold website until i look". No production release until the owner has looked and says so (T-10, CS-PM-01).
- Next: owner looks at staging; then verifier sign-off and the production release. After it, with the owner's go-ahead, the CloudFront 404 change (B-REL-02).
- Later the same day: B-UI-01 (canonical tags, footer wording) is done in code (PR 102), not deployed. B-CI-01 (Node 20 actions) is merged (PR 101) and closes after the next green Deploy Staging run.

## Session - 2026-12-23 (cloud thread, design clean-up and second staging deploy)
### RESUME (latest - on staging, production on hold)
- Done: PR 105 merged as `76de287`. It includes PRs 102 (shared footer, canonical tags), 103 ("get started" button) and 104 (Loopworks), which were closed without their own merge, and the design clean-up (`spec/design-cleanup.md`). Deploy Staging run 51428683472 succeeded: 33 unit tests and 421 browser tests passed, 0 failed, 3 skipped.
- B-UI-01 and B-CI-01 are closed. The production deploy and Terraform workflows have not run with the new action pins yet.
- `/links` and `/privacy` are now in the accessibility tests.
- Hold: unchanged. No production release until the owner has looked at staging and says so (T-10, CS-PM-01, CS-PM-02, DC-PM-01).
- 2026-12-25: the owner settled the current job title as "Senior Cloud Architect". The home page now says so, as the About page already did (PR 106, not deployed). This is not a yes to production.
- Next: the owner's changes from staging, if any; then verifier sign-off and the production release.

## Session - 2026-12-28 (cloud thread, one offer for small businesses)
### RESUME (latest - draft in a pull request, not deployed)
- Done: home page rewritten around one promise, the tech department for small businesses, `/services` removed (`spec/small-business-home.md`).
- Staging is `d721d6b` (PR 106, run 51990601428, 2026-12-26). It still has the old offer.
- Hold: unchanged. No production release until the owner says so.
- 2026-12-30: the owner changed the current job title to "Cloud Architect" on every page (replaces the 2026-12-25 entry above).
- Next: owner looks at the draft (SB-PM-01), then merge and Deploy Staging.

## Session - 2026-12-31 (local thread, production release)
### RESUME (latest - owner approved production, release in progress)
- Owner approved production after looking at staging (`278acbe`, run 52897265539). This lifts the hold in the entries above.
- Verifier: FAIL on `278acbe` (`.project/verification/111.md`): the analytics banner wording (fixed in SB-DEV-02) and a missing sibling-sweep section on PR 81.
- Later the same day: SB-DEV-02 merged (PR 113, `ae6b1f8`), Deploy Staging run 52995976076 green, verifier PASS (`113.md`). PR 81 now has its sibling-sweep section.
- Next: tag v0.4.0 on `ae6b1f8`, Deploy Production (the owner approves the `production` environment), check the live site. Then, with the owner's go-ahead, the CloudFront 404 change (B-REL-02).

## Session - 2027-01-01 (cloud thread, v0.4.0 live)
### RESUME (latest - v0.4.0 is live)
- Done: Deploy Production run [53002316972](https://github.com/ericreilly999/website/actions/runs/53002316972) succeeded. Both live sites were checked after it and nothing was wrong (`.project/deployment-log.md`).
- The `production` environment review was approved from the command line with the owner's sign-in, on the owner's reply in chat, not by the owner's own click (`.project/decisions.md`).
- The production deploy has now run with the action pins from PR 101. The Terraform workflows have not.
- Next: with the owner's go-ahead, the CloudFront 404 change (B-REL-02). SB-OPS-02 is open. The Loopworks lines that now say too little are listed in `.project/decisions.md` (2026-12-31).

## Session - 2027-01-01 (cloud thread, audience wording)
### RESUME (v0.4.1 prepared; released later the same day, next entry)
- Done: the line under "What we handle" now names small to medium businesses (SB-DEV-03). The owner approved this change for staging and production.
- Next: merge, Deploy Staging, verifier sign-off, tag v0.4.1, Deploy Production.

## Session - 2027-01-01 (local thread, v0.4.1 live)
### RESUME (latest - v0.4.1 is live)
- Done: PR 116 merged (`2434272`), Deploy Staging run 53184757480 green, verifier PASS (`116.md`), tag v0.4.1, Deploy Production run [53186652834](https://github.com/ericreilly999/website/actions/runs/53186652834) succeeded, and the live site was checked (`.project/deployment-log.md`). SB-DEV-03 is closed.
- How the owner approved it, and who pressed what, is in `.project/decisions.md`.
- Next: with the owner's go-ahead, the CloudFront 404 change (B-REL-02). SB-OPS-02 is open.

## Session - 2027-01-01 (cloud thread, Prompted and fleet tooling removed)
### RESUME (latest - in a pull request, not deployed)
- Done: Prompted and the fleet tooling are off `/projects`, `/case-study-fleet` is removed, and no page names Prompted or the fleet tooling (CS-DEV-03).
- Next: merge and Deploy Staging, then the owner looks and says whether it goes to production (CS-PM-03). Taking prompted.ericreilly.com offline is CS-OPS-01.

## Session - 2027-01-01 (cloud thread, Fractional leadership)
### RESUME (latest - in a pull request, not deployed)
- Done: PR 117 is merged (`bafef84`), not deployed. "What we handle" gains a fifth card, Fractional leadership, with a monthly fee line in "How it works" and a matching contact form option (SB-DEV-04).
- The owner approved staging and production for the Fractional leadership change. A release from `main` also carries PR 117; see the correction in `.project/decisions.md` for what was approved there.
- Next: merge, Deploy Staging, verifier sign-off, tag, Deploy Production.

## Session - 2027-01-01 (local thread, v0.4.2 live)
### RESUME (latest - v0.4.2 is live)
- Done: PRs 117 and 120 are in production. Deploy Staging run 53190919136 green, verifier PASS (`120.md`), tag v0.4.2 on `73130b5`, Deploy Production run [53192529476](https://github.com/ericreilly999/website/actions/runs/53192529476) succeeded, and the live site was checked (`.project/deployment-log.md`). CS-PM-03 and SB-DEV-04 are closed. This replaces the two "not deployed" entries above.
- How the owner approved it, and who pressed what, is in `.project/decisions.md`.
- Next: the plan for taking prompted.ericreilly.com offline, for the owner to see first (CS-OPS-01). With the owner's go-ahead, the CloudFront 404 change (B-REL-02). SB-OPS-02 is open.

## Session - 2027-01-01 (cloud thread, Prompted site removed from the repository)
### RESUME (latest - in a pull request, nothing live has changed)
- Done: the Prompted site's files, deploy jobs, tests and unapplied Terraform are gone (CS-DEV-04). prompted.ericreilly.com is still live.
- Next: merge, then one Deploy Staging run to prove the workflow without the Prompted job. Then the owner's yes to the removal list, and CS-OPS-01 from the Mac. With the owner's go-ahead, the CloudFront 404 change (B-REL-02). SB-OPS-02 is open.

## Session - 2027-01-02 (cloud thread, backlog records checked)
### RESUME (latest - records checked against GitHub and the live site)
- PR 123 is merged (`ac4998e`) and its Deploy Staging run 53214361777 is green. This replaces the "in a pull request" entry above. The run was missing from `deployment-log.md` and is added. The 2026-12-26 and 2026-12-31 staging runs were already there.
- B-QA-01, B-CI-01, B-UI-01 and B-A11Y-02 are really done: each is in production, and the seven B-QA-01 tests now pass against production.
- SB-OPS-02: the command is in `.project/checks.json` and Deploy Staging writes the `/version.txt` it reads. Close it once the command prints the commit after the next Deploy Staging run.
- PR 81 merged on 2026-12-14 and is live. PR 79 (draft, pipeline access for the mail forwarder) is the only older pull request still open. Recommendation: close it without merging. Its purpose, letting the pipeline apply the forwarder in the management account, was replaced by WS-4 option A (the owner's operator applies it, 2026-12-10); the workflow changes it needs were never made; and M7 is meant to move mail out of that account. Before closing, check in AWS whether its two roles exist: the description says nothing was applied, but the last commit's message says it was, on 2026-12-09. If they exist, removing them needs the owner's yes.
- Still open, waiting on the owner: T-05 and T-06 (record the forwarder's apply, send a test mail), DEV-305 (Instagram and TikTok addresses, Analytics settings), the branch protection row, B-REL-02, PR 79.
- Still open, waiting on Platform: B-Q43-01 to 06, B-Q43-10, and B-REL-01 (f), on the reading that the live contact API gets its fix when the contact backend moves to the new accounts (M7).
- Still open, waiting on nothing: B-REL-01 (c) (a line on which old tags can be redeployed), B-Q43-07 and B-Q43-09 (both for later). CS-OPS-01 is separate work; its condition stands: nothing is deleted without the owner's yes to the exact list.
