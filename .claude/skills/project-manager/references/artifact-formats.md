# Artifact Formats — Project Manager

## README.md

Required at repo root. Created at Stage 0. Use this template — fill in what is known and leave clearly-marked placeholders for unknowns. Every section is required; omit only sections that genuinely do not apply (e.g. no API for a pure CLI tool).

```markdown
# [Project Name]

[One paragraph: what this project is and what problem it solves.]

---

## How it works

[Architecture diagram (ASCII or Mermaid) or numbered step-list of the main request/data flow.
Include every major component: client, API layer, compute, AI/ML services, data stores.]

---

## Repository structure

\`\`\`
project-root/
├── src/              # [description]
├── scripts/          # [description]
├── terraform/        # [description]
└── .github/
    └── workflows/    # [description]
\`\`\`

---

## First-time setup

[Step-by-step instructions: prerequisites, clone, dependencies, env files, secrets, infrastructure bootstrap.]

---

## Day-to-day workflow

[The steps a typical contributor follows for the main development loop.
Numbered list. Include exact commands.]

---

## API reference

[Only if the project exposes an API. List every route.]

| Method | Path | Auth | Description |
|--------|------|------|-------------|
| `GET` | `/health` | None | [description] |

---

## CI/CD

[Describe every workflow file, what triggers it, and what it does.
Include the deploy pipeline steps in sequence.]

| Workflow | Triggers | Jobs |
|----------|----------|------|
| `ci.yml` | [trigger] | [jobs] |

---

## Branching policy

[Branch naming convention, PR requirement, any hooks or tooling that enforces the policy.]

---

## Environments

| Environment | Status | Endpoint | Config notes |
|-------------|--------|----------|--------------|
| dev | [status] | [URL or —] | [mock mode, live mode, etc.] |
| staging | [status] | [URL or —] | |
| prod | [status] | [URL or —] | |

---

## Configuration reference

[Every env var, secret, and config file the application reads. Group by where it is set.]

### [config file or environment name]

| Variable | Description |
|----------|-------------|
| `VAR_NAME` | [what it does, where to get the value] |

---

## Scripts reference

| Script | Description |
|--------|-------------|
| `scripts/foo.ps1` | [what it does, when to run it] |

---

## Known limitations

- [Limitation 1]
- [Limitation 2]

---

## External links

- [Service name / purpose]: [URL]
```

**Rules:**
- No emojis unless the human explicitly requests them
- Keep sections tight — no padding prose
- All endpoint URLs, env var names, and route paths must be read from the actual code/config — never guessed
- Resolve placeholder text as soon as the information is known
- Remove a known limitation as soon as it is resolved

---

## .project/workflow-state.md

This is the single source of truth for where the project is in the workflow at any moment.

```markdown
# Workflow State

> Last updated: [date] by Project Manager

## Project
**Name**: [project name]  
**Route-to-live**: dev → staging → prod (sprint-cadence.md) · **LIVE**: [date | pre-LIVE]  
**Started**: [date]

---

## Current Stage

**Stage**: [0: Kickoff | 1: Test Writing | 2: Development | 3: Docs + Review + Merge | 4: Deploy Dev + Staging | 5: QA + Verifier on Staging]  
**Status**: In Progress | Blocked | Awaiting Human Input | Complete  
**Active agent**: [which agent is currently working]  
**Started**: [date]

---

## Gate Status

| Gate | Required | Status |
|------|----------|--------|
| Spec complete + .project/TODO.md written | Stage 0 → 1 | ✅ / ⏳ / ❌ |
| All QA test-writing tasks complete | Stage 1 → 2 | ✅ / ⏳ / ❌ |
| All DEV tasks complete, PR opened against main | Stage 2 → 3 | ✅ / ⏳ / ❌ |
| PR reviewed and merged, docs in the same commit set | Stage 3 → 4 | ✅ / ⏳ / ❌ |
| Dev and staging live + smoke tests pass | Stage 4 → 5 | ✅ / ⏳ / ❌ |
| QA live validation on staging (.project/test-signoff.md) | Stage 5 | ✅ / ⏳ / ❌ |
| Verifier sign-off (`.project/verification/<PR>.md` result: PASS) | Stage 5 | ✅ / ⏳ / ❌ |
| **Prod release (post-LIVE): the decided release card for the commit, always on a release-request pipeline project; on a deploy-workflow project a P-7 or P-10 auto item only where that policy's own conditions hold (autonomy-bar.md), otherwise the release card** | Prod deploy | ✅ / ⏳ / ❌ |

---

## Next Action
[Exactly what happens next and which agent does it]

---

## Active Blockers
[Any current blockers with owner and resolution status, or "None"]
```

---

## .project/project-status.md

Human-facing. Plain language. No internal workflow jargon.

```markdown
# Project Status

> Last updated: [date]

## Summary
[One paragraph: where things stand right now]

## What We Just Completed
- [date] — [description]

## What's In Progress
[What is actively being worked on]

## What's Coming Next
[Next 1-2 things on the horizon]

## Blockers
| Blocker | Impact | Owner | Status |
|---------|--------|-------|--------|
| [description] | High / Med / Low | [agent or human] | Active / Resolved |

## Risks
| Risk | Likelihood | Impact | Mitigation |
|------|-----------|--------|------------|
| [description] | H/M/L | H/M/L | [what we're doing about it] |
```
