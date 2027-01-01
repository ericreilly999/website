# Case studies

Status: live. In production since v0.4.0 (2027-01-01); the fleet tooling page was removed in v0.4.2 (2027-01-01).
Source: owner, 2026-12-23: website features can go to staging, hold production until he looks.

## Scope

Three static pages on the main site, one per project already listed on `/projects`:

| Page | Project |
|---|---|
| `/case-study-gencast` | GenCast |
| `/case-study-drinkup` | DrinkUp |
| `/case-study-loopworks` | Loopworks (added 2026-12-23, owner request) |

`/case-study-fleet` (Fleet tooling) was removed on 2027-01-01 at the owner's request, with its row on `/projects`.

The addresses are flat because every page loads its assets with relative paths and the deploy workflows upload one extensionless object per page.

Out of scope: a new nav item, changes to the home page tiles, screenshots, customer quotes, metrics.

## Content rules

- Every claim comes from the public site or this public repository. No results, customers, prices or numbers that are not already public.
- A private repository is described, never linked. No account ids, costs or decision ids.
- Site voice: plain, first person, no em dash.
- Loopworks is unreleased. Its page separates what is built from what is planned, says that nothing is in use yet, names only the four planned features the owner approved, without dates, and describes its origins as internal tools the owner built for himself, without naming them. Its facts come from the owner and the product's own project, checked again before each release of the page.
- The status line matches the project's row on `/projects` word for word. The "keep reading" tiles on the other case studies repeat it, so a status change touches `/projects`, that page and those tiles.

## Acceptance criteria

- **CS-AC-01** Given each page, Then it returns 200 at its extensionless address with a unique title `<Project> case study · Eric Reilly`, a unique meta description over 40 characters, a canonical link, one `h1`, and the shared nav (projects active) and footer.
- **CS-AC-02** Given each page, Then its status text equals the status in that project's row on `/projects`, and so does the status in every "keep reading" tile.
- **CS-AC-03** Given `/projects`, Then the GenCast, DrinkUp and Loopworks rows each link to their case study, and no other row does.
- **CS-AC-04** Given each page, Then it links to the other two case studies, to `/projects` and to `/contact`, and every internal link and asset resolves.
- **CS-AC-05** Given each page, Then the body has no em dash, price, 12-digit number, internal decision id or link to a private repository, and names White Glove only in the footer.
- **CS-AC-06** Given each page at 375px, 390px and 1280px, Then nothing overflows sideways and the theme toggle works.
- **CS-AC-07** Given each page in the dark and light themes at phone and desktop size, Then axe reports no WCAG A or AA violation.
- **CS-AC-08** Given the build script, both deploy workflows and the sitemap, Then all three pages are in each.
- **CS-AC-09** Given JavaScript is off, Then every section of each page is still visible with its text.
- **CS-AC-10** Given each page, Then its fonts load from the site itself and nothing is requested from Google Fonts.
- **CS-AC-11** Given the Loopworks row and page, Then both show the unreleased status, its origins and that there is no sign-up, the page lists only the four approved planned features, and neither claims customers, results or a production release.
- **CS-AC-12** Given the site, Then no page links to `/case-study-fleet`, and no page or sitemap entry on the main site mentions Prompted or the fleet tooling.

Tests: `e2e/case-studies.spec.js`, `test/unit/site-build.test.mjs` (CS-AC-12), plus the sitemap count in `e2e/navigation.spec.js`.
