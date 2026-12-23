// @ts-check
// B-REL-02: 404 page, Search Console file, stored Decline with consent "none",
// self-hosted fonts. Read-only GETs; Google hosts are stubbed as in the other
// specs, so nothing reaches Google.
//
// Prompted origin: PROMPTED_BASE_URL, or derived from the hostname; the
// prompted checks are skipped when neither gives one.
const { test, expect } = require('@playwright/test');
const { SIX_PAGES, guardGoogle, routeSiteConfig, seedStorage, dataLayer, settle, collectPageErrors } = require('./support/site-harness');

const UNKNOWN = '/no-such-page/at-any-depth';
const LOADED = ['Instrument Serif', 'Inter', 'JetBrains Mono'];

function promptedOrigin(baseURL) {
  if (process.env.PROMPTED_BASE_URL) return process.env.PROMPTED_BASE_URL.replace(/\/$/, '');
  const { protocol, hostname } = new URL(baseURL);
  const site = hostname.replace(/^www\./, '');
  if (site === 'ericreilly.com') return `${protocol}//prompted.ericreilly.com`;
  if (site.endsWith('.ericreilly.com')) return `${protocol}//${site.replace(/ericreilly\.com$/, 'prompted.ericreilly.com')}`;
  return null;
}

/** Loads a page and returns the font families that rendered and any off-site request. */
async function fontsOf(page, url) {
  const origin = new URL(url).origin;
  const fontRequests = [];
  page.on('request', (r) => {
    if (r.resourceType() === 'font' || /fonts\.(googleapis|gstatic)\.com/.test(r.url())) fontRequests.push(r.url());
  });
  await page.goto(url);
  await settle(page);
  const families = await page.evaluate(() => [...document.fonts].filter((f) => f.status === 'loaded').map((f) => f.family.replace(/['"]/g, '')));
  expect(fontRequests.length, `${url} requests fonts`).toBeGreaterThan(0);
  for (const r of fontRequests) expect(new URL(r).origin, r).toBe(origin);
  return families;
}

test.describe('Self-hosted fonts', () => {
  for (const p of SIX_PAGES) {
    test(`${p} loads all three families from this site only`, async ({ page, baseURL }) => {
      expect(await fontsOf(page, new URL(p, baseURL).href)).toEqual(expect.arrayContaining(LOADED));
    });
  }

  test('prompted loads all three families from its own site only', async ({ page, baseURL }) => {
    const origin = promptedOrigin(baseURL);
    test.skip(!origin, 'set PROMPTED_BASE_URL');
    expect(await fontsOf(page, `${origin}/`)).toEqual(expect.arrayContaining(LOADED));
  });
});

test.describe('Unknown paths', () => {
  test('the 404 page says so and links home', async ({ page }) => {
    const errors = collectPageErrors(page);
    await page.goto('/404.html');
    await expect(page).toHaveTitle('Page not found · Eric Reilly');
    await expect(page.locator('h1.headline')).toHaveText('Page not found.');
    await expect(page.locator('.hero-links a')).toHaveAttribute('href', '/');
    expect(errors).toEqual([]);
  });

  test('an unknown nested path returns 404 with the styled 404 page, on both sites', async ({ page, baseURL }) => {
    const local = ['localhost', '127.0.0.1'].includes(new URL(baseURL).hostname);
    test.skip(!local && process.env.EXPECT_REAL_404 !== '1', 'CloudFront change not applied to this environment yet (B-REL-02 a)');
    const res = await page.goto(UNKNOWN);
    expect(res.status()).toBe(404);
    await expect(page.locator('h1.headline')).toHaveText('Page not found.');
    // shared.css loaded from the root, not from /no-such-page/.
    expect(await page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue('--accent').trim())).not.toBe('');
    const origin = promptedOrigin(baseURL);
    if (origin) {
      const prompted = await page.goto(origin + UNKNOWN);
      expect(prompted.status()).toBe(404);
      await expect(page.locator('h1')).toHaveText('Page not found.');
    }
  });
});

test('the Search Console verification file is served', async ({ request }) => {
  const res = await request.get('/google5125689d7ed988c4.html');
  expect(res.status()).toBe(200);
  expect((await res.text()).trim()).toBe('google-site-verification: google5125689d7ed988c4.html');
});

test('consent "none" still respects a stored Decline: nothing loads and no banner shows', async ({ page, context, baseURL }) => {
  const g = await guardGoogle(context);
  await seedStorage(page, { analyticsConsent: 'denied' });
  await routeSiteConfig(page, baseURL, { consent: 'none' });
  for (const p of ['/', '/contact']) {
    await page.goto(p);
    await page.waitForLoadState('networkidle');
    expect(await page.evaluate(() => typeof window['siteAnalytics'].track)).toBe('function');
    await page.evaluate(() => window['siteAnalytics'].track('cta_click', { location: 'hero' }));
    expect(await dataLayer(page), p).toBeNull();
    await expect(page.locator('.consent-banner')).toHaveCount(0);
  }
  expect(g.all()).toEqual([]);
  expect(await page.evaluate(() => localStorage.getItem('analyticsConsent'))).toBe('denied');
});
