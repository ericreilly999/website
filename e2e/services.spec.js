// @ts-check
// /services page (spec/services-page.md, SVC-AC-01..07). No first-party mocks:
// every test drives the served page.
const fs = require('fs');
const path = require('path');
const { test, expect } = require('@playwright/test');
const { guardGoogle, collectPageErrors } = require('./support/site-harness');

const ROOT = path.join(__dirname, '..');
const TIERS = ['launch', 'build', 'scale'];

test.beforeEach(async ({ context }) => {
  await guardGoogle(context);
});

test.describe('/services page', () => {
  test('SVC-AC-01 /services and /services.html return the page, with no script errors', async ({ request, page }) => {
    for (const p of ['/services', '/services.html']) {
      const res = await request.get(p);
      expect(res.status(), p).toBe(200);
      // Hosts may SPA-fallback unknown paths to index.html, so check the body too.
      expect(await res.text(), p).toContain('<title>Services · Eric Reilly</title>');
    }
    const errors = collectPageErrors(page);
    await page.goto('/services');
    await expect(page.locator('h1')).toHaveText('Three ways to work with me.');
    await expect(page.locator('link[rel="canonical"]')).toHaveAttribute('href', 'https://ericreilly.com/services');
    expect(errors).toEqual([]);
  });

  test('SVC-AC-02 each service matches its home page card: name, supporting line, items and term', async ({ page }) => {
    await page.goto('/?hero=a');
    const cards = await page.locator('#tiers .tier').evaluateAll((els) => els.map((el) => ({
      name: el.querySelector('h3').textContent.trim(),
      sub: el.querySelector('.tier-sub').textContent.trim(),
      outcome: el.querySelector('.outcome').textContent.trim(),
      items: [...el.querySelectorAll('li')].map((li) => li.textContent.trim()),
      term: el.querySelector('.tier-term').textContent.replace('Typical term:', '').trim(),
    })));
    expect(cards).toHaveLength(3);
    await page.goto('/services');
    await expect(page.locator('section.service')).toHaveCount(3);
    for (let i = 0; i < TIERS.length; i++) {
      const s = page.locator(`section.service#${TIERS[i]}`);
      await expect(s.locator('h2')).toHaveText(cards[i].name);
      await expect(s.locator('.section-label')).toContainText(cards[i].sub);
      await expect(s.locator('.service-outcome')).toHaveText(cards[i].outcome);
      await expect(s.locator('.service-items li b')).toHaveText(cards[i].items);
      await expect(s.locator('dt', { hasText: 'Typical term' }).locator('+ dd')).toHaveText(cards[i].term);
      await expect(s.locator('dt', { hasText: 'Pricing' }).locator('+ dd')).toHaveText('Fixed quote');
    }
  });

  test('SVC-AC-03 how it works shows the same four steps as the home page', async ({ page }) => {
    await page.goto('/?hero=a');
    const home = (await page.locator('#how ol.steps li').allInnerTexts()).map((t) => t.trim());
    expect(home).toHaveLength(4);
    await page.goto('/services');
    expect((await page.locator('#how ol.steps li').allInnerTexts()).map((t) => t.trim())).toEqual(home);
  });

  test('SVC-AC-04 no prices or guarantees, no em dash, no White Glove outside the footer', async ({ page }) => {
    await page.goto('/services');
    const text = await page.locator('body').evaluate((b) => {
      const c = /** @type {HTMLElement} */ (b.cloneNode(true));
      c.querySelectorAll('footer, script').forEach((n) => n.remove());
      return c.textContent || '';
    });
    expect(text).toMatch(/fixed quote/i);
    expect(text).not.toMatch(/[$€£]\s?\d|\bper (hour|month)\b|starting at|guarantee/i);
    expect(text).not.toMatch(/—|white\s?glove/i);
  });

  test('SVC-AC-05 the button opens the contact form, which offers the "Not sure" option the copy names', async ({ page }) => {
    await page.goto('/services');
    await expect(page.locator('section.cta')).toContainText('Not sure');
    await page.locator('section.cta .cta-btn').click();
    await expect(page).toHaveURL(/\/contact$/);
    await expect(page.locator('#need option[value="Not sure"]')).toHaveCount(1);
  });

  for (const vp of [{ width: 1280, height: 800 }, { width: 375, height: 667 }]) {
    test(`SVC-AC-08 "get started" at the top opens the contact form, on screen without scrolling at ${vp.width}px`, async ({ page }) => {
      await page.setViewportSize(vp);
      await page.goto('/services');
      const button = page.locator('header.hero').getByRole('link', { name: /^get started/i });
      await expect(button).toBeInViewport({ ratio: 1 });
      await button.click();
      await expect(page).toHaveURL(/\/contact$/);
    });
  }

  test('SVC-AC-06 the page is reachable from the nav and from the home page service cards', async ({ page }) => {
    await page.goto('/');
    await page.locator('.nav-links a[href="/services"]').click();
    await expect(page).toHaveURL(/\/services$/);
    await page.goto('/');
    await page.locator('#tiers a[href="/services"]').click();
    await expect(page).toHaveURL(/\/services$/);
    await expect(page).toHaveTitle('Services · Eric Reilly');
  });

  test('SVC-AC-07 build list, deploy page loops and sitemap include the page', async () => {
    const read = (f) => fs.readFileSync(path.join(ROOT, f), 'utf8');
    expect(JSON.parse(read('package.json')).scripts.build).toContain("'services.html'");
    for (const wf of ['deploy-staging.yml', 'deploy-prod.yml']) {
      expect(read(`.github/workflows/${wf}`), wf).toMatch(/for page in [^;]*\bservices\b[^;]*; do/);
      // Rolling back to a tag from before /services must not fail on the missing file.
      expect(read(`.github/workflows/${wf}`), wf).toContain('[ -f "public/${page}.html" ] || continue');
    }
    expect(read('public/sitemap.xml')).toContain('<loc>https://ericreilly.com/services</loc>');
  });
});
