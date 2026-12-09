// @ts-check
// T-07 (RED, written before T-08): the legal entity name in the main-site footer.
//
// Source: owner decision WS-19 / queue Q-128. Apple Developer enrollment needs
// the organisation website to name the LLC, so the footer line of every
// main-site page that carries the shared <footer> (/, /about, /projects,
// /contact, /links, /privacy) reads "© <year> White Glove Integrated
// Solutions LLC". The year is filled by script and is NOT asserted here; the
// © sign and the exact LLC name are. prompted.ericreilly.com is out of scope.
//
// Acceptance criteria (spec: spec/footer-llc.md, which is authoritative; the
// summaries below are copied from it):
//   LLC-AC-01  The footer of each of the six pages shows the exact name
//              "White Glove Integrated Solutions LLC" once, on the line that
//              starts with the © sign, rendered in that exact case.
//   LLC-AC-02  That text is visible, legible (WCAG AA contrast, 4.5:1 for
//              12px text) and not clipped, in the dark and the light theme, at
//              375px and 1280px widths.
//   LLC-AC-03  The existing footer links (linkedin, github, contact, links,
//              privacy) are still present and visible on each page.
//   LLC-AC-04  The name is in the served HTML, not injected by script, so a
//              visitor or reviewer without JavaScript still sees it.
//
// Coverage map:
//   LLC-AC-01, LLC-AC-02 -> TC-LIVE-LLC-001 (6 pages x 2 themes x 2 widths = 24 tests)
//   LLC-AC-03            -> TC-LIVE-LLC-002 (6 tests, one per page, both widths)
//   LLC-AC-01, LLC-AC-04 -> TC-LIVE-LLC-003 (6 tests, JavaScript disabled)
//
// Rules: read-only GETs against the served pages (staging in the Deploy
// Staging gate, a local static server before implementation); no route
// interception, no auth, no data created, so nothing to clean up. Selectors
// are the footer landmark (role contentinfo) and its visible text; the site
// carries no data-testid attributes and the copy itself is what is asserted.
//
// Local run (pre-implementation):
//   npx serve public -l <free port> &
//   PLAYWRIGHT_BASE_URL=http://localhost:<port> npx playwright test e2e/footer-llc.spec.js

const { test, expect } = require('@playwright/test');
const { SIX_PAGES, LINKEDIN_URL, GITHUB_URL, settle, contrastInPage } = require('./support/site-harness');

const LLC_NAME = 'White Glove Integrated Solutions LLC';
// © on the same rendered footer line, before the name. Year deliberately unpinned.
const LLC_LINE_RE = /©[^\n]*White Glove Integrated Solutions LLC/;

const THEMES = ['dark', 'light'];
const WIDTHS = [
  { label: '375px', width: 375, height: 812 },
  { label: '1280px', width: 1280, height: 800 },
];
const FOOTER_LINKS = [LINKEDIN_URL, GITHUB_URL, '/contact', '/links', '/privacy'];

/**
 * Sets the stored theme before any page script runs (the inline theme-init
 * script reads localStorage.theme; dark is the default when it is unset).
 * @param {import('@playwright/test').Page} page
 * @param {'dark'|'light'} theme
 */
async function useTheme(page, theme) {
  await page.addInitScript((t) => {
    try {
      if (t === 'light') localStorage.setItem('theme', 'light');
      else localStorage.removeItem('theme');
    } catch (e) {
      /* storage blocked: the page falls back to dark */
    }
  }, theme);
}

/** Rendered lines of the footer (innerText honours text-transform and layout). */
async function footerLines(page) {
  const text = await page.getByRole('contentinfo').evaluate((f) => /** @type {HTMLElement} */ (f).innerText);
  return text.split('\n').map((l) => l.trim()).filter(Boolean);
}

test.describe('T-07 footer names White Glove Integrated Solutions LLC (WS-19)', () => {
  for (const p of SIX_PAGES) {
    for (const theme of THEMES) {
      for (const vp of WIDTHS) {
        /*
         * Test ID: TC-LIVE-LLC-001
         * AC: LLC-AC-01, LLC-AC-02
         * Permutation: page ${p} x ${theme} theme x ${vp.label}, signed out (no auth on this site)
         * Preconditions: page served; localStorage.theme set for the theme under test
         * Steps:
         *   1. Visitor -> loads the page at the width under test -> page renders in that theme
         *   2. Visitor -> scrolls to the footer -> the © line shows the LLC name
         * Acceptance criteria: the name appears exactly once in the footer, on the © line,
         *   in exact case, visible, contrast >= 4.5:1, fully inside the viewport and not
         *   clipped by its box. Cleanup: none (read-only).
         */
        test(`footer on ${p} shows "© ... ${LLC_NAME}" visibly and legibly in ${theme} theme at ${vp.label}`, async ({ page }) => {
          await page.setViewportSize({ width: vp.width, height: vp.height });
          await useTheme(page, theme);
          const res = await page.goto(p);
          expect(res && res.status(), p).toBe(200);

          // Guard the precondition: the theme under test is really the one rendered.
          if (theme === 'light') await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');
          else await expect(page.locator('html')).not.toHaveAttribute('data-theme', 'light');

          const footer = page.getByRole('contentinfo');
          await expect(footer).toBeVisible();

          const name = footer.getByText(LLC_NAME);
          await expect(name, `exactly one "${LLC_NAME}" in the footer on ${p}`).toHaveCount(1);
          await name.scrollIntoViewIfNeeded();
          await settle(page);
          await expect(name).toBeVisible();

          const lines = await footerLines(page);
          const llcLines = lines.filter((l) => l.includes(LLC_NAME));
          expect(llcLines, `rendered footer lines on ${p}: ${JSON.stringify(lines)}`).toHaveLength(1);
          expect(llcLines[0]).toMatch(LLC_LINE_RE);

          const m = await name.evaluate((el) => {
            const r = el.getBoundingClientRect();
            const cs = getComputedStyle(el);
            return {
              left: r.left,
              right: r.right,
              width: r.width,
              height: r.height,
              innerWidth: window.innerWidth,
              scrollW: el.scrollWidth,
              clientW: el.clientWidth,
              docScrollW: document.documentElement.scrollWidth,
              visibility: cs.visibility,
              opacity: Number(cs.opacity),
            };
          });
          expect(m.width, 'name has a rendered box').toBeGreaterThan(0);
          expect(m.height, 'name has a rendered box').toBeGreaterThan(0);
          expect(m.visibility).toBe('visible');
          expect(m.opacity).toBeGreaterThan(0.99);
          expect(m.left, `name starts inside the viewport at ${vp.label}`).toBeGreaterThanOrEqual(0);
          expect(m.right, `name ends inside the viewport at ${vp.label}`).toBeLessThanOrEqual(m.innerWidth);
          expect(m.scrollW, 'name is not clipped by its own box').toBeLessThanOrEqual(m.clientW);
          expect(m.docScrollW, `no horizontal page scroll at ${vp.label}`).toBeLessThanOrEqual(m.innerWidth);

          const contrast = await name.evaluate(contrastInPage);
          expect(contrast.ratio, `contrast of the LLC name in ${theme} theme (${contrast.fg})`).toBeGreaterThanOrEqual(4.5);
        });
      }
    }
  }

  for (const p of SIX_PAGES) {
    /*
     * Test ID: TC-LIVE-LLC-002
     * AC: LLC-AC-03
     * Permutation: page ${p} x 375px and 1280px, dark theme (default), signed out
     * Preconditions: page served
     * Steps:
     *   1. Visitor -> loads the page at 375px -> footer shows linkedin, github, contact, links, privacy
     *   2. Visitor -> loads the page at 1280px -> same five links shown
     * Acceptance criteria: each of the five footer links is in the footer and visible at
     *   both widths. Cleanup: none (read-only).
     */
    test(`footer on ${p} still carries the linkedin, github, contact, links and privacy links`, async ({ page }) => {
      for (const vp of WIDTHS) {
        await page.setViewportSize({ width: vp.width, height: vp.height });
        const res = await page.goto(p);
        expect(res && res.status(), p).toBe(200);
        const footer = page.getByRole('contentinfo');
        for (const href of FOOTER_LINKS) {
          const link = footer.locator(`a[href="${href}"]`);
          await expect(link, `${href} in the footer on ${p} at ${vp.label}`).toHaveCount(1);
          await link.scrollIntoViewIfNeeded();
          await expect(link, `${href} visible on ${p} at ${vp.label}`).toBeVisible();
        }
      }
    });
  }
});

test.describe('T-07 footer LLC name is in the served HTML (JavaScript disabled)', () => {
  test.use({ javaScriptEnabled: false });

  for (const p of SIX_PAGES) {
    /*
     * Test ID: TC-LIVE-LLC-003
     * AC: LLC-AC-01, LLC-AC-04
     * Permutation: page ${p}, JavaScript disabled, default (dark) theme, 1280px default viewport
     * Preconditions: page served
     * Steps:
     *   1. Visitor without JavaScript -> loads the page -> footer shows the © line with the LLC name
     * Acceptance criteria: the name is visible in the footer and the served HTML's <footer>
     *   contains it once. Cleanup: none (read-only).
     */
    test(`footer on ${p} shows "${LLC_NAME}" with JavaScript disabled`, async ({ page }) => {
      const res = await page.goto(p);
      expect(res && res.status(), p).toBe(200);
      const html = (res && (await res.text())) || '';
      const served = /<footer[\s\S]*?<\/footer>/i.exec(html);
      expect(served, `served HTML of ${p} has a <footer>`).not.toBeNull();
      const occurrences = (served ? served[0] : '').split(LLC_NAME).length - 1;
      expect(occurrences, `"${LLC_NAME}" in the served <footer> of ${p}`).toBe(1);

      const name = page.getByRole('contentinfo').getByText(LLC_NAME);
      await expect(name).toHaveCount(1);
      await expect(name).toBeVisible();
      const lines = await footerLines(page);
      expect(lines.filter((l) => LLC_LINE_RE.test(l)), JSON.stringify(lines)).toHaveLength(1);
    });
  }
});
