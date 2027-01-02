# TODO

## Active Sprint

### DEVOPS Tasks

- [x] **DEVOPS-01** — Bootstrap S3 remote backend for Terraform state
  - Create `ericreilly-website-tfstate` S3 bucket (versioning on, encryption on) and DynamoDB lock table via AWS CLI bootstrap script
  - Add `backend "s3"` block to `terraform/main.tf`
  - Run `terraform init -migrate-state` to migrate local state
  - Commit backend config; confirm state is in S3
  - Depends On: —

- [x] **DEVOPS-02** — Add staging environment Terraform resources
  - Add staging module instantiation in `terraform/main.tf` (or new workspace): S3 bucket `ericreilly.com-staging`, CloudFront distribution, DNS record `staging.ericreilly.com`, staging deploy IAM role
  - Reuse existing ACM certificate (add `staging.ericreilly.com` as SAN) or issue separate cert
  - Reuse existing OIDC provider
  - Depends On: DEVOPS-01 (remote state should be in place before adding resources)

- [x] **DEVOPS-03** — Update CI/CD pipeline for staging deploy

### Post-merge follow-ups (reviewer warnings — scope separately)
- [x] **DEVOPS-04** — Add `prevent_destroy` lifecycle guard on prod S3 bucket, CloudFront, Route 53 zone — PR #19, merged `d858c59`. No `terraform apply` needed: `lifecycle` is plan-time config, not state-persisted; `terraform plan` against real remote state reports no changes. Guard also covers staging (shared `modules/static_site`, `prevent_destroy` is literal-only) — see deployment-log.
- [x] **DEVOPS-05** — Tighten `deploy-prod` `if` guard to `refs/tags/v` (defence-in-depth) — PR #19, merged `d858c59`. Both `deploy-prod` and `deploy-prompted-prod`. No-op for real semver tags; verified by truth table over 11 sample refs.
- [x] **DEVOPS-06** — Add resource tags to bootstrap-backend.sh S3 bucket and DynamoDB table — PR #19, merged `d858c59`. Tags applied to the live backend resources out-of-band and verified; mutation trace in `.project/deployment-log.md`.

### QA Tasks

- [x] **QA-01** — Add Playwright E2E tests for golden-path user flows
  - Install Playwright (`@playwright/test`) as a dev dependency
  - Write tests: homepage loads, nav links work, About page content renders, Projects page shows cards with links, Contact form is visible
  - Configure base URL via env var (`PLAYWRIGHT_BASE_URL`) so tests run against staging or prod
  - Add `npm run test:e2e` script to `package.json`
  - Depends On: — (write against prod URL initially; staging URL swapped in once DEVOPS-02 is done)

- [x] **QA-02** — Wire E2E tests into CI pipeline
  - Add E2E test step to `deploy.yml` staging job: run after deploy, against staging URL
  - Gate prod deploy on staging E2E pass (or run E2E as post-deploy smoke test)
  - Depends On: QA-01, DEVOPS-03

### Story: Site content refresh — project portfolio + homepage voice rewrite

- [x] **QA-03** — Update `e2e/projects.spec.js` to target 7-project state
  - Bump row / title / "Why I built this" counts from 5 to 7; add title assertions for the two new cards, `DrinkUp` and `Stock Analysis Engine`
  - Tighten the repo-link assertion from `count >= 5` to exact `count === 5` (DrinkUp and Stock Analysis Engine are private repos with no repo link) and add an assertion that neither of those two rows' `.right` block contains a `github.com` link
  - Replace the four status assertions with seven. Use tolerant regexes (no literal em dash in the pattern) rather than exact strings for the three that are changing, so exact wording stays a DEV/copy decision, but keep the two unchanged ones as exact-string checks:
    - Prompted: Tech Talks → matches `/active/i` and `/episode/i` (episodes continuing to publish)
    - AI Assistant MVP Scaffold → matches `/shut.?down|abandoned/i`
    - Pokemon Tuxedo → matches `/paused/i`
    - Inventory Management System → exact `'Paused proof of concept'` (unchanged)
    - Personal Website → exact `'Production live'` (unchanged)
    - DrinkUp → matches `/pre-launch|pre-production|final hardening/i`
    - Stock Analysis Engine → matches `/test suite|sign-off|built/i`
  - Add a page-wide regression assertion that no em dash character (`—`, U+2014) appears anywhere in `body` text content
  - Depends On: —

- [x] **QA-04** — Review/adjust `e2e/about.spec.js` and `e2e/homepage.spec.js` for the homepage voice rewrite
  - Decision: loosen `homepage.spec.js`'s hero-headline assertion off the literal `toContainText("doesn't break")` to a durable check (e.g. `h1.headline` visible and non-empty, plus a tolerant `/break|reliab/i` regex) — the hero phrasing itself is in scope for the rewrite and pinning exact wording would block the DEV task by construction
  - Decision: keep `about.spec.js`'s `/the short version/i` section-label assertion as-is — it's an established stylistic kicker, not AI-tell prose, and isn't required to change
  - Leave all fact/metric/structure assertions unchanged (53%, 77%, 1,000+, `.highlights` ≥5 items, `.rows .row` === 3, `.grid-2 .cell` === 4, three job titles, 7+ years) — these are preserved facts per scope, not voice
  - Add a page-wide regression assertion that no em dash character (`—`, U+2014) appears anywhere in `body` text content
  - Depends On: —

- [x] **QA-05** — Add LinkedIn URL + em-dash regression coverage for `contact.html` and cross-page nav/footer
  - Add exact-URL assertions (not just the current `href*="linkedin.com"` substring check, which would pass with either the old or new URL) for `https://www.linkedin.com/in/eric-reilly-sre/` in: `homepage.spec.js` (nav + footer), `projects.spec.js` (footer), `contact.spec.js` (nav + sidebar + footer)
  - Add a page-wide "no em dash in body text" regression assertion to `contact.spec.js` — contact.html isn't otherwise touched by QA-03/QA-04 but is in scope for the site-wide cleanup
  - Depends On: —

- [x] **DEV-01** — Frontend Engineer: refresh `public/projects.html` project data
  - Update per target state: Prompted: Tech Talks → "Updated" date Jun 6, 2026, status reflects EP004 ("The Money Lifecycle: Two Seconds at the Register") and episodes continuing to publish (no em dash); AI Assistant MVP Scaffold → status shut down / abandoned; Pokemon Tuxedo → status paused; Inventory Management System → no change; Personal Website → "Updated" date reflects last commit 2026-05-12 (DNS work)
  - Add two new rows:
    - **DrinkUp** (private repo `drinkupapp`, no repo link) — mobile drink-ordering platform for bars: customer orders and pays in-app, presents a pickup code, bartender fulfills. FastAPI backend, React/Vite web portal, Stripe Connect payments, AWS (ECS Fargate, RDS, ElastiCache), Terraform IaC across dev/staging/prod, pytest + Playwright (incl. live E2E) test suite. Status: pre-launch, final hardening before first production deploy, blocked on AWS SMS sandbox approval plus a couple of small live-site UX fixes
    - **Stock Analysis Engine** (private repo `stock-analysis`, no repo link) — local, rules-based Python engine that turns free market data into a ranked list of proposed trades with an auditable scorecard, for personal use. Call out the hard safety constraint (only ever proposes trades, never places/reviews/cancels orders) as the interesting engineering detail. Status: built and passing test suite (129 passed / 2 skipped), CLI runs end-to-end, live acceptance sign-off remaining
  - Safety constraint: do not include any Robinhood account number or other account identifier from the stock-analysis README — describe it strictly as a personal research/analysis tool. Code reviewer should double check this specifically before merge, since it isn't something an E2E test can verify
  - Neither new card gets a "View Repo" / "repo ↗" link (both repos are private) — follow whatever existing markup pattern fits best (omit the link entirely, or note the repo is private)
  - Update the hero sub-copy ("Five projects on my GitHub...") to reflect the new project count
  - Purge every em dash in this file — status strings, description prose, bullet lists, `<meta name="description">` — rewrite as periods, commas, or restructured sentences
  - Depends On: QA-03

- [x] **DEV-02** — Frontend Engineer: rewrite `public/index.html` homepage copy voice
  - Rewrite hero headline/sub, "the short version" prose, "stuff i'm proud of" bullets, and the CTA "why I do this" framing to read less AI-generated: vary sentence rhythm, cut hedging/listy AI-tics, keep the existing lowercase-kicker/personal tone
  - Zero em dashes anywhere on this page after the rewrite — every current em dash (hero sub, highlights bullets, job-history date ranges, CTA sub) becomes a period, comma, or restructured sentence
  - Preserve every factual claim and metric exactly: 53%, 77%, 1,000+ hours, 20+ Datadog tenants, ~$10K/month, 5M+ accounts, the three job entries with their exact dates, the four skill-category groupings — this is a voice rewrite, not a content rewrite
  - Depends On: QA-04

- [x] **DEV-03** — Frontend Engineer: site-wide em-dash cleanup + LinkedIn URL fix
  - Purge remaining em dashes in `public/contact.html` (not otherwise touched by DEV-01/DEV-02) for tonal consistency with the rest of the site
  - Fix the LinkedIn URL everywhere it appears — `public/index.html` (nav + footer), `public/projects.html` (nav + footer), `public/contact.html` (nav + sidebar + footer): `https://www.linkedin.com/in/eric-reilly-769562155/` → `https://www.linkedin.com/in/eric-reilly-sre/`
  - Out of scope: `public/shared.css`'s `content: "—"` is a decorative CSS separator glyph, not prose — leave it alone. `src/` is dead code, unused by the build — do not touch it
  - Pick this up after DEV-01/DEV-02 land since it touches the same three HTML files
  - Depends On: QA-05

### Story: Project portfolio follow-up fix (post PR #8/#9, human-directed)

- [x] **QA-06** — Update `e2e/projects.spec.js` to target 6-project state
  - Remove "AI Assistant MVP Scaffold" and "Inventory Management System" cards/tests; add title + no-github-link coverage for new "Football Odds Analysis Engine" card (private repo `odds-analysis`)
  - Row/title/`.why` counts 7 → 6; repo-link count 5 → 3
  - Depends On: —

- [x] **DEV-04** — Frontend Engineer: update `public/projects.html` to match target 6-row state
  - Remove "AI Assistant MVP Scaffold" and "Inventory Management System" cards
  - Add new card "Football Odds Analysis Engine" (private repo `odds-analysis`, no repo link, same treatment as DrinkUp/Stock Analysis Engine): kicked off 2026-09-07, Sprint 01, nothing deployed, no live data yet
  - Reorder rows to: DrinkUp, Stock Analysis Engine, Football Odds Analysis Engine, Prompted: Tech Talks, Pokemon Tuxedo, Personal Website
  - Pokemon Tuxedo bullet: change "Backed by 5,426+ property-based tests according to the current README." to a direct statement without the hedge, e.g. "Backed by 5,426+ property-based tests."
  - DrinkUp: remove the bullet "Currently blocked on AWS SMS sandbox approval plus a couple of small live-site UX fixes before the first production deploy." (DrinkUp drops from 4 bullets to 3)
  - Depends On: QA-06

---

### Story: Light/dark theme toggle (human-directed, spec: `spec/light-mode-toggle.md`)

- [x] **QA-07** — Write `e2e/theme-toggle.spec.js`: toggle presence & accessibility on all 3 pages
  - Toggle button visible in `nav.top` on `/`, `/projects`, `/contact`, with `aria-label="Toggle color theme"`
  - Asserts it is a real `<button>` element, present in natural tab order after the github nav link
  - Keyboard operability: focuses via Tab, activates via both Enter and Space, `aria-pressed` reflects state after activation
  - Journeys covered: 7
  - Depends On: —

- [x] **QA-08** — Extend `e2e/theme-toggle.spec.js`: toggle behavior + persistence
  - Clicking toggle sets `data-theme="light"` on `<html>` and writes `localStorage.theme === "light"`; clicking again reverts to dark and `localStorage.theme === "dark"`
  - No stored preference (clear storage first) → page renders dark by default regardless of `prefers-color-scheme` (use Playwright's `colorScheme` context option set to `'light'` to prove the OS preference is ignored)
  - Reload after choosing light preserves `data-theme="light"` with no intermediate dark state observable at first computed-style read (proxy for FOUC — assert theme attribute is correct on `domcontentloaded`, not just after full load)
  - Cross-page persistence: set `localStorage.theme = "light"`, navigate `/` → `/projects` → `/contact`, assert `data-theme="light"` holds on each
  - Simulated `localStorage` failure (e.g. via `page.addInitScript` overriding `localStorage.setItem`/`getItem` to throw): page still renders, footer year + `.reveal` classes + (on `/contact`) the submit handler still work, no uncaught page error event
  - Journeys covered: 1, 2, 3, 4, 5, 6
  - Depends On: —

- [x] **QA-09** — Extend `e2e/theme-toggle.spec.js`: light-mode visual/contrast regression + dark-mode non-regression
  - With `data-theme="light"` set, assert computed `background-color`/`color` on: `body`, `.hero-links a` (primary + secondary), `.grid-2 .cell`, `.rows .row`, `section.cta .cta-inner`, `.form-message.error` (contact page), `.field select` are not equal to their dark-mode computed values (proves the override block is actually applied, not just present in CSS)
  - Assert `.submit-btn`, `.cta-btn`, and `.hero-links li:first-child a` text color is NOT the old hardcoded `#0B0C0E` when `data-theme="light"` (regression guard for the §5.3 hardcoded-hex fixes — this is the case most likely to be missed by DEV)
  - Run all 5 existing spec files (`about`, `contact`, `homepage`, `navigation`, `projects`) unmodified against dark mode (default, no toggle interaction) and confirm all 74 pre-existing tests still pass — no new failures introduced by shared.css changes
  - Journeys covered: 2, 5
  - Depends On: QA-07, QA-08 (shares the same spec file)

- [x] **DEV-05** — Frontend Engineer: light theme CSS in `public/shared.css`
  - Add `:root[data-theme="light"] { ... }` override block with all variable values from spec §5.4
  - Introduce new custom properties `--on-accent`, `--error`, `--error-text`, `--select-chevron` (dark-mode values = current hardcoded ones, unchanged visually); replace the 4 hardcoded `#0B0C0E` occurrences (`.submit-btn`, `.hero-links li:first-child a`/`.label`/`::after`, `.cta-btn`), the hardcoded `.form-message.error` colors, and the inline SVG chevron in `.field select` with `var(...)` references per spec §5.3
  - Verify final contrast of all light-mode pairs meets WCAG AA per spec §5.4 (re-check with a contrast tool, not just the spec's computed estimates, especially the `color-mix()`-derived tints)
  - Depends On: QA-07, QA-08, QA-09

- [x] **DEV-06** — Frontend Engineer: toggle markup + theme-init/persistence JS across all 3 pages
  - Add toggle `<button>` (sun/moon icon pair, `aria-label="Toggle color theme"`, `aria-pressed`) to `nav.top` in `index.html`, `projects.html`, `contact.html`, after the existing github link
  - Add a synchronous, render-blocking theme-init script in `<head>` (before first paint) on all 3 pages: reads `localStorage.theme`, sets `data-theme` on `<html>` accordingly, defaults to dark (no attribute) when absent or on `localStorage` failure (wrap in try/catch — do not let a thrown error block the page's other inline scripts)
  - Wire the toggle click handler: flip `data-theme`, persist to `localStorage.theme` (best-effort, tolerate write failure), update `aria-pressed` and icon
  - Depends On: QA-07, QA-08, QA-09, DEV-05 (needs the CSS variables to exist to have any visible effect)

---

## Backlog (unscoped)

- [ ] Enforce branch protection on `main` (require PR review before merge)
  - Partly done, checked on GitHub 2026-12-23: `main` requires a pull request, a green `PR Checks` run and an up-to-date branch, and blocks force-pushes and deletion. It does not require a review (0 required approvals, set on purpose for a one-person repository), and admins can bypass the rules. The row stays open for the review part; the owner can close it as not wanted. Same settings on 2027-01-02. Waits on the owner; recommendation: close it, because nobody else can approve on a one-person repository.
- [ ] **BL-01** [M6] Forward eric@ericreilly.com and contact@ericreilly.com to the owner's Gmail (address kept out of repo; stored as a protected AWS parameter). Facts 2026-10-07: zone is in Route 53, no MX today, DMARC p=none. Constraint: apex MX must not break gencast.ericreilly.com SES MAIL FROM/DKIM. WS-4 is answered (`.project/decisions.md`, 2026-12-10 entry: option A, owner-applied interim root). Code merged in PR 74; see T-05 for what is not recorded.
- [x] Remove or archive `recovered-build/` directory — source now lives in `src/`

### Milestone-tracked tasks (FL-10)

Tags tasks to `.project/milestones.md` M5 (OA-17 cross-project DNS handoff for `picks.ericreilly.com`) so `~/.claude/fleet/scripts/milestone-rollup.js` can compute its completion. See `.project/milestones.md` for the full AC list this milestone is scored against.

| Status | ID | Owner | Description | Depends On | Size | Notes |
|---|---|---|---|---|---|---|
| [x] | T-01 | DEVOPS | [M5] ACM DNS-validation CNAME for `picks.ericreilly.com` added to shared `ericreilly.com` Route53 zone | — | XS | Done 2026-09-23 — PR #22, merge `084f4635` |
| [x] | T-02 | DEVOPS | [M5] `picks.ericreilly.com` A/AAAA alias record to `d2pw617i58c5iw.cloudfront.net` | T-01 | S | Done 2026-09-24 — PR #23 merge `f90bcb3`, applied +2/0/0; log PR #25 |
| [x] | T-03 | QA | [M5] Verify `https://picks.ericreilly.com` resolves via external resolvers and serves over valid TLS | T-02 | XS | Done 2026-12-22, PASS; test-signoff.md 2026-12-22 row |
| [x] | T-04 | DEVOPS | [M6] Read-only check of the ericreilly.com zone (existing MX/TXT/DKIM, gencast.ericreilly.com MAIL FROM records) and which AWS account owns SES inbound | WS-4 | XS | findings 2026-12-09: zone in the management account, no pipeline path; interim root PR 74 |
| [ ] | T-05 | DEVOPS | [M6] SES inbound rule + private S3 (7-day expiry) + forwarder Lambda + apex MX/SPF, via pipeline, plan-first | T-04 | M | Reuse GenCast GC-114 pattern. Code merged 2026-12-10 (PR 74, `fdd8185`); owner-applied under WS-4 option A, not by pipeline. Record gap: the SES inbound MX was seen in public DNS on 2026-12-22, but who applied it and when is not recorded, and the committed `terraform.tfvars` still holds the pre-apply values. Open until the apply is recorded |
| [ ] | T-06 | QA | [M6] Test mail to eric@ and contact@ arrives in owner's Gmail; gencast.ericreilly.com sending still passes | T-05 | XS | No test mail recorded as of 2027-01-02. Waits on the owner |

### WS-19: LLC name in the main-site footer (owner decision WS-19, queue Q-128; spec: `spec/footer-llc.md`, amends `spec/website-0.3.0.md` WS3-AC-37)

| Status | ID | Owner | Description | Depends On | Size | Notes |
|---|---|---|---|---|---|---|
| [x] | T-07 | QA | RED tests for the LLC footer: `e2e/footer-llc.spec.js` (TC-LIVE-LLC-001..003, LLC-AC-01..04) and the WS3-AC-37 hygiene checks narrowed to the footer LLC name (WS-19) | - | S | Done 2026-12-09, commit 92d2ea5 on PR 75 |
| [x] | T-08 | DEV | Footer line `© <year> White Glove Integrated Solutions LLC · eric reilly · <place>` on `/`, `/about`, `/projects`, `/contact`, `/links`, `/privacy` (LLC-FR-01) | T-07 | XS | Done: PR 75, merge `b4a2301`; live as v0.3.1 (Deploy Production run 48407103040); QA footer check 36/36 on production, `test-signoff.md` 2026-12-09 row |

### Services page (owner chat 2026-12-23; spec: `spec/services-page.md`)

| Status | ID | Owner | Description | Depends On | Size | Notes |
|---|---|---|---|---|---|---|
| [x] | T-09 | DEV | `/services` page, nav link on every page, link under the home page cards, tests | - | S | Done: PR 96, merge `8aa8937`; on staging 2026-12-23 (run 51251119340) |
| [x] | T-10 | OWNER | Look at `/services` on staging before any production release | T-09 | XS | Closed 2026-12-28: `/services` is removed, replaced by SB-PM-01. The production hold stands. |
| [x] | T-11 | DEV | "get started" button at the top of `/services`, opening `/contact` (owner, 2026-12-23) | T-09 | XS | On staging 2026-12-23 (PR 105, run 51428683472); went with `/services` when SB-DEV-01 removed the page |

## Q-24 — Projects page refresh (queued by owner 2026-10-17; worked first)

- [x] **T-04** — Refresh `public/projects.html` with latest project status; add GenCast and fleet tooling. Milestone: none (maintenance). Gate: owner picks an option on decision card `WS-5` (draft entries in its details), then QA-first test update (`e2e/projects.spec.js` counts 6 to 8 and status regexes), implementation, local tests + preview build, a second owner go-ahead, then tag deploy to prod.
  - Done: WS-5 option A approved 2026-10-18; PRs 28 and 29; live in v0.2.0 on 2026-11-27 (card WS-14). The page lists 8 projects, including GenCast and fleet tooling. (Not the same task as T-04 in the M6 table above, which reuses the id.)

---

## 0.3.0: /links, home hero A/B test, Google Analytics, privacy notice (spec: `spec/website-0.3.0.md`; backlog B-030-01, B-030-02, B-030-03)

TDD order: QA-301..305 write RED tests from the spec before any DEV task. Branch `claude/website-030`. Parallel tracks: QA-301..305 can run in parallel with each other; DEVOPS-301 and PM-301 depend on nothing and run alongside QA. DEV tasks start only after their QA task. Test titles start with the AC id they prove.

**Status 2026-12-23:** 0.3.0 is live as v0.3.0 (`8804f1f`, PRs 65 and 67, Deploy Production run 47420115995, 2026-12-04). Staging run 46069134012: 262 passed, 2 skipped. Verifier PASS: `.project/verification/67.md`. Only DEV-305 is still open.

- [x] **QA-301** (QA, S): Update existing specs so they stay deterministic and cover the new pages
  - `e2e/homepage.spec.js`: load `/?hero=a`, scope hero locators to `.hero-copy[data-variant="a"]`; no assertion weakened
  - `e2e/navigation.spec.js`: add `/links`, `/privacy` to the page lists (nav order and no active link, broken-link sweep, favicon, unique titles/descriptions, em dash and White Glove hygiene, 375/390px overflow); footer `links`/`privacy` links on all six pages; build list; sitemap; deploy loops; no new dependency or external script src; `analytics.js` and head-script size limits; no-JS pass over the six pages
  - AC: WS3-AC-04, 06, 07, 08, 09, 10, 36, 37, 38; NFR-05, NFR-08
  - Journeys: J1, J7, J9
  - Depends On: —

- [x] **QA-302** (QA, S): Write `e2e/links.spec.js`
  - AC: WS3-AC-01, 02, 03, 04, 05
  - Journeys: J1, J9
  - Depends On: —

- [x] **QA-303** (QA, M): Write `e2e/hero-experiment.spec.js` (assignment, persistence, old-id re-assignment, `?hero` forcing, no flash, storage blocked, no JS, crawler UA, `active:false`, variant B copy rules)
  - AC: WS3-AC-11, 12, 13, 14, 15, 16, 17, 18, 19, 20; NFR-01
  - Journeys: J2, J3, J4
  - Depends On: —

- [x] **QA-304** (QA, M): Write `e2e/analytics.spec.js` (routed `site-config.js`, stubbed Google hosts, routed contact API; never a real id or real API)
  - AC: WS3-AC-10 (banner at 375/390px), 21, 22, 23, 24, 25, 26, 27, 28, 29, 30, 31, 32, 33; NFR-02, NFR-07, NFR-09
  - Journeys: J5, J6, J7
  - Depends On: —

- [x] **QA-305** (QA, S): Write `e2e/privacy.spec.js`
  - AC: WS3-AC-34, 35
  - Journeys: J8
  - Depends On: —

- [x] **DEVOPS-301** (DEVOPS, XS): Add `links privacy` to the extensionless loop in `.github/workflows/deploy-staging.yml` and `deploy-prod.yml` (`for page in about projects contact links privacy; do`)
  - AC: WS3-AC-09, WS3-AC-01 and 34 (live)
  - Depends On: — (parallel with QA)

- [x] **PM-301** (PM, XS): Send one owner decision card with the five open questions in spec section 12 (consent approach, GA property settings and custom dimensions, measurement id, Instagram/TikTok URLs, which hero B; recommend candidate 1). Log the spec defaults D1..D16 in `.project/decisions.md` as spec-default lines.
  - Depends On: — (parallel with QA; does not block DEV-301..304)
  - Done, but not as one card: consent went out as WS-15, the GA property and measurement id as WS-16, and hero B was available on staging (no record that the owner looked at it); defaults logged in `.project/decisions.md` 2026-11-27. The Instagram and TikTok addresses and the GA reporting settings have no recorded answer and stay with DEV-305.

- [x] **DEV-301** (FRONTEND-DEV, S): `/links` page and shared footer
  - New `public/links.html` (WS3-FR-01..05, Instagram/TikTok as the exact comment block); footer change on `index.html`, `about.html`, `projects.html`, `contact.html`, `links.html` (WS3-FR-06); `.link-list`/`.link-card` and footer-button styles in `public/shared.css`; `package.json` build list adds `links.html`, `privacy.html`, `site-config.js`, `analytics.js`; `public/sitemap.xml` adds `/links` and `/privacy` (lastmod = commit date)
  - AC: WS3-AC-01..08, 10, 37, 38
  - Depends On: QA-301, QA-302

- [x] **DEV-302** (FRONTEND-DEV, M): Home hero experiment
  - `public/index.html`: `HERO_EXPERIMENT` config and assignment in the `<head>` script (spec 5.2), both `.hero-copy` blocks with variant B = Appendix A candidate 1 (or the owner's pick from PM-301), `window.heroExperiment`; `public/shared.css` variant visibility rules
  - AC: WS3-AC-11..20
  - Depends On: QA-301, QA-303

- [x] **DEV-303** (FRONTEND-DEV, M): Analytics and consent
  - New `public/site-config.js` (empty id, `banner`, hostname allowlist) and `public/analytics.js` (spec 5.3: enabled check, banner, consent storage, privacy choices, gtag loader with signals and ad personalization off, `siteAnalytics.track`, D10 withdrawal); script tags in the `<head>` of all six pages; `cta_click` listeners in `index.html`; `contact_submit` inside `res.ok` in `contact.html` without changing the submit flow; banner styles in `public/shared.css` (both themes, 375px)
  - AC: WS3-AC-10, 21..33
  - Depends On: QA-304, DEV-301 (footer button markup), DEV-302 (`window.heroExperiment`)

- [x] **DEV-304** (FRONTEND-DEV, S): `/privacy` page
  - New `public/privacy.html` with Appendix B content (banner-mode wording), `privacy choices` button, shared nav and footer
  - AC: WS3-AC-34, 35
  - Depends On: QA-305, DEV-301

- [x] **QA-306** (QA, M): Live validation on staging (Deploy Staging run on the merge commit)
  - Full suite green against staging with the shipped config (WS3-AC-36); `/links` and `/privacy` 200 extensionless; zero Google requests on all six pages (WS3-AC-21); `/?hero=b` screenshot at 1280px and 375px in both themes for the owner's hero B review
  - AC: WS3-AC-01, 09, 21, 34, 36
  - Depends On: DEV-301, DEV-302, DEV-303, DEV-304, DEVOPS-301, staging deploy

- [ ] **DEV-305** (FRONTEND-DEV, XS): Apply the owner's answers: measurement id into `public/site-config.js`; `consent` value (and the Appendix B "none" wording if `none`); Instagram/TikTok entries switched on if URLs are given; hero B copy if the owner picks another candidate
  - AC: WS3-AC-03 (updated for any enabled network), 12, 30 or 22, 34
  - Depends On: PM-301 answered, QA-306. Release of 0.3.0 does not wait for this task: 0.3.0 can ship with an empty id (nothing is sent).
  - Done: measurement id set (PR 67), consent stays `banner` (WS-15), hero B is candidate 1 (no other pick recorded).
  - Open: the Instagram and TikTok entries are still commented out in `public/links.html`; no addresses recorded. Also no record that the GA custom dimensions (`experiment`, `variant`, `location`, spec section 12) are registered, which the A/B readout needs, or that data retention, data sharing and Google signals are set as section 12 asks. `/privacy` tells visitors that event data is kept for 2 months, which depends on the retention setting.

---

## Case studies (spec: `spec/case-studies.md`)

- [x] **CS-QA-01** (QA, S): `e2e/case-studies.spec.js` and the sitemap count, written before the pages. AC: CS-AC-01 to 10
- [x] **CS-DEV-01** (FRONTEND-DEV, M): three pages, links from `/projects`, build list, deploy loops, sitemap. AC: CS-AC-01 to 10. Depends On: CS-QA-01
- [x] **CS-QA-02** (QA, S): Deploy Staging run green on the merge commit and verifier sign-off. Depends On: merge. Signed off with the release, `.project/verification/113.md`
- [x] **CS-PM-01** (PM, XS): owner looks at staging and says whether it goes to production. Depends On: CS-QA-02
- [x] **CS-DEV-02** (FRONTEND-DEV, S): Loopworks row on `/projects` and `/case-study-loopworks`, with tests (owner request, 2026-12-23). AC: CS-AC-01 to 11
- [x] **CS-PM-02** (PM, XS): owner checks the Loopworks page on staging; its status facts are checked again before production. Depends On: CS-DEV-02. Facts rechecked 2026-12-31: nothing on the site claims more than is true; some lines now say too little (`.project/decisions.md`)
- [x] **DC-DEV-01** (FRONTEND-DEV, M): design clean-up on every main-site page, with a unit guard (spec/design-cleanup.md, owner request, 2026-12-23). PR 105, merge `76de287`; on staging the same day (run 51428683472)
- [x] **DC-PM-01** (PM, XS): owner looks at the cleaned-up pages on staging. Depends On: DC-DEV-01
- [x] **CS-DEV-03** (FRONTEND-DEV, S): Prompted and fleet tooling removed from `/projects`, `/case-study-fleet` removed, Prompted no longer named on the GenCast page, with tests (owner request, 2027-01-01). AC: CS-AC-01 to 12
- [x] **CS-PM-03** (PM, XS): merge and Deploy Staging, then production when the owner says so. Depends On: CS-DEV-03, SB-DEV-03. v0.4.2, run 53192529476, live 2027-01-01
- [x] **CS-DEV-04** (DEVOPS, S): the Prompted site's files, deploy jobs, tests and unapplied Terraform leave the repository. Full removal, no redirect (owner, 2027-01-01)
- [ ] **CS-OPS-01** (DEVOPS, M): remove prompted.ericreilly.com and its staging copy from AWS and DNS. The owner sees the exact list and says yes before anything is deleted. Depends On: CS-DEV-04 merged and one green Deploy Staging run

## One offer for small businesses (spec: `spec/small-business-home.md`)

- [x] **SB-DEV-01** (FRONTEND-DEV, M): home page, contact and About wording, `/services` removed, tests. AC: SB-AC-01 to 06
- [x] **SB-PM-01** (PM, XS): owner looks at the draft and gives changes or a yes for staging. Depends On: SB-DEV-01. Merged as `278acbe` (PR 111), on staging 2026-12-31 (run 52897265539)
- [x] **SB-PM-02** (PM, XS): owner looks at staging and says whether it goes to production. 2026-12-31, owner: "This looks good. Let's ship to prod"
- [x] **SB-DEV-02** (FRONTEND-DEV, XS): the analytics banner no longer says "I" on the home and contact pages (SB-AC-08, found by the verifier, `.project/verification/111.md`), with a test that shows the banner
- [x] **SB-QA-01** (QA, S): Deploy Staging green on the commit with SB-DEV-02, and verifier PASS for the release. Depends On: SB-DEV-02. `ae6b1f8`, run 52995976076, `.project/verification/113.md`
- [x] **SB-DEV-03** (FRONTEND-DEV, XS): new audience line in "What we handle" (owner, 2027-01-01), then staging and production as v0.4.1. AC: SB-AC-02. `2434272`, run 53186652834, live 2027-01-01
- [x] **SB-DEV-04** (FRONTEND-DEV, S): Fractional leadership card, monthly fee line and contact form option (owner, 2027-01-01), then staging and production. AC: SB-AC-02, SB-AC-03. v0.4.2, run 53192529476, live 2027-01-01
- [ ] **SB-OPS-02** (DEVOPS, XS): add `readBacks.servedCommit.staging` to `.project/checks.json` (asked for by the verifier, `113.md`). Added 2027-01-02, with the `/version.txt` file it reads, which Deploy Staging now writes. Closes when the command prints the deployed commit after the next Deploy Staging run; until then it fails, because staging has no such file yet
- [x] **SB-OPS-01** (DEVOPS, S): tag and Deploy Production, then check the live site. Depends On: SB-QA-01. v0.4.0, run 53002316972, live 2027-01-01
