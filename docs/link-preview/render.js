// Renders both versions of the link preview picture. Run from the repository root:
//   node docs/link-preview/render.js
const path = require('path');
const { pathToFileURL } = require('url');
const { chromium } = require('playwright');

(async () => {
  const source = pathToFileURL(path.join(__dirname, 'source.html')).href;
  const browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 1200, height: 630 } });
  for (const [query, file] of [['', 'photo.jpg'], ['?plain', 'plain.jpg']]) {
    await page.goto(source + query);
    await page.evaluate(() => document.fonts.ready);
    await page.screenshot({ path: path.join(__dirname, file), type: 'jpeg', quality: 90 });
  }
  await browser.close();
})();
