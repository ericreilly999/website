// @ts-check
const { test, expect } = require('@playwright/test');
const { guardGoogle, routeSiteConfig } = require('./support/site-harness');

// spec/small-business-home.md SB-AC-05, 07: who leads the work, with facts from /about, and the headshot.
test.describe('Homepage: who leads the work', () => {
  test.beforeEach(async ({ page }) => {
    await page.goto('/');
  });

  test('SB-AC-05 names the lead, the current title and the track record, and links to /about', async ({ page }) => {
    const exp = page.locator('section#experience');
    await expect(exp.locator('h2')).toHaveText('Who leads the work');
    await expect(exp.locator('p')).toHaveCount(1);
    await expect(exp).toContainText('led by Eric Reilly, with more people brought in when needed');
    await expect(exp).toContainText('Eric is a Cloud Architect with 8 years of experience in financial technology and PE-backed software platforms. He has a strong track record in completing complex technical projects on time and on budget.');
    await expect(exp).not.toContainText(/%|incident/);
    await expect(exp.locator('a')).toHaveAttribute('href', '/about');
    await page.goto('/about');
    await expect(page.locator('body')).toContainText('Cloud Architect');
    await expect(page.locator('body')).toContainText('over 70% in one year');
    await expect(page.locator('header.hero')).toContainText('8 years'); // same number as the home page
  });

  for (const p of ['/', '/about']) {
    test(`SB-AC-07 the headshot loads on ${p} with a text alternative`, async ({ page }) => {
      await page.goto(p);
      const img = page.locator('img.headshot');
      await expect(img).toHaveAttribute('alt', 'Eric Reilly');
      await img.scrollIntoViewIfNeeded();
      await expect.poll(() => img.evaluate((el) => /** @type {HTMLImageElement} */ (el).naturalWidth)).toBe(640);
    });
  }

  test('SB-AC-08 the home and contact pages speak as "we" and claim no team or headcount', async ({ page }) => {
    for (const p of ['/?hero=a', '/?hero=b', '/contact']) {
      await page.goto(p);
      const text = await page.locator('body').innerText();
      expect(text, p).not.toMatch(/\b(I|I'm|I'll|me|my)\b/);
      expect(text, p).not.toMatch(/\bour (team|engineers|staff)|team of|\d+ (people|engineers)/i);
      expect(text, p).toMatch(/remote-first, with onsite work in Tampa/i);
      expect(await page.locator('header.hero').innerText(), p).not.toMatch(/remote/i);
    }
  });

  // The banner only shows on the live hostname, so without this the check above never sees it on staging.
  test('SB-AC-08 the analytics banner on the home and contact pages does not say "I"', async ({ page, context, baseURL }) => {
    await guardGoogle(context);
    await routeSiteConfig(page, baseURL);
    for (const p of ['/?hero=a', '/?hero=b', '/contact']) {
      await page.goto(p);
      const banner = page.locator('.consent-banner');
      await expect(banner, p).toBeVisible();
      expect(await banner.innerText(), p).not.toMatch(/\b(I|I'm|I'll|me|my)\b/);
    }
  });

  test('no company names, jargon or long dashes', async ({ page }) => {
    const text = await page.locator('#experience').innerText();
    expect(text).not.toMatch(/Togetherwork|FIS|Datadog|Sev 1|SRE|ARR|—|–/);
  });
});
