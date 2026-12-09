# Artifact Rules

Project artifacts and their owners. Every SDLC agent must know which files it owns and which it must not touch.

> **Fleet-dashboarded projects** (see [[linear]]): no change to this table — `.project/TODO.md` and `.project/backlog.md` are always created and owned exactly as below. Linear only adds epic-level status issues on top; the PM keeps those current as an addition to its normal duties, not a replacement for any row here.

## Ownership table

| File | Owner | Other agents |
|---|---|---|
| `.project/TODO.md` | Requirement Analyst (creates and revises) | All agents update **status column only** for their own rows |
| `.project/backlog.md` | Requirement Analyst (creates items) | PM curates ordering at retro; any agent appends follow-ups to bottom. See [[backlog]]. |
| `.project/workflow-state.md` | Project Manager | Read-only |
| `.project/project-status.md` | Project Manager | Read-only |
| `.project/decisions.md` | Requirement Analyst (append-only) | PM appends approval citations, `[auto P-n]` and `[auto timeout]` lines; others read-only |
| `.project/test-signoff.md` | QA Engineer | Read-only |
| `.project/deployment-log.md` | DevOps Engineer; the on-call SRE session appends one line per incident action (P-12) | Read-only |
| `.project/incidents/<date>-<alarm>.md` | SRE Engineer (on-call mode writes one per confirmed P0/P1: classification, every action, owner notice, post-incident review) | Read-only; PM checks the review lands within 48 hours |
| `.project/ledger.jsonl` | PM (event lines); ledger hook (usage lines) | Read-only; never typed usage |
| `.project/verification/<PR>.md`, `.project/verification/release-<sha8>.md` | Verifier (writes), PM (commits) | Read-only |
| `.project/checks.json` | DevOps (`envLeak`, `handlers`, `iam`) and QA (`ux`), by PR | Read-only for the verifier |
| `.project/ux-calibration/` | Owner (grades) | Verifier reads |
| `.claude/review-checklist.md` *(optional)* | The project, by PR; never vendored or touched by `sync-project-definitions.js` | The code-reviewer reads it from the PR's base branch and applies each bullet or numbered item as a checklist entry, quoting it when it applies. See the code-reviewer skill, "Project checklist". |
| `.project/sprints/sprint-NN.md` | Project Manager | Read-only. Template from [[sprint-checklist]]. |
| `.project/sprints/digest-YYYY-MM-DD.md` | Project Manager | Read-only. Template from [[weekly-digest]]. |
| `lessons-learned.md` (project root) | Append-only by any agent | PM records `Enforced by` / `Recurrences`. See [[lessons-learned]]. |
| `spec/` | Requirement Analyst | Read-only |
| `docs/adr/` | Architecture Agent | Read-only |
| `docs/api/`, `docs/`, `README.md` | Documentation Agent | Read-only |
| `project-status/cost-summary.md` and dated reports | Cost Analyzer | Read-only |
| `project-status/*.pptx` | Project Manager | Read-only |

> **Decision-reversal gate.** A PR whose code reverses, supersedes, or contradicts a logged decision (`.project/decisions.md`) or ADR (`docs/adr/`) MUST land the superseding decision/ADR + the matching spec update in the same merge (CR-enforced — see [[code-reviewer]] "Decision-reversal gate").

> **Out-of-band mutation trace.** Any manual/console/workstation-CLI infrastructure mutation made outside a tracked deploy pipeline gets a written trace **at mutation time** — a `.project/deployment-log.md` line or a comment on the relevant work-item. CloudTrail (or the cloud provider's audit log) is the backstop, not the record; without a written note a later session can't tell "already done" from "a deliberately different posture." See [[devops-engineer]] "Every out-of-band mutation gets a written trace."

## Incident severity (P0 classification)

The SRE Engineer classifies every incident before anything acts on it. It is **confirmed** only with evidence (a firing alarm, an error-rate or health-check reading, a reproduced failure), never on a report alone.

| Severity | Meaning | Path |
|---|---|---|
| P0 | Complete outage, data loss or corruption, security exposure, or revenue-blocking failure | On-call mode, P-12 ([[sprint-cadence]] Hotfix path) |
| P1 | Major degradation, or data at risk | On-call mode, P-12 |
| P2 | Partial failure with a workaround | Normal pipeline path, release card included |
| P3 | Minor, no user impact yet | Normal pipeline path, backlog |

Data corrupted or lost is P0 whatever the other symptoms. If unsure between two levels, pick the higher one and say why in the incident file.

## TODO.md status conventions

Engineers update only the **status column** of their own rows. Never edit task descriptions, acceptance criteria, or other agents' tasks.

| When | Update |
|---|---|
| Starting a task | `[ ]` → `[~]` |
| Completing a task | `[~]` → `[x]` |
| Blocked | `[~]` → `[!]` + one-line note in Notes column |

If a task is blocked on infra, CI/CD, or anything outside your domain: mark `[!]`, leave a note, surface to PM. Do not attempt to fix it yourself.

## Selection rules

Only pick up a task if **all** are true:
- `Owner` matches your role
- `Status` is `[ ]`
- Every entry in `Depends On` is `[x]`
- For engineering tasks: the corresponding QA test-writing task is `[x]`

Do not touch tasks owned by other agents.
