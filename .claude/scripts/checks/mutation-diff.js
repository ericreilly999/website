#!/usr/bin/env node
'use strict';
/**
 * mutation-diff: run mutation testing on the implementation files changed against a base ref and
 * report surviving mutants (tests that pass whatever the code does). Stryker for JS/TS, mutmut for
 * Python, both run from the project's own install (no global install, nothing downloaded here).
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { EXIT, CheckError, loadChecksConfig, git, runMain } = require('./lib/common');
const { classifier } = require('./tests-first');

const CHECK = 'mutation-diff';
const USAGE = `
Usage: node mutation-diff.js --project <dir> [--base <ref>] [--max-survivors <n>] [--tool auto|stryker|mutmut]
                             [--dry-run] [--out <dir>]

Changed files = git diff -z --name-only --diff-filter=AMR <base>...HEAD (base default origin/main), filtered to
implementation files (same globs as tests-first). JS/TS files go to Stryker
as the changed line ranges only (stryker run --mutate <file>:<start>-<end>,... --reporters json,clear-text, run as node <project stryker bin> with no shell; a file new
in the diff is passed whole; a custom stryker.command still gets whole files; report read from
reports/mutation/mutation.json); Python files go to mutmut (2.x: --paths-to-mutate <files>; 3.x: its configured
paths, results filtered to the changed modules). Config: .project/checks.json "mutation":
{maxSurvivors (default 0), countNoCoverage (default true), blocking (default false = advisory; echoed
in the result for the verifier), exempt: {reason} (a project with no mutation tool: result "exempt: <reason>", exit 0;
an error with no reason, blocking:true or a tool configured too; status "exempt"), stryker: {command}, mutmut: {command, roots}}.
mutation.mutmut.roots (optional list of repo-relative dirs, e.g. ["backend"]) names the source roots mutmut runs in; a result belongs to a changed file only when its module equals the file's path relative to the repo root, src/ or a listed root (exact match, nothing else stripped). A result whose module (or 2.x path) names more than one existing file across those roots (x.py or x/__init__.py) is attributed only when all of them changed; otherwise not run.
A "command" overrides the run command; {files} is replaced with the comma-joined file list.
mutmut does not run on native Windows; use WSL, Linux or a cloud session.

Exit: 0 survivors <= max (or nothing to mutate), 1 above max, 2 usage, 3 not run (tool missing/crashed).
mutmut 2.x is judged from "mutmut junitxml" read with "mutmut results" (0 mutants, an unmatched results entry or a changed file with no judged mutant is not run);
.mutmut-cache is removed first; mutmut.usePatchFile adds --use-patch-file (capped by patchMaxLines); {base} {files} {patch} work in mutmut.command.
mutmut passes ONLY when it exited 0 (2.x: or 2 with a listed survivor), at least one mutant on a changed file was judged and none survived and none was unjudged. Judged =
a "mutmut results" entry naming a changed file with a terminal status (killed, survived, no tests), never the run's progress count
("🎉 n"), whatever the command; not checked, skipped, timeout, suspicious, interrupted, an unknown status or an unparsable line is not run; any other exit
code, a null code, a failing "mutmut results", timeouts or zero judged mutants is not run (3), never a pass.
`;

const JS_EXT = /\.(?:js|jsx|ts|tsx|mjs|cjs|vue|svelte)$/i;
const PY_EXT = /\.py$/i;

function partition(files, classify) {
  const impl = files.filter((f) => classify(f) === 'impl');
  return { js: impl.filter((f) => JS_EXT.test(f)), py: impl.filter((f) => PY_EXT.test(f)) };
}

/** Survivors from a Stryker mutation-testing-report-schema JSON report. */
function parseStrykerReport(report, { countNoCoverage = true } = {}) {
  const out = [];
  for (const [file, data] of Object.entries((report && report.files) || {})) {
    for (const m of data.mutants || []) {
      if (m.status === 'Survived' || (countNoCoverage && m.status === 'NoCoverage')) {
        out.push({ tool: 'stryker', file, id: String(m.id), status: m.status, mutator: m.mutatorName, line: m.location && m.location.start && m.location.start.line, replacement: m.replacement });
      }
    }
  }
  return out;
}

/** Parse `mutmut results`. 3.x prints "<name>: survived"; 2.x prints "Survived (n)" then "---- file (n) ----" + id ranges. */
function parseMutmutResults(text, { countNoCoverage = true } = {}) {
  const out = [];
  const v3 = /^\s*([^\s:]+__mutmut_\d+)\s*:\s*(survived|no tests)\s*$/gim;
  for (const m of text.matchAll(v3)) {
    if (m[2].toLowerCase() === 'no tests' && !countNoCoverage) continue;
    out.push({ tool: 'mutmut', id: m[1], status: m[2].toLowerCase(), module: m[1].replace(/\.[^.]+__mutmut_\d+$/, '') });
  }
  if (out.length) return out;
  let inSurvived = false;
  let file = null;
  for (const line of text.split(/\r?\n/)) {
    if (/^(Survived|Killed|Timed out|Suspicious|Untested)\b/i.test(line.trim())) {
      inSurvived = /^Survived\b/i.test(line.trim()) || (countNoCoverage && /^Untested\b/i.test(line.trim()));
      continue;
    }
    if (!inSurvived) continue;
    const fm = line.match(/^-{2,}\s+(.+?)\s+\(\d+\)\s+-{2,}/);
    if (fm) { file = fm[1]; continue; }
    if (file && /^[\d,\s-]+$/.test(line.trim()) && line.trim()) {
      for (const part of line.split(',').map((s) => s.trim()).filter(Boolean)) {
        const [a, b] = part.split('-').map(Number);
        for (let i = a; i <= (b || a); i++) out.push({ tool: 'mutmut', file, id: String(i), status: 'survived' });
      }
    }
  }
  return out;
}

/** Every "<module>.<fn>__mutmut_<n>: <status>" line of a mutmut 3.x results listing, plus the unjudged 2.x sections. */
function parseMutmutStatuses(text) {
  const out = [];
  // A class-method mutant is named "<module>.xǁClassǁfn__mutmut_<n>" (U+01C1), so the name is anything up to the colon.
  // A line that mentions "__mutmut_" but is not "<name>: <status>" cannot be classified: it is returned as "unparsed", never dropped.
  for (const line of text.split(/\r?\n/)) {
    if (!line.includes('__mutmut_')) continue;
    const m = line.match(/^\s*([^\s:]+__mutmut_\d+)\s*:\s*(.*?)\s*$/);
    if (m) out.push({ id: m[1], status: m[2].toLowerCase(), module: m[1].replace(/\.[^.]+__mutmut_\d+$/, '') });
    else out.push({ id: line.trim().slice(0, 80), status: 'unparsed', module: null, section: true });
  }
  // 2.x prints "Timed out (2)" / "Suspicious (1)" section headers; a non-zero count is a mutant that was not judged.
  for (const m of text.matchAll(/^(Timed out|Suspicious)\b[^\r\n(]*\((\d+)\)/gim)) {
    if (Number(m[2]) > 0) out.push({ id: m[1], status: m[1].toLowerCase() === 'timed out' ? 'timeout' : 'suspicious', module: null, section: true });
  }
  return out;
}

/** "src/app/foo/bar.py" -> candidate dotted module suffixes ["src.app.foo.bar", "app.foo.bar", "foo.bar", "bar"]. */
function moduleCandidates(file) {
  const parts = file.replace(/\\/g, '/').replace(/\.py$/, '').replace(/\/__init__$/, '').split('/');
  return parts.map((_, i) => parts.slice(i).join('.'));
}

/** Windows separators to "/", leading "./" dropped. */
function slashes(p) { return String(p).split(String.fromCharCode(92)).join('/').replace(/^\.\//, ''); }

/** Directories (repo-relative, "/" separators, no trailing slash) a changed file's module name may be relative to: the repo root, "src", and the configured mutation.mutmut.roots. */
function sourceRoots(extra) {
  const norm = (r) => slashes(r).replace(/\/+$/, '');
  return ['', 'src', ...(Array.isArray(extra) ? extra : []).map(norm)].filter((r, i, a) => a.indexOf(r) === i);
}

/** The exact module names a changed file can have: its path relative to each source root, dotted. Nothing else is stripped. */
function exactModules(file, roots) {
  const p = slashes(file).replace(/\.py$/, '').replace(/\/__init__$/, '');
  const out = [];
  for (const r of roots) {
    if (r === '') out.push(p.split('/').join('.'));
    else if (p.startsWith(`${r}/`) && p.length > r.length + 1) out.push(p.slice(r.length + 1).split('/').join('.'));
  }
  return out;
}

/**
 * A result belongs to a changed file only when its module (3.x dotted name) or file path (2.x) equals the changed file's
 * path relative to a source root (see sourceRoots). No suffix match, no basename match; results on other files are dropped.
 */
function filterToChanged(survivors, pyFiles, extraRoots) {
  const roots = sourceRoots(extraRoots);
  const mods = new Set(pyFiles.flatMap((f) => exactModules(f, roots)));
  const rootPaths = (f) => roots.flatMap((r) => (r === '' ? [f] : f.startsWith(`${r}/`) ? [f.slice(r.length + 1)] : []));
  const filePaths = new Set(pyFiles.flatMap((f) => rootPaths(slashes(f))));
  return survivors.filter((s) => {
    if (s.file) return filePaths.has(slashes(s.file));
    return !!s.module && mods.has(s.module);
  });
}

/**
 * Results that filterToChanged attributes to a changed file but that could equally have come from another file that exists on
 * disk and did not change: the same root-relative module (or 2.x path) under two source roots, as x.py or the package x/__init__.py.
 * `exists(repoRelativePath)` says whether a file exists in the project. Returns [{result, files}] (files = every existing candidate).
 */
function ambiguousResults(results, pyFiles, extraRoots, exists) {
  const roots = sourceRoots(extraRoots);
  const changedSet = new Set(pyFiles.map(slashes));
  const out = [];
  for (const s of filterToChanged(results, pyFiles, extraRoots)) {
    const name = s.file ? slashes(s.file).replace(/\.py$/, '').replace(/\/__init__$/, '') : String(s.module).split('.').join('/');
    const cands = roots.flatMap((r) => [`${name}.py`, `${name}/__init__.py`].map((c) => (r === '' ? c : `${r}/${c}`)));
    const found = cands.filter((c) => exists(c));
    if (found.length > 1 && found.some((f) => !changedSet.has(f))) out.push({ result: s, files: found });
  }
  return out;
}

function sh(cmd, cwd) {
  const r = spawnSync(cmd, { cwd, shell: true, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
  return { code: r.status, stdout: r.stdout || '', stderr: r.stderr || '', error: r.error };
}

/** Merge sorted-or-not [start,end] line ranges that overlap or touch. */
function mergeRanges(ranges) {
  const out = [];
  for (const [s, e] of [...ranges].sort((a, b) => a[0] - b[0] || a[1] - b[1])) {
    const last = out[out.length - 1];
    if (last && s <= last[1] + 1) last[1] = Math.max(last[1], e);
    else out.push([s, e]);
  }
  return out;
}

/**
 * Head-side changed line ranges per file from a `git diff -U0 -M` text: {file: [[start,end],...] | 'whole'}.
 * 'whole' = file new in the diff; [] = nothing added or modified (deleted lines, pure rename, mode-only). CRLF-safe.
 * A state machine: file headers are read only between hunks; inside a hunk exactly the line counts its "@@" header
 * declares are consumed as body, so a body line such as "+++ b/x" or "--- /dev/null" is never taken for structure.
 */
function parseDiffRanges(diff) {
  const files = {};
  let cur = null;
  let isNew = false;
  let oldLeft = 0;
  let newLeft = 0;
  for (const raw of String(diff).split('\n')) {
    const line = raw.replace(/\r$/, '');
    if (oldLeft > 0 || newLeft > 0) {
      if (line.startsWith('\\')) continue; // "\ No newline at end of file"
      const c = line[0];
      if (c === '+') newLeft--;
      else if (c === '-') oldLeft--;
      else { oldLeft--; newLeft--; }
      continue;
    }
    if (line.startsWith('diff --git ')) {
      const same = line.match(/^diff --git a\/(.+) b\/\1$/);
      cur = same ? same[1] : null;
      isNew = false;
      if (cur) files[cur] = [];
      continue;
    }
    if (line.startsWith('new file mode')) { isNew = true; continue; }
    // Safety net if git still calls a file binary: nothing to range, so mutate the whole file (as main does).
    const bin = line.match(/^Binary files (?:\/dev\/null|a\/.+) and (?:\/dev\/null|b\/(.+)) differ$/);
    if (bin) { if (bin[1]) files[bin[1]] = 'whole'; else if (cur) files[cur] = 'whole'; continue; }
    if (line.startsWith('--- ')) { if (line === '--- /dev/null') isNew = true; continue; }
    const rn = line.match(/^rename to (.+)$/);
    if (rn) { cur = rn[1]; files[cur] = []; continue; }
    const f = line.match(/^\+\+\+ b\/(.+?)\t?$/);
    if (f) { cur = f[1]; files[cur] = isNew ? 'whole' : []; continue; }
    const h = line.match(/^@@ -\d+(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/);
    if (h) {
      // Counts are consumed whether or not the file is known (git quotes some paths, leaving cur null).
      oldLeft = h[1] === undefined ? 1 : Number(h[1]);
      newLeft = h[3] === undefined ? 1 : Number(h[3]);
      const start = Number(h[2]);
      if (cur && newLeft > 0 && files[cur] !== 'whole') files[cur] = mergeRanges([...files[cur], [start, start + newLeft - 1]]);
    }
  }
  return files;
}

/** Stryker --mutate patterns: "file:start-end" per range (documented `file:startLine[:startColumn]-endLine[:endColumn]`;
 * columns optional), the bare file when new or not in the diff text, nothing when no line was added or modified. */
function mutateSpecs(files, ranges) {
  return files.flatMap((f) => {
    const r = ranges[f];
    if (r === undefined || r === 'whole') return [globEscape(f)];
    return r.map(([s, e]) => `${globEscape(f)}:${s}-${e}`);
  });
}

/** Stryker matches --mutate with minimatch: a bracket class is a literal on every platform ("[id]" -> "[[]id[]]"). */
function globEscape(f) {
  return f.replace(/[[\]{}*?+]/g, (c) => `[${c}]`);
}

/** Display string for the default run (executed as node <project's stryker bin> with an argument array, no shell). */
function strykerCommand(specs, cfg) {
  return (cfg.command || 'stryker run --mutate "{files}" --reporters json,clear-text').replace('{files}', specs.join(','));
}

const MAX_SPEC_CHARS = 6000;

/** File names are untrusted PR content. Refuse the ones --mutate cannot carry as one literal pattern:
 * comma (the separator), quote, backslash and control characters (git quotes these), a leading "-" or "!", and
 * extglob openers such as "+(". Bracket, brace, "*" and "?" names are glob-escaped instead (globEscape). */
function unsafePaths(files) {
  return files.filter((f) => /[,"\\\x00-\x1f\x7f]|[@+?*!]\(/.test(f) || /^[-!]/.test(f));
}

/** Names a shell would interpret (mutmut and a custom stryker.command still run through one). */
function shellUnsafePaths(files) {
  return files.filter((f) => /[$`"'\\;&|<>%^()\s,*?[\]{}!#~\x00-\x1f]/.test(f) || f.startsWith('-'));
}

/** mutateSpecs, but when the joined patterns exceed `limit` characters the files with the longest range lists
 * fall back to whole-file mutation (reported in wholeFile) until they fit. */
function limitSpecs(files, ranges, limit = MAX_SPEC_CHARS) {
  const whole = new Set();
  const build = () => files.flatMap((f) => (whole.has(f) ? [globEscape(f)] : mutateSpecs([f], ranges)));
  let specs = build();
  while (specs.join(',').length > limit) {
    const cand = files.filter((f) => !whole.has(f) && Array.isArray(ranges[f]) && ranges[f].length > 1);
    if (!cand.length) break;
    whole.add(cand.reduce((a, b) => (ranges[b].length > ranges[a].length ? b : a)));
    specs = build();
  }
  return { specs, wholeFile: files.filter((f) => whole.has(f)) };
}

const STRYKER_FILE = /^\.?stryker\.(?:conf|config)\.(?:js|mjs|cjs|json|ts)$/i;
const PY_DEP_FILE = /^(?:pyproject\.toml|setup\.cfg|requirements[^/\\]*\.txt|mutmut_config\.py)$/i;

/** What marks a mutation tool as configured in the project root, or null. */
function configuredTool(cfg, cwd) {
  if ((cfg.stryker && cfg.stryker.command) || (cfg.mutmut && cfg.mutmut.command)) return 'a stryker/mutmut command in checks.json';
  let names = [];
  try { names = fs.readdirSync(cwd); } catch { /* unreadable */ }
  for (const n of names) {
    if (STRYKER_FILE.test(n)) return n;
    if (PY_DEP_FILE.test(n)) {
      try { if (/\bmutmut\b/i.test(fs.readFileSync(path.join(cwd, n), 'utf8'))) return `${n} (mutmut)`; } catch { /* unreadable */ }
    }
  }
  if (names.includes('package.json')) {
    try {
      const pkg = JSON.parse(fs.readFileSync(path.join(cwd, 'package.json'), 'utf8'));
      if (pkg.stryker) return 'package.json "stryker"';
      const deps = ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies'].flatMap((k) => Object.keys(pkg[k] || {}));
      const hit = deps.find((d) => d.startsWith('@stryker-mutator/') || d === 'mutmut');
      if (hit) return `package.json dependency ${hit}`;
    } catch { /* not JSON: no signal */ }
  }
  return null;
}

/**
 * mutation.exempt = {"reason": "<why this project has no mutation tool>"}. Returns the reason, or null when absent.
 * A missing/blank reason, blocking:true, or a tool configured as well (see configuredTool) is an error.
 */
function resolveExemption(cfg, cwd) {
  if (cfg.exempt === undefined || cfg.exempt === null || cfg.exempt === false) return null;
  const reason = cfg.exempt && typeof cfg.exempt === 'object' ? cfg.exempt.reason : undefined;
  if (typeof reason !== 'string' || !reason.trim()) throw new CheckError('mutation.exempt needs a reason: {"exempt": {"reason": "<why>"}}', EXIT.USAGE);
  if (cfg.blocking === true) throw new CheckError('mutation.exempt cannot be combined with blocking: true (nothing runs to block on)', EXIT.USAGE);
  const tool = configuredTool(cfg, cwd);
  if (tool) throw new CheckError(`mutation.exempt conflicts with a configured mutation tool (${tool}): a project with a mutation tool cannot also be exempt`, EXIT.USAGE);
  return reason.trim();
}

/** The project's own Stryker CLI script (nearest node_modules/@stryker-mutator/core up from cwd), or null. */
function strykerBin(cwd) {
  for (let d = path.resolve(cwd); ; d = path.dirname(d)) {
    const pj = path.join(d, 'node_modules', '@stryker-mutator', 'core', 'package.json');
    if (fs.existsSync(pj)) {
      try {
        const bin = JSON.parse(fs.readFileSync(pj, 'utf8')).bin;
        const rel = typeof bin === 'string' ? bin : bin && bin.stryker;
        if (rel) return path.join(path.dirname(pj), rel);
      } catch { /* unreadable */ }
    }
    if (path.dirname(d) === d) return null;
  }
}

function runStryker(files, { cwd, cfg, dryRun }) {
  const cmd = strykerCommand(files, cfg);
  if (dryRun) return { command: cmd, dryRun: true, survivors: [] };
  let bin = null;
  if (!cfg.command) {
    bin = strykerBin(cwd);
    if (!bin) return { command: cmd, notRun: 'Stryker not installed in the project (npm i -D @stryker-mutator/core)' };
  }
  const reportPath = path.join(cwd, cfg.report || 'reports/mutation/mutation.json');
  try { fs.rmSync(reportPath, { force: true }); } catch { /* none */ }
  // Default: node <stryker bin> with an argument array and no shell, so a file name is never parsed by one.
  const r = bin
    ? spawnSync(process.execPath, [bin, 'run', '--mutate', files.join(','), '--reporters', 'json,clear-text'], { cwd, shell: false, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 })
    : sh(cmd, cwd);
  if (!fs.existsSync(reportPath)) return { command: cmd, notRun: `Stryker produced no report (exit ${r.status ?? r.code}): ${(r.stderr || '').slice(-500)}` };
  const report = JSON.parse(fs.readFileSync(reportPath, 'utf8'));
  // No mutant at all means nothing was judged: not run, never a pass with 0 survivors.
  const mutants = Object.values((report && report.files) || {}).reduce((n, d) => n + ((d && d.mutants) || []).length, 0);
  if (!mutants) return { command: cmd, notRun: `Stryker instrumented 0 mutants for ${files.join(', ')} (outside its scope, or no mutable code on the changed lines)` };
  return { command: cmd, survivors: parseStrykerReport(report, cfg) };
}

// ------------------------------------------------------------------ mutmut 2.x: junitxml + results, cache, patch file

/** mutmut 2.x keeps its cache in the file ".mutmut-cache" (an SQLite database) in the directory it runs in. */
const CACHE_2X = '.mutmut-cache';

/**
 * Remove the 2.x cache before a run so the results are THIS run's (relay R-gencast-20261205-2 item 3). Only a regular,
 * untracked file that starts with the SQLite header is removed; a symlink, a git-tracked cache or any other file there is
 * refused (returns the reason), and nothing else is touched.
 */
function clearCache2(cwd) {
  const p = path.join(cwd, CACHE_2X);
  let st;
  try { st = fs.lstatSync(p); } catch { return null; } // no cache: nothing to clear
  if (st.isSymbolicLink()) return `${CACHE_2X} is a symlink; not removed and mutmut not run`;
  if (!st.isFile()) return `${CACHE_2X} is not a regular file (not recognised as a mutmut cache); not removed and mutmut not run`;
  const tracked = spawnSync('git', ['ls-files', '--error-unmatch', '--', CACHE_2X], { cwd, encoding: 'utf8' });
  if (tracked.status === 0) return `${CACHE_2X} is tracked by git: a tracked mutmut cache cannot be trusted; not removed and mutmut not run`;
  const head = Buffer.alloc(16);
  let fd;
  try { fd = fs.openSync(p, 'r'); fs.readSync(fd, head, 0, 16, 0); } catch { return `${CACHE_2X} is unreadable (not recognised as a mutmut cache); mutmut not run`; } finally { if (fd !== undefined) fs.closeSync(fd); }
  if (!head.equals(Buffer.from('SQLite format 3\0', 'latin1'))) return `${CACHE_2X} is not a mutmut cache (no SQLite header); not removed and mutmut not run`;
  fs.rmSync(p, { force: true });
  return null;
}

const XML_ENT = { '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"', '&apos;': "'" };
const unxml = (v) => v.replace(/&(?:amp|lt|gt|quot|apos);/g, (m) => XML_ENT[m]);

/**
 * Strict reader for `mutmut junitxml` (2.x). Returns {cases: [{file, id, kind, message}]} or {error}. kind: killed (a bare
 * testcase), survived (bad_survived), unjudged (any other failure/error/skipped: untested, bad_timeout, ok_suspicious...).
 * Refused (error): a comment, CDATA, DOCTYPE or PI after the prolog, an element mutmut does not emit, a testcase count that
 * differs from tests=N, a duplicate mutant, an unclosed document.
 */
function parseJunit2(text) {
  const t = String(text).replace(/^﻿/, '');
  if (!/<\/testsuites>\s*$/.test(t)) return { error: 'junitxml is empty or truncated (no closing </testsuites>)' };
  if (/<!--|<!\[CDATA\[|<!DOCTYPE/i.test(t) || /<\?(?!xml )/.test(t) || (t.match(/<\?xml /g) || []).length > 1) return { error: 'junitxml holds a comment, CDATA, DOCTYPE or processing instruction (mutmut emits none)' };
  const root = t.match(/<testsuites\b([^>]*)>/);
  const total = root && root[1].match(/\btests="(\d+)"/);
  if (!total) return { error: 'junitxml has no <testsuites tests="N">' };
  const cases = [];
  const re = /<testcase name="Mutant #(\d+)" file="([^"]*)" line="\d+"(?:\s*\/>|>([\s\S]*?)<\/testcase>)/g;
  let m;
  while ((m = re.exec(t))) {
    const body = m[3] || '';
    for (const tag of body.matchAll(/<\/?([A-Za-z][\w-]*)/g)) {
      if (!['system-out', 'system-err', 'failure', 'error', 'skipped'].includes(tag[1])) return { error: `junitxml testcase Mutant #${m[1]} holds an unexpected <${tag[1]}> element` };
    }
    const bad = body.match(/<(?:failure|error)\b[^>]*\bmessage="([^"]*)"/);
    let kind = 'killed';
    if (/<(?:failure|error|skipped)\b/.test(body)) kind = bad && bad[1] === 'bad_survived' ? 'survived' : 'unjudged'; // 2.x "untested" = never run: unjudged, never a survivor
    cases.push({ file: unxml(m[2]), id: m[1], kind, message: bad ? bad[1] : '' });
  }
  if ((t.match(/<testcase\b/g) || []).length !== cases.length) return { error: 'junitxml has a testcase that is not in the shape mutmut emits' };
  if (cases.length !== Number(total[1])) return { error: `junitxml says tests=${total[1]} but holds ${cases.length} testcase(s)` };
  const seen = new Set();
  for (const c of cases) { const k = `${c.file}\0${c.id}`; if (seen.has(k)) return { error: `junitxml lists ${c.file} #${c.id} twice` }; seen.add(k); }
  return { cases };
}

const RESULTS2_SECTION = /^(Survived|Timed out|Suspicious|Untested\/skipped)\b[^\r\n(]*\((\d+)\)$/;

/**
 * Strict reader for a 2.x `mutmut results` document: {entries:[{section, file, id}]} or {error}. Grammar (real 2.5.1 output):
 * the two hint blocks, section headers "Survived 🙁 (n)" / "Timed out ⏰ (n)" / "Suspicious 🤔 (n)" / "Untested/skipped (n)",
 * "---- <file> (n) ----", id lists "3-6, 9". Any other line, a count that does not add up, or no hint lines is an error.
 */
function parseResults2(text) {
  const lines = String(text).split(/\r?\n/);
  if (!lines.includes('To apply a mutant on disk:') || !lines.includes('To show a mutant:')) return { error: 'mutmut results has no hint lines (empty or not 2.x output)' };
  const entries = [];
  let section = null;
  let file = null;
  let want = 0;
  let got = 0;
  const closeFile = (n) => (file && got !== want ? `line ${n}: ${file} lists ${got} id(s), header says ${want}` : null);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const n = i + 1;
    if (!line.trim() || /^To (?:apply a mutant on disk|show a mutant):$/.test(line) || /^ {4}mutmut (?:apply|show) <id>$/.test(line)) continue;
    const sec = line.match(RESULTS2_SECTION);
    if (sec) { const e = closeFile(n); if (e) return { error: e }; section = sec[1]; file = null; continue; }
    const fh = line.match(/^---- (\S.*?) \((\d+)\) ----$/);
    if (fh && section) { const e = closeFile(n); if (e) return { error: e }; file = fh[1]; want = Number(fh[2]); got = 0; continue; }
    if (file && /^\d+(?:-\d+)?(?:, \d+(?:-\d+)?)*$/.test(line)) {
      for (const part of line.split(', ')) {
        const [a, b] = part.split('-').map(Number);
        if (b !== undefined && b < a) return { error: `line ${n}: bad range ${part}` };
        for (let k = a; k <= (b === undefined ? a : b); k++) { entries.push({ section, file, id: String(k) }); got++; }
      }
      continue;
    }
    return { error: `line ${n} is outside the 2.x results grammar: ${line.slice(0, 80)}` };
  }
  const e = closeFile(lines.length);
  return e ? { error: e } : { entries };
}

/**
 * Judge a 2.x run from junitxml (every mutant) read together with results (what junitxml cannot say: skipped, timeout,
 * suspicious, survived). Returns {unreadable} (fall back), {notRun}, or {survivors, problems}: a problem makes a pass
 * impossible, survivors still fail.
 */
function judgeMutmut2(junitText, resultsText, files, { roots, exists = () => false } = {}) {
  const jx = parseJunit2(junitText);
  if (jx.error) return { unreadable: jx.error };
  const rs = parseResults2(resultsText);
  if (rs.error) return { unreadable: rs.error };
  if (!jx.cases.length) return { notRun: 'mutmut reported 0 mutants (junitxml has no testcase): nothing was judged, so this is not a pass' };
  const byKey = new Map(jx.cases.map((c) => [`${c.file}\0${c.id}`, { ...c, status: c.kind }]));
  // Review 4 (false pass): every results entry is matched to a junitxml testcase by the identical file string and id BEFORE
  // anything is filtered to the changed files. Anything else is not run, naming the entry.
  for (const e of rs.entries) {
    const c = byKey.get(`${e.file}\0${e.id}`);
    if (!c) return { notRun: `results entry ${JSON.stringify(e.file)} #${e.id} (${e.section}) cannot be matched to a junitxml testcase with the same file and id` };
    if (e.section === 'Survived') c.status = 'survived';
    else if (c.status === 'killed') c.status = e.section === 'Untested/skipped' ? 'skipped' : 'unjudged';
  }
  const rootList = sourceRoots(roots);
  const asChanged = (file) => files.find((f) => { const g = slashes(f); return file === g || rootList.some((r) => r && g.startsWith(`${r}/`) && file === g.slice(r.length + 1)); });
  const mine = [...byKey.values()].filter((c) => asChanged(c.file));
  const problems = [];
  const amb = ambiguousResults(mine.map((c) => ({ file: c.file })), files, roots, exists);
  if (amb.length) problems.push(`a result cannot be attributed to the changed file(s): ${amb[0].result.file} maps to ${amb[0].files.length} existing files (${amb[0].files.join(', ')}) and not all of them changed`);
  const unjudged = mine.filter((c) => c.status === 'unjudged');
  if (unjudged.length) problems.push(`mutmut left mutants unjudged (timeout / suspicious / other): ${unjudged.slice(0, 5).map((c) => `${c.file} #${c.id}${c.message ? ` (${c.message})` : ''}`).join(', ')}`);
  const counted = (c) => c.status === 'killed' || c.status === 'survived';
  for (const f of files) {
    if (!mine.some((c) => asChanged(c.file) === f && counted(c))) problems.push(`no mutant reported for ${f} was judged (junitxml lists none, or every one was skipped, untested or unjudged); mutmut cannot distinguish a file with nothing to mutate from one it did not reach`);
  }
  const survivors = mine.filter((c) => c.status === 'survived').map((c) => ({ tool: 'mutmut', file: c.file, id: c.id, status: 'survived' }));
  return { survivors, problems };
}

/** The -U0 diff of the changed Python files for `--use-patch-file` (mutmut[patch]) and the count of added or changed lines in it. */
function buildPatch(files, base, cwd) {
  const r = spawnSync('git', ['-c', 'core.quotepath=false', '-c', 'diff.noprefix=false', '-c', 'diff.mnemonicPrefix=false', 'diff', '--src-prefix=a/', '--dst-prefix=b/', '--no-ext-diff', '--no-color', '--no-textconv', '--text', '-U0', '-M', '--diff-filter=AMR', `${base}...HEAD`, '--', ...files], { cwd, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
  if (r.status !== 0) return { error: `git diff for the patch file failed: ${(r.stderr || '').slice(-200)}` };
  const lines = r.stdout.split('\n').filter((l) => l.startsWith('+') && !l.startsWith('+++')).length;
  return { patch: r.stdout, lines };
}

const SAFE_REF = /^[A-Za-z0-9][A-Za-z0-9._/@^~+-]*$/;
const DEFAULT_PATCH_MAX_LINES = 400;

/** Terminal mutmut statuses: killed (also by the type checker), survived, no tests. */
const TERMINAL = /^(?:killed|caught by type check(?:er)?|survived|no tests)$/;

function runMutmut(files, { cwd, cfg, dryRun, base = 'origin/main', maxSurvivors = 0 }) {
  // mutmut is still run through a shell command string: refuse names a shell would interpret.
  const shellUnsafe = shellUnsafePaths(files);
  if (shellUnsafe.length) return { notRun: `changed path(s) not safe to pass to mutmut: ${shellUnsafe.join(', ')}` };
  if (!cfg.command && process.platform === 'win32' && !dryRun) return { notRun: 'mutmut does not support native Windows; run under WSL, Linux or a cloud session' };
  const probe = dryRun ? { code: 0, stdout: 'mutmut, version 3' } : sh('mutmut --version || mutmut version', cwd); // mutmut 2.x has no --version flag, only a version command
  if (!cfg.command && probe.code !== 0) return { notRun: 'mutmut not installed (pip install mutmut)' };
  const major = Number(((probe.stdout + probe.stderr).match(/(\d+)\.\d+/) || [])[1] || 3);
  if (cfg.command && cfg.command.includes('{base}') && !SAFE_REF.test(String(base))) return { notRun: `--base ${JSON.stringify(base)} is not safe to put in mutmut.command ({base}); use a plain ref name` };
  let patchDir = null;
  let patchNote = null;
  let patchArg = '';
  // Relay R-gencast-20261205-2 item 2: mutmut 2.x --use-patch-file (needs mutmut[patch]) so only the changed lines are mutated,
  // opt-in with mutmut.usePatchFile (or {patch} in a custom command). A pre-count of the changed lines caps it: over the cap
  // the run falls back to whole files and says so.
  if (major < 3 && !dryRun && (cfg.usePatchFile === true || (cfg.command && cfg.command.includes('{patch}')))) {
    const built = buildPatch(files, base, cwd);
    const cap = Number.isInteger(cfg.patchMaxLines) && cfg.patchMaxLines >= 0 ? cfg.patchMaxLines : DEFAULT_PATCH_MAX_LINES;
    if (built.error) return { notRun: built.error };
    if (built.lines > cap) patchNote = `patch file not used: ${built.lines} changed line(s) is over the cap of ${cap} (mutmut.patchMaxLines); whole files are mutated`;
    else if (built.lines === 0) patchNote = 'patch file not used: the diff adds or changes no line of the changed file(s); whole files are mutated';
    else {
      patchDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mutation-diff-patch-'));
      patchArg = path.join(patchDir, 'changed.patch');
      fs.writeFileSync(patchArg, built.patch);
    }
  }
  if (cfg.command && cfg.command.includes('{patch}') && !patchArg && !dryRun) return { notRun: `{patch} is in mutmut.command but no patch file was built (${patchNote || 'needs mutmut 2.x'}); not substituting an empty string` };
  const sub = (c) => c.split('{files}').join(files.join(',')).split('{base}').join(String(base)).split('{patch}').join(patchArg);
  const cmd = cfg.command
    ? sub(cfg.command)
    : major >= 3 ? 'mutmut run' : `mutmut run --paths-to-mutate "${files.join(',')}" --no-progress${patchArg ? ` --use-patch-file "${patchArg}"` : ''}`;
  if (dryRun) return { command: cmd, dryRun: true, survivors: [] };
  try {
    const out = runMutmutChecked(files, { cwd, cfg, cmd, major, maxSurvivors });
    return patchNote ? { ...out, patchNote, wholeFile: files } : out;
  } finally {
    if (patchDir) fs.rmSync(patchDir, { recursive: true, force: true });
  }
}

function runMutmutChecked(files, { cwd, cfg, cmd, major, maxSurvivors }) {
  if (major < 3) {
    const refused = clearCache2(cwd);
    if (refused) return { command: cmd, notRun: refused };
  }
  const r = sh(cmd, cwd);
  const runText = ((r.stdout || '') + (r.stderr || '')).slice(-500);
  // The one passing path, written as an allow-list: mutmut ran to a clean finish (exit 0), at least one mutant on a
  // changed file was judged (killed, or survived / "no tests"), and none survived. Everything else is not run or a fail.
  // mutmut 2.x also exits 2 when mutants survived (a bitmask: 1 error, 2 survived, 4 timeout, 8 suspicious); that is
  // accepted only to report the survivors as a fail, never as a pass.
  if (typeof r.code !== 'number') return { command: cmd, notRun: `mutmut run ended without an exit code (killed by a signal or could not start): ${runText}` };
  const survivedExit = r.code === 2 && major < 3;
  if (r.code !== 0 && !survivedExit) return { command: cmd, notRun: `mutmut run exited ${r.code}, not a clean finish (1 error such as a failing baseline suite, 2 usage, 4 timeouts, 124 wrapper timeout, 126/127 cannot run, 137 killed): ${runText}` };
  if (major < 3) {
    // mutmut 2.x never lists killed mutants in `results`; `junitxml` lists every mutant (a bare testcase is killed).
    const jx = sh('mutmut junitxml --suspicious-policy error --untested-policy error', cwd);
    const rs2 = sh('mutmut results', cwd);
    if (jx.code === 0 && rs2.code === 0) {
      const j = judgeMutmut2(jx.stdout, rs2.stdout, files, { roots: cfg.roots, exists: (p) => fs.existsSync(path.join(cwd, p)) });
      if (j.notRun) return { command: cmd, notRun: j.notRun };
      if (j.survivors) {
        if (r.code === 2 && !j.survivors.length) return { command: cmd, notRun: `mutmut run exited 2 but no survivor is listed on a changed file (usage error or a run that did not finish): ${runText}` };
        if (j.problems.length && j.survivors.length <= maxSurvivors) return { command: cmd, notRun: j.problems[0] };
        return { command: cmd, survivors: j.survivors };
      }
      // junitxml read but results is not 2.x-shaped: nothing can be cross-checked, so never a pass.
      if (j.unreadable && parseJunit2(jx.stdout).cases) return { command: cmd, notRun: `mutmut results cannot be cross-checked against junitxml: ${j.unreadable}` };
    }
    // junitxml (or results) could not be read. The results-only reading may only FAIL: results lists no killed mutant on 2.x and
    // its Untested/skipped section holds mutants that never ran, so it cannot confirm that anything was tested.
    const why = jx.code !== 0 ? `junitxml exited ${jx.code}: ${((jx.stderr || '') + (jx.stdout || '')).slice(-200)}` : rs2.code !== 0 ? `mutmut results exited ${rs2.code}` : 'junitxml is not in the shape mutmut 2.x prints';
    const listed = rs2.code === 0 ? filterToChanged(parseMutmutResults(rs2.stdout, { countNoCoverage: false }), files, cfg.roots) : [];
    const amb2 = ambiguousResults(listed, files, cfg.roots, (p) => fs.existsSync(path.join(cwd, p)));
    if (amb2.length) return { command: cmd, notRun: `a result cannot be attributed to the changed file(s): ${amb2[0].result.file} maps to ${amb2[0].files.length} existing files (${amb2[0].files.join(', ')}) and not all of them changed` };
    if (listed.length > maxSurvivors) return { command: cmd, survivors: listed };
    return { command: cmd, notRun: `${why}: the listed survivors (${listed.length}) are within max ${maxSurvivors} and nothing confirms the other mutants ran` };
  }
  // 3.x lists only survivors by default; "--all true" adds the killed ones. 2.x may not know the flag: fall back to the plain listing.
  let res = sh('mutmut results --all true', cwd);
  if (res.code !== 0) res = sh('mutmut results', cwd);
  if (res.code !== 0) return { command: cmd, notRun: `mutmut results failed (exit ${res.code}, run exit ${r.code}): ${((res.stderr || '') + (res.stdout || '')).slice(-500)}` };
  const all = parseMutmutStatuses(res.stdout);
  const roots = cfg.roots;
  const changed = filterToChanged(all.filter((x) => !x.section), files, roots);
  // Allow-list of terminal statuses: killed (or caught by the type checker), survived, "no tests". Anything else on a changed
  // file (not checked, skipped, timeout, suspicious, segfault, interrupted, an unknown text) was never judged.
  const unjudged = all.filter((x) => x.section).concat(changed.filter((x) => !TERMINAL.test(x.status)));
  if (unjudged.length) return { command: cmd, notRun: `mutmut left mutants unjudged (not checked / skipped / timeout / suspicious / interrupted / unknown status): ${unjudged.map((x) => `${x.id}${x.status ? ` (${x.status})` : ''}`).slice(0, 5).join(', ')}` };
  const parsed = parseMutmutResults(res.stdout, cfg);
  const exists = (p) => fs.existsSync(path.join(cwd, p));
  const amb = ambiguousResults([...changed, ...parsed], files, roots, exists);
  if (amb.length) {
    const a = amb[0];
    return { command: cmd, notRun: `a result cannot be attributed to the changed file(s): ${a.result.file || a.result.module} maps to ${a.files.length} existing files (${a.files.join(', ')}) and not all of them changed (${amb.length} such result(s)); the check cannot tell which file mutmut mutated` };
  }
  const survivors = filterToChanged(parsed, files, roots);
  // Judged = a results entry that places the mutant in a changed file with a terminal status. The run's progress count
  // ("🎉 n") is never evidence: with a custom command it counts whatever that command mutated. mutmut 2.x prints no killed
  // mutants in "mutmut results", so on 2.x only survivors (or killed lines a listing prints) count as judged.
  const judged = changed.filter((x) => TERMINAL.test(x.status)).length + survivors.filter((s) => !changed.some((x) => x.id === s.id)).length;
  if (!judged) return { command: cmd, notRun: `no mutant on the changed file(s) was judged (mutmut run exit ${r.code}, ${changed.length} result line(s) for them)` };
  // Every changed file needs its own judged mutant (not just one file out of several): a file mutmut never reached is not a pass.
  const unreached = files.filter((f) => !filterToChanged([...changed.filter((x) => TERMINAL.test(x.status)), ...survivors], [f], roots).length);
  if (unreached.length && survivors.length <= maxSurvivors) return { command: cmd, notRun: `no mutant reported for ${unreached.join(', ')} was judged; mutmut cannot distinguish a file with nothing to mutate from one it did not reach` };
  return { command: cmd, survivors };
}

function decide(results, maxSurvivors) {
  const ran = results.filter((r) => !r.notRun);
  const survivors = ran.flatMap((r) => r.survivors || []);
  const notRun = results.filter((r) => r.notRun).map((r) => ({ tool: r.tool, reason: r.notRun }));
  if (!results.length) return { exitCode: EXIT.PASS, survivors, notRun, summary: 'no changed implementation files to mutate' };
  if (!ran.length) return { exitCode: EXIT.NOT_RUN, survivors, notRun, summary: `not run: ${notRun.map((n) => n.reason).join('; ')}` };
  const over = survivors.length > maxSurvivors;
  return {
    exitCode: over ? EXIT.FAIL : EXIT.PASS,
    survivors,
    notRun,
    summary: `${survivors.length} surviving mutant(s) (max ${maxSurvivors})${notRun.length ? `; not run: ${notRun.map((n) => n.tool).join(', ')}` : ''}`,
  };
}

if (require.main === module) {
  runMain(CHECK, {
    usage: USAGE,
    options: {
      project: { type: 'string' }, // default: the git toplevel of the cwd (runMain)
      config: { type: 'string' },
      base: { type: 'string', default: 'origin/main' },
      'max-survivors': { type: 'string' },
      tool: { type: 'string', default: 'auto' },
      'dry-run': { type: 'boolean', default: false },
      out: { type: 'string' },
    },
    run: (v) => {
      const cwd = path.resolve(v.project);
      const { config } = loadChecksConfig(cwd, v.config);
      const cfg = config.mutation || {};
      const exemptReason = resolveExemption(cfg, cwd);
      if (exemptReason) return { base: v.base, blocking: false, status: 'exempt', applicable: false, exempt: true, exemptReason, exitCode: EXIT.PASS, summary: `exempt: ${exemptReason}` };
      if (!['auto', 'stryker', 'mutmut'].includes(v.tool)) throw new CheckError('--tool must be auto, stryker or mutmut', EXIT.USAGE);
      const maxSurvivors = v['max-survivors'] != null ? Number(v['max-survivors']) : cfg.maxSurvivors ?? 0;
      if (!Number.isInteger(maxSurvivors) || maxSurvivors < 0) throw new CheckError('--max-survivors must be a non-negative integer', EXIT.USAGE);
      const changed = git(['-c', 'core.quotepath=false', 'diff', '-z', '--name-only', '--diff-filter=AMR', `${v.base}...HEAD`], { cwd }).split('\0').filter(Boolean);
      const { js, py } = partition(changed, classifier(config.testsFirst || {}));
      const opts = { countNoCoverage: cfg.countNoCoverage !== false };
      const results = [];
      // Stryker gets only the changed line ranges; a custom stryker.command keeps whole files ({files} is its contract).
      const strykerCfg = { ...opts, ...(cfg.stryker || {}) };
      let wholeFileFallback = [];
      let targets = js;
      if (js.length && !strykerCfg.command) {
        const diff = git(['-c', 'core.quotepath=false', '-c', 'diff.noprefix=false', '-c', 'diff.mnemonicPrefix=false', 'diff', '--src-prefix=a/', '--dst-prefix=b/', '--no-ext-diff', '--no-color', '--no-textconv', '--text', '-U0', '-M', '--diff-filter=AMR', `${v.base}...HEAD`], { cwd });
        ({ specs: targets, wholeFile: wholeFileFallback } = limitSpecs(js, parseDiffRanges(diff)));
      }
      const unsafeJs = strykerCfg.command ? shellUnsafePaths(js) : unsafePaths(js);
      if (js.length && v.tool !== 'mutmut') {
        if (unsafeJs.length) results.push({ tool: 'stryker', files: js, notRun: `changed path(s) not safe to pass to ${strykerCfg.command ? 'a custom stryker.command (a shell would interpret them)' : 'Stryker --mutate (comma, quote, backslash, control character, leading "-" or "!", extglob opener)'}: ${unsafeJs.map((f) => JSON.stringify(f)).join(', ')}` });
        else if (targets.length) results.push({ tool: 'stryker', files: targets, ...runStryker(targets, { cwd, cfg: strykerCfg, dryRun: v['dry-run'] }) });
      }
      if (py.length && v.tool !== 'stryker') results.push({ tool: 'mutmut', files: py, ...runMutmut(py, { cwd, cfg: { ...opts, ...(cfg.mutmut || {}) }, dryRun: v['dry-run'], base: v.base, maxSurvivors }) });
      return { base: v.base, blocking: cfg.blocking === true, changed: { js, py }, ...(wholeFileFallback.length ? { wholeFileFallback } : {}), runs: results.map(({ survivors, ...r }) => ({ ...r, survivors: (survivors || []).length })), ...decide(results, maxSurvivors) };
    },
  });
}

module.exports = { ambiguousResults, sourceRoots, exactModules, parseMutmutStatuses, mergeRanges, parseDiffRanges, mutateSpecs, limitSpecs, unsafePaths, shellUnsafePaths, globEscape, configuredTool, strykerCommand, resolveExemption, partition, parseStrykerReport, parseMutmutResults, moduleCandidates, filterToChanged, decide };
