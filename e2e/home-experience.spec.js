// @ts-check
const { test, expect } = require('@playwright/test');

// spec/small-business-home.md SB-AC-05: one short paragraph of background, with facts from /about.
test.describe("Homepage: who you'd work with", () => {
  test.beforeEach(async ({ page }) => {
    await page.goto('/');
  });

  test('SB-AC-05 names the current title and the published result, and links to /about', async ({ page }) => {
    const exp = page.locator('section#experience');
    await expect(exp.locator('h2')).toHaveText("Who you'd work with");
    await expect(exp.locator('p')).toHaveCount(1);
    await expect(exp).toContainText('Senior Cloud Architect');
    await expect(exp).toContainText('over 70% in one year');
    await expect(exp.locator('a')).toHaveAttribute('href', '/about');
    await page.goto('/about');
    await expect(page.locator('body')).toContainText('Senior Cloud Architect');
    await expect(page.locator('body')).toContainText('over 70% in one year');
  });

  test('no company names, jargon or long dashes', async ({ page }) => {
    const text = await page.locator('#experience').innerText();
    expect(text).not.toMatch(/Togetherwork|FIS|Datadog|Sev 1|SRE|ARR|—|–/);
  });
});
