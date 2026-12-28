# Spec: services page

**Status:** Replaced on 2026-12-28 by `spec/small-business-home.md`. The page was on staging only and is removed.
**Date:** 2026-12-23
**Source:** owner chat, 2026-12-23: "gencast and website features can go to staging. hold website until i look"

## Why

The offer (Launch, Build, Scale) existed only as three cards on the home page. `/services` gives each one room to say what it includes, and gives visitors a page to link to.

## Rules

- The name, supporting line, items, term and steps are the owner's home page copy, word for word. If the home page changes, this page changes with it (SVC-AC-02 and SVC-AC-03 fail otherwise).
- The one-line explanation under each item is new wording. It explains the item and adds no new promise.
- Proof uses only facts already published on `/about` and `/projects`. Results from employment are labelled as career results, not client results.
- No prices, guarantees, client names or quotes. White Glove appears in the footer only.

## Acceptance criteria

- **SVC-AC-01** `/services` and `/services.html` return the page with no script errors.
- **SVC-AC-02** Each service matches its home page card: name, supporting line, items and term.
- **SVC-AC-03** "How it works" shows the same four steps as the home page.
- **SVC-AC-04** No prices, guarantees or em dash; no White Glove outside the footer.
- **SVC-AC-05** The "work with me" button at the bottom opens `/contact`, and the form has the "Not sure" option that the copy names.
- **SVC-AC-06** The page is reachable from the nav (first item, every page) and from a link under the home page cards.
- **SVC-AC-07** The build list, both deploy page loops and the sitemap include the page. The loops skip a page the deployed ref does not have, so a rollback to an older tag still works.
- **SVC-AC-08** A "get started" button at the top opens `/contact` and is on screen without scrolling, on desktop and phone (owner request, 2026-12-23).

Site-wide checks (footer, nav order, phone width, accessibility in both themes, no JavaScript) cover the page through the shared page lists. Tests: `e2e/services.spec.js`.
