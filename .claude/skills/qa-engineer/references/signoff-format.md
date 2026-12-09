# .project/test-signoff.md Format

Append a new entry after every test cycle. Never edit past entries.

The Cleanup section records every payment-provider session the cycle created (test or live) by id, even when
its account was deleted afterwards: a later reconcile reads the provider's records, not the app's. (GenCast
2026-11-08: a staging reconcile failed on 19 paid test top-ups whose accounts QA cleanup had removed; no cycle
had recorded the session ids, so the reconcile window was chosen on the false premise that nothing was bought.)

---

```markdown
# Test Sign-off Log

> Maintained by QA Engineer. Append only.

---

## Cycle [N] — [YYYY-MM-DD]

**Environment**: dev | staging | production  
**URL**: [live URL tested against]  
**Version / Commit**: [hash or tag]  
**Live validation**: ✅ GREEN | ❌ RED  

---

### Results Summary

| Test Type | Total | Passed | Failed | Skipped |
|-----------|-------|--------|--------|---------|
| Unit / Integration | | | | |
| API | | | | |
| Browser | | | | |
| Mobile | | | | |
| **Total** | | | | |

**Regression suite**: ✅ Clean | ❌ [N] regressions found

---

### Functionality Validated

| Feature | Spec Ref | Result | Notes |
|---------|----------|--------|-------|
| [Feature name] | FR-01 | ✅ Pass | |
| [Feature name] | FR-02 | ❌ Fail | [description] |

---

### Failures & Issues

| ID | Severity | Description | Assigned To |
|----|----------|-------------|-------------|
| QA-001 | Critical | [description] | Application Engineer |
| QA-002 | High | [description] | DevOps Engineer |

**Severity:**
- **Critical**: Blocks the verifier hand-off. Must resolve before promotion.
- **High**: Should resolve before promotion.
- **Low**: Can defer to next cycle.

---

### Browsers / Devices Tested
- [ ] Desktop Chrome
- [ ] Desktop Firefox  
- [ ] Desktop Safari
- [ ] Tablet viewport
- [ ] Mobile viewport
- [ ] [Other if applicable]

---

### Cleanup

**Test accounts created**: [emails or ids, or none]  
**Test accounts deleted**: [emails or ids, or none]  
**Payment sessions created**: [provider session ids, e.g. Stripe cs_test_ / cs_live_, or none]  
**Other test data left in place**: [what and where, or none]  

> Record every payment-provider session by id, test or live, even when its account was deleted afterwards.

---

### Live validation result

**Status**: ✅ GREEN (ready for the verifier) | ❌ RED  
**Date**: [date]  
**Notes**: [Conditions, caveats, or "All clear"]

> If RED: do not hand off to the verifier or promote this build. Resolve all Critical issues and re-run full cycle.

---
```
