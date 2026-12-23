// The deployed file set (B-REL-02): what `npm run build` copies, that no page
// asks a third party for fonts, and that unknown paths are configured as 404.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const read = (...p) => fs.readFileSync(path.join(ROOT, ...p), 'utf8');
const htmlFiles = (dir) => fs.readdirSync(path.join(ROOT, dir)).filter((f) => f.endsWith('.html'));
const fontUrls = (css) => [...css.matchAll(/url\('?\/?(fonts\/[^')]+)'?\)/g)].map((m) => m[1]);

test('npm run build copies every page, the Search Console file and the fonts', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'site-build-'));
  try {
    fs.copyFileSync(path.join(ROOT, 'package.json'), path.join(tmp, 'package.json'));
    fs.cpSync(path.join(ROOT, 'public'), path.join(tmp, 'public'), { recursive: true });
    execSync('npm run build', { cwd: tmp, stdio: 'pipe' });
    const built = (f) => fs.readFileSync(path.join(tmp, 'build', f));
    for (const f of [...htmlFiles('public'), ...fs.readdirSync(path.join(ROOT, 'public/fonts')).map((n) => `fonts/${n}`)]) {
      assert.deepEqual(built(f), fs.readFileSync(path.join(ROOT, 'public', f)), f);
    }
    assert.equal(built('google5125689d7ed988c4.html').toString().trim(), 'google-site-verification: google5125689d7ed988c4.html');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('no page or stylesheet refers to Google Fonts hosts, and every font file it names exists', () => {
  for (const dir of ['public', 'prompted']) {
    const files = [...htmlFiles(dir), ...(dir === 'public' ? ['shared.css'] : [])];
    const urls = files.flatMap((f) => {
      const src = read(dir, f);
      assert.doesNotMatch(src, /fonts\.(googleapis|gstatic)\.com/, `${dir}/${f}`);
      return fontUrls(src);
    });
    assert.ok(new Set(urls).size >= 4, `${dir} declares its four fonts`);
    for (const u of urls) assert.ok(fs.existsSync(path.join(ROOT, dir, u)), `${dir}/${u}`);
  }
});

test('404 pages use root-relative URLs only, because they are served at any path depth', () => {
  for (const f of ['public/404.html', 'prompted/404.html']) {
    const refs = [...read(f).matchAll(/(?:href|src)="([^"]+)"|url\('([^']+)'\)/g)].map((m) => m[1] || m[2]);
    assert.ok(refs.length > 0, f);
    for (const r of refs) assert.match(r, /^(\/|https:\/\/)/, `${f}: ${r}`);
    assert.match(read(f), /<meta name="robots" content="noindex" \/>/, f);
  }
});

test('Terraform keeps the 404 status for unknown paths and points at 404.html', () => {
  const tf = read('terraform/modules/static_site/main.tf');
  const block = /custom_error_response \{([^}]*)\}/.exec(tf)[1];
  assert.match(block, /error_code\s+= 404/);
  assert.match(block, /response_code\s+= 404/);
  assert.match(block, /response_page_path\s+= "\/404\.html"/);
  assert.match(tf, /error_document \{\s+key = "404\.html"/);
});

test('deploy workflows skip the font upload when the ref has no fonts folder, so a rollback still deploys', () => {
  for (const f of ['deploy-staging.yml', 'deploy-prod.yml']) {
    const wf = read('.github/workflows', f);
    for (const dir of ['build/fonts', 'prompted/fonts']) {
      assert.match(wf, new RegExp(`if \\[ -d ${dir} \\]; then\\s+aws s3 sync ${dir}/ `), `${f}: ${dir}`);
    }
  }
});

test('no en dash on any main-site page (B-REL-02 e)', () => {
  for (const f of htmlFiles('public')) assert.doesNotMatch(read('public', f), /–|&ndash;/, f);
});
