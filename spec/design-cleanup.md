# Design clean-up (2026-12-23)

Owner ask: run the main site's UI through Impeccable (https://github.com/pbakaus/impeccable) and remove what makes it look machine-made. Owner choice the same day: "Keep some terminal style". Prompted is not included.

## Kept
- Both themes, all colors, the page layouts, Instrument Serif headings and Inter text.
- The blue `.token` box in headlines and closing calls to action.
- JetBrains Mono in the top menu, buttons, repository lines, dates, handles and code.

## Removed
- Background grids, glows, gradients, the blinking cursor, the pulsing dot and the entrance fade.
- Small labels above headlines. The About one is now a line below the headline.
- Section numbers, project numbers (P01 to P09) and numbered lists that are not a sequence. "How it works" keeps its numbers.
- Small spaced capitals. Section labels are real `h2` headings, so no page skips a heading level.
- Decorative arrows. `↗` stays on links that leave the site.

This replaces the kicker, cursor, numbering and entrance fade (`.reveal`) details in earlier specs, including WS3-FR-21 and WS3-AC-18 in `website-0.3.0.md` and the smoke check in `light-mode-toggle.md`.

## Acceptance criteria
- **DC-AC-01** Given any main-site page, when its HTML is read, then it has none of the removed decoration classes or arrows, and its headings skip no level.
- **DC-AC-02** Given `shared.css`, when it is read, then it has no spaced capitals, looping animation, background grid, gradient or counter other than the "How it works" steps.
- **DC-AC-03** Given the home page, when either headline version shows, then its blue box, buttons and click tracking work as before.
- **DC-AC-04** Given any main-site page in either theme, at phone or desktop width, then nothing overflows sideways and text contrast passes WCAG AA.

`test/unit/design-cleanup.test.mjs` covers DC-AC-01 and 02. The existing browser tests cover DC-AC-03 and 04.

Impeccable is a one-time review aid. It is not installed here and is not a dependency.
