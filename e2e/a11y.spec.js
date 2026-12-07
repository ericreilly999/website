// @ts-check
// B-A11Y-01: axe-core WCAG A/AA regression spec.
//
// Covers the four main-site pages (/, /about, /projects, /contact) and the
// prompted page, in the dark and light themes, at phone (390x844) and desktop
// (1440x900) widths, after fonts load and every finite CSS animation (the
// .reveal fadeUp) has finished. A palette edit that drops a text/background
// pair below WCAG AA (spec/light-mode-toggle.md section 5.4) fails this spec.
//
// Themes:
//   - Main site: dark is the default; light is what a returning visitor who
//     chose light gets (localStorage.theme = 'light', read by the inline
//     theme-init script before first paint; spec/light-mode-toggle.md 5.1).
//   - Prompted: a self-contained page with no theme toggle. Its "light" run
//     emulates an OS-level light preference (prefers-color-scheme: light),
//     which is the only theme input a prompted visitor can supply, so a future
//     light media query on that page is covered too.
//
// No first-party mocks: every page is the served page (staging in the
// Deploy Staging E2E gate, a local static server when run locally).
// Prompted origin: PROMPTED_BASE_URL, otherwise derived from
// PLAYWRIGHT_BASE_URL the same way as contact-honeypot.spec.js.
//
// Local run:
//   npx serve -l 5173 public & npx serve -l 5174 prompted &
//   PLAYWRIGHT_BASE_URL=http://localhost:5173 PROMPTED_BASE_URL=http://localhost:5174 \
//     npx playwright test e2e/a11y.spec.js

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
// /contact, both themes, both widths: WCAG 2.2 SC 2.5.8 Target Size (Minimum),
// axe rule `target-size`. The sidebar "Elsewhere" <dd> holds the inline
// `linkedin` / `github` text links (19px tall, 22.8px safe spacing between
// them, 24px required). Fix: give `.side dd a` a 24px min-height/inline-block
// or wider gap. Reported in the B-A11Y-01 PR for a follow-up fix; when it
// ships, the stale-exclusion check below fails until this entry is deleted.
const CONTACT_TARGET_SIZE = {
  rule: 'target-size',
  targets: [
    'dd > a[target="_blank"][rel="noopener noreferrer"]:nth-child(1)', // linkedin
    'a[target="_blank"][rel="noopener noreferrer"]:nth-child(3)', // github
  ],
  why: 'contact sidebar inline social links below 24px target size (WCAG 2.5.8); tracked follow-up',
};
const DOCUMENTED_EXCLUSIONS = {
  '/contact:dark': [CONTACT_TARGET_SIZE],
  '/contact:light': [CONTACT_TARGET_SIZE],
};

function promptedOrigin(baseURL) {
  if (process.env.PROMPTED_BASE_URL) return process.env.PROMPTED_BASE_URL.replace(/\/$/, '');
  const u = new URL(baseURL || 'https://ericreilly.com');
  if (u.hostname === 'ericreilly.com' || u.hostname === 'www.ericreilly.com') {
    return `${u.protocol}//prompted.ericreilly.com`;
  }
  if (u.hostname.endsWith('.ericreilly.com')) {
    return `${u.protocol}//${u.hostname.replace(/\.ericreilly\.com$/, '.prompted.ericreilly.com')}`;
  }
  throw new Error(`Set PROMPTED_BASE_URL: cannot derive the prompted origin from ${baseURL}`);
}

const SURFACES = [
  { key: '/', url: (b) => new URL('/', b).href, themed: true },
  { key: '/about', url: (b) => new URL('/about', b).href, themed: true },
  { key: '/projects', url: (b) => new URL('/projects', b).href, themed: true },
  { key: '/contact', url: (b) => new URL('/contact', b).href, themed: true },
  { key: 'prompted', url: (b) => `${promptedOrigin(b)}/`, themed: false },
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
          if (surface.themed) {
            await page.addInitScript((t) => {
              try {
                if (t === 'light') localStorage.setItem('theme', 'light');
                else localStorage.removeItem('theme');
              } catch (e) {
                /* storage blocked: dark default is still what renders */
              }
            }, theme);
          }

          const res = await page.goto(surface.url(baseURL));
          expect(res && res.status(), `${surface.key} is served`).toBe(200);
          await settle(page);

          if (surface.themed) {
            // The theme under test is the one actually rendered, and the toggle reflects it.
            const attr = await page.evaluate(() => document.documentElement.getAttribute('data-theme'));
            expect(attr, 'data-theme on <html>').toBe(theme === 'light' ? 'light' : null);
            const toggle = page.locator('.nav-links button[aria-label="Toggle color theme"]');
            await expect(toggle).toBeVisible();
            await expect(toggle).toHaveAttribute('aria-pressed', String(theme === 'light'));
          }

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
