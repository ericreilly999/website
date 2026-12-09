# Production release standards

How a production release happens once the owner no longer approves each one. Owner decision **FL-37 A** (chat, 2026-11-26, page `decisions/FL-37`): "If your release passes the gate, then you deploy at the next maintenance window. Maint windows can be midnight to 2am EST every night for now." The answer's note asks for a defined gate, release and rollback process. The owner locked in the gate set on FL-37's thread (2026-11-26T14:18Z: "Let's lock lock this in"), with one change to the plan gate (expected destroys, REL-03 f). This file is that process.

One principle runs through it. Deterministic steps are run and gated by code, never by a card or an agent noticing (owner principle; FL-31, after the 2026-11-24 prod outage: "we should never rely on an LLM to catch" a missed step). So each rule below is something the release pipeline enforces. An agent reading this file does not replace the pipeline.

Read with [cloud-releases](../agent-conventions/cloud-releases.md) (the request branches and today's card path), [autonomy-bar](../agent-conventions/autonomy-bar.md) (Tier 3 bucket 1, P-12), [verification-checks](../agent-conventions/verification-checks.md) (release smoke, release record) and [ci-cd.md](ci-cd.md) (CI-01 to CI-15 and CI-17). Rule format and waivers: [README](README.md).

## The release lifecycle

1. **Merge.** Reviewed PRs merge to `main`. Dev follows `main` as today.
2. **Pick the candidate.** The PM picks one commit on `main` as the release candidate (REL-02). From here on, the gate works on that commit only.
3. **Dev.** The pipeline releases the candidate to dev. The dev integration suite runs against dev at that commit.
4. **Staging.** The pipeline releases the candidate to staging (FL-20 B). Release smoke runs. QA and the verifier work on staging. The verifier writes the release record for the candidate. Staging stays on the candidate until it ships or is dropped (REL-02).
5. **Soak.** The candidate sits in staging for its soak tier ([sprint-cadence](../agent-conventions/sprint-cadence.md) Soak tiers).
6. **Gate.** The pipeline makes the prod plan and evaluates every gating criterion (REL-03). The result is pass or fail, with the reason for each criterion, in the run's job summary.
7. **Wait.** A candidate that passes waits for the next window (REL-04).
8. **Window.** At the window start the pipeline evaluates the gate again. If it still passes, it applies the data steps and the prod change, runs post-deploy smoke and watches the alarms (REL-05).
9. **Done or rolled back.** On success the pipeline tags the release, records it, and frees staging for the next candidate. On any failure it rolls back to the previous release and records that. Either way the owner reads it in the digest (REL-06).

### REL-01 · A project switches only when its pipeline enforces this standard

A project's production releases MUST stay on today's path, one owner-decided release card per commit (FL-26), until its release pipeline enforces REL-02 to REL-06 in code. A project NEVER switches because an agent decides it meets the rules.

- **Why:** the owner principle that deterministic steps never rely on an LLM. The coordinator stated this transition on FL-37: until a project's pipeline enforces the gate and the window, its prod releases keep today's card. On that path the release card's owner answer may come from the page or be recorded from chat on that card (`skills/fleet/SKILL.md` Chat decisions); either way it is the decided `kind: "release"` card for that commit ([cloud-releases](../agent-conventions/cloud-releases.md) Prod step 3).
- **Reference:** the switch is one reviewed PR to the project. It vendors a platform pipeline tag that implements REL-02 to REL-06 and records that tag in the PR body. The PM logs the switch `[auto FL-37]` in `.project/decisions.md` and lists it in the digest. As of 2026-11-26 no platform pipeline tag implements the window, so no project has switched.
- **Enforced by:** review: the code-reviewer checks the vendored tag against this file. The accepted implementing tags are listed in [Accepted pipeline tags](#accepted-pipeline-tags) below; a check that reads that list is a follow-up. `git-guard.js` (`prod_release_unapproved`) still refuses a `release/prod/*` apply push without a card id, which keeps every project on the card path until the hook learns the switched form.

### REL-02 · The gate works on one release candidate, and staging holds it

The gate MUST work on one named release candidate per project: one commit on `main` that the PM picks. Once picked, the candidate is released to dev and staging, verified on staging, and promoted to prod at the next window after it passes the gate. Staging MUST NOT move past the candidate until the candidate ships or is dropped. If a newer commit is needed, the PM drops the old candidate and the newer commit starts the gate from the beginning: dev, suite, staging, smoke, soak, a new release record. A dropped candidate NEVER leads to a second card for the same release.

- **Why:** the 0.5.3 release failed this week because staging had moved 12 releases past the release commit before the prod window, so the verifier could not sign off the commit prod would receive (verifier FAIL; coordinator, 2026-11-26). The verifier's observation and the gate's evidence are only about the candidate while staging still serves it. The decision research of 2026-11-26 recommended the same shape: hold the release and cut the next one from `main`, never a new card per failed route (GC-312 to GC-316).
- **Reference:**
  - The candidate is recorded in the release record and the deployment log as `candidate: <sha>`, with the time it was picked and, when dropped, the time and the reason.
  - While a candidate holds staging, `main` keeps moving and dev follows it. A staging release of any other commit is refused.
  - A dropped candidate's partial evidence is not reused. The new candidate earns all of it again.
  - **A candidate that keeps failing is the agent's call.** (FL-36 scope, from the card's details: spend, production, irreversible data operations and owner-identity items keep their current rules; every other easily reversible decision is act-and-notify. Dropping a candidate changes nothing in production, so it is act-and-notify.) When a candidate fails its gate, its window-start check or its post-deploy smoke, the PM fixes the cause or drops the candidate and starts the next one from `main`. Dropping a candidate is a reversible agent call (FL-36): logged and reported in the digest, never a card. A card is raised only when the cause is itself an owner item (REL-07).
  - A P-13 wipe of staging while a candidate holds it waits until the candidate ships, or drops the candidate first.
- **Enforced by:** not enforced. The staging gate does not yet refuse a commit other than the candidate (platform work). Until it does, the PM does not push a staging release of another commit while a candidate is open.

### REL-03 · Every gating criterion passes, in code where it can be

A prod release MUST NOT start unless the pipeline has checked every criterion below for the candidate, and passed each one. A criterion the pipeline cannot read counts as failed. NEVER skip a criterion because an agent or a document says it holds.

Each criterion is one of three kinds, so the owner can see where judgement remains:

- **Code**: a pass or fail from a script or a pipeline record. No agent's opinion enters it.
- **Verifier observation**: an independent agent (the verifier, never the author of the code or the tests) looks at staging and writes the release record. The judgement is the verifier's. The pipeline only reads the record with `signoff-read.js`, which is code.
- **Declaration in the change, checked by code**: the PR that makes the change adds a declaration file, `.project/release-declarations/<PR number>.md`, that declares something about it (an expected destroy, a data step's class, a first public exposure, spend outside policy, an owner card that covers it). The declaration is the author's judgement, checked by the code-reviewer before merge. The gate reads the declaration files that the range `<last prod sha>..<sha>` adds, never PR bodies, and compares them with the plan or the page in code. A file the range modifies after its own PR added it, or one named for a PR outside the range, is an error. A missing or malformed declaration counts as none. (This is what the `tools/pipeline/v1.8.0` gate reads.) The gate reads no owner card from a declaration file or the release record until O-83-1 is decided and built, so any owner item takes the FL-26 card path (Covering cards, below).

| # | Criterion | Kind | How it is checked | Source |
|---|---|---|---|---|
| a | The candidate is on `main`. | Code | `release_gate.py request`: `git merge-base --is-ancestor <sha> origin/main`. | CI-01, CI-06 |
| b | A dev release of the candidate succeeded, and the dev integration suite passed against it afterwards. | Code | The staging gate's `evidence` step (read at staging time; reading it again at prod time is platform work). | FL-20 B, CI-01 |
| c | A staging release of the candidate succeeded, its release smoke passed, and staging still serves the candidate. | Code | `release_gate.py prod-evidence`, the staging run's `smoke` job conclusion, and the served-commit read-back on staging. | CI-09, CI-12, REL-02 |
| d | The candidate has soaked in staging for its soak tier. | Code | Time since the staging release run finished, against the tier in the release record. | sprint-cadence Soak tiers |
| e | The verifier signed off the candidate: a PASS release record for this commit that covers every in-scope PR. | Verifier observation, read by code | The verifier judges staging (UX sweep, release smoke, acceptance criteria) and writes the record. The 'Release record check' step runs `signoff-read.js <project> release --sha <sha>`, with the in-scope PR list generated from git. | cloud-releases Prod step 2, CI-09 |
| f | Every destroy and replace (every declarable action, below) in the prod plan is expected. None destroys a store that holds production data unless a decided owner card covers that address. | Declaration in the change, checked by code | The gate lists every declarable action in the prod plan (`delete`, `replace`, `update-destructive`, `exec`), each address with its action (code). It builds the expected-destroys list from the declaration files of the range and compares all four actions (code). Every address and action on the list: pass. Any not on it: the release stops and the PM raises one card (REL-07). | CI-08, FL-37 thread 2026-11-26T14:18Z |
| g | Every data step is listed, declared additive, and applied by the pipeline. | Code (the list), declaration in the change (the class) | `release-data-steps.js --from <last prod sha> --to <sha>` lists the steps (code); exit 2 or 3 fails the gate, and so does a step flagged `editedExisting`. The PR that adds each step declares it in its declaration file `additive` (backward-compatible: the previous release's code runs against the schema after it) or `not-additive`. The gate matches every listed path to a declaration (code). An undeclared step fails. A `not-additive` step does not ship through the window: it is an owner card (REL-07). A listed step the pipeline has no applying step for fails. | cloud-releases check 6, Q-110 |
| h | No P0 or P1 alarm is firing in prod, and no P0 or P1 incident is open. | Code | Read the alarm states and `.project/incidents/` at gate time and again at window start. | artifact-rules Incident severity |
| i | The change hash is recorded. | Code | The gate writes the hash of the prod plan to the job summary and the release record. The apply refuses a different hash (`compare`). | CI-07, CI-08 |
| j | The rollback path works. | Code | The artifact of the release now serving prod still exists, and the project's rollback job ran green against staging within the last 30 days. | REL-05 |
| k | The bytes going to prod are the bytes staging ran. | Code | The image or artifact digest equals the one recorded by the staging release of the candidate. | CI-10, Q-111 |
| l | A prod IAM write grant outside P-11 (b), any cross-account write grant, or a new prod read-only grant that reads customer data (table items holding user records, user content in S3, log groups carrying user content), is covered by a decided owner card. | Code (detection and card), declaration in the change (the card id) | The gate finds every `aws_iam_*` create or update in the prod plan outside the roles P-11 (b) covers (code). If there is one, the release passes only with a covering card (below). A read grant on customer data: the enforcing check is the gate's `iam-class` step, which classes it card-required, not `p11-readonly`, and passes only when the change's declaration line matches a decided card (platform spec 12.84, relay R-platform-20261205-2, security review T-3536). That is platform's change. Until platform ships it, resource type alone does not tell customer data from configuration, so the PR declares the grant with its card id (`Owner cards:`), code-reviewer checks the declaration against the plan, and the PM raises the card by hand before the release. | autonomy-bar IAM by environment |
| m | The project is LIVE; a first public exposure is covered by a decided owner card. | Code (LIVE record and card), declaration in the change (that it exposes) | The project's LIVE record exists ([sprint-cadence](../agent-conventions/sprint-cadence.md) LIVE trigger), checked in code. A release that is the first public exposure of a surface is declared so in its PR's declaration file (`First public exposure: yes`), and passes only with a covering card (below). | autonomy-bar Tier 3 bucket 1 |
| n | Spend outside policy is covered by a decided owner card. | Declaration in the change, checked by code | The PR that adds spend outside P-4, or new recurring spend over $1 a month, declares it in its declaration file (`Spend outside policy: yes`) with its card id. The gate checks the card (below). No code detects spend from the plan yet, so this rests on the declaration and the code review (follow-up: a plan cost check against P-4 that fails when it cannot read the plan). | autonomy-bar P-4, Tier 3 bucket 2 |

**Covering cards (f, g, l, m, n).** A change that needs an owner card names its card id in its declaration file (`Owner cards:` block), and the release record lists every such id for the range. The gate checks each card in code on the page: the card exists; `answer.decided_by_owner === true`; its `bucket` matches the item (`architecture` for f, g and l, `production-release` for m, `additional-spend` for n); and it names this candidate's commit, or the PR whose change it covers, in `details`. A card that fails any of these is no card. Which changes need a card, and that the PR declares it, is the author's declaration, checked by the code-reviewer before merge. This is the target. Today (platform ruling on relay R-fleet-20261127-2: spec 1.31.3, 12.83.27, D-518, D-565, D-566) the gate reads no card id from any source, not the `Owner cards:` block and not the release record, until O-83-1 is decided and built. It fails f, g, l, m and n `card-unverifiable <letter> <subject>` whenever a card would be needed (f: an expected destroy marked `prod_data: true` or of a stateful type; g: a step declared `not-additive`, or of class `contract`, `destructive` or `drop`), and the release takes the FL-26 card path, where card-check reads the commit's `Release-Card` trailer.

**Expected destroys (f).** The owner allows destroys in a prod plan when they are required (FL-37 thread, 2026-11-26: "The plan can have some destroys in there if they are required. The agents should use their judgement on if those destroys are expected, and raise a card to me only if they are not."). So:

- The PR whose change causes a declarable action names it in its declaration file, under `Expected destroys:`: one line per Terraform address, with the action and the reason. The code-reviewer checks the list against the PR's plan. There are exactly four declarable actions:
  - `delete`, a deposed object's delete included;
  - `replace`;
  - `update-destructive`, an in-place update the gate counts as destructive;
  - `exec`, a create, update or replace of an exec-type or provisioned resource, and also a delete or replace of one.

  Nothing else can be declared. A delete or replace of an exec-type or provisioned resource needs two lines for the address: `delete` and `exec`, or `replace` and `exec`. A `data "external"` source in configuration the prod plan reads (the prod root and the modules it calls) always fails the gate.
- An address can be declared only by the PR whose own diff changes its `resource` block (root or local module) or its outermost `module` call block. Any other address fails f `declaration-out-of-scope <pr> <address>`. An out-of-scope line does not count, so the address is also reported unexpected unless another in-scope line covers it. So a replace driven only by a tfvars or CI variable cannot be declared: it takes the card path.
- The gate builds the list itself from the declaration files that `<last prod sha>..<sha>` adds (the PR list is already generated from git), and writes it to the release record as `expected_destroys: [{address, action, reason, pr}]`. Nobody types the union by hand.
- The gate compares every declarable action in the plan (all four, address and action) to that list, exactly, with no wildcards. A match passes. Anything else stops the release, and the PM raises one card that names each unexpected address.
- **Carve-out (coordinator, reversible on request).** Destroying or replacing a store that holds production data (a table, a bucket, a database or any other store with live data) is an irreversible data operation. It stays an owner card in bucket 3 even when it is on the list. The declaration marks such a line `prod_data: true`, and the gate also treats a delete or replace of a stateful store type as one whatever the declaration says (at least `aws_dynamodb_table`, `aws_s3_bucket`, `aws_db_instance`, `aws_rds_cluster`; the platform gate holds the full list).

**Data steps (g).** An automatic rollback (REL-05) never reverses an applied data step. So only additive steps qualify for the window: the previous release's code must still run after the step is applied, because that is the code a rollback puts back. A non-additive step (a rename, a type change, a NOT NULL column with no default, a backfill the old code would misread) or a destructive one (drop, delete, truncate) in prod is an irreversible data operation and an owner card (REL-07). `release-data-steps.js` lists the steps; it does not classify them. The class is the author's declaration.

**The declaration file.** One file per PR, `.project/release-declarations/<PR number>.md`, added by that PR (open the PR first to get its number, then push the file to the same branch). The PR that needs one is any whose change causes a declarable action (`delete`, `replace`, `update-destructive` or `exec`), adds a data step, is a first public exposure, adds spend outside policy, or adds a prod IAM grant outside P-11 (b). A complete example, for a PR 212 that replaces a task definition, deletes an old table and adds one migration:

```
# Release declaration: PR 212

Expected destroys:
- `module.api.aws_ecs_task_definition.api` replace new image and env var force a new revision
- `module.data.aws_dynamodb_table.orders_v1` delete orders moved to orders_v2 by PR 205 prod_data: true

Data steps:
- `migrations/versions/0007_orders_v2_index.py` additive

First public exposure: no
Spend outside policy: no

Owner cards:
- `FL-41` covers `module.data.aws_dynamodb_table.orders_v1` delete
```

The gate reads it exactly as written (`parse_declaration` in `release_gate.py`):

- Each header is a line on its own, spelled exactly as above: `Expected destroys:`, `Data steps:`, `First public exposure: yes|no`, `Spend outside policy: yes|no`. A header with other text or formatting (bold, a list dash) is not read, and a missing flag line counts as `no`.
- A destroy line is `` - `<address>` <action> <reason> ``, action one of the four: `delete`, `replace`, `update-destructive` or `exec` (one action per line, so a delete or replace of an exec-type or provisioned resource takes two lines, above), with ` prod_data: true` at the very end when the store holds production data. A line with no reason is dropped. The address is the plan's address, and it must be in scope (above): its `resource` block or outermost `module` call block is changed by that PR's own diff, else f fails `declaration-out-of-scope`.
- A data step line is `` - `<repo path>` additive `` or `` not-additive ``. The path is the one `release-data-steps.js` lists, and that PR must add the file.
- A blank line or any other line ends a block.
- `Owner cards:` is optional and never required. It names the card that covers each owner item, for the reviewer and the PM. Platform's gate reads this block as absent: it lifts nothing on the window path until O-83-1 is decided and built. The card is checked on the card path by card-check (the `Release-Card` trailer). So any owner item takes the FL-26 card path: in the example f fails `card-unverifiable f module.data.aws_dynamodb_table.orders_v1` and the release goes by card (REL-01).
- After merge the file never changes: a later PR in the range that edits it makes the gate fail `declaration-modified`.

**Where judgement remains.** e is the verifier's judgement, never the author's and never the owner's. f, g, l, m and n hold the author's declaration (a destroy is expected, a data step is additive, a change needs a card), checked by the code-reviewer before merge; what the gate does with the declaration is code. Two other places hold human or agent choice outside the gate: picking or dropping the candidate (REL-02, the PM), and the code review before merge.

- **Why:** a through i are what the fleet already checks, today partly by agents. FL-37 moves the owner's approval onto them, so each must be code or a record code can read. j is new: an automatic rollback (REL-05) is only safe if the rollback was proven before it is needed. k closes the gap that CI-10 leaves to review (platform Q-111): without it the commit assessed and the bytes deployed can differ. l, m and n keep three Tier 3 items with the owner (FL-36 details: "Spend, production, irreversible data operations and owner-identity items keep their current rules"). The staging read-back in c is the 0.5.3 lesson (REL-02). f replaces the "0 destroy and 0 replace" rule after the owner's amendment on FL-37's thread (2026-11-26T14:18Z). g is stated as a declaration because no code classifies data steps; an undeclared step fails rather than passes.
- **Reference:** platform `templates/workflows/terraform-pipeline.yml` and `release_gate.py`. `tools/pipeline/v1.1.2` and later have a (`request`), b (`evidence`, at staging time), c without the staging read-back (`prod-evidence`) and i (`compare`). Only `v1.3.0` and later have the 'Release record check' for e and the 'Card check'. f's address list exists (the 'Change summary and hash' step) but its comparison with the expected-destroys list does not. d, g's declaration match and data step, h, j, k, l, m, n, the covering-card check and the staging read-back are platform work.
- **Enforced by:** `standards-check` CI-01 requires the template steps for a, b, c and i on a `release/prod/*` push at every accepted tag, and the 'Release record check' for e only at `v1.3.0` (CI-01 still accepts v1.1.2 to v1.2.3, which lack it). The rest is not enforced yet; REL-01 keeps a project on the card path until it is.

### REL-04 · Prod releases run only in the nightly window

A gated prod release MUST start only inside the maintenance window, 00:00 to 02:00 America/New_York, every night. A release that passes its gate waits for the next window. The pipeline NEVER starts a release after 01:30. A release that has not finished (apply, data steps, smoke and alarm watch) by 02:00 MUST roll back. A rollback that starts by 02:00 runs to completion, with its smoke, even past 02:00.

- **Why:** FL-37 A, owner 2026-11-26: "Maint windows can be midnight to 2am EST every night for now." The coordinator recorded it as "00:00 to 02:00 America/New_York nightly" (FL-37 answer note), so the window follows daylight saving time; a fixed UTC offset is wrong half the year. The 01:30 cut-off leaves 30 minutes for the apply, smoke, the 10-minute alarm watch and a rollback.
- **Reference:**
  - One prod release per project per window: the candidate (REL-02). There is never a queue of gated commits.
  - The pipeline evaluates the gate again at the window start (REL-03). A candidate that passed earlier and now fails does not ship that night; the PM fixes the cause or drops it (REL-02).
  - GitHub cron runs in UTC. A scheduler that fires at both 04:00 and 05:00 UTC and checks the local time in code covers both offsets.
  - Outside the window only two things act: the rollback of a window release, run to completion, and P-12 (REL-08).
- **Enforced by:** not enforced. CI-01 forbids a `schedule` trigger today, so a nightly scheduler needs a CI-01 amendment and a platform template (follow-up).

### REL-05 · Post-deploy smoke runs automatically, and failure rolls back

After the prod apply, the pipeline MUST run release smoke, including both read-backs (prod serves the released commit; the data store is at the version the commit needs), then watch the prod alarms for 10 minutes. Any failure MUST trigger an automatic rollback to the previous release through the pipeline, followed by smoke on the rolled-back version. NEVER wait for an agent to decide to roll back.

- **Why:** a release with no owner click needs a defined answer to "what if it breaks". The rollback is the answer, run by code (owner principle; FL-31). The read-backs are the ones the 2026-11-24 outage made mandatory ([verification-checks](../agent-conventions/verification-checks.md) Release smoke read-backs).
- **Reference:**
  - The rollback re-applies the previous prod release's commit and artifact by digest (CI-10). It needs no card: that release passed its own gate.
  - An automatic rollback never reverses an applied data step. That is why REL-03 g lets only steps declared additive ship through the window: the previous code still runs against them.
  - A rollback whose plan shows a destroy or replace stops and becomes a P0 incident.
  - A failed rollback, or failed smoke on the rolled-back version, is a P0 incident. The on-call SRE session takes it under P-12 and notifies the owner at once.
  - A reading that could not be taken (not a wrong reading) rolls back too. Under the card path it went to the PM; here no one is awake to read it.
- **Enforced by:** not enforced. The template's `smoke` job runs a project's smoke hook when the config names one (CI-12); the alarm watch and the automatic rollback are platform work.

### REL-06 · Every release is logged, and the owner reads it in the digest

Every gate result, release, rollback, window skip and dropped candidate MUST be written to the run's job summary and to `.project/deployment-log.md`. The owner is told through the weekly digest and the project's run report, NEVER through a decision card.

- **Why:** FL-37 A removes the owner's approval, not his view. FL-36 A (owner 2026-11-26): reversible decisions take the recommendation and "just notify me of the path you took". A rolled-forward or rolled-back release, or a dropped candidate, is that path.
- **Reference:**
  - The deployment-log line holds: the commit, the version, the change hash, each gate criterion's result, the data steps applied (the `release-data-steps.js` output, or `none` as it printed it), the smoke and alarm-watch results, and the window.
  - The release notes are generated from git for `<last prod sha>..<sha>`, as the release card's notes are today ([cloud-releases](../agent-conventions/cloud-releases.md) Prod step 2). They go in the digest.
  - The pipeline pushes the plain `vX.Y.Z` tag on the released commit (CI-13). Today `git-guard.js` needs a release card id for that tag (follow-up).
  - A rollback is also one line in the next run report, the same day. It is a notice, not a question.
- **Enforced by:** not enforced. The deployment-log line is written by DevOps today ([cloud-releases](../agent-conventions/cloud-releases.md) Record and clean up).

### REL-07 · Only five things still reach the owner

A gated release MUST NOT raise an owner card, except for these. Each is one `decide` card, in the bucket named:

- **First public exposure, and the LIVE transition** (route-to-live; `production-release`). These stay Tier 3 ([sprint-cadence](../agent-conventions/sprint-cadence.md) LIVE trigger).
- **Spend outside policy**: spend outside P-4 or new recurring spend over $1 a month (`additional-spend`).
- **An irreversible prod data operation**: a drop, delete, truncate or destructive migration; a data step not declared additive; or a destroy or replace of a store that holds production data, even an expected one (`architecture`).
- **A prod IAM write grant outside P-11 (b)**, any cross-account write grant, or a new prod read-only grant that reads customer data ([autonomy-bar](../agent-conventions/autonomy-bar.md) P-11 (b); `architecture`).
- **An unexpected destroy or replace**: a plan address that is not on the release's expected-destroys list (REL-03 f). One card naming every such address (`production-release`, as [autonomy-bar](../agent-conventions/autonomy-bar.md) bucket 1 keeps it).

A release that needs one of these waits for its card. Once the card is decided, the release still goes through the gate and the window, and the gate checks the card in code (REL-03, Covering cards). Anything else, including a candidate that fails again and again, is the agent's call: fix it or drop it and start the next candidate, reported in the digest (REL-02).

- **Why:** FL-37 A keeps spend, irreversible data operations and owner-identity items with the owner (FL-36 details: "Spend, production, irreversible data operations and owner-identity items keep their current rules"). The unexpected-destroy card is the owner's amendment on FL-37's thread: "raise a card to me only if they are not" expected.
- **Reference:** [autonomy-bar](../agent-conventions/autonomy-bar.md) Tier 3; [decision-card](../agent-conventions/decision-card.md).
- **Enforced by:** the gate's criteria f, g, l, m and n once platform builds them (REL-03); review until then.

### REL-08 · The hotfix path stays P-12

A confirmed P0 or P1 in prod MUST still use P-12: the on-call SRE session may roll back, run the alarm's runbook action, or ship a hotfix through the pipeline's hotfix path, at any hour, with no card and no window. P2 and P3 fixes NEVER take that path; they wait for a window like any release.

- **Why:** FL-28 A (owner 2026-11-06), unchanged by FL-37. Waiting for a window during an outage costs more than it saves.
- **Reference:** [autonomy-bar](../agent-conventions/autonomy-bar.md) P-12; [sprint-cadence](../agent-conventions/sprint-cadence.md) Hotfix path. The hotfix path itself is platform queue Q-72, Q-74 and Q-75.
- **Enforced by:** `git-guard.js` (`prod_release_unapproved`) refuses a cardless prod apply push until the hotfix path ships; the rest is review.

## Accepted pipeline tags

The accepted-tag list for REL-01. A project's vendored `tools/pipeline` tag must be on this list, and the list row must name the platform spec section (`pl1-fleet-agent-access` §12.83) and the tag. The list is updated by a claude PR whenever platform tags a new pipeline version.

**The opt-in flag.** "Switching" a project means setting the pipeline setting `release_window: enabled: true` (`pl1-fleet-agent-access` §12.83). Platform's settings refuse it before B-170's tag; this list says when a project may set it once code allows it.

**When a tag is accepted.** One condition holds for every row; no row has its own. A tag reads **Yes** only when all three hold:

1. **It enforces REL-02 to REL-06 in code**, in that one tag: the coded gate with every criterion a to n buildable, including `migrate-check` (platform B-150, B-156 and B-157) and, for a project with images, the image digest (B-155); the nightly window (REL-04); the candidate lock (REL-02); and the automatic rollback (REL-05). Platform's tag message states that its gate can conclude success.
2. **Its security findings marked as tag blockers are closed.** For example, the two MEDIUM findings of T-3368 (`.project/security/t3368-delta-b169.md` in platform), which the v1.8.0 tag message says must be fixed before B-170's tag.
3. **A project dry run passes on it**: one project's pipeline, on that tag, runs the REL-02 to REL-06 gate end to end in a dry run and the gate concludes success.

Until all three hold, the row reads **No**. A tag that holds only some of them (a gate without the window, a window without `migrate-check`, a migration-only tag) reads **No**.

**Rule.** A project may set `release_window: enabled: true` when vendoring a pipeline tag only when all three hold: (1) the vendored tag has a row below that reads **Yes** in the last column; (2) the project's own pipeline passes the REL-02 to REL-06 gate in a dry run; (3) that row names `pl1-fleet-agent-access` §12.83 and the tag. A tag with no row, or with **No**, keeps the project on the card path (REL-01).

| Platform tag | Coded gate (REL-02 to REL-06) | Gate can pass (as of 2026-11-27) | Platform spec (`pl1-fleet-agent-access`) | May a project set `release_window: enabled: true`? |
|---|---|---|---|---|
| `tools/pipeline/v1.0.0` through `tools/pipeline/v1.7.0` | No | No | none | **No.** No window, no coded gate criteria a to n. |
| `tools/pipeline/v1.8.0` (B-169; cut 2026-11-27T05:27:53Z, tag commit `cd910004b08104b1fc945d87d9e07efe64855e49`) | Criteria a to n coded; no window, no auto rollback | No. `migrate-check` fails closed until B-150, B-156 and B-157; image criteria read null digests until B-155; `release_window: enabled: true` is refused. | §12.83 | **No.** Gate cannot pass, window refused. |
| Nightly-window tag (B-170; not yet cut): window-pick, window-check, window-report, auto-rollback | Not yet cut | Not yet cut | §12.83 | **No.** See [When a tag is accepted](#accepted-pipeline-tags). |
| Migration and image tags (B-150, B-155 to B-157; not yet cut) | Not yet cut | Not yet cut | §12.83 | **No.** See [When a tag is accepted](#accepted-pipeline-tags). |

Until a row reads **Yes**, no project switches, and `git-guard.js` (`prod_release_unapproved`) keeps the card path in force.

## Proposed (needs owner)

Not rules.

- **Release freeze dates**: windows the owner marks closed (a launch day, a holiday) skipped by the scheduler. No decision yet.
