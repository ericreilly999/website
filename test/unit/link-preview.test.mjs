// What a shared ericreilly.com link shows: title, description and picture.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';

const dir = new URL('../../public/', import.meta.url);
const read = (f) => readFileSync(new URL(f, dir), 'utf8');
const pages = readdirSync(dir).filter((f) => f.endsWith('.html') && !f.startsWith('google') && f !== '404.html');
const only = (html, re, what) => {
  const found = [...html.matchAll(re)].map((m) => m[1]);
  assert.equal(found.length, 1, `${what}: found ${found.length}`);
  return found[0];
};
const tag = (html, name) => only(html, new RegExp(`<meta (?:property|name)="${name}" content="([^"]*)" />`, 'g'), name);

for (const page of pages) {
  test(`${page} has a link preview that matches the page`, () => {
    const html = read(page);
    assert.equal(tag(html, 'og:title'), only(html, /<title>([^<]*)<\/title>/g, 'title'));
    assert.equal(tag(html, 'og:description'), tag(html, 'description'));
    assert.equal(tag(html, 'og:url'), only(html, /<link rel="canonical" href="([^"]*)" \/>/g, 'canonical'));
    assert.equal(tag(html, 'og:type'), 'website');
    assert.equal(tag(html, 'og:site_name'), 'Eric Reilly');
    assert.equal(tag(html, 'og:image'), 'https://ericreilly.com/link-preview.jpg');
    assert.equal(tag(html, 'og:image:width'), '1200');
    assert.equal(tag(html, 'og:image:height'), '630');
    assert.ok(tag(html, 'og:image:alt'));
    assert.equal(tag(html, 'twitter:card'), 'summary_large_image');
  });
}

test('the picture is a 1200 x 630 JPEG under 300 KB', () => {
  const jpg = readFileSync(new URL('link-preview.jpg', dir));
  assert.ok(jpg.length < 300_000, `${jpg.length} bytes`);
  let at = 2;
  while (!(jpg[at + 1] >= 0xc0 && jpg[at + 1] <= 0xc2)) {
    assert.equal(jpg[at], 0xff);
    at += 2 + jpg.readUInt16BE(at + 2);
  }
  assert.deepEqual([jpg.readUInt16BE(at + 7), jpg.readUInt16BE(at + 5)], [1200, 630]);
});
