# Spec: LLC name in the main-site footer

**Status:** Approved by the owner (WS-19 option A); implementation in PR 75
**Revision:** 1.1 (2026-12-23, B-UI-01: the place text is the same on every page)
**Author:** Requirement Analyst
**Date:** 2026-12-09
**Run:** website-2026-12-09-2000
**Source:** owner decision WS-19 (option A, decided_by_owner true, recorded 2026-12-09T18:28:46Z), queue item Q-128; `.project/decisions.md` entry of 2026-12-09
**Tasks:** T-07 (QA, RED tests), T-08 (DEV, footer line); PR 75
**Amends:** `spec/website-0.3.0.md` WS3-AC-37 (rev 1.1). This narrows the 2026-10-18 "White Glove removed everywhere" decision for one exact string in one place.

## 1. Why

Apple Developer Program enrollment for the GenCast app needs an organisation website that names the legal entity. The main site therefore names "White Glove Integrated Solutions LLC" as the copyright holder in its footer.

## 2. Scope

- In: the first footer `<div>` (the `©` line) of the six main-site pages that carry the shared `<footer>`: `/`, `/about`, `/projects`, `/contact`, `/links`, `/privacy`.
- Out: `prompted.ericreilly.com`; any other mention of "White Glove" (hero, body copy, hero variant copy, titles, meta), which stays banned under WS3-AC-37; the `made in tampa, fl` versus `tampa, fl` difference between pages (cosmetic; done separately on 2026-12-23, B-UI-01).

## 3. Requirement

- **LLC-FR-01** The first footer `<div>` on each of the six pages shall read `© <year> White Glove Integrated Solutions LLC · eric reilly · made in tampa, fl`, where `<year>` is the existing script-filled `<span id="year">`, the `·` separators use the existing `<span class="accent">·</span>` markup, and the name is static HTML (not inserted by script). Wording chosen by the PM ([auto], decisions 2026-12-09): the owner asked to add the name, not to replace his own.

## 4. User journeys

Journey: Enrollment reviewer checks the organisation website
Platform: web
User type: Apple Developer Program reviewer (or any visitor checking who runs the site)
Entry point: opens `https://ericreilly.com/` from the enrollment form
Pre-conditions: v0.3.x with T-08 deployed
Steps:
  1. Loads `/` → page renders; footer `©` line names "White Glove Integrated Solutions LLC".
  2. Opens `/about`, `/projects`, `/contact`, `/links` or `/privacy` → same footer line on each.
Exit (success): the LLC name is legible on every page.
Failure modes:
  - JavaScript disabled or blocked → the name still shows (static HTML); only the year span is empty.
  - Light theme selected → name meets 4.5:1 contrast.
Key data dependencies: none.
QA priority: P1

Journey: Phone visitor reads the footer
Platform: web, 375px
User type: visitor on a phone
Entry point: any of the six pages
Pre-conditions: none
Steps:
  1. Scrolls to the footer → the `©` line wraps inside the footer with no horizontal page scroll and no clipped text, in dark and light theme.
Exit (success): name and footer links all visible.
Failure modes:
  - Long line at 375px → wraps (footer is `flex-wrap: wrap`); must not overflow the viewport.
Key data dependencies: none.
QA priority: P1

The other footer paths (social visitor, no-JS crawler, storage blocked) are the 0.3.0 journeys J1, J4 and J9 in `spec/website-0.3.0.md`, which this change does not alter.

## 5. Acceptance criteria

- **LLC-AC-01** Given each of `/`, `/about`, `/projects`, `/contact`, `/links`, `/privacy`, When the page loads, Then the footer (role `contentinfo`) shows the exact text `White Glove Integrated Solutions LLC`, in that exact case, exactly once, on the rendered line that starts with `©`. The year is not asserted. Tests: TC-LIVE-LLC-001, TC-LIVE-LLC-003.
- **LLC-AC-02** Given each of the six pages in the dark and the light theme at 375px and 1280px wide, When the footer is scrolled into view, Then the LLC name is visible (not hidden, opacity above 0), not clipped by its container or the viewport, causes no horizontal page scroll, and its text-to-background contrast is at least 4.5:1. Tests: TC-LIVE-LLC-001 (6 pages x 2 themes x 2 widths = 24 tests).
- **LLC-AC-03** Given each of the six pages at 375px and 1280px wide, When the page loads, Then the footer still carries visible links to the LinkedIn URL, the GitHub URL, `/contact`, `/links` and `/privacy`. Tests: TC-LIVE-LLC-002 (6 tests).
- **LLC-AC-04** Given each of the six pages with JavaScript disabled, When the page loads, Then the served HTML inside `<footer>` contains `White Glove Integrated Solutions LLC` and the rendered footer shows it once on the `©` line, so a visitor or reviewer without JavaScript still sees it. Tests: TC-LIVE-LLC-003 (6 tests).

Related: WS3-AC-37 (`spec/website-0.3.0.md`, rev 1.1) keeps every other "white glove" mention out of the six pages and allows only one `<footer>` per page. Tests: navigation.spec.js `WS3-AC-37 ... except the footer LLC name (WS-19)`.

## 6. Coverage map

| Test | File | Covers |
|---|---|---|
| TC-LIVE-LLC-001 | `e2e/footer-llc.spec.js` | LLC-AC-01, LLC-AC-02 |
| TC-LIVE-LLC-002 | `e2e/footer-llc.spec.js` | LLC-AC-03 |
| TC-LIVE-LLC-003 | `e2e/footer-llc.spec.js` | LLC-AC-01, LLC-AC-04 |
| WS3-AC-37 hygiene test | `e2e/navigation.spec.js` | WS3-AC-37 (rev 1.1) |

## 7. Non-functional

No new dependency, script, stylesheet or asset. No change to `prompted/`. Read-only tests; nothing to clean up.
