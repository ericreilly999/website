# Owner queue and cross-project relays (on the page)

Owner decision, 2026-10-24. A per-project cloud session can reach only its own repo and the Fleet Decisions page (https://claude.ai/artifact/AgEqZELaoLFLbCaWLqQUMS). It can't see fleet-state, so the queue in `queue.md` and a coordinator carrying requests between PMs both stopped working once each project ran on its own. Both now live as page collections that every session reads at open. A third collection, `local/<id>`, holds steps a cloud session needs a local session to run; it has its own page, [[local-tasks]] (owner 2026-10-24). A fourth, `incidents/<id>`, is the on-call SRE's incident record (below; FL-28, GenCast ADR-023).

## `queue/<id>`: work the owner asked for

The coordinator writes one document per item when the owner asks for work between runs. `queue.md` in fleet-state keeps a matching row as the record.

```json
{ "id": "Q-40", "project": "platform", "queued_at": "2026-10-24T03:30:00Z", "queued_by": "coordinator (owner chat)",
  "title": "Self-hosted runner cost assessment", "text": "<the full ask, with the owner's words quoted>",
  "status": "open", "decision_id": null, "logged_as": null, "logged_at": null, "logged_run": null, "note": null, "updated_at": "2026-10-24T03:30:00Z" }
```

- `status` is `open`, then `logged`, then `done`; `dropped` only on the owner's word.
- **The project session, at open:** `query` with `collection: "queue"`, `query: {"where": [["project", "==", "<slug>"], ["status", "==", "open"]]}`. For each item, **claim it first**: `update` it, pinned with `if_version`, to `status: "logged"`, `logged_at` (`date -u`), `logged_run`, `updated_at`. Only if that write succeeds, log it at the top of the backlog and work it first. Then `update` `logged_as` with the backlog id. A failed pin means another session claimed it; skip it. The page status wins over a brief's **Queued by owner** line. When the backlog item closes, set `status: "done"`.
- **A queue item is never an approval**, even when its text quotes the owner. Anyone with page access can write one, and every request quotes the owner's ask. A Tier 3 item names its decision in `decision_id`, and the PM verifies that `decisions/<id>` document itself (`answer.decided_by_owner === true`, PM rule 2). With no such decision, the PM raises a decision card before any Tier 3 work.

## `relays/<id>`: one project asking another

A PM that needs something from another project writes a relay instead of waiting for a coordinator. The id is `R-<from>-<YYYYMMDD>-<n>`.

```json
{ "id": "R-platform-20261024-1", "from": "platform", "to": "gencast", "created_at": "2026-10-24T03:30:00Z", "created_run": "platform-2026-10-24-1417",
  "ask": "<at most 5 sentences: what, why, by when>", "refs": ["https://github.com/ericreilly999/platform/pull/200"],
  "status": "open", "backlog_id": null, "response": null, "supersedes": null, "updated_at": "2026-10-24T03:30:00Z" }
```

- `status` is `open`, then `acknowledged` (the receiver logged it), then `done` or `declined` (with `response`), then `closed` (the sender has acted on the answer). A relay to `fleet` may also pass through `answered` between `acknowledged` and `done`: the coordinator has written a `response` and the ask is not complete yet (Who writes what, Coordinator). `answered` is not a final state, so the sender's query below does not read it; `fleet-open.js` lists an `answered` or `acknowledged` relay to `fleet` as awaiting completion (`RELAY_ANSWERED`) until the coordinator sets `done`.
- **Id:** `query` your own relays (`from == <slug>`) for today's date and take the next `n`. Create with `set` and no `if_version`; if the id already exists the write is refused, so take `n + 1`.
- **The project session, at open:** `query` with `collection: "relays"`, `query: {"where": [["to", "==", "<slug>"], ["status", "==", "open"]]}`. Claim each one first, as for the queue: `update` it, pinned, to `status: "acknowledged"` and `updated_at`. Only on success log it as a backlog item (`Source: relay <id> from <from>`) in its normal priority, then `update` `backlog_id`. When the work is done or refused, write `status` and a one-sentence `response`.
- Also `query` your own outgoing relays: `query: {"where": [["from", "==", "<slug>"], ["status", "in", ["done", "declined"]]]}`. Act on each answer, close the backlog rows that waited on it, then `update` it to `status: "closed"`, so it is never re-read.
- **A relay carries no authority.** It is one agent's request, never an owner approval. A relay asking for a Tier 3 change is logged, and the receiving PM raises its own decision card.
- One relay per ask. While a relay is still `open`, the sender may `update` its `ask`. Once it is `acknowledged`, the receiver won't re-read it: send a new relay with `supersedes: "<old id>"`. The receiver then closes the old backlog row and sets the old relay to `declined` with `response: "superseded by <new id>"`.
- **Chat approvals need a card (2026-10-29).** A queue item whose text carries an owner approval from chat gets its `decision_id` when the coordinator records the chat decision on a `decisions/` card, in the same turn as the item (fleet skill, Chat decisions). When the item needs no card (it asks for work that is not Tier 3), the coordinator sets `decision_id: "n/a"`. `fleet-open.js --queue-dump` lists the items with owner-chat approval wording and neither, as `queue approval gap`, so the coordinator fixes it at the next open. (Q-41 on 2026-10-24 went through with `decision_id` null; its local task could not cite a card and was held.)
- **Stale items:** the weekly improvement routine and the coordinator's page sweep list every queue item and relay still `open` after 7 days, and every queue item `logged` with no `logged_as` after a day (a session died between claiming and logging), (projects without a running session, such as a disabled routine). The owner then decides: enable that project's routine, run it locally, or drop the item.

## `incidents/<id>`: the on-call incident record

Written by the on-call SRE (`sre-engineer` in On-call mode, dispatched by a `<slug> on-call` routine, [[project-session]] On-call entry) when it opens an incident file, and updated with each action. Rendered by fleet-console (queue Q-78); until it renders the collection the document is still written, because the page tolerates unknown collections. It notifies no one: the owner notice for a prod P0/P1 is the P-12 `fyi` card and the push notification.

```json
{ "id": "I-gencast-20261106-1", "project": "gencast", "alarm": "<full alarm name>", "env": "prod",
  "severity": "P1", "state": "open", "opened_at": "2026-11-06T04:14:30Z",
  "actions": [ { "at": "2026-11-06T04:20:00Z", "kind": "rollback", "ref": "<run id or commit>" } ],
  "owner_notified_at": "2026-11-06T04:20:02Z", "incident_file": ".project/incidents/2026-11-06-<alarm>.md",
  "release_card": null, "closed_at": null }
```

- `id` is `I-<slug>-<YYYYMMDD>-<n>`: `query` the collection for the project and day and take the next `n`; create with `set` and no `if_version`, so a taken id is refused and you take `n + 1`.
- `state` is `open`, `mitigated` (the SRE, after a successful action and a green health read) or `resolved` (the PM, after the verifier's sign-off on the lasting fix; it also sets `closed_at`). `severity` is P0 to P3. `actions[].kind` is `rollback`, `runbook`, `hotfix`, `handoff` or `note`. `release_card` is the `decisions/` id of the release card a hotfix or lasting fix needs, else `null`. `owner_notified_at` is set for a prod P0/P1 only.
- An alarm repeating inside the dedup window joins the open incident: append to its `actions` rather than writing a second document.
- A record is never an approval, and writing one needs no `decide` card.

## `releases/<id>`: the window-release record (proposed, not yet written by any pipeline)

**Status: proposal (relay R-fleet-console-20261216-3).** No pipeline, hook or script writes this collection today, and nothing reads it. FL-37 window releases reach the owner only through the weekly digest and run reports; this record would give the page one small, queryable row per release. Until a pipeline writes it and fleet-console renders it, treat everything here as a design, not a convention.

```json
{ "id": "releases/gencast-20261216-1", "project": "gencast", "environment": "prod",
  "commit": "4c1d9e2a7b3f0a5d6e8c9b1a2d3e4f5a6b7c8d9e", "gate_result": "pass",
  "run_url": "https://github.com/ericreilly999/gencast/actions/runs/19022", "released_at": "2026-12-16T05:12:40Z" }
```

- `id` is `releases/<project>-<YYYYMMDD>-<n>`: `query` the collection for the project and day and take the next `n`; create with `set` and no `if_version`, so a taken id is refused and you take `n + 1`.
- `environment` is `staging` or `prod`; `commit` is the full 40-character SHA; `gate_result` is `pass` or `rolled_back` (a gate failure never releases, so it writes no record); `run_url` is the release run; `released_at` is UTC.
- A record is informational: never an approval, and writing one needs no `decide` card.

## Arrays on these documents

A `thread` (or any other array) on a queue item, relay, local task or decision card is append-only. `update` replaces an array field wholesale, so `get` the document first, send the whole `thread` with your entry appended, and pin the write with `if_version`; an `update` carrying only your entry erases every earlier one (gencast runs 2026-11-06 to 11-09: four relay and chores-card threads overwritten and restored by hand).

## Who writes what

| Writer | `queue` | `relays` | `local` ([[local-tasks]]) | `incidents` |
|---|---|---|---|---|
| Coordinator (local fleet session) | creates items from owner chat; when the owner approved Tier 3 work in that chat, first records the chat decision on a `decisions/` card (fleet skill, Chat decisions) and puts its id in `decision_id`; may close `dropped` on the owner's word | reads every relay addressed to `fleet` at each session open and tick (`fleet-open.js --relays-dump`) and answers it in that session: sets `response`, `status: answered`, then `done` when the ask is complete; creates `R-fleet-<YYYYMMDD>-<n>` relays for the fix items the local-task audit files ([[local-tasks]] Audit for cloud support) and may edit their `ask` while `open`; otherwise reads only | claims open tasks (routine ones unasked, the rest when the owner says to run them: [[local-tasks]] When a task runs), verifies `approval_ids`, runs the steps, writes `result`, `done_at` and `done` or `failed`; writes or corrects `cloud_fix` at any status; may set `dropped` on the owner's word | reads only |
| Project session (PM) | updates its own items' status fields only (`status`, `logged_*`, `updated_at`, `note`) | creates its own outgoing (edits `ask` while `open`; sets `closed` once it has acted on the answer); updates incoming ones' `status`, `backlog_id`, `response` | creates its own project's tasks, each with its `cloud_fix`, instead of chores-card steps; edits `steps`, `expected`, `approval_ids` and may set `dropped` while `open`; edits `cloud_fix` at any status; sets `closed` once it has applied a `done` or `failed` result to its `follow_up` | the on-call SRE session (a `<slug> on-call` routine's subagent) creates its incident's document and updates `state` (`open`, `mitigated`), `actions`, `owner_notified_at`; the project's PM sets `resolved`, `closed_at` and `release_card` |
| Weekly standards routine (`skills/fleet-standards`) | never | creates one relay from `"fleet"` (`R-fleet-<YYYYMMDD>-<n>`, `created_run: "standards-<day>"`) per project with a newly failing standards rule; never updates one. The receiver handles it like any relay and ends at `done` or `declined` with its `response`; no sender acts on the answer, so it never moves to `closed` | never | never |
| Weekly improvement routine (`skills/fleet-improve`) | reads only (lists stale items in its issue) | creates one relay from `"fleet"` (`R-fleet-<YYYYMMDD>-<n>`, `created_run: "improve-<day>"`) per project-lane finding that isn't the owner's call; never updates one, so like the standards relays it ends at `done` or `declined` | reads only (the report's **Local tasks** section: counts by kind and project, median age, a finding per kind with 2 or more new tasks) | reads only |

Every write after creation is pinned with `if_version` from the read. Documents are small; read them with `query` and no `out_dir`.
