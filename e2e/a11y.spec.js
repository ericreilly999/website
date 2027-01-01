// @ts-check
// B-A11Y-01: axe-core WCAG A/AA regression spec.
//
// Covers six main-site pages (/, /about, /projects, /contact, /links,
// /privacy) and the 404 page, in the dark and light themes, at phone (390x844)
// and desktop (1440x900) widths, after fonts load and every finite CSS animation has
// finished. A palette edit that drops a text/background
// pair below WCAG AA (spec/light-mode-toggle.md section 5.4) fails this spec.
//
// Themes:
//   - Main site: dark is the default; light is what a returning visitor who
//     chose light gets (localStorage.theme = 'light', read by the inline
//     theme-init script before first paint; spec/light-mode-toggle.md 5.1).
//
// No first-party mocks: every page is the served page (staging in the
// Deploy Staging E2E gate, a local static server when run locally).
//
// Local run:
//   npx serve -l 5173 public &
//   PLAYWRIGHT_BASE_URL=http://localhost:5173 npx playwright test e2e/a11y.spec.js

const { test, expect } = require('@playwright/test');
const AxeBuilder = require('@axe-core/playwright').default;
const { settle } = require('./support/site-harness');

const WCAG_TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22a', 'wcag22aa'];

const VIEWPORTS = [
  { label: 'phone', width: 390, height: 844 },
  { label: 'desktop', width: 1440, height: 900 },
];

// Documented exclusions: real violations on main at the time this spec was
// written (2026-12-07), each tracked for a fix. Keyed by surface/theme so an
// exclusion never hides the same rule anywhere else. Each entry names the
// exact rule id and the exact CSS target(s) axe reports; a new selector for
// the same rule, or any other rule, still fails.
// Shape: { [`${surface}:${theme}`]: [{ rule, targets: string[], why }] }
//
const DOCUMENTED_EXCLUSIONS = {
};

const SURFACES = [
  { key: '/', url: (b) => new URL('/', b).href },
  { key: '/about', url: (b) => new URL('/about', b).href },
  { key: '/projects', url: (b) => new URL('/projects', b).href },
  { key: '/contact', url: (b) => new URL('/contact', b).href },
  { key: '/links', url: (b) => new URL('/links', b).href },
  { key: '/privacy', url: (b) => new URL('/privacy', b).href },
  { key: '/404.html', url: (b) => new URL('/404.html', b).href },
];

const THEMES = ['dark', 'light'];

/** Drops only the documented rule/target pairs; everything else is returned. */
function unexcused(violations, exclusions) {
  const out = [];
  for (const v of violations) {
    const ex = exclusions.find((e) => e.rule === v.id);
    const nodes = ex ? v.nodes.filter((n) => !ex.targets.includes(n.target.join(' '))) : v.nodes;
    if (nodes.length) out.push({ ...v, nodes });
  }
  return out;
}

function describe(violations) {
  return violations
    .map(
      (v) =>
        `[${v.impact}] ${v.id}: ${v.help}\n` +
        v.nodes.map((n) => `    ${n.target.join(' ')}\n      ${(n.failureSummary || '').replace(/\n/g, '\n      ')}`).join('\n'),
    )
    .join('\n');
}

for (const surface of SURFACES) {
  for (const theme of THEMES) {
    for (const vp of VIEWPORTS) {
      test(`A11Y ${surface.key} ${theme} ${vp.label}: no WCAG A/AA violations after animations settle`, async ({ browser, baseURL }) => {
        const context = await browser.newContext({
          viewport: { width: vp.width, height: vp.height },
          colorScheme: theme,
        });
        try {
          const page = await context.newPage();
          await page.addInitScript((t) => {
            try {
              if (t === 'light') localStorage.setItem('theme', 'light');
              else localStorage.removeItem('theme');
            } catch (e) {
              /* storage blocked: dark default is still what renders */
            }
          }, theme);

          const res = await page.goto(surface.url(baseURL));
          expect(res && res.status(), `${surface.key} is served`).toBe(200);
          await settle(page);

          // The theme under test is the one actually rendered, and the toggle reflects it.
          const attr = await page.evaluate(() => document.documentElement.getAttribute('data-theme'));
          expect(attr, 'data-theme on <html>').toBe(theme === 'light' ? 'light' : null);
          const toggle = page.locator('.nav-links button[aria-label="Toggle color theme"]');
          await expect(toggle).toBeVisible();
          await expect(toggle).toHaveAttribute('aria-pressed', String(theme === 'light'));

          const results = await new AxeBuilder({ page }).withTags(WCAG_TAGS).analyze();
          const exclusions = DOCUMENTED_EXCLUSIONS[`${surface.key}:${theme}`] || [];
          const remaining = unexcused(results.violations, exclusions);
          // An exclusion that no longer matches is stale (the fix shipped): fail so it gets deleted.
          const reported = new Set(results.violations.flatMap((v) => v.nodes.map((n) => `${v.id} @ ${n.target.join(' ')}`)));
          const stale = exclusions.flatMap((e) => e.targets.map((t) => `${e.rule} @ ${t}`)).filter((k) => !reported.has(k));
          expect(stale, 'documented exclusions axe no longer reports: delete them from DOCUMENTED_EXCLUSIONS').toEqual([]);
          const found = remaining.flatMap((v) => v.nodes.map((n) => `${v.id} @ ${n.target.join(' ')}`));
          expect(found, `axe WCAG A/AA violations on ${surface.key} (${theme}, ${vp.label}):\n${describe(remaining)}`).toEqual([]);
        } finally {
          await context.close();
        }
      });
    }
  }
}
