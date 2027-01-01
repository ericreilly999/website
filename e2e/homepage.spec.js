// @ts-check
const { test, expect } = require('@playwright/test');

const EM_DASH = '—';
const LINKEDIN_URL = 'https://www.linkedin.com/in/eric-reilly-sre/';

// Q-25: the landing page is the consulting pitch. Work history lives on /about.
// 0.3.0 (WS3-FR-26): the home page carries two hero copies (A/B test). This
// spec pins variant A with ?hero=a so every assertion stays deterministic.
test.describe('Homepage (consulting pitch)', () => {
  test.beforeEach(async ({ page }) => {
    await page.goto('/?hero=a');
  });

  test('page title leads with the name and describes the offer', async ({ page }) => {
    await expect(page).toHaveTitle('Eric Reilly · The tech department for your small business');
  });

  test('meta description is on-pitch and has no White Glove or availability wording', async ({ page }) => {
    const content = (await page.locator('meta[name="description"]').getAttribute('content')) || '';
    expect(content.length).toBeGreaterThan(40);
    expect(content).toMatch(/website/i);
    expect(content).not.toMatch(/white glove|part-time|selective/i);
    expect(content).not.toContain(EM_DASH);
  });

  test('WS3-AC-11 hero leads with the name, then the headline and one-line sub (variant A)', async ({ page }) => {
    const name = page.locator('header.hero .hero-name');
    await expect(name).toHaveText('Eric Reilly');
    const heroA = page.locator('header.hero .hero-copy[data-variant="a"]');
    const headline = heroA.locator('h1.headline');
    await expect(headline).toHaveText('The tech department for your small business.');
    await expect(headline.locator('.token')).not.toHaveCount(0);
    await expect(heroA.locator('.sub')).toHaveText("Websites, apps, and the systems behind them. We build it, fix it, and keep it running, so you don't have to.");
    const nameBox = await name.boundingBox();
    const headlineBox = await headline.boundingBox();
    expect(nameBox.y).toBeLessThan(headlineBox.y);
  });

  test("hero has exactly two CTA buttons: Work with us (/contact) and See our work (/projects)", async ({ page }) => {
    const links = page.locator('.hero-links li a');
    await expect(links).toHaveCount(2);
    await expect(links.nth(0).locator('.label')).toHaveText('Work with us');
    await expect(links.nth(0)).toHaveAttribute('href', '/contact');
    await expect(links.nth(1).locator('.label')).toHaveText('See our work');
    await expect(links.nth(1)).toHaveAttribute('href', '/projects');
  });

  test('SB-AC-02 the offer is five short cards, who it is for, and what is not covered', async ({ page }) => {
    await expect(page.locator('.section-label').first()).toHaveText('What we handle');
    await expect(page.locator('#tiers .prose')).toHaveText('For small to medium businesses with limited technical staff or knowledge. Engagements are remote-first, with onsite work in Tampa available as needed.');
    const cards = page.locator('#tiers .tier');
    await expect(cards.locator('h3')).toHaveText(['Websites', 'Apps', 'Automations', 'Hosting and cloud', 'Fractional leadership']);
    await expect(cards.locator('.tier-desc')).toHaveText([
      'A site that says what you do, where customers can book or get in touch.',
      'A web or mobile app for your customers or your team.',
      'We connect the tools you already use and let software do the tasks you repeat by hand.',
      'The place it all runs. We set it up, keep it running, and check what you are paying for.',
      'Senior technical direction without a full-time hire. We set priorities, help you choose tools and vendors, and guide the people doing the work.',
    ]);
    await expect(cards.locator('.tier-term')).toHaveText(['Typical time: 1 month', 'Typical time: 2-3 months', 'Typical time: 3+ months']);
    await expect(page.locator('#tiers .tier-note')).toHaveText("We don't cover hardware or everyday IT, such as laptops, printers, Wi-Fi, and email problems.");
    await expect(page.locator('#tiers li')).toHaveCount(0);
  });

  test('SB-AC-03 no enterprise, cloud or reliability service is offered on the home, about or contact page', async ({ page }) => {
    await expect(page.locator('body')).not.toContainText(/enterprise|cloud reliability|cost optimization/i);
    await page.goto('/about');
    await expect(page.locator('section.cta')).toContainText('a tech department for small businesses');
    await expect(page.locator('section.cta')).not.toContainText(/reliability/i);
    await page.goto('/contact');
    await expect(page.locator('main, .wrap').first()).not.toContainText(/reliability/i);
  });

  test('SB-AC-04 nothing links to the removed services page', async ({ page }) => {
    for (const p of ['/', '/about', '/projects', '/contact', '/links', '/privacy', '/case-study-gencast']) {
      await page.goto(p);
      await expect(page.locator('a[href^="/services"]'), p).toHaveCount(0);
    }
  });

  test('no prices, no White Glove, no availability line', async ({ page }) => {
    const text = await page.locator('body').innerText();
    // T-07 / WS-19: the footer names the legal entity "White Glove Integrated Solutions LLC";
    // the White Glove check excludes the footer only (e2e/footer-llc.spec.js pins the footer).
    const outsideFooter = await page.locator('body').evaluate((b) => {
      const c = b.cloneNode(true);
      c.querySelectorAll('footer').forEach((n) => n.remove());
      return c.innerText;
    });
    expect(text).not.toMatch(/\$\s?\d/);
    expect(outsideFooter).not.toMatch(/white glove/i);
    expect(text).not.toMatch(/part-time/i);
    expect(text).not.toMatch(/open for selective/i);
  });

  test('proof strip: GenCast, This website, DrinkUp tiles link to /projects', async ({ page }) => {
    const tiles = page.locator('#proof a.tile');
    await expect(tiles).toHaveCount(3);
    const expected = [
      ['GenCast', 'In production, waitlist open'],
      ['This website', 'Live'],
      ['DrinkUp', 'Paused before launch'],
    ];
    for (let i = 0; i < 3; i++) {
      await expect(tiles.nth(i)).toHaveAttribute('href', '/projects');
      await expect(tiles.nth(i).locator('.tile-title')).toHaveText(expected[i][0]);
      await expect(tiles.nth(i).locator('.tile-status')).toHaveText(expected[i][1]);
    }
    // GenCast runs in production behind a waitlist, so saying so is fine. What the tile must not do
    // is quote prices, claim customers, or suggest that anyone can use it today.
    await expect(tiles.nth(0)).not.toContainText(/\$\d|customers|launched|generally available|open to everyone/i);
  });

  test('how it works has four ordered steps', async ({ page }) => {
    const steps = page.locator('#how ol.steps li');
    await expect(steps).toHaveCount(4);
    await expect(steps.nth(0)).toContainText(/intro call/i);
    await expect(steps.nth(1)).toContainText(/fixed quote/i);
    await expect(steps.nth(1)).toContainText('Ongoing work has a fixed monthly fee, agreed up front.');
    await expect(steps.nth(2)).toContainText(/build/i);
    await expect(steps.nth(3)).toContainText(/handoff/i);
    await expect(steps.nth(3)).toContainText(/ongoing support/i);
  });

  test('sections appear in order: hero, offer, how it works, proof, experience, CTA', async ({ page }) => {
    const ys = [];
    for (const sel of ['header.hero', '#tiers', '#how', '#proof', '#experience', 'section.cta']) {
      const box = await page.locator(sel).boundingBox();
      ys.push(box.y);
    }
    expect(ys).toEqual([...ys].sort((a, b) => a - b));
  });

  test('CTA section links to the contact form', async ({ page }) => {
    await expect(page.locator('section.cta')).toBeVisible();
    await expect(page.locator('.cta-btn')).toBeVisible();
    await expect(page.locator('.cta-btn')).toHaveAttribute('href', '/contact');
    await expect(page.locator('section.cta')).toContainText(/fixed quote/i);
  });

  test('full work history is not on the landing page (only the #experience summary)', async ({ page }) => {
    await expect(page.locator('.highlights, .roles, .achievements')).toHaveCount(0);
    await expect(page.locator('.rows .row')).toHaveCount(0);
    await expect(page.getByText('FIS Global')).toHaveCount(0);
    await expect(page.getByText('Togetherwork')).toHaveCount(0);
    await expect(page.getByText('Bloomsburg')).toHaveCount(0);
  });

  test('hero has no prompted podcast link', async ({ page }) => {
    await expect(page.locator('.hero-links a[href*="prompted.ericreilly.com"]')).toHaveCount(0);
  });

  test('nav has about, projects, contact, linkedin, github; none active on the landing page', async ({ page }) => {
    const nav = page.locator('.nav-links');
    await expect(nav.locator('a[href="/about"]')).toBeVisible();
    await expect(nav.locator('a[href="/projects"]')).toBeVisible();
    await expect(nav.locator('a[href="/contact"]')).toBeVisible();
    await expect(nav.locator(`a[href="${LINKEDIN_URL}"]`)).toBeVisible();
    await expect(nav.locator('a[href*="github.com"]')).toBeVisible();
    await expect(nav.locator('a.active')).toHaveCount(0);
  });

  test('footer renders with current year, linkedin, github, contact link', async ({ page }) => {
    const footer = page.locator('footer');
    await expect(footer.locator(`a[href="${LINKEDIN_URL}"]`)).toBeVisible();
    await expect(footer.locator('a[href*="github.com"]')).toBeVisible();
    await expect(footer.locator('a[href="/contact"]')).toBeVisible();
    await expect(footer).toContainText(new Date().getFullYear().toString());
  });

  test('no em dash appears anywhere in body text', async ({ page }) => {
    const bodyText = await page.locator('body').innerText();
    expect(bodyText).not.toContain(EM_DASH);
  });
});
