// @ts-check
// An unknown path can answer 200 with the home page, so check the content type too.
const { test, expect } = require('@playwright/test');

test('the link preview picture is served as a JPEG', async ({ request }) => {
  const res = await request.get('/link-preview.jpg');
  expect(res.status()).toBe(200);
  expect(res.headers()['content-type']).toMatch(/image\/jpeg/);
});
