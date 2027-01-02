// The deployed file set (B-REL-02): what `npm run build` copies, that no page
// asks a third party for fonts, and that unknown paths are configured as 404.
// Also the markup every page repeats: canonical link and footer (B-UI-01).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, execSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';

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
    for (const f of [...htmlFiles('public'), 'eric-reilly.jpg', ...fs.readdirSync(path.join(ROOT, 'public/fonts')).map((n) => `fonts/${n}`)]) {
      assert.deepEqual(built(f), fs.readFileSync(path.join(ROOT, 'public', f)), f);
    }
    assert.equal(built('google5125689d7ed988c4.html').toString().trim(), 'google-site-verification: google5125689d7ed988c4.html');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('no page or stylesheet refers to Google Fonts hosts, and every font file it names exists', () => {
  const urls = [...htmlFiles('public'), 'shared.css'].flatMap((f) => {
    const src = read('public', f);
    assert.doesNotMatch(src, /fonts\.(googleapis|gstatic)\.com/, f);
    return fontUrls(src);
  });
  assert.ok(new Set(urls).size >= 4, 'the site declares its four fonts');
  for (const u of urls) assert.ok(fs.existsSync(path.join(ROOT, 'public', u)), u);
});

test('the 404 page uses root-relative URLs only, because it is served at any path depth', () => {
  for (const f of ['public/404.html']) {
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
    assert.match(wf, /if \[ -d build\/fonts \]; then\s+aws s3 sync build\/fonts\/ /, f);
  }
});

test('no en dash on any main-site page (B-REL-02 e)', () => {
  for (const f of htmlFiles('public')) assert.doesNotMatch(read('public', f), /–|&ndash;/, f);
});

test('the Prompted site is gone: no folder, deploy job, setting or Terraform for it (CS-OPS-01)', () => {
  assert.ok(!fs.existsSync(path.join(ROOT, 'prompted')));
  const files = ['.github/workflows', 'terraform/envs/staging', 'terraform/envs/prod', 'terraform/modules'].flatMap((dir) =>
    fs.readdirSync(path.join(ROOT, dir), { recursive: true }).map((f) => path.join(dir, f)).filter((f) => /\.(yml|tf|tfvars|mjs|example)$/.test(f)));
  assert.ok(files.length >= 20, `found ${files.length} files`);
  for (const f of files) assert.doesNotMatch(read(f), /prompted/i, f);
});

test('Deploy Staging serves the deployed commit, and .project/checks.json reads it back (SB-OPS-02)', () => {
  const steps = parse(read('.github/workflows/deploy-staging.yml')).jobs['deploy-site'].steps;
  const at = (name) => steps.findIndex((s) => s.name === name);
  const stamp = at('Record the deployed commit');
  assert.ok(at('Build website') >= 0 && at('Build website') < stamp, 'after the build');
  assert.ok(stamp < at('Upload assets to S3 (staging)'), 'before the upload');

  const command = JSON.parse(read('.project/checks.json')).readBacks.servedCommit.staging;
  const url = 'https://staging.ericreilly.com/version.txt';
  assert.ok(command.includes(url), command);

  // Run both for real: the step in a scratch repository, then the command on the file it
  // wrote, and on the home page, which is what an address with no file returns today.
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'served-commit-'));
  try {
    const sh = (cmd) => execFileSync('bash', ['-eo', 'pipefail', '-c', cmd], { cwd: tmp, encoding: 'utf8' });
    const readBack = (file) => sh(command.replace(url, `file://${path.join(tmp, file)}`));
    sh('git init -q . && git -c user.name=t -c user.email=t@example.com -c commit.gpgsign=false commit -q --allow-empty -m t && mkdir build');
    sh(steps[stamp].run);
    assert.equal(readBack('build/version.txt'), sh('git rev-parse HEAD'));
    fs.copyFileSync(path.join(ROOT, 'public/index.html'), path.join(tmp, 'build/home.html'));
    assert.throws(() => readBack('build/home.html'), 'a page is not a commit');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('the jobs after the main-site deploy still wait for it', () => {
  const jobs = (f) => parse(read('.github/workflows', f)).jobs;
  assert.deepEqual(Object.keys(jobs('deploy-staging.yml')), ['test', 'deploy-site', 'e2e']);
  assert.deepEqual(Object.keys(jobs('deploy-prod.yml')), ['verify', 'deploy-site', 'smoke']);
  assert.equal(jobs('deploy-staging.yml').e2e.needs, 'deploy-site');
  assert.equal(jobs('deploy-prod.yml').smoke.needs, 'deploy-site');
});

test('CS-AC-12 no main-site file mentions Prompted or the fleet tooling', () => {
  const files = fs.readdirSync(path.join(ROOT, 'public')).filter((f) => /\.(html|js|css|xml|txt)$/.test(f));
  assert.ok(files.length >= 15, `found ${files.length} files`);
  for (const f of files) assert.doesNotMatch(read('public', f), /prompted|fleet/i, f);
});

// Every main-site page with a <body>; the Search Console file is a bare token.
const sitePages = () => htmlFiles('public').filter((f) => read('public', f).includes('<body'));

test('every indexable page has one canonical link, to its own address, matching the sitemap', () => {
  const pages = sitePages().filter((f) => f !== '404.html');
  const expected = pages.map((f) => (f === 'index.html' ? 'https://ericreilly.com' : `https://ericreilly.com/${f.replace(/\.html$/, '')}`));
  pages.forEach((f, i) => {
    const head = read('public', f).split('</head>')[0];
    const tags = head.match(/<link\b[^>]*rel="canonical"[^>]*>/g) || [];
    assert.deepEqual(tags, [`<link rel="canonical" href="${expected[i]}" />`], f);
  });
  const locs = [...read('public/sitemap.xml').matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => m[1].replace(/\/$/, ''));
  assert.deepEqual(locs.sort(), expected.sort());
  // The 404 page answers for any address and is noindex, so it names no canonical one.
  assert.doesNotMatch(read('public/404.html'), /rel="canonical"/);
});

test('the footer is the same on every page (WS3-FR-06, LLC-FR-01)', () => {
  const footer = (f) => (read('public', f).match(/<footer>[\s\S]*?<\/footer>/g) || []).join('');
  const home = footer('index.html');
  assert.match(home, /White Glove Integrated Solutions LLC <span class="accent">·<\/span> eric reilly <span class="accent">·<\/span> made in tampa, fl<\/div>/);
  assert.match(home, /<a href="\/contact">say hi<\/a>/);
  const pages = sitePages();
  assert.ok(pages.length >= 10, `found ${pages.length} pages`);
  for (const f of pages) assert.equal(footer(f), home, f);
});
