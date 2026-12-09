# .project/deployment-log.md Format

Append only. Never edit past entries. Write each entry when the run happens, not at session close.

The log is a record for people and later sessions. It is never the evidence for a release-smoke read-back: those
quote a command's output or the pipeline's run record (`.claude/docs/agent-conventions/verification-checks.md`,
Release smoke read-backs).

---

```markdown
# Deployment Log

> Maintained by DevOps Engineer. Append only. The on-call SRE session appends one line per incident action (P-12).

---

## [YYYY-MM-DD HH:MM UTC] Deploy to [dev | staging | production]

**Commit**: [full sha deployed]  
**Tag**: [none | vX.Y.Z — post-LIVE prod only; cut on the release card's commit, an artifact and never the trigger]  
**Triggered by**: [push to main (dev, path-filtered) | `workflow_dispatch` with the commit or tag as input | release request `release/<env>/<sha>`]  
**Run**: [workflow run id] [release-request pipeline: root, mode, the request commit, the change hash]  
**Approval**: [dev: none | staging: P-2, or the dev suite run id at the same commit | prod: the release card id and its `decided_at`, or the P-7 / P-10 auto item id | hotfix: `P-12` and the incident file]  
**Requested by**: [agent or person]  
**Status**: ✅ Success | ❌ Failed | ⚠️ Degraded  

**Changes deployed:**
- [PR #N / T-XX] [brief description of what this contains]
- In-scope PRs (a P-7 prod deploy, which has no release card, lists every one with the form covering it): [#N: sign-off record at its merge sha | covered by release record `release-<sha8>`]

**Data steps**: [line 1 of `release-data-steps.js --from <last released sha> --to <sha> --format md`, as printed, for example `Data steps in 2d3b65f..5abe12a: none`]
- [a line that ends ` (caveats: N; see below)`: paste the full output here. Under it, one line per caveat (every line counted in N): for a test-directory exclusion, your own line quoting each excluded path and confirming it is a test file; for any other caveat, the verifier's line quoted from its sign-off record, or `waiting on the verifier` until that record carries it. A line under `Note:` needs no answer]
- [per listed step: the run or task that applied it, and its id]

**Release smoke:**
- handler-import-smoke: pass | fail | not run ([reason])
- iam-simulate: pass | fail | not run ([reason])
- env-leak-scan: pass | fail | not run ([reason])
- Served commit read-back: [the command or run id, and the commit it showed]
- Data store read-back: [the command or run id, and what it showed | `n/a`, quoting a `none` Data steps line that has no caveats suffix | `n/a (caveats answered: N)`, with each excluded path and its answer directly under this row; yours to write on your own answers only when every caveat is a test-directory exclusion | `not run: <reason>`, which is what the row reads for any other caveat until the verifier's record answers it]
- Notes: [any observations]

**Rollback plan:**
- Rollback to version: [last known-good commit or tag]
- Method: [re-run the deploy pipeline at that version]. A rollback whose plan shows a destroy or replace, or that deletes data, is not run: it is an owner card first.

**Issues:** [None | description]

---

## [YYYY-MM-DD HH:MM UTC] Rollback on [dev | staging | production]

**Rolled back from**: [version]  
**Rolled back to**: [version]  
**Run**: [workflow run id]  
**Reason**: [what triggered the rollback]  
**Status**: ✅ Complete | ❌ Failed  
**Post-rollback smoke test**: Pass / Fail  

---

## [YYYY-MM-DD HH:MM UTC] Incident action on [environment] (P-12)

[action taken] · [commit or run id] · `P-12` · [`.project/incidents/<date>-<alarm>.md`]

---

## [YYYY-MM-DD HH:MM UTC] Out-of-band change on [environment]

[what was changed by hand, console or workstation CLI, and why], written at the time it is made.

---
```

Where each field comes from: the per-run fields and the data steps line, `.claude/docs/agent-conventions/cloud-releases.md`
Record and clean up; release smoke and the two read-backs, the DevOps definition (Engineering standards) and
`verification-checks.md`; the in-scope PR list, Pipeline 4 step 2; the P-12 line, the SRE definition On-call mode step 6;
the out-of-band line, standard IAC-10.
