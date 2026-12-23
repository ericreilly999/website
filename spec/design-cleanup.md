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

This replaces the kicker, cursor and numbering details in earlier specs. `test/unit/design-cleanup.test.mjs` checks that they stay out.

Impeccable is a one-time review aid. It is not installed here and is not a dependency.
