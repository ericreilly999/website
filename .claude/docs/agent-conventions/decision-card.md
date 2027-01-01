# Decision card format

Owner rule 2026-10-17: "standardize how we communicate decisions, communicate them at a more executive level, and when we have multiple potential options ... those should be clearly laid out." Every new `decisions/{id}` document on the Fleet Decisions page uses this format. So does every question the coordinator puts to the owner in chat. Owner rule 2026-10-20 added `default`, `policy` and the `created_at` rule.

## Version 2: the card shape (owner 2026-11-26, FL-36)

Owner, 2026-11-26: cards are too verbose and unstructured, and too many decisions reach him. Each card has a Problem statement (at most 4 sentences: the problem and why a decision is needed), Context (at most 2 paragraphs) and Decisions (at most 3 choices the agent recommends, plus "Other"). Research the same day (decision workflow research, "Assessment of the proposed card shape") added the rest. Every `decide` card created from 2026-11-26 is written this way and the hook checks it; cards written before then keep validating as they are (Older items).

The owner reads it in this order:

1. **Title:** the question, at most 80 characters, ending in `?`.
2. **Recommendation:** the option and its one-sentence why (`recommendation`), shown first with the one-tap approve.
3. **Deadline:** when, and what happens if it is not decided (`deadline`), with the door type (`reversible`) and the countdown to `default`.
4. **Problem:** `summary`, at most 4 sentences: what is wrong and why a decision is needed.
5. **Context:** `context`, at most 2 short paragraphs and 120 words: only what the owner needs to choose.
6. **Options:** at most 3, each with a `preflight` line saying it was checked and can be done, plus **Other** (a free-text answer), which the page adds once fleet-console queue item Q-116 ships.
7. **Tried already:** `tried`, one line per route that failed.
8. **Details:** collapsed: evidence, ids, links.

Rules that come with it:

- **Plain language.** No sentence over 25 words in the problem, context, option labels, the why or `deadline.if_missed`. The words in Plain language (below) are refused in the title, problem, context and option labels unless the explanation sits right next to them.
- **Every option was checked.** Never offer an option that has not been checked to be feasible (GC-315's approved option turned out to need about 120 resources, not 7). Each option's `preflight` says what was checked; an option that could not be checked is not offered, and the card says so in `context`.
- **Other.** Other comes with fleet-console queue item Q-116: once it ships, the page offers it on every `decide` card. Never write an option labelled Other (`option_other`); until Q-116 ships, the owner answers outside the options by setting the card to `question` with a thread entry, as today. An Other answer goes back to this card's agent, which turns it into an action. It never opens a new card: when it changes the decision itself, the agent writes a revision of this card (next rule).
- **One open card per problem.** `problem_key` names the underlying problem (for a release, or anything about one commit, the full 40-character commit, so every card about that commit shares one key). When a route fails, the agent does not raise a new, unrelated card: it writes a **revision**, a new document that keeps the first card's number with a letter (`GC-312` then `GC-312b`, `GC-312c`; a release card is the one exception, see Release cards), carries the same `problem_key`, `revision` 2, 3 ..., `supersedes` naming the card it replaces, and the failed route added to `tried`; in the same step it closes the replaced card `superseded` with an `outcome` naming the revision. An answered card is still never re-opened (Answers): the revision is a new document, and the page shows the chain as one row. Before writing a `decide` card, `query` your project's open cards for the same `problem_key`; the open sweep lists two open cards on one problem (`duplicate_problem_key`).
- **Two strikes, then re-plan.** After an approved route fails, re-plan from the goal ("ship a verified release"), not from the failed route. After **two** failed routes on one problem, stop trying workarounds and send one consolidated card that includes a hold or slip option, with a recommendation. The hook refuses a card whose `tried` has two or more entries and no hold or slip option (`two_strike`).
- **Reversible decisions are not asked (FL-36, owner page decision 2026-11-26).** FL-36's details: "Applies to two-way-door decisions. Spend, production, irreversible data operations and owner-identity items keep their current rules." So an easily reversible decision is the agent's unless it is spend (`additional-spend`) or production (`production-release`, a release card): act on the recommendation and notify (an `fyi` card, `bucket: "agent-call"`, `status: "resolved"`, with the `outcome`), and revert if the owner objects. A reversible `architecture` or `business-strategy` call is act-and-notify too; an irreversible data operation (drop, delete, truncate, destructive migration) is `reversible: false` by definition and stays a card, and so is a prod IAM write grant (outside P-11 (b)), any cross-account write grant, or a prod read-only grant that reads customer data ([[autonomy-bar]] P-11 (b)). The hook refuses a `pending` or `question` `decide` card with `reversible: true` outside those two buckets (`act_and_notify`), unless it carries a non-empty `tier3_reason` saying why it is asked anyway. When the card's title, problem, context or option labels mention IAM, a grant, a role, a permission, a credential, write access, cross-account or a principal, or a read of customer or user data in prod, the refusal is instead `reversible_grant`, which gives both paths: keep the card with `reversible: false` only if it is a prod IAM write grant outside P-11 (b), a cross-account write grant or a prod read-only grant that reads customer data; otherwise act on the recommendation and notify (FL-36). The open sweep lists each open reversible card asked only on its `tier3_reason` (`reversible card asked on tier3_reason`) so a reviewer can check it.
- **Not enforced (review and the open sweep only).** No hook can check that an Other answer never opens a new card; that the replaced card is closed `superseded` in the same step (the sweep lists a leftover duplicate); that `deadline.by` is the default's fire time when there is no outside deadline; that the agent re-planned from the goal; that a retry of the same commit runs under the same card rather than a revision; or that `preflight` and `reversible` are true.

## Plain language

Refused in the title, the problem (`summary`), `context` and option labels of a version 2 card unless the explanation sits right next to the word: a parenthesis at most two words after it, or directly after it one of "means", "meaning", "which means", "which is", "that is" or "in other words" (`jargon`). Each word is refused only in its engineering sense: `Terraform`; `state file` (also tfstate, remote state); `detach` (resources or state); `re-adopt`; `import` (Terraform import, an import block, importing resources or state); `gate` (a release, deploy, CI, merge, soak, approval or quality gate, a gate check); `SHA`; `hash` (a plan, change, commit, content or config hash); `apply` (as a noun: "the apply", "prod apply", an apply run); `plan` (a Terraform plan, a plan hash or run, a prod or staging plan of resources or changes); `IAM`; `OIDC`; `role` (a deploy, agent, IAM, AWS or CI role); `rebase`; `cherry-pick`; `idempotent`. Plain English passes: "these rules apply", "we import menus", "the stadium gate", "gated features", "the production plan for game day", "hash out pricing", "detached garages", "the access role for bar staff". A line break ends a sentence too, so a bulleted context is counted line by line. Better than explaining a word is not needing it: "set aside" for detach, "the record of what exists" for state, "the version" for a commit.

## Fields

| Field | Rule |
|---|---|
| `id` | DM-1 short form (`GC-160`), equal to the document id. The page addresses a card by its document id, so a card whose `id` said something else could not be answered or closed until fleet-console Version 37 (four weekly chores cards, 2026-11); the hook refuses a `set` or `update` that writes an `id` different from the document id (`id_mismatch`). A weekly chores card is stored under its week id (`<slug>-chores-<week>`), which is not the short form, so it carries no `id` field. A write that sends no `id` is not asked for one, so an existing mismatched card is still updated. **An existing mismatched card** (R-fleet-console-20261124-1) needs no repair to work: the page writes by document id since Version 37, and a write that sends no `id` is accepted. The open sweep lists each open one as `stored id differs from document id`, one informational line per card, a flag and never a block. Removing a stored `id` (`{"id": {"__delete__": true}}`, or `null`) is refused by the hook's short-form `id` check; whether to accept that removal narrows a hook refusal, so it is the owner's decision, in a pull request of its own. Until then leave the stored `id` and write to the card by its document id. **Never store `_docId`:** that is the page's in-memory name for the document id, and a document read from the page or a dump may carry it. The hook refuses a `set` or `update` that carries the key (`doc_id_field`); `{"_docId": {"__delete__": true}}` in an `update` removes a stored one. |
| `ask` | `decide` (Eric chooses), `do` (Eric must do or provide something), or `fyi` (no response needed). |
| `bucket` | Required on every new `decide` card (Q-76, owner 2026-11-06): one of the four Tier-3 buckets `production-release`, `additional-spend`, `architecture`, `business-strategy` ([[autonomy-bar]] Tier 3, FL-27), or `agent-call` for a card an agent writes for the record (`ask: "fyi"`, or a decision it resolved itself), never one the owner is asked to answer. Optional on `do` and `fyi` cards. The page groups decisions by it (Buckets, below). |
| `status` | `pending` on every new card: it is the one status the page lets the owner answer. The page also recognizes `waiting`, `reminder`, `upcoming`, `blocked` and `question` as open, and `resolved`, `done`, `closed`, `superseded`, `approved`, `alternative`, `deferred`, `rejected` as closed. Never `open`: that word belongs to queue, relays and local tasks, and a card written with it renders without working buttons (2026-11-05, nine cards). |
| `title` | The question itself, at most 80 characters. A `decide` card ends in `?`. |
| `summary` | The **Problem statement**. On a version 2 `decide` card, at most 4 sentences: the problem and why a decision is needed. On other cards (and cards written before version 2) at most 5 sentences of plain language: what is happening, why now, and what waits on it. Give dollars and times as concrete figures. No internal ids (task, decision, PR or backlog numbers). Required on every card, `fyi` included. |
| `context` | Version 2 `decide` card, required: at most 2 short paragraphs (separated by a blank line) and 120 words of background the owner needs to choose. Plain language, no internal ids. Evidence goes in `details`. |
| `options` | `decide` only. 2 to 3 entries on a version 2 card (2 to 4 before) `{id: "A", label, cost?, impact?, preflight}`. `label` is one sentence. Set `cost` (dollars or minutes) and `impact` (risk, delay, or what the user sees) **only when they differ between options**. Include "do nothing / wait" whenever it is a real choice, with its consequence in `impact`. When spend is involved, the cheapest workable option comes first. Never an option labelled Other (`option_other`): the page adds Other itself. |
| `preflight` | On each option of a version 2 card, required: one line saying what was checked and that the option can be done ("Checked: ..."; for a hold, "Nothing to check: holding changes nothing."). No internal ids. |
| `deadline` | Version 2 `decide` card, required: `{by, if_missed}`. `by` is a UTC time (`2026-11-27T08:17:00Z`), not already past on a new card; with no outside deadline it is when `default` fires. `if_missed` is one sentence: what happens if the owner does not decide by then. |
| `reversible` | Version 2 `decide` card, required: `true` when the decision is easily undone (a two-way door), else `false`. A `pending` or `question` card with `true` is refused unless its bucket is `additional-spend` or `production-release` or it has a `tier3_reason` (FL-36, `act_and_notify`): a reversible architecture or business-strategy call is act-and-notify. Always `false` for an irreversible data operation, a prod IAM write grant (outside P-11 (b)), any cross-account write grant and a prod read-only grant that reads customer data; a reversible card that mentions IAM, a grant, a role, a permission, a credential, write access, cross-account or a principal, or a read of customer or user data in prod, is refused with `reversible_grant`: keep the card with `reversible: false` only if it is a prod IAM write grant outside P-11 (b), a cross-account write grant or a prod read-only grant that reads customer data; otherwise act on the recommendation and notify (FL-36). |
| `problem_key` | Version 2 `decide` card, required: a stable id of the underlying problem, letters, digits and `. _ : / -` (for a release or anything about one commit, the full 40-character commit, never a short one; on a release card it equals `release.commit`). Set at creation and never updated (`problem_key_immutable`); every revision carries the same one. |
| `tried` | Version 2 `decide` card, required: the routes already attempted, one line each (`"<route>: <what happened>"`, at most 30 words, no internal ids); `[]` when none. Two or more entries require a hold or slip option (`two_strike`). |
| `revision` | Optional, a whole number from 1. A card that replaces an earlier card on the same problem is revision 2 or more, keeps the first card's number with a letter as its id (`GC-312b`), names the replaced card in `supersedes`, and has at least one `tried` entry (`revision`). Never on a release card (`release_id`, Release cards). |
| `supersedes` | Required on a revision: the document id of the card it replaces, which is closed `superseded` in the same step. Never on a release card. |
| `recommendation` | `{option: "A", why}`. `why` is one sentence. |
| `default` | `decide` only, required: `{option, after_days}`; `after_days` defaults to 7. Unanswered after `after_days`, the PM acts on `default.option` and records it as `[auto timeout]` in `decisions.md`. When any option spends money, deploys prod or is irreversible, the default is the do-nothing/wait option. Replaces `alternative` and `if_undecided`. |
| `policy` | Optional, `"P-n"` (`P-1` to `P-12`): the standing policy ([[autonomy-bar]]) under which an `fyi` item was auto-resolved. |
| `kind` | Optional. `"release"` marks a production release card (below); `"chores"` is the weekly P-9 card. |
| `release` | Required when `kind` is `"release"`; see Release cards. |
| `tier3_reason` | Optional, one sentence. Required on a new `decide` card whose title reads as a version-tag or copy approval, which P-11 makes the agent's call: it says why this one is Tier 3 anyway (for example "pricing copy"). Without it the hook refuses the card. |
| `outcome` | One sentence: what was done. Required on auto-resolved items and on closing any item. The author keeps this rule: the hook does not check `outcome`. |
| `created_at` | Real UTC per the clock rule ([[autonomy-bar]] Timestamps, FL-4): `date -u`, written within 15 minutes. The same clock rule holds for `updated_at`, `answer.decided_at` and each thread entry's `at`: the hook refuses any of them that is more than 15 minutes ahead of its own clock or is not a UTC timestamp (`clock`); a past value passes. |
| `thread` | Optional, append-only: an array of `{at, by, text}` entries ([[autonomy-bar]] Question threads; `from` is also written, and names the author on entries older than `by`). A write replaces the whole array, so `get` the card, append, and send the whole array pinned with `if_version`. The hook refuses a `thread` that is not an array of such entries (`thread`); it cannot see the stored card, so it does not catch a write that drops earlier entries. |
| `owner_action` | `do` only. At most 5 numbered `steps`, `estimate` (for example "10 min"), and `when_done` (one sentence). |
| `action_open` | `true` while an answered card still has an `owner_action` without `completed_at`; written with the answer (Answers, below). `false` only once `owner_action.completed_at` is set. |
| `details` | Optional markdown, collapsed on the page: evidence, sources, searched decisions, file, PR and run links, internal ids. Detail goes here, never in the fields above. |
| `label` | `blocker`, `action`, `later` or `fyi` (PM rule 9). `action` means the owner can act now. An `owner_action` the owner cannot act on yet (waiting on an account, an email, another project) is `later`, and its first step says what it waits for. The PM relabels it `action` when it becomes actionable. The Pending Eric tab shows only `action` and `blocker` items (owner 2026-10-25: "Whenever something isn't pending me, it shouldn't be on the pending eric tab"). |

## Examples

A consolidated card after two failed routes (a rewrite of the real card GC-316, 2026-11-26, in the version 2 format; the original asked in engineering terms and was the fifth card on one problem):

```json
{
  "id": "GC-312c", "ask": "decide", "bucket": "production-release", "label": "blocker", "status": "pending", "created_at": "2026-11-26T13:39:04Z",
  "title": "Hold release 0.5.3 and ship its changes in the next release?",
  "recommendation": {"option": "A", "why": "It changes nothing live, and option B would miss the window anyway."},
  "deadline": {"by": "2026-11-27T08:17:00Z", "if_missed": "0.5.3 misses this window and its changes ship with the next release."},
  "reversible": false,
  "summary": "Release 0.5.3 cannot be tested on staging the way you approved. Testing it there would delete about 100 live staging resources and a secret you placed by hand. Two other routes have failed, so the agent stopped looking for workarounds. Nothing has been changed.",
  "context": "Before a release goes to production, that exact version is tested on staging. In the approved version the API access feature is switched off for staging, so testing it there removes what that feature built.\n\nThe production window for 0.5.3 closes on 27 November at 08:17 UTC. Holding loses only this window: the same changes go out with the next release.",
  "options": [
    {"id": "A", "label": "Hold 0.5.3 and ship its changes in the next release from main.", "cost": "$0", "impact": "This window is missed; nothing live changes.", "preflight": "Checked: main already holds every 0.5.3 change, so the next release carries them."},
    {"id": "B", "label": "Build a new staging-only version, test it, then ask again for production.", "cost": "about 2 hours of build time", "impact": "Needs a new production approval and likely misses the window.", "preflight": "Checked: dev and staging have room for it, and it takes about 2 hours."}
  ],
  "tried": [
    "Set seven resources aside during the staging test: about 120 would need it, and their records could not be read.",
    "Test a separate check build first: it changes what production approved, so it needs a new approval anyway."
  ],
  "problem_key": "a1494acb39b204b1d9c6141cf2de85c7751a38fa",
  "revision": 3, "supersedes": "GC-312b",
  "default": {"option": "A", "after_days": 1},
  "details": "Illustrative rewrite of GC-316 (gencast). The chain GC-312 to GC-316 asked five times about one commit, a1494acb; under this format it is one card and its revisions. Staging runs 2acd9166."
}
```

A Tier-3 choice:

```json
{
  "id": "GC-160", "ask": "decide", "bucket": "additional-spend", "label": "blocker", "status": "pending", "created_at": "2026-10-17T14:02:11Z",
  "title": "Raise the prod daily spend cap from $1 to $5 per account?",
  "recommendation": {"option": "C", "why": "It stops the missed episodes and real spend so far is under $20 a month."},
  "deadline": {"by": "2026-10-24T14:02:00Z", "if_missed": "The cap stays at $1 and heavy listeners keep missing episodes."},
  "reversible": true,
  "summary": "Three paying listeners hit the $1 daily cap yesterday and got no new episode. A $5 cap covers every account seen so far. The worst case is about $150 a month if every account maxes out.",
  "context": "Each account may spend $1 a day on making audio. A full episode costs about $2, so heavy listeners hit the cap.",
  "options": [
    {"id": "A", "label": "Keep $1 and wait for more usage data.", "cost": "$0", "impact": "Heavy listeners keep missing episodes", "preflight": "Nothing to check: waiting changes nothing."},
    {"id": "B", "label": "Raise to $3.", "cost": "up to ~$90/mo", "impact": "Covers 2 of the 3 accounts", "preflight": "Checked: the cap is one setting, already changed and read back on staging."},
    {"id": "C", "label": "Raise to $5.", "cost": "up to ~$150/mo", "impact": "No missed episodes", "preflight": "Checked: the cap is one setting, already changed and read back on staging."}
  ],
  "tried": [],
  "problem_key": "listener-daily-spend-cap",
  "default": {"option": "A", "after_days": 7},
  "details": "Spend-guard counters 2026-10-16: ... (T-1135, PC-FR-01)"
}
```

An action a standing policy covered (logged, not asked):

```json
{
  "id": "OA-88", "ask": "fyi", "bucket": "agent-call", "label": "fyi", "status": "resolved", "policy": "P-2",
  "created_at": "2026-10-20T09:14:03Z",
  "title": "Ran the staging deploy for the odds refresh fix",
  "summary": "The staging deploy for the odds refresh fix ran under the Actions budget policy.",
  "outcome": "Staging deploy took 11 Actions minutes; the project is at 140 of 300 this month.",
  "details": "Run 18234; PR #212."
}
```

## Buckets (Q-76, owner 2026-11-06)

Owner, FL-27: "Only to approve production releases, additional spend, major architectural shifts, and provide business strategy context." And on the page: "Let's make sure these buckets are accurately represented in the fleet console, probably best to group decisions by them." So each `decide` card names the Tier-3 bucket it belongs to, and the page groups by it. The mapping from [[autonomy-bar]] Tier 3:

| Tier 3 item ([[autonomy-bar]]) | `bucket` |
|---|---|
| Every prod deploy or apply (a pipeline project's `kind: "release"` card; a deploy-workflow deploy outside P-7 or P-10), first public exposure, the LIVE transition | `production-release` |
| Spend outside P-4, Actions runs outside P-2 (the month's cap raise, perf and full-regression runs), new recurring spend over $1/month, cost trajectory over 110%, token spend for new automation | `additional-spend` |
| Major architectural shifts: irreversible data operations (any drop, delete, truncate or destructive migration), schema changes with cost or scale implications (a new store type, partitioning, migration of live data, a new external integration), auth-model changes, prod IAM write grants (outside P-11 (b); any cross-account write grant too, IAM by environment), prod read-only grants that read customer data (P-11 (b); the card sets `reversible: false`), and any other architecture change with cost or scale implications (new compute pattern, new database type, new workload). An additive schema change (new table, nullable column, index) is Tier 2 (FL-27 mapping ruling, 2026-11-06): decide, and list it in the digest. | `architecture` |
| Pricing and margin floor, legal/PII, brand, launch rules, a user-visible feature or flow that diverges from the spec | `business-strategy` |
| Anything else: a decision the agent made on a stated assumption (FL-27) or under a standing policy, written for the record | `agent-call` |

An item that touches two buckets takes the one the owner is really asked about: a prod release that also adds spend is `production-release`, and its spend goes in the notes. `agent-call` never sits on an owner-facing `decide` card: an agent that finds itself writing one either names the Tier-3 bucket or makes the call itself, logs it `[auto]` and writes the card `resolved` (or as an `fyi`). The hook refuses a new `decide` card without a known `bucket`, a `decide` card with `bucket: "agent-call"` and `status` `pending` or `question`, and a `kind: "release"` card whose bucket is not `production-release`. A partial `update` that sends no `bucket` is not asked for one. Cards written before Q-76 keep no `bucket`; the page infers one for them (fleet-console Q-77).

## Release cards (FL-26 A, owner 2026-11-06)

On a release-request pipeline project ([[cloud-releases]]) each production release gets one card, written as release notes. One release is one commit SHA: the decided card covers every retry of that SHA (a re-plan, a change-hash re-push after a pipeline-tool fix, a "No changes" consistency run), and a new SHA is a new card. Patch releases ask too; their notes may be one line per change. The owner's click is the only prod approval, and the card doubles as his progress update.

- `ask: "decide"`, `kind: "release"`, `bucket: "production-release"`, title `Release vX.Y.Z to production?`.
- Options exactly A `Release to production.` and B `Hold.`; `default` is B.
- `release` object, every field required:
  - `version`: semver `major.minor.patch`, the same as the title's; the plain `vX.Y.Z` tag on `commit` is pushed citing this card's id, never a separate tag card (P-11 (a)).
  - `commit`: the full 40-character SHA on `main`.
  - `notes.changes`: an array of one-line strings, user-facing changes first.
  - `risk_tier`: the soak tier, 1 to 3 ([[sprint-cadence]]).
  - `soak_evidence`: one line, the staging run id and the suite result.
  - `plan_summary`: `N add / N change / N destroy` or `No changes`, from the change summary of that commit's prod plan (below), never Terraform's raw `Plan:` line.
  - `rollback`: one line.
- Version 2 fields as on any `decide` card, with `problem_key` equal to `release.commit` (one card per commit); a retry of the same commit is not a revision, it runs under the same card.
- **A release card is never a revision (2026-12-11).** Its id is a plain number such as `GC-363`, never a letter form such as `GC-361b`, and it carries no `supersedes` and no `revision` above 1. The id is the `Release-Card` trailer and the `FLEET_PROD_RELEASE_APPROVED` value, and `git-guard.js` and the platform release gate (`release_gate.py`) accept only `<PREFIX>-<number>` there; on 2026-12-11 a lettered release card was refused at the prod push and had to be reissued. A new commit, or a new ask about a commit whose card is already answered, is a NEW numbered card: earlier attempts go in `tried`, one line each, the earlier card's id goes in `details`, and the earlier card is closed `superseded` with an `outcome` naming the new one in the same step. The hook refuses a release card whose `id` (or, on a create without `id`, document id) has a letter, or that carries `supersedes` or a `revision` other than 1 (`release_id`). It cannot see the stored card, so an `update` that adds `supersedes` without sending `kind` is caught only by review.
- `details` names the repo, the root(s), and each prod plan's change hash for this commit, one line per attempt.
- **Counts come from the change summary, never the raw `Plan:` line (2026-12-17, platform 12.91).** The count the owner approves is the change summary's `changes: <N>` (`change-summary.txt` of the prod plan run), which is what the apply re-plan applies. When the summary also has `kd1 changes: <K>` (`tools/pipeline` v1.21.1 and later; v1.21.0 is the same commit but not adoptable), the card shows that count and each `- kd1 update <address>` separately, as KD-1 Lambda environment-only updates hashed as no change, each address as a code span on its own list line (never a table cell); `plan_summary`'s change count is then the `plan:` line's "excluding" count, and the `plan:` line goes in `details`. Terraform's raw `Plan:` line is never quoted. Why: GenCast GC-376 quoted the raw 32 while 30 applied (2 were KD-1 Lambda env no-ops), 2026-12-17.
- `release.commit` and `release.version` are set when the card is created and never updated: the hook refuses any `update`, batch update or `str_replace` that carries either one (a whole `release` object included), because a different commit is a new release card; `release.notes`, the other `release` fields, `details`, `plan_run_id`, `apply_run_id`, `status`, `outcome`, `thread` and `answer` stay updatable as usual.
- A release card is changed by `update` only: the hook also refuses a `set` that carries `if_version` (a rewrite of the stored document, plain or in a batch) when its payload has `kind: "release"` or any `release.commit` or `release.version`, since a whole-document rewrite could re-point the approval with nothing to compare against.
- A hotfix that the on-call SRE session ships for a confirmed P0/P1 under P-12 has no release card ([[autonomy-bar]] P-12, [[sprint-cadence]] Hotfix path); its record is the incident file, the deployment log and the owner notice.

```json
{
  "id": "GC-245", "ask": "decide", "kind": "release", "bucket": "production-release", "label": "action", "status": "pending", "created_at": "2026-11-06T15:04:00Z",
  "title": "Release v1.4.0 to production?",
  "recommendation": {"option": "A", "why": "The soak is clean and the change carries no schema or payment risk."},
  "deadline": {"by": "2026-11-13T15:04:00Z", "if_missed": "The release holds and its changes ship with the next one."},
  "reversible": true,
  "summary": "Version 1.4.0 adds episode series with memory and fixes downloads that stalled at 99 percent. It soaked on staging for three days and every check passed. In production it adds two resources, changes one and removes none. A retry of this same commit needs no new card.",
  "context": "Rolling back means releasing 1.3.2 again through the same pipeline, which takes about ten minutes.",
  "options": [
    {"id": "A", "label": "Release to production.", "preflight": "Checked: the production change list for this commit is 2 added, 1 changed, 0 removed."},
    {"id": "B", "label": "Hold.", "preflight": "Nothing to check: holding changes nothing."}
  ],
  "tried": [],
  "problem_key": "cc70c74a9f1e2b3c4d5e6f708192a3b4c5d6e7f8",
  "default": {"option": "B", "after_days": 7},
  "release": {
    "version": "1.4.0",
    "commit": "cc70c74a9f1e2b3c4d5e6f708192a3b4c5d6e7f8",
    "notes": {"changes": ["Episode series remember earlier episodes.", "Downloads no longer stall at 99 percent.", "Pipeline module bumped to v1.2.2."]},
    "risk_tier": 2,
    "soak_evidence": "Staging run 19022 at this commit; integration suite 142 of 142 passed.",
    "plan_summary": "2 add / 1 change / 0 destroy",
    "rollback": "Release the previous tag v1.3.2 through the same pipeline."
  },
  "details": "Repo ericreilly999/gencast, root backend/terraform/envs/prod. Plan hash 1: 9b1f...; sign-off: in-scope PRs since v1.3.2 are 412, 415, 419; 412 and 415 have their own PASS records, 419 is covered by release record release-4c1d9e2a."
}
```

## Answers

- The page shows one button per option plus a one-tap **Approve recommendation**. Both write `answer.choice` as the option id (`"A"`), with `decided_by_owner: true`.
- **Other** (version 2, with fleet-console queue item Q-116): once Q-116 ships, the page offers a free-text answer on every `decide` card, written as `answer.choice: "other"` with `status: "other"` and the owner's words in `answer.note` (what the Fleet Decisions page has always written for an Other or Something else answer). Agents read `answer.note` whenever `answer.choice` is `"other"`. The card's own agent acts on it; it never opens a new card. When the words change the decision itself, the agent writes a revision of the card (One open card per problem, above).
- A chat answer is recorded the same way, with `channel: "chat"` (fleet skill, Chat decisions).
- **`action_open` (R-fleet-console-20261126-1).** When an answer is recorded with `status` `approved` or `alternative`, or with `answer.choice` `other` (`other` is a choice, not a status), on a card that has an `owner_action` object without `completed_at`, write top-level `action_open: true` in the same `update` as the answer. The Fleet Decisions page loads owed owner actions by this field. Never write `action_open: false` except on a card whose `owner_action.completed_at` is already set.
- A PM acts on the chosen option's `id`. It never re-reads the choice out of prose.
- **An answered card is never re-opened or re-used (R-fleet-console-20261116-1, coordinator decision P-8).** The page and every gate read `answer`, and only the owner writes it: no agent removes, moves or edits it, and `decision-card-validate.js` blocks every agent write to it except the coordinator's chat record. When new owner steps arise on a card that already has an `answer` (a new week's chores, follow-up steps on an approved decision), raise a NEW action card with a new id (for chores, the week id, and a letter suffix such as `-b` for a second card in the same week) and, once nothing is left for the owner on the old card, close it per the close-stale rule (PM rule 10). A chat answer the coordinator records for one step of a multi-step card does not complete the card: the PM moves the remaining steps to a new card. A pending action card that still carries an `answer` is flagged by the open sweep (`pending action card with answer present`); fix it with the new card and ask the owner to click Done on the old one (the page accepts that click from fleet-console Version 34, once published).
- A timeout is not an answer: the PM sets `status: "resolved"` with an `outcome` saying it acted on the default, and never writes `answer`.
- **No agent deletes a card.** The card, its thread and its answer are the record of what the owner was asked and approved; the hook refuses every `delete` in `decisions`, single or in a batch (`delete`). Close a card with a pinned `update` to `superseded` or `closed` and a one-sentence `outcome`.

## Writing checks

Before writing, the author checks: the title is at most 80 characters, the summary is at most 5 sentences, there are at most 4 options and each label is one sentence, the recommendation names exactly one option, a `decide` card has a `default` naming one of its options (the do-nothing/wait option when any option spends, deploys prod or is irreversible), `created_at` came from `date -u`, an auto-resolved item has `policy` and `outcome`, a closed item has an `outcome`, no internal id appears outside `details`, a release card has the shape above, a new `decide` card carries a `bucket` (never `agent-call` while the owner is asked), and a new `decide` card asking to approve a version tag or copy carries a `tier3_reason` (P-11). For a version 2 card, also: the problem is at most 4 sentences, the context at most 2 paragraphs, at most 3 options each with a `preflight` line, the `deadline`, `reversible`, `problem_key` and `tried` fields, plain language (no sentence over 25 words, no unexplained word from Plain language), no other open card on the same `problem_key`, a hold or slip option after two failed routes, and no card at all for a reversible decision that is not spend or production (FL-36: act and notify).

`hooks/decision-card-validate.js` runs on every write aimed at `decisions/*` (`db_write`, `db_write_files` and `db_str_replace` of the artifacts server, and `set`, `update`, `batch`, `str_replace` and `delete` of the older `ArtifactData`) and blocks a write that fails one of the checks below. An `update` is checked only for the fields it sends; a `set` without `if_version` is a create. A `merge` is checked as a create without `ifVersion` and as an `update` with it. What it checks, and nothing else:

- **Shape.** `ask` is `decide`, `do` or `fyi`. `id`, when sent, is the short form and equals the document id (`id_mismatch`); a removal or `null` is refused. `_docId` is never sent (`doc_id_field`), except as the removal `{"_docId": {"__delete__": true}}` in an `update`. `status` is one of the page's statuses, never `open`. `label` is one of the four, required on a new card. `policy`, when sent, reads `P-1` to `P-12`. The old fields (`body`, `alternative`, `if_undecided`, a text `recommendation`) are refused.
- **Length and wording.** The title is present, at most 80 characters, and ends in `?` on a `decide` card. The summary is present and at most 5 sentences by the page's counting rule. No internal id appears in the title, the summary, an option's `label`, `cost` or `impact`, `recommendation.why` or the `owner_action`.
- **Options.** A `decide` card has 2 to 4 options with ids `A` to `D`, each once, each label one sentence; `recommendation` is `{option, why}`, names one of the options, and `why` is one sentence; `default` is `{option, after_days}`, names one of the options, and is the do-nothing/wait option when any option spends, deploys prod or is irreversible. A `do` or `fyi` card has no options. A `do` card has `owner_action` with 1 to 5 steps, `estimate` and `when_done`.
- **Buckets, release cards, P-11.** The rules stated in Buckets and Release cards above (`release_id` included), and `tier3_reason` on a new `decide` card titled as a version-tag or copy approval.
- **Version 2 (owner 2026-11-26, FL-36).** On a new `decide` card the owner is asked to answer (any status but a closed one: a `decide` card written already `resolved` for the record is not asked for these fields), and on a full write of such a stored card that carries `problem_key` (only version 2 cards do, so the open sweep checks those and leaves older cards alone): `context` present (`context`), at most 2 paragraphs and 120 words (`context_length`); `deadline {by, if_missed}` with a UTC `by` not already past on a new card (`deadline`); `reversible` true or false (`reversible`); `problem_key` in the allowed form, never a short commit (7 to 39 hex characters), equal to `release.commit` on a release card (`problem_key`); `tried` an array of one-line entries (`tried`); a one-line `preflight` on every option (`preflight`); at most 3 options (`options_count`) and none labelled Other (`option_other`); the problem (`summary`) at most 4 sentences (`summary_length`); no unexplained word from Plain language in the title, problem, context or option labels (`jargon`); no sentence over 25 words in the problem, context, labels, the why or `deadline.if_missed` (`sentence_words`); an option whose label says hold, slip, postpone, defer, wait, do nothing or next release when `tried` has two or more entries (`two_strike`; "skip" or "no change" in an impact does not count); a revision names its `supersedes`, keeps its number and has a `tried` entry (`revision`). On any write: a `pending` or `question` `decide` card with `reversible: true` is refused unless its bucket is `additional-spend` or `production-release`, it is a release card, or it has a non-empty `tier3_reason` (`act_and_notify`, FL-36; `reversible_grant` instead when its text mentions IAM, a grant, a role, a permission, a credential, write access, cross-account or a principal, or a read of customer or user data in prod, a message with both paths), and an `update` never carries `problem_key` (`problem_key_immutable`). A partial `update` (an answer, a close, a thread entry) is checked only for the fields it sends, as before, so it is not asked for the version 2 fields; an `update` that rewrites `summary` or `options` gets the older limits, and the open sweep checks the stored card against the version 2 limits.
- **Clock.** `created_at` is UTC in the `date -u` form, and within 15 minutes of the hook's clock on a new card. `created_at`, `updated_at`, `decided_at`, `answer.decided_at` and each thread entry's `at` are refused when more than 15 minutes ahead of the hook's clock or not a UTC timestamp (`clock`). Past values pass.
- **Thread.** `thread`, when sent, is an array of objects, each with a non-empty `at`, `by` (or `from`) and `text` (or `msg`) (`thread`).
- **Answer.** Every agent write to `answer` is blocked, except the main session recording an owner chat decision (Answers, above).
- **Delete.** Every `delete` is refused (`delete`).
- **Unreadable.** A write whose document, file or target the hook cannot read is refused (`unreadable`).

The hook does not check that an auto-resolved item has a `policy` or that a closed item has an `outcome`: those two stay with the author and the reviewer. It also cannot read the stored card, so it cannot tell that a `thread` lost entries, that a `set` without `if_version` replaces an existing card (the tool refuses that itself), or that `answer.choice` names one of the card's options. A closed item written before the format existed (no `ask`) skips the card-format checks. The full list for every collection the hook covers is in [[hooks]], Page-write checks.

The page flags any open item that fails a check as **too long, needs rewrite**; the coordinator's page sweep sends flagged items back to their PM. The sweep runs the card-format checks only (`validateCard`), not `id_mismatch`, `doc_id_field`, `clock`, `thread` or `delete`, which are checks on a write. It reads the stored fields: a card with no stored `id` is not checked against its document id's form. For each open card whose stored `id` differs from its document id it prints `page · stored id differs from document id · <document id> · stored id <id> (<project>) · info only`; the other sweep lines name such a card by its stored id, so use the document id from this line when writing to it.

## Older items

Cards written before version 2 (2026-11-26) have no `problem_key`, so they keep validating under the older limits (5-sentence summary, up to 4 options, no `context`, `deadline`, `reversible`, `tried` or `preflight`); a full rewrite that adds `problem_key` makes the card version 2 and brings in every check. An open older card is answered as it is; it is not rewritten just for the format.

Documents written before 2026-10-17 keep their old fields (`body`, `recommendation` as text, `alternative`, `if_undecided`). The page falls back to them when `options` is absent. Every open item is rewritten into this format, with a `default`, at its owner PM's next session. Closed items are left as they are.
