// Guards the 2026-12 design clean-up (spec/design-cleanup.md): the removed
// decoration must not come back through a copied page or an old snippet.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';

const dir = new URL('../../public/', import.meta.url);
const read = (f) => readFileSync(new URL(f, dir), 'utf8');
const pages = readdirSync(dir).filter((f) => f.endsWith('.html') && !f.startsWith('google'));
const REMOVED = ['grain', 'kicker', 'cursor', 'num', 'n', 'cta-tag', 'cta-dot', 'reveal'];

for (const page of pages) {
  test(`${page} has no removed decoration and no skipped heading level`, () => {
    const html = read(page);
    const classes = [...html.matchAll(/class="([^"]*)"/g)].flatMap((m) => m[1].split(/\s+/));
    assert.deepEqual(REMOVED.filter((c) => classes.includes(c)), []);
    assert.doesNotMatch(html, /→/);
    const levels = [...html.matchAll(/<h([1-6])[\s>]/g)].map((m) => Number(m[1]));
    levels.reduce((prev, level) => {
      assert.ok(level <= prev + 1, `h${prev} is followed by h${level}`);
      return level;
    }, 0);
  });
}

test('shared.css has no tracked capitals, looping animation, background grid, gradient or extra counter', () => {
  const css = read('shared.css');
  assert.doesNotMatch(css, /text-transform:\s*uppercase/);
  assert.doesNotMatch(css, /\binfinite\b/);
  assert.doesNotMatch(css, /gradient\(/);
  assert.deepEqual([...css.matchAll(/counter-increment:\s*(\w+)/g)].map((m) => m[1]), ['step']);
  assert.doesNotMatch(css, /background-size:\s*\d+px \d+px/);
});
