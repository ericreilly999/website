# Artifact Formats

## .project/TODO.md

Scripts and a hook read this file, so the row shape is theirs, not a matter of taste:
`fleet/scripts/milestone-rollup.js` (milestone percentages on the page) reads a task row only as
`| [ ] | T-01 | ROLE | task | ... |` (the status box first, then the id, then the owner tag in capitals) and takes the
size from the cell that is exactly `XS`, `S`, `M`, `L` or `XL`; `fleet/scripts/audit-rollup.js` reads the same row
shape for its closed-task counts, with a narrower owner pattern (Owner, below); `hooks/agent-dispatch-gate.js` and
`scripts/lib/project_artifacts.py` find the `ID`, `Owner`, `Status` and `Depends On` columns by header name. The
template below is read by all four (tests in each script's test file parse it); a row written in another shape may
be read by some and not others.

```markdown
# TODO

> Last updated: [date] by [agent]

## Owner Key
| Tag | Agent | Updates |
|-----|-------|---------|
| `QA` | QA Engineer | QA tasks only |
| `DEV` | Application Engineer | DEV tasks only |
| `DEVOPS` | DevOps Engineer | DEVOPS tasks only |
| `PM` | Project Manager | PM tasks only |

## Status Key
| Symbol | Meaning |
|--------|---------|
| `[ ]` | Not started |
| `[~]` | In progress |
| `[x]` | Complete |
| `[!]` | Blocked — see Notes |

---

## B-001 — [Backlog item title]

| Status | ID | Owner | Task | Spec Ref | Depends On | Size | Notes |
|--------|----|-------|------|----------|------------|------|-------|
| [ ] | T-01 | QA | Write tests for [feature] | FR-01 | - | S | Journeys: [ids] |
| [ ] | T-02 | DEV | Implement [feature] | FR-01 | T-01 | M | Journeys: [ids]. Must pass T-01 tests |
| [ ] | T-03 | DEVOPS | Provision [infrastructure] | NFR-01 | - | S | Can run in parallel with T-01 |
| [ ] | T-04 | QA | Live validation of [feature] | FR-01 | T-02, T-03 | S | Journeys: [ids]. Run against dev once T-02 is deployed there |

---

## B-002 — [Next backlog item]
...
```

**What the columns carry:**
- **Status** is the first column and holds only the box. `project_artifacts.py` reads the first table in the file
  whose header row has a cell containing "status", so no table above the task table may have one (the Owner Key's
  third column is headed `Updates` for that reason), and it does not read a second task table further down.
- **ID** is `T-NN` (a letter suffix is allowed: `T-12a`). No other id kind goes in `ID` or `Depends On`.
- **Owner** is one tag from the Owner Key, in capitals. The split tags the Requirement Analyst definition allows
  (`FRONTEND-DEV`, `BACKEND-DEV`) are read by `milestone-rollup.js`, the dispatch gate and `project_artifacts.py`, but
  not by `audit-rollup.js`, whose row pattern takes the owner as `[A-Z/]+` with no hyphen: a row with a hyphenated tag
  is missing from its closed-task counts. The template uses only tags every reader takes.
- **Size** is the complexity estimate: `S`, `M` or `L` (`XS` and `XL` are read too). A row with no size counts as `M`.
- **Notes** names the journeys the task covers, then anything else.
- **Milestone.** Every task carries one (FL-10). A task takes it from its backlog item: the `## B-NNN` heading it sits
  under, or a `B-NNN` in its Task text. A task with no backlog item carries the milestone in its Task text as `[M1]`.
  A task with neither is counted as unassigned by `milestone-rollup.js`.

**Ownership rules — strictly enforced:**
- The `Owner` column is set by the Requirement Analyst and never changed
- Each agent reads .project/TODO.md and filters to tasks where `Owner` matches their role
- An agent **only updates the `Status` column**, and **only on tasks they own**
- An agent must never touch a row owned by another agent
- Never delete rows — mark `[x]` when complete, preserve the history

**Dependency rules:**
- `Depends On: -` (a plain hyphen) means the task can start immediately. Not an em dash: `project_artifacts.py` drops only `-`, `none` and `n/a`, and reads `—` as a dependency id, so `select` never offers the row
- `Depends On: T-XX` means T-XX must be `[x]` before this task starts
- Multiple dependencies (e.g. `T-02, T-03`) mean ALL listed tasks must be `[x]`
- Only `T-NN` ids are read. A deploy is not a row id: say it in Notes ("once T-02 is deployed to dev")
- Tasks with no shared dependencies and no conflicting writes can run in parallel — the Project Manager identifies and coordinates these

**TDD ordering — always:**
- Every DEV task depends on its QA test-writing task
- QA live-validation tasks depend on both DEV completion and deployment

---

## .project/decisions.md

```markdown
# Decisions Log

> Maintained by Requirement Analyst. Append only — never edit past entries.

---

## [YYYY-MM-DD] [Decision Title]

- **Decision**: [What was decided, stated clearly and concisely]
- **Made by**: [human / requirement-analyst / project-manager]
- **Rationale**: [Why this was the right call]
- **Alternatives considered**: [What else was on the table and why it was rejected]
- **Consequences**: [What this means going forward]

---
```

**Rules:**
- Append only. Past decisions are immutable.
- Log every significant choice: tech stack, scope changes, architecture, accepted tradeoffs
- Log in the moment — not retroactively
- If a decision is revisited, add a new entry referencing the original; do not edit the original
