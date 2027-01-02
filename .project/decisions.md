# Decisions

Decisions are recorded in reverse-chronological order.

---

## 2026-09-24 — First `.project/milestones.md` written (FL-10)
**Decision:** Wrote the first `.project/milestones.md`, retrospectively, per the fleet-wide milestone-tracking rollout (`~/.claude/fleet/specs/milestone-tracking.md` §1, FL-10). Defined 5 milestones in delivery order — M1 Site on IaC with staging route, M2 Content refresh (`CLD-12`), M3 Light/dark theme toggle (`CLD-13`), M4 Ops & maintenance hardening (`CLD-14`), M5 `picks.ericreilly.com` DNS handoff (`OA-17`, cross-project for `odds-analysis`, `in_progress`) — reconstructed entirely from evidence already in `project-status.md`, `workflow-state.md`, `test-signoff.md`, `deployment-log.md` and this file. Every AC checkbox cites a real pointer (PR/merge SHA, deployment-log entry, QA sign-off, or a Fleet Decisions approval id) found in those files; none was marked done on assertion. M5's two remaining ACs (the CloudFront alias record, and live TLS resolution) are left unchecked — no evidence exists yet, both are blocked on `odds-analysis`'s own follow-up.
**Also:** appended a `### Milestone-tracked tasks (FL-10)` section to `.project/TODO.md` (T-01/T-02/T-03, tagged `[M5]`) so `milestone-rollup.js` has real task rows to compute M5's completion from — no prior TODO entries were modified. Ran the rollup script against this project: parsed all 5 milestones, 18 ACs and the 3 new tasks cleanly; `milestone_current: "M5"`, `completion: 25`.
**Scope note:** M1 predates this project's Linear onboarding (infra work 2026-03-28/04-18; Linear added 2026-09-19) and so carries no `Epics` line — no CLD issue was ever opened for it, and none should be backfilled retroactively. M2's `scope_confidence` computes as `ac_only` since no backlog items or TODO tasks were ever tagged to the prose-refresh rounds (a standing PM decision, not an oversight — see `project-status.md` "What's Coming Next").
**Rationale:** This is documentation only, decomposing existing, already-shipped work into the new tracking format — no scope, code, or infra changed.

---

## 2026-09-22 — CLD-14 ops & maintenance backlog: branch protection, deploy.yml path filter, Terraform hygiene, PR check gate (human-approved / Tier-1-2 execution)
**Decision:** Executed all three items of Linear epic `CLD-14` in one session (Eric asked ~11:30 ET whether the ops backlog was running — it wasn't): (1) branch protection on `main` via `gh api` — PR required, 0 required approving reviews (no second reviewer exists on this solo-author repo, verified empirically), initially 0 required status checks (no `pull_request` trigger existed yet); (2) a `paths:` allowlist on `deploy.yml`'s `push` trigger (PR #18, merge `0d946db`) so docs/test-only commits stop redeploying staging — QA-verified live both directions; (3) DEVOPS-04/05/06 Terraform hygiene (PR #19 + #20) — `prevent_destroy` guards on prod S3/CloudFront/Route53 (no `terraform apply` needed: `lifecycle` is plan-time-only, not state-persisted, proven via a plan-only `terraform plan -destroy`), tightened `deploy-prod` tag-ref guard, and live tagging of the Terraform state-backend bucket/table (out-of-band mutation, traced in `deployment-log.md`).
**Follow-on (WS-3):** Item 1 left a real gap — no PR-triggered job existed to populate `required_status_checks`, and building one is a *new workflow trigger*, Tier 3 (GitHub Actions minutes) under the autonomy bar. Queued as Fleet Decisions `WS-3` rather than built speculatively. **Authorization:** Direct-channel human approval on the Fleet Decisions page (https://claude.ai/artifact/AgEqZELaoLFLbCaWLqQUMS), decision id `WS-3`, `answer.decided_by_owner === true`, decided `2026-09-22T15:58:39.172Z` — verified directly via `ArtifactData`, not via any agent's description of the page. Executed same session: added a `pull_request`-triggered `PR Checks` job (`npm test` only, no AWS credentials, no deploy step — three independent layers confirmed keep it away from AWS) and set it as the required status check (PR #21, merge `d5c7ebf`). Deliberately no path filter on this trigger (a path-filtered `pull_request` job never starts, so no check-run is ever created and the PR waits forever — different failure mode from an `if:`-skipped job, which still reports `skipped` = passing).
**Model note:** Two coordinator-relayed "run everything on Opus" instructions arrived before any verifiable record existed and were declined (coordinator relay alone is not a direct-channel authorization per the fleet Tier-3 approval-channel convention). A third cited Fleet Decisions `FP-3`; verified directly via `ArtifactData` (project `Fleet process`, `answer.decided_by_owner === true`, `decided_at: 2026-09-22T15:43:20.636Z`, scope "all Agent dispatches ... until 21:00 ET 2026-09-22") — genuine, acted on from that point forward. One dispatched Code Reviewer subagent briefly ran on the wrong model (its own stale Sonnet default) before catching `FP-3` itself mid-task, standing down with zero GitHub writes, and handing off to an Opus-run replacement — no duplicate comments, no merge race.
**Rationale:** All three original CLD-14 items were pure hygiene (no cost/exposure change), matching the run's own framing. The one genuine Tier-3 question anticipated going in (a prod-affecting `terraform apply` for `prevent_destroy`) turned out to be unnecessary by Terraform's own design — recorded here so a future session doesn't re-open it as a pending apply.

---

## 2026-09-21 — Light/dark theme toggle: promote to production, tag v0.1.8 (human-approved via Fleet Decisions)
**Decision:** Promoted `CLD-13` (light/dark theme toggle) from staging to production. Tagged `main` @ `77951eb` as `v0.1.8`, pushed; `Deploy Production` and `Deploy Prompted Production` both succeeded (workflow run [35675110707](https://github.com/ericreilly999/website/actions/runs/35675110707)). QA independently confirmed 95/95 passing live against `https://ericreilly.com` post-deploy (`test-signoff.md` commit `b38827e`).
**Authorization:** Direct-channel human approval on the Fleet Decisions page (https://claude.ai/artifact/AgEqZELaoLFLbCaWLqQUMS), decision id `WS-2`, `answer.decided_by_owner === true`, decided `2026-09-21T16:57:51.703Z`. This satisfies the Tier 3 prod-deploy stop under the autonomy bar — no separate in-session ask was needed since the owner-decision channel already carries that authorization.
**Version note (semver reconciliation):** The fleet rollup and Fleet Decisions page both referenced `v0.1.8` as the next tag, but `git tag` on this checkout also shows a `v1.0.0`–`v1.1.3` series (created 2026-04-18/19, all five tags within a ~14-hour window). That series is **not** the project's tracked release lineage: `.project/deployment-log.md` and `.project/workflow-state.md` show continuous `v0.1.x` tracking straight through `v0.1.4` (2026-04-04) to `v0.1.5` (2026-09-08) with zero mention of the `v1.x.x` tags anywhere in either file. Given the timing (squeezed into the gap between two tracked `v0.1.x` releases) and this project's own documented incident of runaway tag-push iteration during CI debugging (see `ci-discipline.md`'s "18 consecutive failed tag pushes" background), these are almost certainly stray tags from an abandoned/experimental CI-debugging episode, never adopted as this project's actual versioning scheme. Decision: continue the tracked `v0.1.x` lineage — `v0.1.8` is correct. The orphaned `v1.x.x` tags were left untouched (not deleted, not built on).
**Scope note:** QA's post-deploy pass found `prompted.ericreilly.com` does not carry the toggle — it's a fully self-contained static page with its own inline styles, no `shared.css` link, no theme JS. This matches `spec/light-mode-toggle.md`, which scoped the toggle to the 3 main-site pages only (home, projects, contact); `prompted.ericreilly.com`'s own deploy jobs exist for unrelated static content, not this feature. No regression, no scope gap — recorded here since the original run brief assumed toggle presence on `prompted.ericreilly.com` too.
**Rationale:** Feature was fully staging-validated (95/95) prior to this promotion; no code changed between staging sign-off (`b23d4a9`) and the tag (`77951eb` differs only in `.project/`/`lessons-learned.md` tracking files). Straight promotion, no re-implementation risk.

---

## 2026-09-20 — Light/dark theme toggle: build and ship to staging (human-directed)
**Decision:** Eric said (verbatim): "build the light/dark mode toggle and ship to staging." Pulled `CLD-13` into the active sprint and ran it through Stage 1 (QA test-writing) → Stage 5 (staging QA sign-off) in one session, per the already-complete spec (`spec/light-mode-toggle.md`) and TODO decomposition (QA-07..QA-09, DEV-05, DEV-06) recovered and committed 2026-09-19.
**Rationale:** Spec and task decomposition were already reviewed and complete; no new scoping needed, only execution.
**Scope boundary:** Explicitly stops at staging — no production tag push this session. Human will review `staging.ericreilly.com` / `staging.prompted.ericreilly.com` and approve production promotion separately (Tier 3 per the autonomy bar; prod deploys are never autonomous).
**Tier 3 check:** Prod deploy withheld pending human approval, consistent with spec §8's confirmation that no architecture/cost/security review is needed for the feature itself.

---

## 2026-09-14 — Light/dark theme toggle: spec and Tier 2 defaults
**Decision:** Wrote `spec/light-mode-toggle.md` for a light/dark theme toggle (human request: "let's ship a light mode theme toggle for the website"). `spec/` did not exist previously; created as the convention going forward. Decomposed into TODO tasks QA-07 through QA-09 and DEV-05/DEV-06, added directly to the Active Sprint in `.project/TODO.md` (no `backlog.md` exists yet; followed the same direct-add pattern already used for prior human-directed stories in this file, e.g. "Project portfolio follow-up fix") rather than introducing a formal backlog cycle for a single ad-hoc feature.
**Tier 2 decisions made autonomously (flagged in spec §4 for override):**
- Toggle lives in `nav.top`, appended after the `github ↗` link, identical on all 3 pages — icon button (sun/moon), not text or a labeled switch.
- Default appearance on first visit (no stored preference) is **dark**, ignoring OS `prefers-color-scheme` — the dark theme is the site's established brand identity per `project-status.md` ("shared dark-theme design system"), not an arbitrary default to be overridden by OS preference.
- Persistence via `localStorage.theme` (`"light"`/`"dark"`), global across all 3 pages, no per-page override.
- Light-mode accent color is a darker blue (`#1B5FC7`) than the dark-mode accent (`#6AA6FF`), not the same hex — the dark-mode value fails WCAG AA (~2.3:1) against a white background. New `--on-accent` custom property added so button text stays legible against whichever accent shade is active per theme.
**Rationale:** These are internal UX/implementation calls (placement, default, exact palette), not scope/security/cost questions, so decided rather than blocking per the autonomy bar. All are cheap to redirect since nothing has been implemented yet.
**Tier 3 check:** None found — pure client-side CSS/JS, no backend, infra, cost, or auth impact (confirmed in spec §8).
**Alternatives considered:** Respecting `prefers-color-scheme` as the first-visit default (rejected, see spec §4 item 3). Reusing the existing dark-mode accent hex unchanged in light mode (rejected — fails contrast).

---

## 2026-04-04 — Content refresh: project storytelling rewrite
**Decision:** Rewrote portfolio project descriptions to emphasise the "why I built this" narrative rather than technical specs.
**Rationale:** Personal brand positioning; context and motivation resonate more than feature lists.
**Alternatives considered:** None recorded.

---

## 2026-03-28 — Terraform IaC for all production infrastructure
**Decision:** Codify all existing production AWS resources in Terraform (`terraform/`).
**Rationale:** Recoverable infrastructure; prevents undocumented manual drift; enables reproducibility.
**Alternatives considered:** Leave resources as unmanaged manual config.

---

## 2026-03-28 — GitHub OIDC deploy role (no long-lived secrets)
**Decision:** Use GitHub OIDC federated identity (`arn:aws:iam::<management-account-id>:role/eric-reilly-website-prod-deploy`) instead of long-lived IAM access keys.
**Rationale:** Security best practice; no secrets to rotate or leak.
**Alternatives considered:** IAM access key stored in GitHub Secrets.

---

## 2026-03-28 — Simple route-to-live (tag → prod only)
**Decision:** Tag pushes on `main` deploy directly to production. No staging environment.
**Rationale:** Personal portfolio site; risk tolerance is higher than a multi-user product.
**Alternatives considered:** Standard route with staging. Not taken due to cost and complexity overhead for a solo project.
**Risk:** All changes are live immediately after tagging. Mitigated by keeping changes small and testing locally before tagging.

---

## 2026-03-23 — Recover source from S3 production bucket
**Decision:** Recover source code from deployed S3 bucket (`s3://ericreilly.com-prod`) using production source maps.
**Rationale:** Original source was not in version control; production was the only copy.
**Alternatives considered:** Rebuild from scratch.

## 2026-10-07 — Mailbox forwarding for eric@ and contact@ericreilly.com (owner chat; raised as page decision WS-4)
**Decision:** Pending owner answer on WS-4. PM recommendation: reuse GenCast's AWS-only SES inbound, S3, forwarder Lambda pattern (GC-114, approved 2026-10-08T01:21:15Z) in the account that owns the ericreilly.com zone. The owner's Gmail address is not recorded in this repo. Searched decisions.md, WS-1..3 and GC-114: no prior ruling on domain mail. Constraint: adding an apex MX must not disturb the gencast.ericreilly.com SES MAIL FROM and DKIM records. Backlog BL-01, milestone M6, tasks T-04..T-06.

## 2026-10-17 — Q-24 projects refresh: draft sent as WS-5 (no publish)
**Decision:** Drafted updated entries (DrinkUp, Stock Analysis, Odds, Personal Website) and two new ones (GenCast, combined fleet tooling) and sent one decision card, `WS-5`, recommending option A (eight entries). Nothing published; prod needs a second owner go-ahead. Public-exposure rules applied: private repos stay unlinked, no costs/accounts/decision ids, GenCast claims limited to what is live (charter). Finding: `src/pages/Projects.js` is legacy React and stale (5 projects); the live page is `public/projects.html` (6).

## 2026-10-18 — WS-5 + Q-25 on staging
WS-5 option A approved (page answer, channel chat, quote "I'm good with A", decided_at 2026-10-18T00:48:56Z). Shipped to STAGING (PR #28 fcb2ce2, PR #29 cb059ce; staging E2E 130/130, run 39085490204). Owner additions applied: hero Prompted button and MTTR bullet removed; Scale card reworded; White Glove removed everywhere. PM call: removed the Prompted repo link (private repo, link was already broken for visitors). Production (tag) awaits owner go.

## 2026-10-18 — Q-24/Q-25 parked in staging (owner chat)
Owner instruction (relayed by coordinator, chat): "don't deploy anything to production, leave parked in staging to revisit later." No tag, no release. Staging (staging.ericreilly.com, main @ 192e8ec + docs) stays as is: WS-5 Projects refresh, Q-25 consulting landing/About/contact, all owner copy changes. The hero sub-line is ON HOLD: the owner is still choosing the wording, so do not change it until he sends it.

- 2026-10-24 [approval] WS-6 (extended), WS-7, WS-8: decided_by_owner true, decided_at 2026-10-24T10:27:14Z, channel chat. Quotes: "Keep the website migration churning until we're fully migrated and live in the new account. You are welcome to use the root key to hit that account until we've migrated away from it." / "One staging account and one prod account." / "Platform account (Recommended)". Work item Q-43.

## 2026-11-27 — v0.2.0 released to production (run website-2026-11-27-1701)
- [approval] WS-14, release v0.2.0 at 152fd7cc: decided_by_owner true, decided_at 2026-11-27T18:34:04Z, channel chat, quote "Yes, approve WS-14" (recorded on the card by the fleet coordinator). The owner also approved the `production` environment review in GitHub on Deploy Production run 46053086283. WS-13 (commit 06d086e) was approved on the page at 18:29:35Z but not used: the verifier failed that commit and PR 61 changed it. WS-12 (a0a5ea7) superseded. This ends the 2026-10-18 "parked in staging" instruction: the parked work shipped with v0.2.0.
- [auto] Deploy settings: the `staging` and `production` GitHub environments had no secrets or variables (the dispatch-only workflows were written for the new accounts, which do not exist yet). Set both to the existing management-account deploy roles, buckets and distributions, the values the pre-Q-43 `deploy.yml` used. Staging on the PM's own call (reversible); production as the step named in WS-13's details, which the owner approved. The Q-43 cutover replaces these values later.
- [auto] Launch supporting line changed to the owner's exact sentence; Build keeps the old line (owner asked for Launch only).
- [auto] Projects copy (PR 57) written from each repo's roadmap and deployment log. Left out as not clearly public: GenCast version numbers, API access and the debate format (unreleased), the picks record, pricing. Prompted status changed from "new episodes shipping regularly" to "four episodes published" (no episode since June). Reverse on request.
- [auto] Verifier findings fixed rather than waived: phone nav overflow (PR 59), dark-theme `--fg-dimmer` #565A62 to #7D828B for 4.5:1 contrast on the main site and prompted page (PR 60, a visible palette change; spec/light-mode-toggle.md section 5.4 still lists the old dark value), prompted `#charCount` inline opacity removed (PR 61).
- [auto] Staging E2E job pinned to ubuntu-24.04 (Playwright 1.59 has no Chromium build for the ubuntu-latest 26.04 image).
- Open owner questions: about.html still differs from the home copy; GenCast status says "In production, waitlist open" while gencast.app says "coming soon".

## 2026-11-27 — 0.2.1 release and 0.3.0 to staging (run website-2026-11-27-1921)
- [approval] FL-39 (fleet card, owner chat 2026-11-27T19:08:42Z, decided_by_owner true): "approved 0.2 .  Get 0.2.1 shipped (you have my standing approval) and get 0.3 pushed to staging." Recorded on release card WS-17 (v0.2.1 at 9bd38fb). FL-39 does not cover 0.3.0 production.
- [auto] WS-15 (fyi): Google Analytics consent approach is the banner (nothing loads until Accept). The card hook refused a decide card under FL-36 (reversible, not spend or production), so the PM chose the cautious option and notified. One config value switches it.
- [auto] Hero variant B is the spec's recommended copy: "One engineer. Start to finish." / "I plan, build, and run your website, app, or cloud platform, with one fixed quote and no agency overhead." The owner sees it on staging (`/?hero=b`) before any production release; two alternatives are in the spec appendix.
- [auto] 0.3.0 PM defaults D1 to D16 are listed in spec/website-0.3.0.md section 4.2 (for example: Instagram and TikTok are commented-out entries in links.html; Analytics only runs on an allowlist of production hostnames, so staging never sends; /links is in the footer, not the top nav; goal metric is a click on a "Work with me" button).
- Owner actions open: WS-16 (create the GA4 property, send the measurement id; also turn off enhanced measurement or the privacy notice must be widened).

## 2026-11-27 — v0.2.1 live; Analytics id wired on staging (run website-2026-11-27-2108)
- v0.2.1 (9bd38fb) released under WS-17 (owner standing approval FL-39) after the owner's GitHub `production` review on run 46058213548.
- WS-16 done: the owner posted the GA4 measurement id on the card (page, 2026-11-27T21:07:44Z). Wired into `public/site-config.js` in PR 67 (8804f1f). Consent stays `banner` (WS-15) and the hostname allowlist stays production-only, so staging and local builds send nothing.
- [auto] Staging was NOT added to the Analytics hostname allowlist, although the coordinator asked to confirm on staging that Analytics loads only after Accept: adding it would put staging and test traffic into the owner's production property and break the shipped-config test. The gating was confirmed instead with the shipped config in a real browser under hostname ericreilly.com mapped to a local build, Google hosts blocked (PM run and the PR 67 reviewer, independently). Reverse on request: one hostname in the allowlist.
- Before 0.3.0 production: the owner turns off GA4 enhanced measurement on the web stream, or the privacy page is widened.

## 2026-12-04 - Q-121: 0.3.0 release (run fleet-2026-12-04-2010)
- Q-121 claimed (logged as B-REL-030). Verifier PASS on 8804f1f (PR 67, record .project/verification/67.md via PR 69, ecf5107). Release card WS-18 raised (pending). Not tagged, not dispatched: awaits answer.decided_by_owner on WS-18, then tag v0.3.0 and dispatch Deploy Production; the production review click stays with the owner.
- 2026-12-04 [approval] WS-18: decided_by_owner true, decided_at 2026-12-04T20:34:32Z, channel chat, quote "website 3.0 can ship." Q-121 done: v0.3.0 tagged at 8804f1f, Deploy Production run 47420115995 succeeded (all four jobs incl. Production Smoke); coordinator made the two environment review approvals by CLI at the owner's chat request. Post-release private-window consent check on ericreilly.com still owed.

## 2026-12-09 — LLC name in the site footer (owner chat; page decision WS-19, queue Q-128)
**Decision:** Owner approved (WS-19 option A, decided_by_owner true, recorded by the fleet coordinator 2026-12-09T18:28:46Z): add "White Glove Integrated Solutions LLC" to the footer of every main-site page and release to production after review, staging and verifier pass. Reason: Apple Developer Program enrollment for the GenCast app needs an organisation website that names the LLC. This narrows the 2026-10-18 "White Glove removed everywhere" decision: the exact LLC name may appear once, in the footer, as the copyright holder; the rule stands everywhere else (hero, body copy, titles, meta). [auto] Wording "© <year> White Glove Integrated Solutions LLC · eric reilly · (made in) tampa, fl" chosen by the PM because the owner asked to add the name, not to replace his own. Spec WS3-AC-37 amended; LLC-AC-01..04 added. Tasks T-07, T-08; PR 75.

## 2026-12-10 — Mail forwarding placement: option A, owner-applied interim root (WS-4, WS-19, Q-128)
- [approval] Owner chose option A in chat, relayed by the coordinator session on 2026-12-10: "Option A. Eric has chosen it." WS-4 (mechanism, approved 2026-10-10) is no longer pending; WS-19 covers the build and the prod release. The 2026-10-07 entry above stays as written; this entry supersedes its "Pending" status.
- What A means: the forwarder is built in the management account, which holds the ericreilly.com zone, as the interim root `terraform/interim/mail-forwarder` with modules `mail_forwarder` and `mail_dns` (PR 74). Neither the cloud nor the website pipeline can reach that account, so the owner's operator (Alfred, CLI on the Mac mini, under the owner's direction) runs plan and apply from `docs/runbooks/mail-forwarder.md`. Agents do not use the owner's `eric-mgmt-*` profiles.
- Accepted deviations, interim only: apply outside the pipeline (IAC-02), and a new management-account write outside FL-13/WS-6, although the management account is meant to end billing-only (FA-FR-41). The root is not `terraform/legacy/`. It moves to `website-prod` / `roots/platform-dns` under Platform Q-43 (WM-FR-16), and WM-FR-10's record-by-record zone copy carries the MX and DKIM records.
- Guards: the destination address exists only in SSM SecureString `/eric-reilly-website/prod/mail-forward-destination`, set by the operator from a hidden prompt, never in the repo, a log or chat. The MX is applied last, as a separate apply, and only after the coordinator confirms. The gencast reference implementation is read only.
- Spend: SES receiving, S3 with 7-day expiry, Lambda and SQS at personal-mail volume. The WS-4 estimate is about $0.02 a month; anything materially above it comes back as a card.

## 2026-12-22 — AWS account id removed from project records (owner request)
- The owner asked for the management account id to be taken out of the T-04 row in `.project/TODO.md`, because the repository is public. The same id was replaced in the other prose records and docs, including two older entries in this file: only the identifier changed, the decisions read as before.
- [auto] Values that Terraform code and scripts hold are unchanged, and git history is not rewritten.
- Follow-up, same day: the owner also approved removing the odds-analysis and drinkup-staging account ids from the records, docs and Terraform comments. Comment and text changes only; no Terraform value changed.

## 2026-12-23 — B-REL-02: 404 page, Search Console file, stored Decline, self-hosted fonts
- [auto] The shared `static_site` module now returns 404 with `/404.html` for every site that uses it, with no per-site switch, so both sites carry a `404.html`. Nothing was applied. The staging E2E check of the status is off until `EXPECT_REAL_404=1` is set, because it would otherwise fail every staging run before the CloudFront change is live.
- [auto] Fonts are the same files Google Fonts served (latin subset), stored in each site's `fonts/` folder with their OFL licenses. The deploy workflows give them a one-year cache, unlike the pages, so a changed font needs a new file name.
- [auto] The privacy notice's font section and date changed with it, because the old text would have been wrong.

## 2026-12-23 — Test fixes: B-REL-01 (a), (d), (e) and hostname-aware privacy choices checks
- The owner asked for small backlog fixes to start in parallel. This entry covers the test-fixes PR; B-REL-01 (c) and (f) stay open.
- [auto] Privacy choices checks (WS3-AC-06, WS3-AC-34) expect the button visible on `ericreilly.com` and `www.ericreilly.com` and hidden on any other host, per WS3-FR-17. This closes the QA follow-up from the v0.3.1 production validation. The site did not change.
- [auto] Playwright 1.59.1 to 1.63.0, pinned exactly, and the staging E2E job is back on `ubuntu-latest`. Ubuntu 26.04 is supported from 1.61. Not the newest version, because Playwright stopped testing on Node 20 in 1.65 and the workflows run Node 20.
- [auto] `lastmod` means the date the page's own content last changed; footer and script edits made on every page do not count. So `/` and `/projects` move to 2026-11-27, and `/about` and `/contact` stay at 2026-10-18. The test uses those dates as floors, so a later date does not need a test change.
- [auto] The GenCast home tile may say it is in production, because it is. The test now bans prices, customer claims, "launched", "generally available" and "open to everyone".

## 2026-12-23 — Services page (owner chat, relayed by fleet-coordination)
- [approval] Owner: "gencast and website features can go to staging. hold website until i look". This covers staging only. Production waits for the owner.
- [auto] `/services` repeats the home page offer word for word and adds one plain line per item. Proof comes only from facts already on `/about` and `/projects`, with employment results labelled as career results. No prices.
- [auto] "services" is the first nav item, because the site's main job is the consulting pitch.
- [auto] Clicks on the page's "work with me" button are not tracked: the privacy page says only the home page buttons are.
- [approval] Owner, 2026-12-23, after seeing staging: "let's put a 'get started' call-to-action on the services page." [auto] It sits at the top of the page and opens `/contact`, where the form is. The "work with me" button at the bottom stays. Its clicks are not tracked, for the same reason as above.

## 2026-12-23 — Case study pages (owner chat, relayed by fleet-coordination)
- [approval] Owner, 2026-12-23: "gencast and website features can go to staging. hold website until i look". Case studies on GenCast, DrinkUp and the fleet tooling are built for staging only; production waits for the owner's go.
- [auto] Three flat pages, `/case-study-gencast`, `/case-study-drinkup` and `/case-study-fleet`, reached from their rows on `/projects`. No nav item and no home page change. Flat addresses keep the relative asset paths and the one-object-per-page deploy loop working.
- [auto] Copy uses only facts already on the public site or in this repository. The pages say plainly that DrinkUp has not launched and give no usage numbers. Spec: `spec/case-studies.md`.

## 2026-12-23 — Staging deploy, production hold, sitemap dates
- [approval] Owner: "gencast and website features can go to staging. hold website until i look". `197c2b1` went to staging the same day (Deploy Staging run 51251119340). Production waits until the owner has looked at staging and says so.
- Correction to the test-fixes entry above (PR 95): its `lastmod` dates were replaced later the same day. PR 94 moved `/about` and `/contact` to 2026-12-23, and `/` and `/projects` now carry 2026-12-23 too. The rule in that entry still holds.

## 2026-12-23 — B-CI-01: pinned GitHub actions moved to Node 24 releases
- [auto] Each action goes to its latest major release, still pinned by commit with the major version in the comment: checkout v7, setup-node v7, upload-artifact v7, download-artifact v8, configure-aws-credentials v6, setup-terraform v4. The backlog row did not name download-artifact and setup-terraform; they targeted Node 20 too.
- [auto] The Node version the site builds and tests with stays at 20 (`NODE_VERSION`). That is a separate choice from the version the actions run on.

## 2026-12-23 — One footer on every page, canonical tags on /projects and /contact (B-UI-01)
- [auto] The footer on `/projects`, `/contact` and the case studies now matches the home page: "made in tampa, fl" and "say hi". No reason for the shorter wording is on record; the specs only described it as existing, and `spec/footer-llc.md` left it as a separate change. The two spec lines are updated.
- [auto] The 404 page gets no canonical link, because it answers for any address and is `noindex`. Sitemap dates stay: site-wide footer and head edits do not count as content changes.

## 2026-12-23 — Loopworks on /projects, with its own case study (owner request)
- [approval] Owner: "let's also add loopworks to the projects, and note that it grew out of a combination of an internal fleet-console artifact that i was using to track work, and my fleet-tooling setup". The owner also confirmed that the name can go on the public site now, described as in early development. Staging only; production waits for the owner's go.
- [auto] It is second in the list, after GenCast, because it is the newest active product. The other rows move down one. No home page tile.
- [auto] The page labels the built parts "built, not yet in use".
- [approval] Owner, 2026-12-23: the page names a short list of four planned features, without dates: loops a team can change, different loops for features, bugs and hotfixes, a different AI model per stage, and approvals from Slack, Teams or email. No other planned feature is named.
- [auto] With four case studies the "keep reading" tiles are a two by two grid.

## 2026-12-23 — Design clean-up with Impeccable (owner request)
- [approval] Owner: "let's also run this ui through this git repo, as I've seen that it's known for cleaning up ai slop-like content" (https://github.com/pbakaus/impeccable). Shown before and after pictures, the owner chose "Keep some terminal style": the blue headline boxes and the code font in menus and buttons stay; the other decoration goes. Spec: `spec/design-cleanup.md`.
- [auto] Impeccable was run from a temporary folder without network access. It is not a dependency and none of its files are in this repository.
- [auto] Its remaining findings are not acted on: the two main fonts, which the owner kept, and the size of the headline boxes, which it misreads (it measures 0.62em against 16px, not against the headline).
- [auto] Wording is unchanged except: headings start with a capital, the About label moved below the headline, and four About fact labels start with a capital, and the About "fixed quote, no obligation" tag is now part of the sentence below it. Sitemap dates stay, as for other site-wide markup edits.

## 2026-12-25 — Current job title on the site (owner decision)
- [approval] The home page said "Principal SRE" and the About page said "Senior Cloud Architect". The owner chose "Senior Cloud Architect" for the site. This settles the title only; production still waits for the owner's look at staging.
- [auto] Only the first role on the home page changes. The About page, including its description for search engines, already had the title. The earlier roles stay as they were. The home page's sitemap date moves to 2026-12-25, because its own content changed.

## 2026-12-28 — One offer: the tech person for small businesses (owner decision)
- [approval] Owner: "I received some feedback on my website that the value proposition is unclear. I somewhat agree, i think we need to slim down and simplify the offering and the language". Shown three directions, the owner chose "Small businesses", then set the framing: "I'm a technical guy with strong tech expertise that can handle all things technical for your business". The owner said yes to the proposed limits (no everyday IT; one fixed-quote project first, support optional; owner-run businesses, Tampa or remote) and left availability open to agreement with each client. This covers a draft to look at, not a release. Spec: `spec/small-business-home.md`.
- [approval] After seeing the first draft, the owner asked not to be framed as one person. Agreed: the home and contact pages say "we" under his own name, "tech department" as the role, remote-first up front so nobody expects hardware work, About and Projects stay personal, and his headshot is added. The copy says he leads every project and brings people in when needed; it claims no team.
- [approval] Later the same day, the owner: "remote-first is good, but doesn't need to be part of the hero text, just make it clear that engagements are remote-first, with onsite engagements in tampa available as-needed."
- [approval] 2026-12-29, the owner, on the line about him: "I don't want the tagline for me to end with 'cut incidents by 70%'. I want something more generic like 'a proven track record of completing complex technical projects on-time and on-budget' with the 'about' section giving more specifics like cutting incident noise". The About page already has those specifics, so it stays as it is.
- [approval] 2026-12-30, the owner: "Keep the parts in there about my working at banks and saas companies, just like before, just remove the part about cutting incidents and replace it with the proven track record words".
- [approval] 2026-12-30, later: the owner gave the wording for the line about him: "Eric is a Cloud Architect with 9 years of experience in financial technology and PE-backed software platforms. He has a strong track record in completing complex technical projects on time and on-budget." [auto] "on-budget" is set as "on budget". The owner then settled the number for both pages, because `/about` said "7+ years": "go with 8 years".
- [approval] 2026-12-30, the owner on the title: "Change it to cloud architect everywhere". This replaces the 2026-12-25 title decision. On `/about` it covers the description, the line under the headline, the role and the current job entry; past job titles are unchanged.
- [auto] This replaces the owner's home page copy of October 2026 (service cards, roles, key achievements and section order).
- [auto] Scale and the `/services` page are removed; the home page now carries the whole offer. The page never reached production, so it needs no redirect.
- [auto] The A/B test stays, because the owner asked for a constant one. Both headlines speak to the same reader, under a new id (`hero-02`).
- [auto] "This website" replaces the football odds tile on the home page, because it is the closest example of the offer. The project stays on `/projects`.

## 2026-12-31: Production release of the new site (owner decision)
- [approval] Owner, after looking at staging: "This looks good. Let's ship to prod". Staging was `278acbe` (PR 111, run 52897265539).
- [auto] The verifier failed `278acbe` on one sentence: the analytics banner, which only shows on the live hostname, said "I use Google Analytics" on the home and contact pages, against SB-AC-08. It now says "This site uses Google Analytics", which fits the "we" pages and the pages in the owner's own voice. No other page text changes.
- [auto] Loopworks facts rechecked for this release: no sentence claims more than is true. Lines that now say too little, for a later update: "The build step is still a placeholder that writes no code", "This part cannot run yet, because the piece it depends on is not finished", and two items under "Planned, not built yet" (loops a team can change; different loops for features, bugs and hotfixes).
- [auto] The release is v0.4.0, tagged on `ae6b1f8`: a new home page offer and new pages, so a minor version.

## 2027-01-01: v0.4.0 production environment review
- [approval] The release: the owner's "ship to prod" of 2026-12-31 (entry above) was said about `278acbe`. After the banner fix made a new commit, the owner approved v0.4.0 at `ae6b1f8` on release card WS-20 the same day (16:45Z).
- [approval] The `production` environment review of run 53002316972: asked to approve it on GitHub, the owner replied in chat on 2027-01-01: "you should be able to do this yourself". A Claude session took that as the go-ahead and approved it from the command line with the owner's GitHub sign-in, and said so in the review comment. The owner did not click it. This covers this release only.

## 2027-01-01: Who "What we handle" is for (owner decision)
- [approval] Owner: "let's change 'what we handle' to something like this: For small to medium businesses with limited technical staff or knowledge. Engagements are remote-first, with onsite work in Tampa available as needed." Then: "you can ship that copy change thru staging and prod immediately". The approval covers this sentence only.
- [auto] The headline, page title, descriptions, hero version B and the About closing box still say "small business". They are left as they are and listed for the owner.
- [auto] The release is v0.4.1: one sentence of copy, so a patch version.

## 2027-01-01: v0.4.1 release approval
- [approval] The release: the owner's "you can ship that copy change thru staging and prod immediately" (chat, 18:57Z; entry above) came before commit `2434272` existed. A Claude session recorded it as release card WS-21; the owner did not press anything on the Fleet Decisions page.
- [approval] An automatic permission check then refused the release tag, so a Claude session asked the owner whether to push tag v0.4.1 under WS-21, run the production deploy and approve the `production` environment review for that one run with the owner's sign-in. The owner replied in chat (19:17Z): "Yes go ahead on all fronta".
- [approval] On that reply, a Claude session approved the `production` environment review of run 53186652834 from the command line and said so in the review comment. The owner did not click it. This covers v0.4.1 only.

## 2027-01-01: Prompted and fleet tooling come off the project pages (owner request)
- [approval] Owner: "remove prompted from the project page, and remove the fleet tooling. also remove references to prompted from gencast". This covers the change, not a deploy.
- [auto] Both rows leave `/projects`, which now lists seven projects. The fleet tooling case study page goes too, with its tiles, sitemap entry, build entry and deploy loop entry. The next deploy removes the page from the site, because the upload deletes files that are no longer built.
- [auto] The GenCast row and case study no longer name or link Prompted. They still say GenCast grew out of a pipeline for his own podcast, because the page's story depends on it.
- [auto] The Loopworks row and page no longer name the fleet console and fleet tooling, and say "internal tools I built for myself". The owner was asked about this, and minutes later wrote "Yes go ahead on all fronta" in the v0.4.1 release thread, where a separate question was open. Claude read that as covering this rewording and a staging deploy of this change, not its production release. The owner sees the wording on staging first.
- [approval] Owner, later the same day: "let's remove the prompted site altogether from ericreilly.com". Every page of the main site is now free of Prompted, and a unit test keeps it that way.
- [approval] Asked whether prompted.ericreilly.com should go offline too, the owner chose "Take it offline too", and sees the exact plan before anything is shut down. That is separate work: its site, files, deploy jobs and infrastructure are unchanged here.
- [auto] With three "keep reading" tiles, the last one fills the second row, so the grid has no empty cell.

## 2027-01-01: Fractional leadership joins "What we handle" (owner decision)
- [approval] Owner: "let's add “Fractional Leadership” as another item under what we do. clarify anything if needed". The owner was shown the card, with four questions: scope (guiding a client's staff or contractors, not hiring, reviews or HR), the line "Ongoing work has a fixed monthly fee, agreed up front", "Typical time: 3+ months", and whether to release straight away or look at staging first. The owner replied: "this works.  proceed with shipping to stg and prod".
- [auto] "this works" is read as a yes to the card, the scope, the fee line and the typical time.
- [auto] To match, the contact form gets a "Fractional leadership" option, and the contact page's Focus and Pricing lines name it and the monthly fee. The owner was not asked about these in that message and is told about them.
- [auto] The fifth card fills its row, so the grid has no empty cell.
- [auto] `main` also holds PR 117 (Prompted and fleet tooling removal), so a release from `main` carries both. The reply above was about this change.

## 2027-01-01: Correction to the PR 117 entry
- [auto] The entry "Prompted and fleet tooling come off the project pages" says Claude read "Yes go ahead on all fronta" as covering a staging deploy of that change. That is withdrawn: the reply answered the v0.4.1 release question only. As the coordinating session reports it, what the owner approved for PR 117 is the merge, through the permission prompt on the owner's Mac on 2027-01-01. Neither staging nor production for PR 117 came from that reply.

## 2027-01-01: v0.4.2 release approval, PR 117 included (owner decision)
- [approval] A Claude session told the owner in the project chat that v0.4.2 takes two changes live: Fractional leadership, with the contact form choice and the contact page's Focus and Pricing lines the owner had not seen, and the removal of Prompted and the fleet tooling with the new Loopworks wording. It asked: "May I merge it, put both on staging and, if everything passes, take them live, including the GitHub approval?" The owner replied (19:52Z): "go ahead". This is the owner's yes to production for PR 117, which the entries above say was still missing. The reply came before commit `73130b5` existed.
- [auto] The release is v0.4.2, on `73130b5`, the commit staging ran on.

## 2027-01-01: v0.4.2 production environment review
- [approval] On the owner's "go ahead" (19:52Z, entry above), a Claude session recorded release card WS-22, and another approved the `production` environment review of run 53192529476 from the command line with the owner's GitHub sign-in, and said so in the review comment. The owner did not press anything on the card or click the review. This covers v0.4.2 only.
- [auto] The Loopworks facts were last checked against the product on 2026-12-31 for v0.4.0. Its repository shows no activity after that check, so the check was not repeated for this release.

## 2027-01-01: prompted.ericreilly.com is removed completely (owner decision)
- [approval] Given a redirect to ericreilly.com or full removal, the owner chose full removal: "remove prompted.ericreilly.com altogether." The coordinating session relayed this from another project. It covers the change to this repository. The owner still sees the exact list before anything live is deleted.
- [auto] The repository part comes first, in its own pull request: the site's files, its deploy job in both workflows, its tests, and its blocks in `terraform/envs/*`, for which no apply is recorded. Merging it changes nothing live. It has to merge before the live removal, because the old workflows fail once the Prompted bucket or role is gone.
- [auto] Deploy Staging no longer needs the `PROMPTED_*` settings, so they can be deleted from both GitHub environments after this merges, not before.
- [auto] `terraform/modules/contact_form` drops the message-only format that only Prompted sent. That module is not the live contact API, which stays as it is.
- [auto] Running Deploy Staging on a commit from before this change will fail its browser tests once the site is gone. Rolling production back to an older tag still works: the workflow on `main` deploys only the main site, and the older tags already have their green staging runs.

## 2027-01-02: B-REL-02 (a) is applied with a targeted plan and a check script
- [auto] The cause is the live CloudFront setting, not the code: PR 94 corrected `modules/static_site` and it was never applied. So this change adds the apply and undo steps (`docs/runbooks/not-found-page.md`), not new site code. Nothing was applied.
- [auto] Terraform with `-target`, not a console or CLI edit, so the state and the code agree afterwards. The targets keep staging and production apart, and keep the other projects' DNS records in that root out of the plan.
- [auto] `terraform/legacy/check-404-plan.mjs` refuses any saved plan that is not exactly the two expected updates. It is a one-purpose script: delete it with the root (B-Q43-06).
- [auto] Addresses with a slash on the end, such as `/about/`, show the home page today and will show the not-found page. The site links to none. Redirecting them would need a CloudFront function, which is not part of this change.
