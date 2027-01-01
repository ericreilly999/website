// @ts-check
// Case study pages (spec/case-studies.md). Read-only GETs against the served site.
const fs = require('fs');
const path = require('path');
const { test, expect } = require('@playwright/test');
const AxeBuilder = require('@axe-core/playwright').default;
const { NAV_HREFS, LINKEDIN_URL, GITHUB_URL, settle } = require('./support/site-harness');

const ROOT = path.join(__dirname, '..');
const LLC_NAME = 'White Glove Integrated Solutions LLC';
const STUDIES = [
  { slug: 'case-study-gencast', project: 'GenCast' },
  { slug: 'case-study-drinkup', project: 'DrinkUp' },
  { slug: 'case-study-loopworks', project: 'Loopworks', sections: 8 },
];
const WCAG_TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22a', 'wcag22aa'];

for (const { slug, project, sections = 6 } of STUDIES) {
  const url = `/${slug}`;

  test.describe(`Case study: ${project}`, () => {
    test('CS-AC-01 served with its own title, description, canonical, one h1, shared nav and footer', async ({ page }) => {
      const res = await page.goto(url);
      expect(res && res.status()).toBe(200);
      await expect(page).toHaveTitle(`${project} case study · Eric Reilly`);
      const desc = (await page.locator('meta[name="description"]').getAttribute('content')) || '';
      expect(desc.length).toBeGreaterThan(40);
      await expect(page.locator('link[rel="canonical"]')).toHaveAttribute('href', `https://ericreilly.com/${slug}`);
      await expect(page.locator('h1')).toHaveCount(1);
      await expect(page.locator('h1')).toContainText(project);
      expect(await page.locator('.nav-links > a').evaluateAll((els) => els.map((e) => e.getAttribute('href')))).toEqual(NAV_HREFS);
      await expect(page.locator('.nav-links a.active')).toHaveCount(1);
      await expect(page.locator('.nav-links a.active')).toHaveAttribute('href', '/projects');
      expect(await page.locator('footer a').evaluateAll((els) => els.map((e) => e.getAttribute('href')))).toEqual([LINKEDIN_URL, GITHUB_URL, '/contact', '/links', '/privacy']);
    });

    test('CS-AC-02 status matches the project row on /projects', async ({ page }) => {
      await page.goto('/projects');
      const row = page.locator('.row', { has: page.locator('.title', { hasText: project }) });
      const status = (await row.locator('.status').innerText()).trim();
      await page.goto(url);
      await expect(page.locator('[data-case-status]')).toHaveText(status);
      for (const other of STUDIES.filter((s) => s.slug !== slug)) {
        await page.goto(`/${other.slug}`);
        await expect(page.locator(`a.tile[href="${url}"] .tile-status`), `tile on /${other.slug}`).toHaveText(status);
      }
    });

    test('CS-AC-03 the /projects row links here', async ({ page }) => {
      await page.goto('/projects');
      const row = page.locator('.row', { has: page.locator('.title', { hasText: project }) });
      const link = row.getByRole('link', { name: `${project} case study` });
      await expect(link).toBeVisible();
      await link.click();
      await expect(page).toHaveURL(new RegExp(`${url}$`));
    });

    test('CS-AC-04 links to the other case studies, projects and contact, and no internal reference is broken', async ({ page, request, baseURL }) => {
      await page.goto(url);
      const main = page.locator('section');
      for (const other of STUDIES.filter((s) => s.slug !== slug)) {
        await expect(main.locator(`a.tile[href="/${other.slug}"]`)).toHaveCount(1);
      }
      await expect(main.locator('a[href="/projects"]')).toHaveCount(1);
      await expect(main.locator('a.cta-btn[href="/contact"]')).toHaveCount(1);
      const refs = await page.locator('a[href], link[href], script[src]').evaluateAll((els) =>
        els.map((el) => el.getAttribute('href') || el.getAttribute('src')));
      const base = String(baseURL);
      const internal = [...new Set(refs.map((r) => new URL(String(r), new URL(url, base)).href))]
        .filter((u) => new URL(u).origin === new URL(base).origin);
      expect(internal.length).toBeGreaterThan(5);
      for (const u of internal) expect((await request.get(u)).status(), u).toBe(200);
    });

    test('CS-AC-05 no em dash, price, account id, decision id or private repo link', async ({ page }) => {
      const res = await page.goto(url);
      const html = res ? await res.text() : '';
      expect(html).not.toContain('—');
      expect(html.replace(/<footer[\s\S]*?<\/footer>/i, '')).not.toMatch(/white\s?glove/i);
      expect(html).toContain(LLC_NAME);
      const text = await page.locator('body').innerText();
      expect(text).not.toMatch(/\$\s?\d|\b\d{12}\b|\b[A-Z]{1,3}-\d+\b/);
      const repos = await page.locator('section a[href*="github.com"]').evaluateAll((els) => els.map((e) => e.getAttribute('href')));
      for (const r of repos) expect(r).toBe('https://github.com/ericreilly999/website');
    });

    test('CS-AC-10 fonts come from this site, not from Google', async ({ page, baseURL }) => {
      const fonts = [];
      page.on('request', (r) => {
        if (r.resourceType() === 'font' || /fonts\.(googleapis|gstatic)\.com/.test(r.url())) fonts.push(r.url());
      });
      await page.goto(url);
      await settle(page);
      expect(fonts.length).toBeGreaterThan(0);
      for (const f of fonts) expect(new URL(f).origin, f).toBe(new URL(String(baseURL)).origin);
    });

    for (const width of [375, 390, 1280]) {
      test(`CS-AC-06 no sideways overflow at ${width}px and the theme toggle works`, async ({ page }) => {
        await page.setViewportSize({ width, height: 812 });
        await page.goto(url);
        await settle(page);
        const over = await page.evaluate(() => ({
          doc: document.documentElement.scrollWidth,
          win: window.innerWidth,
          bad: [...document.querySelectorAll('.wrap *')]
            .filter((el) => el.getBoundingClientRect().right > window.innerWidth + 1)
            .map((el) => el.tagName + '.' + el.className),
        }));
        expect(over.bad).toEqual([]);
        expect(over.doc).toBeLessThanOrEqual(over.win);
        await page.locator('.theme-toggle').click();
        await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');
        await page.reload();
        await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');
      });
    }

    for (const theme of ['dark', 'light']) {
      for (const vp of [{ width: 390, height: 844 }, { width: 1440, height: 900 }]) {
        test(`CS-AC-07 no WCAG A/AA violation, ${theme}, ${vp.width}px`, async ({ page }) => {
          await page.setViewportSize(vp);
          await page.addInitScript((t) => { if (t === 'light') localStorage.setItem('theme', 'light'); }, theme);
          const res = await page.goto(url);
          expect(res && res.status()).toBe(200);
          await settle(page);
          expect(await page.evaluate(() => document.documentElement.getAttribute('data-theme'))).toBe(theme === 'light' ? 'light' : null);
          const { violations } = await new AxeBuilder({ page }).withTags(WCAG_TAGS).analyze();
          expect(violations.flatMap((v) => v.nodes.map((n) => `${v.id} @ ${n.target.join(' ')}`))).toEqual([]);
        });
      }
    }
  });

  test.describe(`Case study without JavaScript: ${project}`, () => {
    test.use({ javaScriptEnabled: false });
    test('CS-AC-09 content still shows', async ({ page }) => {
      const res = await page.goto(url);
      expect(res && res.status()).toBe(200);
      await expect(page.locator('h1')).toBeVisible();
      await expect(page.locator('[data-case-status]')).toBeVisible();
      await expect(page.locator('.cta-btn')).toBeVisible();
      await expect(page.locator('section')).toHaveCount(sections);
      for (const sel of ['.lede', '.prose p', '.steps li', '.grid-2 .cell', '.highlights li', 'a.tile']) {
        const items = await page.locator(sel).all();
        expect(items.length, sel).toBeGreaterThan(0);
        for (const item of items) {
          await expect(item, sel).toBeVisible();
          expect((await item.innerText()).trim().length, sel).toBeGreaterThan(10);
        }
      }
    });
  });
}

test('CS-AC-01 titles and descriptions are unique across the case studies and /projects', async ({ page }) => {
  const seen = new Set();
  for (const p of ['/projects', ...STUDIES.map((s) => `/${s.slug}`)]) {
    await page.goto(p);
    seen.add(await page.title());
    seen.add(await page.locator('meta[name="description"]').getAttribute('content'));
  }
  expect(seen.size).toBe((STUDIES.length + 1) * 2);
});

test('CS-AC-03 only the three case study projects link to one', async ({ page }) => {
  await page.goto('/projects');
  const hrefs = await page.locator('.row a[href^="/case-study"]').evaluateAll((els) => els.map((e) => e.getAttribute('href')));
  expect(hrefs.sort()).toEqual(STUDIES.map((s) => `/${s.slug}`).sort());
});

test('CS-AC-12 the removed fleet tooling page is gone and the GenCast page does not mention Prompted', async ({ page }) => {
  expect(fs.existsSync(path.join(ROOT, 'public', 'case-study-fleet.html'))).toBe(false);
  for (const p of ['/projects', ...STUDIES.map((s) => `/${s.slug}`)]) {
    await page.goto(p);
    await expect(page.locator('a[href*="case-study-fleet"]'), p).toHaveCount(0);
  }
  await page.goto('/case-study-gencast');
  expect(await page.content()).not.toMatch(/prompted/i);
});

test('CS-AC-11 Loopworks is shown as unreleased, with its origins, and makes no customer or result claims', async ({ page }) => {
  for (const url of ['/projects', '/case-study-loopworks']) {
    await page.goto(url);
    const scope = url === '/projects'
      ? page.locator('.row', { has: page.locator('.title', { hasText: 'Loopworks' }) })
      : page.locator('.wrap');
    await expect(scope).toContainText('In early development, not released yet');
    await expect(scope).toContainText(/fleet console/i);
    await expect(scope).toContainText(/fleet tooling/i);
    await expect(scope).toContainText(/customizable/i);
    await expect(scope).toContainText(/no sign-up/i);
    await expect(scope).toContainText(/not in use yet|none of them is in use/i);
    await expect(scope).not.toContainText(/[™®]|generally available|our customers|join the waitlist|cannot be bypassed/i);
  }
  await expect(page.locator('.section-label', { hasText: 'built, not yet in use' })).toBeVisible();
  await expect(page.locator('.wrap')).toContainText('There is no public release, no sign-up, and nobody outside is using it.');
  await expect(page.locator('.wrap')).toContainText('has not happened yet');
  await expect(page.locator('section a[target="_blank"]')).toHaveCount(0);
  // The owner approved naming these four planned features, without dates, and no others.
  await expect(page.locator('.achievements-label')).toHaveText(/planned, not built yet/i);
  await expect(page.locator('[data-planned] li')).toHaveText([/loops a team can change/i, /features, bugs, and hotfixes/i, /AI model for each stage/i, /Slack, Teams, or email/i]);
});

test('CS-AC-08 build script, deploy workflows and sitemap include every case study', async ({ request }) => {
  const build = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).scripts.build;
  const xml = await (await request.get('/sitemap.xml')).text();
  for (const { slug } of STUDIES) {
    expect(build).toContain(`'${slug}.html'`);
    expect(xml).toContain(`<loc>https://ericreilly.com/${slug}</loc>`);
    for (const file of ['deploy-staging.yml', 'deploy-prod.yml']) {
      const wf = fs.readFileSync(path.join(ROOT, '.github', 'workflows', file), 'utf8');
      const loops = wf.match(/for page in [^;]+; do/g) || [];
      expect(loops.length, file).toBeGreaterThanOrEqual(1);
      for (const l of loops) expect(l.split(/\s+|;/), `${file}: ${l}`).toContain(slug);
    }
  }
});
