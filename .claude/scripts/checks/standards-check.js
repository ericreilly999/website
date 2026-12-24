#!/usr/bin/env node
'use strict';
/**
 * standards-check: statically check a repo against the fleet engineering standards that a file can
 * prove (docs/standards/). Pure Node, no dependencies: a small YAML reader for workflows and an HCL
 * block scanner for Terraform.
 *
 * Rule ids match docs/standards/*.md:
 *   CI-01 triggers  CI-02 timeouts  CI-03 deploy concurrency  CI-04 permissions  AWS-02 OIDC, no keys
 *   CI-17 a deployable repo has a release workflow (WARN)
 *   IAC-01 remote locked backend  IAC-03 no tfstate/tfplan in git  IAC-04 prevent_destroy (WARN)
 *   SEC-02 plaintext secrets in Terraform (WARN)  CLOUD-06 build fetches on the network allowlist
 */
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');
const { EXIT, CheckError, walk } = require('./lib/common');

const CHECK = 'standards-check';
const USAGE = `
Usage: node standards-check.js --repo <dir> [--ref <git ref>] [--allowlist <repo-relative file>] [--slug <owner/repo>] [--format json|summary] [--out <dir>]

Checks the rules of docs/standards/ that a repo's files can prove: CI-01, CI-02, CI-03, CI-04, CI-17, AWS-02,
IAC-01, IAC-03, IAC-04, SEC-02, CLOUD-06. Each result is pass, fail, waived, warn or n/a.
--repo defaults to the current directory. --ref reads committed files at that ref (for example
origin/main) instead of the working tree. --allowlist defaults to .project/network-allowlist.txt; without
that file CLOUD-06 is warn and names the file to create. CI-17 (a deployable repo with no release workflow)
judges the repo as a whole, is warn for now and cannot be waived in a file. --slug names the repo (default: its origin remote), which a reusable-workflow
call <owner>/<repo>/.github/workflows/x.yml@main must name for CI-01 to read the called workflow. A file can waive a rule with a comment line naming the owner decision:
"# standards-waive: CI-01 WS-3" makes that file's findings for the rule "waived" (never "pass"), citing the decision,
which the code reviewer verifies. A CI-01 waiver covers only the unfiltered pull_request finding. A waiver with no valid
decision id is itself a fail. pull_request_target and unreadable workflows cannot be waived.

Output: one JSON line {repo, checked_at, results: [{id, status, evidence}], summary, ...} on stdout
(--format summary prints only the one-line summary). The summary line also goes to stderr.
--out <dir> writes <dir>/standards-check.json. Exit: 0 no fail, 1 any fail, 2 usage, 3 not run.
`;

const RULES = ['CI-01', 'CI-02', 'CI-03', 'CI-04', 'CI-17', 'AWS-02', 'IAC-01', 'IAC-03', 'IAC-04', 'SEC-02', 'CLOUD-06'];
const SKIP_DIRS = ['node_modules', '.git', '__pycache__', '.terraform', '.claude', '.venv', 'venv'];
const DEFAULT_ALLOWLIST = '.project/network-allowlist.txt';
const MAX_EVIDENCE = 15;

// ------------------------------------------------------------------ YAML (the subset workflows use)

/** Strip a trailing comment; a `#` counts only at line start or after whitespace, outside quotes. */
function stripComment(s) {
  let q = null;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (q) {
      if (q === '"' && c === '\\') { i++; continue; }
      if (c === q) { if (q === "'" && s[i + 1] === "'") { i++; continue; } q = null; }
      continue;
    }
    if ((c === '"' || c === "'") && (i === 0 || /[\s[{,:]/.test(s[i - 1]))) { q = c; continue; }
    if (c === '#' && (i === 0 || /\s/.test(s[i - 1]))) return s.slice(0, i).replace(/\s+$/, '');
  }
  return s.replace(/\s+$/, '');
}

/** "key: value" -> [key, value]; null when the text is not a mapping entry. */
function splitKey(t) {
  let q = null;
  let depth = 0;
  for (let i = 0; i < t.length; i++) {
    const c = t[i];
    if (q) { if (c === q) q = null; else if (q === '"' && c === '\\') i++; continue; }
    if ((c === '"' || c === "'") && i === 0) { q = c; continue; }
    if (c === '[' || c === '{') depth++;
    else if (c === ']' || c === '}') depth--;
    else if (c === ':' && depth === 0 && (i + 1 === t.length || /\s/.test(t[i + 1]))) {
      let k = t.slice(0, i).trim();
      if (!k) return null;
      if ((k[0] === '"' || k[0] === "'") && k.endsWith(k[0])) k = k.slice(1, -1);
      return [k, t.slice(i + 1).trim()];
    }
  }
  return null;
}

function parseFlow(s) {
  let i = 0;
  const ws = () => { while (i < s.length && /\s/.test(s[i])) i++; };
  const scalar = (isKey) => {
    ws();
    const c = s[i];
    if (c === '"' || c === "'") {
      let out = '';
      let j = i + 1;
      while (j < s.length && s[j] !== c) {
        if (c === '"' && s[j] === '\\') { out += s[j + 1]; j += 2; continue; }
        out += s[j]; j++;
      }
      i = j + 1;
      return out;
    }
    let j = i;
    while (j < s.length && !',]}'.includes(s[j]) && !(isKey && s[j] === ':')) {
      // A GitHub expression `${{ ... }}` is one unit: its braces and colons are not flow syntax.
      if (s.startsWith('${{', j)) { const e = s.indexOf('}}', j + 3); j = e === -1 ? s.length : e + 2; continue; }
      j++;
    }
    const out = s.slice(i, j).trim();
    i = j;
    return out;
  };
  const val = () => {
    ws();
    if (s[i] === '[') {
      i++; const a = [];
      for (;;) {
        ws(); if (s[i] === ']') { i++; return a; } if (i >= s.length) return a;
        const at = i; a.push(val()); ws(); if (s[i] === ',') i++;
        if (i === at) i++; // malformed input: always move forward
      }
    }
    if (s[i] === '{') {
      i++; const o = {};
      for (;;) {
        ws(); if (s[i] === '}') { i++; return o; } if (i >= s.length) return o;
        const at = i;
        const k = scalar(true); ws();
        let v = null;
        if (s[i] === ':') { i++; ws(); v = (s[i] === ',' || s[i] === '}') ? null : val(); }
        o[k] = v; ws(); if (s[i] === ',') i++;
        if (i === at) i++; // malformed input: always move forward
      }
    }
    return scalar(false);
  };
  return val();
}

function unquote(v) {
  if (v.length >= 2 && v[0] === '"' && v.endsWith('"')) return v.slice(1, -1).replace(/\\(.)/g, '$1');
  if (v.length >= 2 && v[0] === "'" && v.endsWith("'")) return v.slice(1, -1).replace(/''/g, "'");
  return v;
}

const balance = (s) => { let d = 0; let q = null; for (const c of s) { if (q) { if (c === q) q = null; continue; } if (c === '"' || c === "'") q = c; else if (c === '[' || c === '{') d++; else if (c === ']' || c === '}') d--; } return d; };

/** Parse block YAML into plain objects, arrays and strings (no type coercion). Throws on nothing; odd lines are skipped. */
function parseYaml(text, stat) {
  const src = String(text).replace(/^﻿/, '').split(/\r?\n/);
  let pos = 0;
  const info = (i) => {
    const t = stripComment(src[i].replace(/\t/g, '  '));
    if (!t.trim() || /^(---|\.\.\.)(\s|$)/.test(t.trim())) return null;
    const indent = t.match(/^ */)[0].length;
    return { indent, text: t.slice(indent), idx: i };
  };
  const peek = () => { while (pos < src.length) { const l = info(pos); if (l) return l; pos++; } return null; };
  const isSeq = (t) => t === '-' || t.startsWith('- ');

  const blockScalar = (indent) => {
    const out = [];
    let i = pos;
    while (i < src.length) {
      const raw = src[i];
      if (!raw.trim()) { out.push(''); i++; continue; }
      if (raw.match(/^ */)[0].length <= indent) break;
      out.push(raw); i++;
    }
    pos = i;
    while (out.length && !out[out.length - 1].trim()) out.pop();
    const min = Math.min(...out.filter((l) => l.trim()).map((l) => l.match(/^ */)[0].length));
    return out.map((l) => l.slice(Number.isFinite(min) ? min : 0)).join('\n');
  };
  // A scalar may continue on deeper lines (plain multi-line) or a flow value may span lines.
  const scalarValue = (v, indent) => {
    let text = v;
    if ((text.startsWith('[') || text.startsWith('{')) && balance(text) > 0) {
      while (pos < src.length && balance(text) > 0) { text += ' ' + stripComment(src[pos]).trim(); pos++; }
    } else {
      for (let l = peek(); l && l.indent > indent && !splitKey(l.text) && !isSeq(l.text); l = peek()) { text += ' ' + l.text; pos++; }
    }
    if (text.startsWith('[') || text.startsWith('{')) return parseFlow(text);
    return unquote(text);
  };
  let parseNode;
  const parseSeq = (indent) => {
    const out = [];
    for (let l = peek(); l && l.indent === indent && isSeq(l.text); l = peek()) {
      const rest = l.text === '-' ? '' : l.text.slice(1).replace(/^ +/, '');
      if (!rest) { pos++; const n = peek(); out.push(n && n.indent > indent ? parseNode(n.indent) : null); continue; }
      if (isSeq(rest) || (splitKey(rest) && !/^["'[{]/.test(rest))) {
        const col = indent + (l.text.length - rest.length);
        src[l.idx] = ' '.repeat(col) + rest;
        out.push(parseNode(col));
        continue;
      }
      pos++;
      out.push(/^[|>][-+0-9]*$/.test(rest) ? blockScalar(indent) : scalarValue(rest, indent));
    }
    return out;
  };
  const parseMap = (indent) => {
    const out = {};
    for (let l = peek(); l && l.indent === indent && !isSeq(l.text); l = peek()) {
      pos++;
      const kv = splitKey(l.text);
      if (!kv) { if (stat) stat.skipped = true; continue; }
      const [k, v] = kv;
      if (v === '') {
        const n = peek();
        out[k] = n && (n.indent > indent || (n.indent === indent && isSeq(n.text))) ? parseNode(n.indent) : null;
      } else if (/^[|>][-+0-9]*$/.test(v)) out[k] = blockScalar(indent);
      else out[k] = scalarValue(v, indent);
    }
    return out;
  };
  parseNode = (indent) => {
    const l = peek();
    if (!l) return null;
    return isSeq(l.text) ? parseSeq(l.indent) : parseMap(l.indent);
  };
  const first = peek();
  const parsed = first ? parseNode(first.indent) : null;
  // `stat` (optional): lines the reader left unread, or map lines it skipped because they are not `key: value`.
  if (stat) stat.unread = peek() !== null;
  return parsed;
}

// ------------------------------------------------------------------ HCL (block structure only)

function skipString(t, i) {
  i++;
  while (i < t.length) {
    const c = t[i];
    if (c === '\\') { i += 2; continue; }
    if (c === '"') return i + 1;
    if (c === '\n') return i;
    if ((c === '$' || c === '%') && t[i + 1] === '{') { i = skipInterp(t, i + 2); continue; }
    i++;
  }
  return i;
}
function skipInterp(t, i) {
  let d = 1;
  while (i < t.length && d > 0) {
    const c = t[i];
    if (c === '"') { i = skipString(t, i); continue; }
    if (c === '{') d++; else if (c === '}') d--;
    i++;
  }
  return i;
}
/** Index just past a heredoc starting at t[i] ('<<'), or -1 when t[i] does not open one. */
function skipHeredoc(t, i) {
  const m = /^<<-?([A-Za-z_]\w*)[ \t]*\r?\n/.exec(t.slice(i, i + 200));
  if (!m) return -1;
  const end = new RegExp(`^[ \\t]*${m[1]}[ \\t]*$`, 'm');
  const rest = t.slice(i + m[0].length);
  const e = end.exec(rest);
  return e ? i + m[0].length + e.index + e[0].length : t.length;
}

/** Replace #, // and block comments with spaces (newlines kept), leaving strings and heredocs intact. */
function stripHclComments(t) {
  t = String(t).replace(/\r\n?/g, '\n');
  let out = '';
  let i = 0;
  while (i < t.length) {
    const c = t[i];
    if (c === '"') { const j = skipString(t, i); out += t.slice(i, j); i = j; continue; }
    if (c === '<' && t[i + 1] === '<') { const j = skipHeredoc(t, i); if (j > 0) { out += t.slice(i, j); i = j; continue; } }
    if (c === '#' || (c === '/' && t[i + 1] === '/')) { while (i < t.length && t[i] !== '\n') { out += ' '; i++; } continue; }
    if (c === '/' && t[i + 1] === '*') {
      const j = t.indexOf('*/', i + 2); const end = j === -1 ? t.length : j + 2;
      out += t.slice(i, end).replace(/[^\n]/g, ' '); i = end; continue;
    }
    out += c; i++;
  }
  return out;
}

const lineAt = (t, idx) => { let n = 1; for (let k = 0; k < idx && k < t.length; k++) if (t.charCodeAt(k) === 10) n++; return n; };
const HEADER = /^\s*([A-Za-z_][\w-]*)((?:\s+(?:"[^"]*"|[A-Za-z_][\w-]*))*)\s*$/;

/** Depth-0 blocks of comment-free HCL: [{type, labels, body, line, offset}]. */
function hclBlocks(t) {
  const out = [];
  let depth = 0; let i = 0; let lineStart = 0; let open = -1; let header = '';
  while (i < t.length) {
    const c = t[i];
    if (c === '"') { i = skipString(t, i); continue; }
    if (c === '<' && t[i + 1] === '<') { const j = skipHeredoc(t, i); if (j > 0) { i = j; continue; } }
    if (c === '\n') { lineStart = i + 1; i++; continue; }
    if (c === '{' || c === '[' || c === '(') {
      if (depth === 0 && c === '{') { open = i; header = t.slice(lineStart, i); }
      depth++; i++; continue;
    }
    if (c === '}' || c === ']' || c === ')') {
      depth = Math.max(0, depth - 1);
      if (depth === 0 && c === '}' && open >= 0) {
        const m = HEADER.exec(header);
        if (m) out.push({ type: m[1], labels: [...m[2].matchAll(/"([^"]*)"|([A-Za-z_][\w-]*)/g)].map((x) => x[1] ?? x[2]), body: t.slice(open + 1, i), line: lineAt(t, open), offset: open + 1 });
        open = -1;
      }
      i++; continue;
    }
    i++;
  }
  return out;
}

/** Depth-0 attributes of a block body: Map name -> expression text (a multi-line value is joined). */
function hclAttrs(body) {
  const attrs = new Map();
  const lines = String(body).replace(/\r\n?/g, '\n').split('\n');
  let depth = 0;
  let cur = null;
  for (const line of lines) {
    if (depth === 0) {
      const m = /^\s*([A-Za-z_][\w-]*)\s*=(?!=)\s*(.*)$/.exec(line);
      if (m) { cur = m[1]; attrs.set(cur, m[2].trim()); } else cur = null;
    } else if (cur) attrs.set(cur, `${attrs.get(cur)} ${line.trim()}`);
    let i = 0;
    while (i < line.length) {
      const c = line[i];
      if (c === '"') { i = skipString(line, i); continue; }
      if ('{[('.includes(c)) depth++; else if ('}])'.includes(c)) depth = Math.max(0, depth - 1);
      i++;
    }
    if (depth === 0) cur = null;
  }
  return attrs;
}

// ------------------------------------------------------------------ file sources

/** LF line endings: a Windows working tree (core.autocrlf=true) holds CRLF, and the line regexes below need LF. */
const lf = (t) => (t == null ? t : String(t).replace(/\r\n?/g, '\n'));

function memSource(map, { git = true } = {}) {
  return { kind: git ? 'git' : 'files', files: Object.keys(map).sort(), read: (p) => (p in map ? lf(String(map[p])) : null), readRaw: (p) => (p in map ? String(map[p]) : null),
    readBytes: (p) => (p in map ? (Buffer.isBuffer(map[p]) ? map[p] : Buffer.from(String(map[p]), 'utf8')) : null) };
}

/** A regular file's bytes, or null: a symlink is not followed (a git blob of a link is its target path, not the file). */
function regularFileBytes(f) {
  try { return fs.lstatSync(f).isFile() ? fs.readFileSync(f) : null; } catch { return null; }
}

function fsSource(dir) {
  const readRaw = (p) => { try { return fs.readFileSync(path.join(dir, p), 'utf8'); } catch { return null; } };
  const readBytes = (p) => regularFileBytes(path.join(dir, p));
  return { kind: 'files', files: walk(dir, { skipDirs: SKIP_DIRS }), read: (p) => lf(readRaw(p)), readRaw, readBytes };
}

function gitOut(dir, args, input) {
  return execFileSync('git', ['-C', dir, ...args], { input, stdio: ['pipe', 'pipe', 'pipe'], maxBuffer: 256 * 1024 * 1024 });
}

function gitToplevel(dir) {
  try { return path.resolve(gitOut(dir, ['rev-parse', '--show-toplevel']).toString().trim()); } catch { return null; }
}

/** Tracked files of a checkout, read from the working tree. */
function gitWorktreeSource(dir) {
  const files = gitOut(dir, ['ls-files', '-z']).toString().split('\0').filter(Boolean).sort();
  const readRaw = (p) => { try { return fs.readFileSync(path.join(dir, p), 'utf8'); } catch { return null; } };
  const readBytes = (p) => regularFileBytes(path.join(dir, p));
  return { kind: 'git', files, read: (p) => lf(readRaw(p)), readRaw, readBytes };
}

/** Files committed at `ref`, read in one `git cat-file --batch` call when first needed. */
function gitRefSource(dir, ref) {
  let files;
  try { files = gitOut(dir, ['ls-tree', '-r', '-z', '--name-only', ref]).toString().split('\0').filter(Boolean).sort(); } catch (e) {
    throw new CheckError(`cannot list ${ref} in ${dir}: ${String(e.stderr || e.message).trim().split('\n')[0]}`, EXIT.NOT_RUN);
  }
  const cache = new Map();
  const rawCache = new Map(); // the same blobs before line-ending normalisation (the ASCII check of the gated form reads them)
  const byteCache = new Map(); // the blob bytes themselves (CI-01 hashes release_gate.py's)
  return {
    kind: 'git',
    files,
    prefetch(paths) {
      const want = paths.filter((p) => !cache.has(p));
      if (!want.length) return;
      const buf = gitOut(dir, ['cat-file', '--batch'], want.map((p) => `${ref}:${p}`).join('\n') + '\n');
      let at = 0;
      for (const p of want) {
        const nl = buf.indexOf(10, at);
        const head = buf.slice(at, nl).toString();
        at = nl + 1;
        const m = /^\S+ blob (\d+)$/.exec(head);
        if (!m) { cache.set(p, null); continue; }
        const size = Number(m[1]);
        byteCache.set(p, Buffer.from(buf.slice(at, at + size)));
        rawCache.set(p, byteCache.get(p).toString('utf8'));
        cache.set(p, lf(rawCache.get(p)));
        at += size + 1;
      }
    },
    read(p) { if (!cache.has(p)) this.prefetch([p]); return cache.get(p); },
    readRaw(p) { if (!rawCache.has(p)) this.prefetch([p]); return rawCache.has(p) ? rawCache.get(p) : null; },
    readBytes(p) { if (!cache.has(p)) this.prefetch([p]); return byteCache.has(p) ? byteCache.get(p) : null; },
  };
}

/** `<owner>/<repo>` of the checkout's origin remote, or null (a reusable-workflow call names its repo this way). */
function originSlug(dir) {
  try {
    const url = gitOut(dir, ['remote', 'get-url', 'origin']).toString().trim();
    const m = /[/:]([^/:\s]+)\/([^/\s]+?)(?:\.git)?\/?$/.exec(url);
    return m ? `${m[1]}/${m[2]}` : null;
  } catch { return null; }
}

function openSource(repo, ref) {
  const src = openSourceRaw(repo, ref);
  if (src.slug === undefined) src.slug = originSlug(path.resolve(repo));
  return src;
}

function openSourceRaw(repo, ref) {
  const dir = path.resolve(repo);
  if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) throw new CheckError(`--repo ${repo} is not a directory`, EXIT.USAGE);
  if (ref) return gitRefSource(dir, ref);
  const top = gitToplevel(dir);
  if (top && top.toLowerCase() === dir.toLowerCase()) return gitWorktreeSource(dir);
  return fsSource(dir);
}

// ------------------------------------------------------------------ helpers

const asArray = (v) => (v == null ? [] : Array.isArray(v) ? v : [v]);
const isObj = (v) => v && typeof v === 'object' && !Array.isArray(v);
// A waiver is `# standards-waive: <rule id> <decision id>` at a line start or after whitespace, read from the raw text
// with no YAML/HCL parsing: a `#` line inside a `run: |` block or a quoted value counts too, as does a trailing
// comment; text with no `#` before it never waives. The code reviewer confirms each waiver is its own comment line
// (docs/standards/README.md). The decision id must not itself be a standards rule id.
const WAIVER_COMMENT = /(?:^|\s)#\s*standards-waive:\s*([A-Z]+-\d+)(?:[ \t]+([A-Z][A-Z0-9]*-\d+[a-z]?))?/gm;
const RULE_ID = /^(CI|IAC|AWS|SEC|TEST|GHM|CLOUD|REL)-\d+$/;
// The finding kinds a rule's waiver can cover. A rule not listed here: any of its findings in the file. CI-01: only
// the unfiltered `pull_request` check an owner decision approved (WS-3); its other findings are never waivable.
const WAIVABLE_KINDS = { 'CI-01': new Set(['unfiltered-pr']) };

/** Parse a file's waiver comments: {ok: {ruleId: decisionId}, bad: [ruleId]} (bad: no or invalid decision id). */
function parseWaivers(text) {
  const ok = {};
  const bad = [];
  for (const m of String(text || '').matchAll(WAIVER_COMMENT)) {
    if (m[2] && !RULE_ID.test(m[2])) ok[m[1]] = m[2];
    else bad.push(m[1]);
  }
  return { ok, bad: [...new Set(bad)] };
}

/** {ruleId: decisionId} waivers declared in a file's text. */
function waiversIn(text) { return parseWaivers(text).ok; }

/** Rule ids named by a waiver comment that carries no valid decision id (each is a fail of its own). */
function malformedWaivers(text) { return parseWaivers(text).bad; }

/** The decision id that waives a finding of `kind` under rule `id`, or undefined. */
function waiverFor(waive, id, kind, noWaive) {
  if (noWaive || !waive[id]) return undefined;
  const kinds = WAIVABLE_KINDS[id];
  return !kinds || kinds.has(kind) ? waive[id] : undefined;
}

/** Normalised `on:` -> {event: config|null}. */
function triggers(wf) {
  const on = isObj(wf) ? (wf.on ?? wf.true ?? wf['"on"']) : undefined;
  if (on == null) return {};
  if (typeof on === 'string') return { [on]: null };
  if (Array.isArray(on)) return Object.fromEntries(on.map((e) => [String(e), null]));
  return on;
}

function jobsOf(wf) { return isObj(wf) && isObj(wf.jobs) ? wf.jobs : {}; }

function stepsText(job) {
  return asArray(job && job.steps).map((s) => (isObj(s) ? `${s.uses || ''}\n${s.run || ''}` : '')).join('\n');
}

const DEPLOY_NAME = /deploy|release|promot|apply|publish|secret/i;
const SIDE_EFFECT_REST = /\bterraform\b|\btofu\b|(^|\s)aws\s/m;
const SIDE_EFFECT = { test: (t) => /configure-aws-credentials/i.test(t) || SIDE_EFFECT_REST.test(t) }; // action names are case-insensitive
// `terraform apply`, also with global options first (`terraform -chdir="src/$ROOT" apply`, the platform pipeline template).
const TF_APPLY = /\b(terraform|tofu)(\s+-\S+)*\s+apply\b/;
// Steps that change a deployed environment even when the workflow's name does not say deploy.
const DEPLOY_STEP = /\b(terraform|tofu)(\s+-\S+)*\s+(apply|destroy)\b|\baws\s+secretsmanager\s+put-secret-value\b|\baws\s+ssm\s+put-parameter\b|\baws\s+s3\s+(sync|cp)\b|\baws\s+lambda\s+update-|\baws\s+cloudfront\s+create-invalidation\b|\baws\s+ecs\s+update-service\b/;
const STAGE_PROD = /(^|[^a-z])(staging|stage|prod|production)([^a-z]|$)/i;

/** The jobs of a workflow that change an environment: those with a deploy step; when none has one (a deploy run
 * through a script), those with a GitHub Environment or AWS credentials; failing that, every job that runs steps. */
function deployingJobs(jobs) {
  const run = Object.keys(jobs).filter((id) => isObj(jobs[id]) && !jobs[id].uses);
  const byStep = run.filter((id) => DEPLOY_STEP.test(stepsText(jobs[id])));
  if (byStep.length) return byStep;
  const byEnv = run.filter((id) => jobs[id].environment != null || /configure-aws-credentials/.test(stepsText(jobs[id])));
  return byEnv.length ? byEnv : run;
}

const PR_REACHABLE = new Set(['workflow_run', 'issue_comment', 'pull_request_review', 'pull_request_review_comment']);

/** For a trigger a pull request can reach: the raw text names secrets (any `secrets` word except the exact token
 * `secrets.GITHUB_TOKEN`), or the workflow grants an OIDC or write-all token. Returns one reason per route. */
function secretRoutes(wf, text) {
  const reasons = [];
  const code = String(text || '');
  const names = new Set();
  for (const m of code.matchAll(/\bsecrets\b/gi)) {
    if (/^secrets\.GITHUB_TOKEN(?![A-Za-z0-9_-])/.test(code.slice(m.index, m.index + 40))) continue;
    const named = /^secrets\s*\.\s*([A-Za-z_][A-Za-z0-9_-]*)/i.exec(code.slice(m.index, m.index + 120));
    names.add(named ? `secrets.${named[1]}` : 'the word `secrets`');
  }
  if (names.size) reasons.push(`uses repository secrets (${[...names].join(', ')})`);
  const tok = (p) => p === 'write-all' || (isObj(p) && String(p['id-token'] || '') === 'write');
  if (tok(wf.permissions) || Object.values(jobsOf(wf)).some((j) => isObj(j) && tok(j.permissions))) reasons.push('grants `id-token: write` or `write-all`');
  return reasons;
}

/** Any job runs `terraform apply` (or `tofu apply`), global options such as `-chdir=` included. */
function applies(jobs) { return Object.values(jobs).filter(isObj).some((j) => TF_APPLY.test(stepsText(j))); }

/** The top-level `&&` conjuncts of an expression (outside parentheses and quotes), or null when a top-level `||` makes
 * the expression not a conjunction (`a && b || c`), or the parentheses or quotes do not balance. */
function topLevelConjuncts(cond) {
  const parts = []; let depth = 0; let quote = ''; let from = 0;
  for (let i = 0; i < cond.length; i++) {
    const c = cond[i];
    if (quote) { if (c === quote) quote = ''; continue; }
    if (c === "'" || c === '"') quote = c;
    else if (c === '(') depth++;
    else if (c === ')') { if (--depth < 0) return null; }
    else if (depth === 0 && c === '|' && cond[i + 1] === '|') return null;
    else if (depth === 0 && c === '&' && cond[i + 1] === '&') { parts.push(cond.slice(from, i).trim()); from = i + 2; i++; }
  }
  if (quote || depth) return null;
  parts.push(cond.slice(from).trim());
  return parts;
}

/** False only when the job's `if:` provably keeps it off `event`: a conjunction (top-level `&&`) one of whose
 * conjuncts is `github.event_name == '<another event>'` or `github.event_name != '<event>'` (the template's
 * `github.event_name == 'push' && github.repository != '...'`, and the v1.1.0 release job's
 * `!cancelled() && github.event_name == 'push' && ... && (a || b)`). The other conjuncts can only narrow it further, so
 * they may hold `||`, `!`, parentheses or functions. A top-level `||` (or an `if:` with no such conjunct) cannot be
 * proved here, so the job counts as running on the event. */
function runsOnEvent(job, event) {
  const cond = String((isObj(job) && job.if) || '').trim().replace(/^\$\{\{([\s\S]*)\}\}$/, '$1').trim();
  const terms = cond ? topLevelConjuncts(cond) : null;
  if (!terms) return true;
  for (const term of terms) {
    const eq = /^github\.event_name\s*==\s*['"]([a-z_]+)['"]$/.exec(term);
    if (eq && eq[1] !== event) return false;
    const ne = /^github\.event_name\s*!=\s*['"]([a-z_]+)['"]$/.exec(term);
    if (ne && ne[1] === event) return false;
  }
  return true;
}

/** The repo path of a reusable workflow a job calls, or null: `./.github/workflows/x.yml`, or
 * `<owner>/<repo>/.github/workflows/x.yml@main` where `<owner>/<repo>` is this repo (`slug`, from origin). Another
 * repo, another ref, or a repo whose slug is unknown resolves to null, and the caller reports it (fail closed). */
function calledWorkflow(uses, slug) {
  const u = String(uses || '');
  const local = /^\.\/(\.github\/workflows\/[^/@\s]+\.ya?ml)$/.exec(u);
  if (local) return local[1];
  const m = /^([^/\s]+\/[^/\s]+)\/(\.github\/workflows\/[^/@\s]+\.ya?ml)@(\S+)$/.exec(u);
  if (!m || !slug || m[1].toLowerCase() !== String(slug).toLowerCase() || !/^(refs\/heads\/)?main$/.test(m[3])) return null;
  return m[2];
}

const stepText = (s) => (isObj(s) ? `${s.uses || ''}\n${s.run || ''}` : '');

// ---- Release-request branches (FL-19 B, FL-20 B, owner 2026-10-24; platform spec pl1 v1.6.0 FA-FR-72 to FA-FR-77, v1.8.2 FA-FR-78 to FA-FR-84; reference tools/pipeline/v1.3.0; v1.10.0, v1.7.0, v1.6.1, v1.6.0, v1.3.1, v1.2.3, v1.2.2, v1.2.1, v1.2.0 and v1.1.2 are also accepted)
// A cloud session can push but cannot dispatch, so a release run starts from a pushed `release/<env>/<sha>` branch and
// the dev integration suite from `test/dev/<sha>`. The push filters are exactly these patterns (FA-FR-76). Every job
// such a push reaches counts as a deploy and must run platform's gate steps. The check parses no shell (review 3 of
// #58): every step up to and including the last gate the push needs (`request` for dev, `evidence` for staging,
// `prod-evidence` then `compare` for prod; `suite-guard` for the dev suite) must be one of the platform template's own
// steps, compared by exact text. The reference is the template copied into lib/platform-templates/ (its README names
// the tag).
const REQUEST_BRANCH = /^release\/(dev|staging|prod)\/\*$/;
const SUITE_BRANCH = /^test\/dev\/\*$/;
const TEMPLATE_DIR = path.join(__dirname, 'lib', 'platform-templates');
const norm = (v) => String(v == null ? '' : v).replace(/\s+/g, ' ').trim();
const normEnv = (e) => JSON.stringify(Object.entries(isObj(e) ? e : {}).map(([k, v]) => [k, norm(v)]).sort());

// tools/pipeline v1.3.0 is the reference (platform relay R-platform-20261115-1, platform T-896; tag object 05f80386, commit
// ba9cd8af). While adopting repos migrate, v1.2.3, v1.2.2, v1.2.1, v1.2.0 and v1.1.2 are accepted too. v1.3.0 changed
// `terraform-pipeline.yml` (every `release_gate.py` call runs under `python3 -I`, the minutes steps pass `--git-dir trusted/.git`,
// and the release job gains the prod-apply steps 'Fetch the prod release runs', 'Card check' and 'Release record check') and
// `dev-integration-suite.yml` (its minutes step passes `--git-dir trusted/.git`), so v1.2.3 keeps both of its texts as the
// `v123` alternate; `terraform-release.yml` is byte-identical at all seven tags and is not duplicated.
// v1.6.1 and v1.6.0 (relay R-gencast-20261120-2; tag object 259a056c -> commit 28d2f45d) share one `terraform-pipeline.v1.6.1.yml`
// text (blob a166a1b5, byte-identical at both tags); `dev-integration-suite.yml` and `terraform-release.yml` are byte-identical
// at v1.3.0 to v1.6.1, so the `v161` variant reuses the current suite. v1.4.0 and v1.5.0 changed only `terraform-pipeline.yml`
// are NOT listed in ACCEPTED_TEMPLATE_TAGS and have no text of their own, but their workflows PASS CI-01 from this change on: each is
// the v1.6.1 text minus the 'Promote-only check' step (`release_gate.py promote-check`), which precedes the `compare` gate in v1.6.1,
// with the four gate steps (request, evidence, prod-evidence, compare) intact. They pass because the matcher lets non-gate template
// steps be absent, except 'Card check', 'Release record check' and 'Anchor check' (and, from v1.10.0, 'Window check', 'Gate', 'Approval guard', 'Migration check' and 'Migrate'), which a version that holds them requires unchanged (OWNER_STEP_NAMES). Pinned by test fixtures copied from the tags. The `current` variant stays v1.3.0.
// v1.18.0 (platform 12.83.56 to 12.83.58, T-3812, T-3815, T-3892, PRs 819 and 820; tag object e45e051d -> commit 284db638, cut 2026-12-16) is the
// `v1180` variant: `terraform-pipeline.v1.18.0.yml` (blob 81bf2d51, sha256 f2131ab0), byte for byte; v1.17.0 with the window rollback's own
// `change-scope-<run id>` fetch and `gate_hash`, and change hash format 3 in 'Change summary and hash' and 'Change scope file'. Its
// `release_gate.py` (2a246534) is on WINDOW_PREREQ_9_10_GATE_SHA256 and its `migrate.py` (da55fdab) on MIGRATE_REFUSAL_SHA256.
// v1.19.0 (platform 12.83.59 to 12.83.61, T-3974, PR 834; tag object 735712da -> commit 22cf978b, cut 2026-12-16) uses the same `v1180` variant: its
// `terraform-pipeline.yml` is byte-identical to v1.18.0's, and its only change is `release_gate.py` (cfbb5e46, on WINDOW_PREREQ_9_10_GATE_SHA256); `migrate.py` is v1.18.0's.
// v1.20.0 (platform T-4551 and T-4553, PRs 844 and 845, FL-50 soak waiver; tag object 03a54b0e -> commit 1b447493, cut 2026-12-17) uses the same `v1180`
// variant: its `terraform-pipeline.yml`, `verify_release.py` and `migrate.py` are v1.19.0's; only `release_gate.py` (a9ec2fe7, on WINDOW_PREREQ_9_10_GATE_SHA256)
// and `readiness_check.py` (not read by CI-01) changed.
// v1.21.1 (platform T-4556, PR 848, 12.91 kd1-summary; tag object ada8ee26 -> commit 833d0906, cut 2026-12-17; relay R-platform-20261217-5) is the
// `v1210` variant: `terraform-pipeline.v1.21.1.yml` (blob 261f8461, sha256 2795c0d4), byte for byte; v1.18.0's text with one line added to 'Change summary and
// hash' (`release_gate.py kd1-summary`, between `changes:` and `change hash:`), so only the `release` job changes. Its `release_gate.py`
// (f0e2af81) is on WINDOW_PREREQ_9_10_GATE_SHA256; `migrate.py` and `verify_release.py` are v1.20.0's (no MIGRATE_REFUSAL_SHA256 change).
// v1.21.0 (tag object 307102bb) peels to the same commit 833d0906 but was cut with a one-line message and no VENDOR-MANIFEST block, so
// platform's `vendor.py` refuses it (`no-manifest`) and a pushed tag is never moved: it is not an accepted tag (claude PR 217 listed it
// before the repair). Its files are v1.21.1's, so a repo holding them passes through the `v1.21.1` row; no repo can vendor it.
// v1.22.0 (platform T-4565 and T-4569, PR 876, spec 12.92 PIPELINE_PR_PLAN; tag object 0a02d1bf -> commit aa9789ac, cut 2026-12-17; request
// docs/requests/tools-pipeline-v1.22.0-ci01-request.md) is the `v1220` variant: `terraform-pipeline.v1.22.0.yml` (blob c593ed47, sha256 06f94d0d), byte
// for byte; v1.21.1's text with one header line (the `PIPELINE_PR_PLAN` repo variable) and `&& vars.PIPELINE_PR_PLAN != 'off'` appended to the
// pull-request `plan` job's `if:` (`off`, compared case-insensitively by GitHub, skips the plan; the release path never reads it). Every
// other job is v1.21.1's, so `jobsFromTag` lists nothing new for it. CI-01 judges the `pull_request` trigger as before: `runsOnEvent` reads
// only `github.event_name` terms, so the plan job still runs on pull_request, and the trigger's `paths:` filter (unchanged) is what passes it;
// an unfiltered copy fails as an unfiltered `pull_request` and CI-04 judges the plan job's roles as before, whatever the repo variable is.
// Its `release_gate.py` (f0e2af81), `migrate.py` (da55fdab) and `verify_release.py` are v1.21.1's: neither hash list changes.
// v1.23.0 (platform T-4597, T-4598 and T-4599, PR 890, FA-FR-201 PIPELINE_PLAN_RUNNER_LABELS; tag object 28d34840 -> commit a44c9946, cut
// 2026-12-17; request docs/requests/tools-pipeline-v1.23.0-ci01-request.md, platform PR 891) is the `v1230` variant:
// `terraform-pipeline.v1.23.0.yml` (blob f0b19a02, sha256 1cfc597f), byte for byte; v1.22.0's text with one header line (the
// `PIPELINE_PLAN_RUNNER_LABELS` repo variable) and the pull-request `plan` job's `runs-on:` changed from `ubuntu-24.04` to
// `${{ fromJSON(vars.PIPELINE_PLAN_RUNNER_LABELS || '"ubuntu-24.04"') }}` (unset or empty keeps it on ubuntu-24.04). `plan` is not compared
// whole and every other job is v1.22.0's (each still `runs-on: ubuntu-24.04`, compared whole), so `jobsFromTag` lists nothing new for it
// and a release-path job moved to the variable or any other runner still fails. CI-01 and CI-04 judge the plan job as at v1.22.0.
// Its `release_gate.py` (f0e2af81), `migrate.py` (da55fdab) and `verify_release.py` are v1.22.0's: neither hash list changes.
// v1.28.0 (platform T-4887; T-4889, B-718; T-4894, B-692; tag object 3c98adf7 -> commit 407b6510, cut 2026-12-24)
// is the `v1280` variant: `terraform-pipeline.v1.28.0.yml` (blob c80ef72f, sha256 7006ec39), byte for byte; v1.27.0's text
// without the `PIPELINE_PLAN_RUNNER_LABELS` header line and with the pull-request `plan` job's `runs-on:` a literal `ubuntu-24.04` again (platform
// D-1540; the owner's PL-157 B). `plan` is not compared whole and every other job is v1.27.0's, so `jobsFromTag` lists nothing new for it. The
// caller, suite, release-tag, image-build, scheduler, management caller and `migrate.py` are v1.27.0's; its `release_gate.py` (4d08c2b0) is on
// WINDOW_PREREQ_9_10_GATE_SHA256.
// v1.27.0 (platform T-4772; tag object 2b9e60a9 -> commit be948812, cut 2026-12-23) is the
// `v1270` variant: `terraform-pipeline.v1.27.0.yml` (blob 1e20d75b, sha256 227bd3b8), byte for byte; v1.26.1's text with the management
// dispatch's `mode` (plan or apply), its card input renamed `release_card`, the environment read, the management module fetch, the read-only
// lock file on that path, the counts of a management plan, and `mgmt` roots left to their release in the pull-request `plan` job. The caller,
// suite, release-tag, image-build and scheduler are v1.26.1's; `terraform-release-mgmt.v1.27.0.yml` (blob a1cbbd61) joins
// MGMT_CALLER_TEMPLATES. Its `migrate.py` (77429470) is on MIGRATE_REFUSAL_SHA256 and its `release_gate.py` (aba1cd24) on
// WINDOW_PREREQ_9_10_GATE_SHA256.
// v1.26.0 (platform T-4675, FL-52, FA-FR-207..215, PR 935; tag object 87200716 -> commit 386f1f9f, cut 2026-12-18) and v1.26.1 (platform
// T-4780, FA-FR-228, PR 943; tag object 9215a40f -> commit 90f4b2dc, cut 2026-12-18) are the one `v1260` variant: both tags' `terraform-pipeline.yml`
// is `terraform-pipeline.v1.26.0.yml` (blob 683f29ea, sha256 43ec56f9), byte for byte; v1.25.0's text with the `settings` job no longer skipped
// on the platform repo and its 'Read the settings' step fetching `$GITHUB_SHA` and passing `--head`, `--workflow-ref` and the `--input-*` values to
// `release_gate.py settings`. The tags' templates are identical (v1.26.1 only patches `release_gate.py`), so they share the variant. The caller,
// suite, release-tag, image-build and scheduler are v1.25.0's and v1.24.0's; `terraform-release-mgmt.yml` is platform's own and no adopter copies
// it. Their `release_gate.py` (bc235c15 at v1.26.0, c7ebf2cb at v1.26.1) are both on WINDOW_PREREQ_9_10_GATE_SHA256; `migrate.py` (da55fdab) is v1.25.0's.
// v1.24.0 (platform T-4628 and T-4629, PR 902; tag object 24be36ad -> commit f049c806, cut 2026-12-17) and v1.25.0 (platform T-4633 and
// T-4634, PR 906; tag object af0e7999 -> commit 8815b1a8, cut 2026-12-17; request docs/requests/tools-pipeline-v1.25.0-ci01-request.md,
// platform PR 907; relay R-platform-20261217-19) are the `v1240` and `v1250` variants. Their `terraform-pipeline.yml` is v1.23.0's
// (blob f0b19a02), so both reuse `terraform-pipeline.v1.23.0.yml`; what changed is the request-branch cleanup, which now fails
// closed (T-4628: no gh, a lookup error other than 404 or a failed delete fails the job and the run). v1.24.0 changes the header
// comment and the `cleanup` job of the caller (`terraform-release.v1.24.0.yml`, blob da07649e) and the suite
// (`dev-integration-suite.v1.24.0.yml`, blob 21980448), and the `cleanup` job of `release-tag.yml` (TEXT_WORKFLOWS, blob 9b3dab11).
// v1.25.0 changes only the caller's 'Delete the candidates this request replaces' step (`terraform-release.v1.25.0.yml`, blob 398e8f61;
// T-4634: it fails closed too); its suite and release-tag are v1.24.0's. Each cleanup job is still compared whole (`isRefCleanup`), so
// an edited one is no template job; the older caller, suite and release-tag texts stay accepted. `release_gate.py` (f0e2af81),
// `migrate.py` (da55fdab), `verify_release.py`, image-build and the scheduler are v1.23.0's: neither hash list changes.
// v1.17.0 (platform 12.83.53 to 12.83.55, T-3764, T-3776, T-3777, PRs 806 and 808; tag object 7f151ab7 -> commit 56a43166, cut 2026-12-16) is the
// `v1170` variant: `terraform-pipeline.v1.17.0.yml` (blob f2478a74, sha256 20c9dd63), byte for byte; v1.16.0 with the prod-marker fetch in
// 'Fetch the prod release runs' and `--prod-marker` in 'Prod at'. Its `release_gate.py` (368a2c37) is on WINDOW_PREREQ_9_10_GATE_SHA256 and its
// `migrate.py` (839f2cfe, GIT_SAFE) on MIGRATE_REFUSAL_SHA256.
// v1.16.0 (platform 12.83.52, the B-158 follow-ups, PR 787; tag object c4a7f0ca -> commit a5c1a7be, cut 2026-12-13) is the
// `v1160` variant: `terraform-pipeline.v1.16.0.yml` (blob cdc16a6d, sha256 ee4a2a3a), byte for byte; v1.15.0 with another
// `release` job ('Change scope file', 'Upload the change scope', the time-bound `change-scope-<id>` read, `prior_card`, the
// Approval guard's WINDOW clause, HTTP 410). Its `release_gate.py` (1d3c04db) is on WINDOW_PREREQ_9_10_GATE_SHA256 and its
// `migrate.py` (9d051824, `list --to` needs a full sha) on MIGRATE_REFUSAL_SHA256.
// v1.15.0 (platform 12.83.49, PR 779; tag object 2780508a -> commit 78350b48, cut 2026-12-13) is the `v1150` variant:
// `terraform-pipeline.v1.15.0.yml` (blob b8e8764d, sha256 d1fc7304), byte for byte; v1.14.0 with the GIT_SAFE options on every
// git line (the plan, build, release, smoke, verdict and rollback jobs) and the rollback job's apply step renamed 'Apply the
// rollback plan'. Its `image-build.yml` (blob fa1d2303) adds them to `ls-tree` (TEXT_WORKFLOWS); its `release_gate.py`
// (e9075ded) is listed; its `migrate.py` is v1.13.0's (09e58ca3). Both tags keep the v1.11.0 suite and the v1.10.0 caller, and
// BUILT is v1.14.0's (rollback True, image_digests False).
// v1.14.0 (platform B-158 pre-approved prod rollback, PR 766; tag object 7a8afec2 -> commit aacb5508, cut 2026-12-13) is the
// `v1140` variant: `terraform-pipeline.v1.14.0.yml` (blob fa34f7d3, sha256 5896770c), byte for byte; v1.13.0 with another
// `release` job (the card-path rollback: 'Fetch the rollback evidence', 'Rollback check', 'Rollback scope', the Approval guard's
// rollback case, the `rollback_of` output, 'Compare the approved hash') and another `verdict` job. The suite, caller, scheduler,
// release-tag and image-build texts are v1.13.0's, and so is `migrate.py` (09e58ca3, listed). Its `release_gate.py` (0499d9bf)
// has BUILT `rollback: True` and is on WINDOW_PREREQ_9_10_GATE_SHA256: the window can open (see there).
// v1.13.0 (platform PL-147 flip, D-827; tag object b5699526 -> commit e04d6d39, cut 2026-12-13) is the `v1130` variant:
// `terraform-pipeline.v1.13.0.yml` (blob 1aa18d5c), byte for byte; v1.12.0 with another `release` job (its data-steps step runs
// `migrate.py check --env prod` and `list` from `steps.prodat.outputs.from`, 12.83.46). The suite, caller, scheduler, release-tag
// and image-build texts are v1.12.0's, and so is `release_gate.py` (BUILT `rollback: False`: the window stays shut). Its
// `migrate.py` has `REFUSE_UNPARSED_ADDED = True` and is on MIGRATE_REFUSAL_SHA256.
// v1.12.0 (platform T-3720 items 9 and 10, cut by T-3343; tag object 08f7e8f2 -> commit 5f101e41, cut 2026-12-13) is the `v1120`
// variant: `terraform-pipeline.v1.12.0.yml` (blob fdb1cc04), byte for byte; the suite, caller and scheduler are the v1.11.0
// texts (blobs 351e0e20, eea53c73, 1998bc07). Its pipeline carries the capability marker as line 3, adds 'Serves check' and
// 'Release outcome' to `release` (the latter replacing 'Release outcome (window run)') and 'Check out main (trusted)' and 'Serves
// check (http)' to `smoke`, and changes steps in `settings`, `build` and `verdict` in place; the jobs are compared whole as in
// v1.11.0. Its `image-build.yml` (blob 901ed8f9) hardens two git calls; v1.11.0's text stays accepted (TEXT_WORKFLOWS).
// Accepting v1.12.0 does not open the window: its `BUILT` has `rollback: False` (see WINDOW_PREREQ_9_10_GATE_SHA256).
// v1.11.0 (platform D-803 (5), T-3328; B-155 image provenance, B-156 prod-at, B-184; tag object 066879db -> commit 074aaedf, cut
// 2026-12-13) is the `v1110` variant: `terraform-pipeline.v1.11.0.yml` (blob f1046763) and `dev-integration-suite.v1.11.0.yml`
// (blob 351e0e20, the minutes step reads `release_gate.py minutes-fetch`), byte for byte; the caller and the scheduler are the
// v1.10.0 texts (blobs eea53c73 and 1998bc07). Its pipeline moves 'Minutes cap' into `settings`, leads `build` and `release`
// with 'Count attempt', adds 'Prod at' and 'Image provenance' to `release` and 'Trusted pin', 'Store rules' and 'Migrate' to
// `rollback`; the jobs are compared whole as in v1.10.0, so nothing new is needed for them. It also adds `image-build.yml` and
// `release-tag.yml`, accepted only at their template text and path (TEXT_WORKFLOWS below).
// v1.10.0 (platform T-3308, B-150, decision D-785; tag object 530da000 -> commit a309a44d, cut 2026-12-13) is the `v1100` variant:
// `terraform-pipeline.v1.10.0.yml` (blob 79bb5429) and `terraform-release.v1.10.0.yml` (blob eea53c73, the caller, unchanged
// since v1.9.0), byte for byte; the suite is unchanged since v1.3.0. Its pipeline adds the B-169 gate mode, the B-170 window
// jobs (`watch`, `verdict`, `rollback`, `rollback-smoke`, `result`) and the B-150 'Migration check' and 'Migrate' steps; its
// caller adds a `window_run` workflow_dispatch, `pull-requests: read` on the caller job and the `window-next` and `tag` jobs.
// Every job but `release` and `plan` (and the caller's `release`) is compared whole. v1.7.0 (blob e2906500, commit 6c14cd06) is
// the `v170` variant: v1.6.1 with the actor line moved within the release summary step (B-146); caller and suite as v1.6.1.
// v1.8.0 and v1.9.0 are NOT accepted: v1.8.0's tag message names two MEDIUM security findings (T-3368) fixed only by B-170's
// tag, and v1.9.0's own text fails CI-04 (its `release` and `watch` jobs are reachable from pull_request with `id-token:
// write`; v1.10.0 adds `github.event_name != 'pull_request'`). A repo on either re-copies at v1.10.0.
// v1.3.1 maps to the v1.3.0 text. Platform stated (relay R-platform-20261115-1) that its three workflow templates would be
// byte-identical to v1.3.0 (only `release_gate.py` changes). VERIFIED 2026-11-16 by the coordinator: tag `tools/pipeline/v1.3.1`
// (tag object a0d366c1 -> commit 029645f2) has the three workflow templates byte-identical to v1.3.0 (blob ids
// terraform-pipeline.yml 72a11be7, dev-integration-suite.yml 75876652, terraform-release.yml 1ae945ef); only
// templates/workflows/README.md differs. The entry accepts no text that v1.3.0 does not already accept.
// v1.2.3 dropped `&status=completed` from three run-listing steps, one in `dev-integration-suite.yml` and two in
// `terraform-pipeline.yml`. `terraform-pipeline.yml` is byte-identical at v1.2.0, v1.2.1 and v1.2.2 (those tags changed
// platform's `release_gate.py` only), so those three share the `v122` text; v1.1.2 is the `v112` alternate.
// `dev-integration-suite.yml` is byte-identical at v1.1.2 to v1.2.2, so `v122` and `v112` share the one `.v1.2.2` suite text.
// A workflow must equal ONE variant throughout; they are never mixed. The pipeline and the suite are separate files, each
// checked on its own, so a repo may hold a v1.3.0 pipeline with a v1.2.3 suite while it moves.
const TEMPLATE_VARIANTS = { current: 'terraform-pipeline.yml', v1280: 'terraform-pipeline.v1.28.0.yml', v1270: 'terraform-pipeline.v1.27.0.yml', v1260: 'terraform-pipeline.v1.26.0.yml', v1250: 'terraform-pipeline.v1.23.0.yml', v1240: 'terraform-pipeline.v1.23.0.yml', v1230: 'terraform-pipeline.v1.23.0.yml', v1220: 'terraform-pipeline.v1.22.0.yml', v1210: 'terraform-pipeline.v1.21.1.yml', v1180: 'terraform-pipeline.v1.18.0.yml', v1170: 'terraform-pipeline.v1.17.0.yml', v1160: 'terraform-pipeline.v1.16.0.yml', v1150: 'terraform-pipeline.v1.15.0.yml', v1140: 'terraform-pipeline.v1.14.0.yml', v1130: 'terraform-pipeline.v1.13.0.yml', v1120: 'terraform-pipeline.v1.12.0.yml', v1110: 'terraform-pipeline.v1.11.0.yml', v1100: 'terraform-pipeline.v1.10.0.yml', v170: 'terraform-pipeline.v1.7.0.yml', v161: 'terraform-pipeline.v1.6.1.yml', v123: 'terraform-pipeline.v1.2.3.yml', v122: 'terraform-pipeline.v1.2.2.yml', v112: 'terraform-pipeline.v1.1.2.yml' };
const SUITE_VARIANTS = { current: 'dev-integration-suite.yml', v1280: 'dev-integration-suite.v1.24.0.yml', v1270: 'dev-integration-suite.v1.24.0.yml', v1260: 'dev-integration-suite.v1.24.0.yml', v1250: 'dev-integration-suite.v1.24.0.yml', v1240: 'dev-integration-suite.v1.24.0.yml', v1230: 'dev-integration-suite.v1.11.0.yml', v1220: 'dev-integration-suite.v1.11.0.yml', v1210: 'dev-integration-suite.v1.11.0.yml', v1180: 'dev-integration-suite.v1.11.0.yml', v1170: 'dev-integration-suite.v1.11.0.yml', v1160: 'dev-integration-suite.v1.11.0.yml', v1150: 'dev-integration-suite.v1.11.0.yml', v1140: 'dev-integration-suite.v1.11.0.yml', v1130: 'dev-integration-suite.v1.11.0.yml', v1120: 'dev-integration-suite.v1.11.0.yml', v1110: 'dev-integration-suite.v1.11.0.yml', v1100: 'dev-integration-suite.yml', v170: 'dev-integration-suite.yml', v161: 'dev-integration-suite.yml', v123: 'dev-integration-suite.v1.2.3.yml', v122: 'dev-integration-suite.v1.2.2.yml', v112: 'dev-integration-suite.v1.2.2.yml' };
// The release caller (`terraform-release.yml`) is byte-identical at v1.1.2 to v1.7.0; v1.8.0 and v1.9.0 changed it and v1.10.0
// to v1.23.0 keep the v1.9.0 text; v1.24.0 and v1.25.0 each have their own (T-4628, T-4634: the `cleanup` job fails closed); v1.26.0 to v1.28.0 keep v1.25.0's. A
// variant not listed here uses the one `terraform-release.yml`.
const CALLER_VARIANTS = { v1280: 'terraform-release.v1.25.0.yml', v1270: 'terraform-release.v1.25.0.yml', v1260: 'terraform-release.v1.25.0.yml', v1250: 'terraform-release.v1.25.0.yml', v1240: 'terraform-release.v1.24.0.yml', v1230: 'terraform-release.v1.10.0.yml', v1220: 'terraform-release.v1.10.0.yml', v1210: 'terraform-release.v1.10.0.yml', v1180: 'terraform-release.v1.10.0.yml', v1170: 'terraform-release.v1.10.0.yml', v1160: 'terraform-release.v1.10.0.yml', v1150: 'terraform-release.v1.10.0.yml', v1140: 'terraform-release.v1.10.0.yml', v1130: 'terraform-release.v1.10.0.yml', v1120: 'terraform-release.v1.10.0.yml', v1110: 'terraform-release.v1.10.0.yml', v1100: 'terraform-release.v1.10.0.yml' };
const ACCEPTED_TEMPLATE_TAGS = { 'v1.28.0': 'v1280', 'v1.27.0': 'v1270', 'v1.26.1': 'v1260', 'v1.26.0': 'v1260', 'v1.25.0': 'v1250', 'v1.24.0': 'v1240', 'v1.23.0': 'v1230', 'v1.22.0': 'v1220', 'v1.21.1': 'v1210', 'v1.20.0': 'v1180', 'v1.19.0': 'v1180', 'v1.18.0': 'v1180', 'v1.17.0': 'v1170', 'v1.16.0': 'v1160', 'v1.15.0': 'v1150', 'v1.14.0': 'v1140', 'v1.13.0': 'v1130', 'v1.12.0': 'v1120', 'v1.11.0': 'v1110', 'v1.10.0': 'v1100', 'v1.7.0': 'v170', 'v1.6.1': 'v161', 'v1.6.0': 'v161', 'v1.3.1': 'current', 'v1.3.0': 'current', 'v1.2.3': 'v123', 'v1.2.2': 'v122', 'v1.2.1': 'v122', 'v1.2.0': 'v122', 'v1.1.2': 'v112' };
// The release window before platform T-3720 (coordinator, P-8, 2026-12-13). Platform confirms that the tools/pipeline
// v1.11.0 `settings` opens the window with no working verification (B-157: `verify_release: true` is only read as a flag)
// and no rollback (B-158: every rollback ends `rollback-failed`). So a repo whose `.github/pipeline-config.json` sets
// `release_window` or `verify_release: true` fails CI-01, with no waiver, unless the stopgap lifts as platform ruled
// (D-813 to D-815, spec 1.34.16 12.83.42 ruling (B)), at the commit checked, on BOTH:
// 1. the marker: `.github/workflows/terraform-pipeline.yml` has exactly one line, compared without its line ending, matching
//    WINDOW_MARKER_LINE, whose tokens include `window-prereq-9-10` (line 2's version text is never read);
// 2. the gate hash: the lowercase hex sha256 of the raw blob bytes of `scripts/pipeline/release_gate.py` (no line-ending
//    conversion) is on WINDOW_PREREQ_9_10_GATE_SHA256. `vendor.lock.json` is never read: the adopter can edit it.
// The list holds, for each tools/pipeline tag from the first that carries items 9 and 10 (T-3343's) on, the `sha256` of
// the VENDOR-MANIFEST entry whose `destination` is `scripts/pipeline/release_gate.py`, from the tag's annotated message.
// It never holds v1.11.0's (e88b97b38fa0b613ed36c8474e61dc627b635efdc84d7eb3d70a118388f98fc0) or an earlier tag's value.
// Platform's PM relays each new tag's value in the tag's adoption relay, and a reviewed claude PR adds it here.
// v1.12.0's `BUILT` still has `rollback: False`, so its own gate keeps the window shut where CI-01 lifts (v1.13.0 ships the same
// gate). v1.14.0's `BUILT` has `rollback: True` (B-158), so its `window_prerequisite` no longer refuses `rollback`: with its gate
// a config with `release_window.enabled: true` and no `images` opens a window, and one with `images` stays held by `image_digests: False`.
// v1.15.0's to v1.28.0's gates keep v1.14.0's BUILT. CI-01 does not decide whether a project may switch: production-releases.md
// REL-01 (Accepted pipeline tags) and code-reviewer gate 9 do.
const WINDOW_PREREQ_9_10_GATE_SHA256 = [
  '4d08c2b0f5287370410d34a0fb3071b2239ce25a176e14b34694792b92ed307c', // v1.28.0 (tag object 3c98adf7 -> 407b6510; VENDOR-MANIFEST; T-4887: a dev apply may carry the change hash of its plan; T-4889, B-718: the minutes count refuses an incomplete month and counts every attempt; BUILT unchanged)
  'aba1cd24a6a4d0791f0b77ac35d550b93df7f5bc5ad8217ae6557682ace0cb7f', // v1.27.0 (tag object 2b9e60a9 -> be948812; T-4803, T-4815, T-4766, T-4768, T-4883, T-4865: the management path only, its plan mode and stricter refusals; BUILT unchanged)
  'c7ebf2cb447ba196dfb16f39333452fb85e30c4737addcdb0759e9f31b505889', // v1.26.1 (tag object 9215a40f -> 90f4b2dc; platform T-4780: release_gate.py accepts role/pipeline/platform-plan-read as a spoke in platform mode only; BUILT unchanged)
  'bc235c15c38afbb1e78eb306ba0343bb424dfe29e6680a7f631a39b2bab2809e', // v1.26.0 (tag object 87200716 -> 386f1f9f; platform T-4675, FL-52: platform self-pipeline stage 1, `settings` takes --head/--workflow-ref/--input-*; BUILT unchanged)
  'f0e2af8130c4b47800504933e9bc5bfc0740316fd840b2a33ee08e132ce0dd45', // v1.21.1 (tag object ada8ee26 -> 833d0906; v1.22.0, tag object 0a02d1bf -> aa9789ac, v1.23.0, tag object 28d34840 -> a44c9946, v1.24.0, tag object 24be36ad -> f049c806, and v1.25.0, tag object af0e7999 -> 8815b1a8, ship it too; the same file as v1.21.0, tag object 307102bb, not accepted; BUILT rollback True; D-814; T-4556: `kd1-summary`, and block 1 readers accept the three 12.91.2 forms)
  'a9ec2fe7b54a8a696da0e2d5b8b640929bbac03b549a50ca7314e32bee3ce1f5', // v1.20.0 (tag object 03a54b0e -> 1b447493; BUILT rollback True; D-814; T-4553: reads a record's `soak_waiver` card snapshot for CL-13, FL-50)
  'cfbb5e4690999f10c7a474abf0cc750ad7442b8605aaba0b829e981353cfa75a', // v1.19.0 (tag object 735712da -> 22cf978b; BUILT rollback True; D-814; T-3974: scope-lines and hash --format v3 refuse a change line outside the change-summary grammar)
  '2a24653435cea30ab3c5bbf97e373a33908d917391965fc388641c298abf3da5', // v1.18.0 (tag object e45e051d -> 284db638; BUILT rollback True; D-814; change hash v3, scope-lines, kd1_element)
  '368a2c370c6d72c2a294cb7c1cab5d7e788a00bc51b248fcd59877df2bab959c', // v1.17.0 (tag object 7f151ab7 -> 56a43166; BUILT rollback True; D-814)
  '1d3c04dbfb1cd5a6b64742310995052a6caf52aeccbb6b669168abb4a34f73b7', // v1.16.0 (tag object c4a7f0ca -> a5c1a7be; BUILT rollback True; D-814)
  'e9075ded80d362d53e4b06766cac5f8500a41e8309657e08ccd24ac84fe89c2c', // v1.15.0 (tag object 2780508a -> 78350b48; BUILT rollback True; D-814)
  '0499d9bf4570060e8ac51865381f9b2481dd575f5278666e44a0861741cfea67', // v1.14.0 (tag object 7a8afec2 -> aacb5508; BUILT rollback True; D-814)
  'c65d63e19d6a8721a401171ff1ddf4e6cbb3a7bbec8b89c6636e173f9b1dada7', // v1.12.0 (tag object 08f7e8f2 -> 5f101e41; D-814; v1.13.0 ships it too)
];
const WINDOW_MARKER_LINE = /^# tools\/pipeline-capabilities: [a-z0-9-]+( [a-z0-9-]+)*$/;
const WINDOW_MARKER_TOKEN = 'window-prereq-9-10';
const WINDOW_PIPELINE = '.github/workflows/terraform-pipeline.yml';
const WINDOW_GATE = 'scripts/pipeline/release_gate.py';
const WINDOW_GATE_V1120 = 'c65d63e19d6a8721a401171ff1ddf4e6cbb3a7bbec8b89c6636e173f9b1dada7'; // v1.12.0's gate; a test holds it on WINDOW_PREREQ_9_10_GATE_SHA256
// The PL-147 refusal in `scripts/pipeline/migrate.py` (platform security review T-3763, finding S-T3763-3, MEDIUM; decision
// D-830; coordinator request 2026-12-13). The tools/pipeline tag after v1.12.0 ships `REFUSE_UNPARSED_ADDED = True`: a prod
// apply that adds an unparsed migration file is refused. An adopter's agent could edit its vendored copy back to False, and
// only the adopter's own lock check (which the same PR can edit) would see it. So for a repo whose tools/pipeline is after
// MIGRATE_REFUSAL_AFTER, the lowercase hex sha256 of the raw blob bytes of `scripts/pipeline/migrate.py` (a regular file; no
// line-ending conversion) must be on MIGRATE_REFUSAL_SHA256, with no waiver. The list holds, for each tag from the flip's on,
// the `sha256` of the VENDOR-MANIFEST entry whose `destination` is `scripts/pipeline/migrate.py`; platform's PM relays it in
// the tag's adoption relay (T-3740) and a reviewed claude PR adds it, as for WINDOW_PREREQ_9_10_GATE_SHA256. It starts empty
// and never holds a switch-off file, so never v1.10.0's or v1.11.0's (3d40eecd...) or v1.12.0's (fd2b1ea7...). Until a tag's
// value is listed, a repo on that tag fails (platform: "record that as an accepted gap on the coordinator relay").
// "After v1.12.0" is read fail-closed from what the repo holds (`migrateRefusalTrigger`); the lock may only add the rule,
// never lift anything. Repos on v1.12.0 or older are unaffected. Two limits, both accepted: (1) a repo that keeps v1.12.0's
// workflows and gate, a lock at v1.12.0 (or none) and a `False` switch is a v1.12.0 repo to this check, which platform's
// finding calls "no worse than v1.12.0"; (2) this assumes the first tag after v1.12.0 is the flip (platform PR 768). If
// platform cuts a tag after v1.12.0 that still ships `False`, its adoption PR raises MIGRATE_REFUSAL_AFTER to it instead of
// listing a hash. Platform's own repo is checked too: its main fails CI-01 whenever its migrate.py has the switch on and is
// not a listed tag's file, until the tag's value is listed (expected, not exempted).
const MIGRATE_REFUSAL_AFTER = 'v1.12.0';
const MIGRATE_REFUSAL_SHA256 = [
  '774294704e4dea1a26972e15381bb458f4fc00878d0fdff080329f6cabb6dc55', // v1.27.0 (tag object 2b9e60a9 -> be948812; VENDOR-MANIFEST; line 39 `REFUSE_UNPARSED_ADDED = True`; B-683: optional public IP for the migration task, off by default)
  'da55fdab90eb8796228f97b2866fd421f920bee056eb0683d1a9e51b0d68101b', // v1.18.0 (tag object e45e051d -> 284db638; VENDOR-MANIFEST; T-3765: list and check refuse a path with a space, `migration-unparseable`)
  '839f2cfef40b3c439902399ef7ef0bb1feb00418802ad495a97c5802269a5ef2', // v1.17.0 (tag object 7f151ab7 -> 56a43166; VENDOR-MANIFEST; line 38 `REFUSE_UNPARSED_ADDED = True`; GIT_SAFE on every git call, so `migrate.py check` and `list` no longer start core.fsmonitor)
  '9d0518246ffe8cc88bbafcacf1daaad36b226126361627a5760c96ca6d014db5', // v1.16.0 (tag object c4a7f0ca -> a5c1a7be; VENDOR-MANIFEST; line 38 `REFUSE_UNPARSED_ADDED = True`; `list --to` needs a full sha)
  '09e58ca3d05a1dee3682ae009d552891d570bc583854044af627f941c9f267be', // v1.13.0 (tag object b5699526 -> e04d6d39; VENDOR-MANIFEST; line 37 `REFUSE_UNPARSED_ADDED = True`; v1.14.0 and v1.15.0 ship it too)
];
const MIGRATE_PATH_VENDORED = 'scripts/pipeline/migrate.py';
const VENDOR_LOCK = 'vendor.lock.json';
// 'Card check' (an owner card per prod commit), 'Release record check' (a reviewed release record) and 'Anchor check' (refuses an
// apply that touches an anchor address) enforce the owner's controls. A step of this name that the matched template version
// holds must be in the project's release job with its body unchanged (`sameStep`, as for the four gate steps), so deleting
// or hollowing one fails CI-01. It applies whatever environments the project's caller releases to: the vendored pipeline IS the
// template, so a dev-only or staging-only caller may not delete them either (fleet coordinator decision 2026-11-20, claude PRs
// 122 and 123: the vendored pipeline is the template, so dev-only and staging-only callers keep these steps). What is checked
// for each: presence, unchanged body, in the release job, and before the apply step. The apply step is pinned too (claude PR 124):
// it is found by its BODY (`sameStep` against the template version's apply step, the one `terraform apply` of the release job),
// not by its name, so a name-only rename passes as for the gate steps; it must be present and unchanged; every owner step the
// version holds comes before it; and no step that runs a terraform apply (`TF_APPLY`) may come before the last owner step.
// 'Promote-only check' is not required: v1.4.0 and v1.5.0 legitimately lack it.
// v1.10.0 adds five that a v1.10.0 copy must keep unchanged and before the apply: 'Window check' and 'Gate' (`id: releasegate`)
// and 'Approval guard' (`id: guard`), which decide a window run's apply; 'Migration check' (the `Migrate` step's `if:` reads
// `steps.migcheck.outputs.has_migrations != 'false'`, so without the check the migrations would run unchecked); and 'Migrate'
// itself (its `if:` and body). Older texts hold none of them, so nothing changes for them.
const OWNER_STEP_NAMES = ['Card check', 'Release record check', 'Anchor check', 'Window check', 'Gate', 'Approval guard', 'Migration check', 'Migrate'];
// v1.10.0's window chain (B-170) reads the release job through `needs.release.outputs.*` and two artifacts (`apply_started`,
// `apply_outcome`, `gatehash_code`, ...; the change summary that `rollback` scopes itself from; the gate result whose approved
// hash the next window run's guard compares against). Binding only the steps that write them is not enough: any step added
// anywhere in the job before them can set `BASH_ENV` or write `$GITHUB_ENV` / `$GITHUB_PATH` (every later `run:` step then
// runs its code, so 'Release outcome (window run)' can report `apply=success`), or upload over the gate-result artifact. So
// for a text that holds 'Release outcome (window run)' (v1.10.0 on), the release job is compared WHOLE, like every other
// pipeline job (`jobDiff`): every key but `name` (outputs, permissions, environment, timeout, ...) and exactly the template's
// steps in order, each equal but for its name, with none added, dropped or moved, after the one leading A11.2 event-refusal
// step (`withoutRefusal`) every release job may carry (platform T-3457; claude PRs 180 and 181). CI-01 reaches the job only
// through a release-request push, so the caller's `on:` must be the template caller's, and a workflow that carries the
// pipeline without that push may not be startable otherwise (`carriesPipeline`, claude PR 182).
// There is no owner-step slot: project code runs only through the template's own hooks ('Publish hook', `hook_build`,
// `hook_smoke`). Older texts hold no window chain and keep the prefix and owner-step rules above.
// v1.12.0 renamed the step 'Release outcome' (it reports every run's outcome); either name in a TEMPLATE text marks the window
// chain. Only the template's own text is read here, never the repo's.
const WINDOW_TEXT_STEPS = new Set(['Release outcome (window run)', 'Release outcome']);
// The nightly release-window scheduler (platform B-170, spec pl1 12.83.7 (b); claude B-171, 12.83.12 item 1): the one
// `schedule` trigger CI-01 accepts. It is accepted only as `.github/workflows/release-window.yml` and only byte-equal (LF line
// endings too) to the template at tools/pipeline v1.9.0 and v1.10.0 (blob 1998bc07, identical at both tags), with every
// `__REPOSITORY__` replaced by one `<owner>/<repo>`, which must be this repo when the check knows its slug. Any other text
// there (an added `id-token: write`, a second trigger, another cron, a second job, `contents: write`) fails, and no waiver
// covers it: the file decides when a cardless prod release run is dispatched. Platform's "Window check" rule 2 also refuses a
// dispatch from a scheduler whose blob differs from the rendered template; this check stops the edited copy before merge.
const SCHEDULER_FILE = '.github/workflows/release-window.yml';
const SCHEDULER_TEMPLATE = 'release-window.yml';
// The management-root caller (tools/pipeline v1.26.0, platform FA-FR-208 (c), FA-FR-213): platform's own `workflow_dispatch` caller of the
// central pipeline, never copied by an adopter. It is accepted only as `.github/workflows/terraform-release-mgmt.yml`, byte-equal to the
// template (one text at v1.26.0 and v1.26.1, another at v1.27.0 and v1.28.0: MGMT_CALLER_TEMPLATES) with `__REPOSITORY__` replaced by this repo, and only then may a caller of the pipeline start on
// `workflow_dispatch` with no release-request push (a management release is never a pushed request branch). Any other text fails.
// `pipelines`: the texts, one of which the repo's own terraform-pipeline.yml must then equal byte for byte. v1.27.0's caller offers `mode: plan` and
// names its card input `release_card`; an older pipeline reads neither, and platform requires the two files and the gate to move together (T-4883,
// D-1522), so that caller passes with v1.27.0's or v1.28.0's pipeline only, which read both (claude PR 244's review).
const MGMT_CALLER_FILE = '.github/workflows/terraform-release-mgmt.yml';
const MGMT_CALLER_TEMPLATES = [
  { template: 'terraform-release-mgmt.v1.27.0.yml', tags: 'v1.27.0 and v1.28.0', pipelines: ['terraform-pipeline.v1.28.0.yml', 'terraform-pipeline.v1.27.0.yml'] },
  { template: 'terraform-release-mgmt.v1.26.0.yml', tags: 'v1.26.0 and v1.26.1' },
];
const templateCaches = {};
/** null when `text` is `templateFile`'s text for this repo (`__REPOSITORY__` replaced by one <owner>/<repo>), else why not. */
function schedulerDiff(text, slug, templateFile = SCHEDULER_TEMPLATE) {
  if (templateCaches[templateFile] === undefined) {
    const t = lf(fs.readFileSync(path.join(TEMPLATE_DIR, templateFile), 'utf8'));
    const parts = t.split('__REPOSITORY__').map((p) => p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
    templateCaches[templateFile] = { lines: t.split('\n'), re: new RegExp(`^${parts.join('([A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+)')}$`) };
  }
  const schedulerCache = templateCaches[templateFile];
  // Byte-equal, CRLF included: platform's "Window check" rule 2 compares the exact blob, so a CRLF copy could never dispatch.
  if (/\r/.test(String(text))) return 'it has CR (CRLF) line endings; the template is LF only and "Window check" compares the exact blob';
  const got = String(text);
  const m = schedulerCache.re.exec(got);
  if (m) {
    const repos = [...new Set(m.slice(1))];
    if (repos.length !== 1) return `\`__REPOSITORY__\` is replaced by different values (${repos.join(', ')})`;
    if (slug && repos[0].toLowerCase() !== String(slug).toLowerCase()) return `\`__REPOSITORY__\` is ${repos[0]}, not this repo (${slug})`;
    return null;
  }
  const have = got.split('\n');
  const want = schedulerCache.lines;
  let i = 0;
  while (i < have.length && i < want.length && (have[i] === want[i] || (want[i].includes('__REPOSITORY__')
    && new RegExp(`^${want[i].split('__REPOSITORY__').map((p) => p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+')}$`).test(have[i])))) i++;
  return `differs from the template at line ${i + 1}`;
}
// tools/pipeline v1.11.0 (platform D-803 (5), T-3328) adds two workflows an adopting repo copies byte for byte, beside the
// caller: `image-build.yml` (spec 12.82.4 (b), B-155: builds one image from a release commit and pushes it with the entry's
// push role; `release_gate.py image-build-check` refuses a prod push before any credential unless the release record, the
// card and prod's position allow it) and `release-tag.yml` (spec 12.85, B-088: a `release/tag/<tag>/<sha>` push asks for one
// module or tool version tag, never a `v*` release tag). Each is accepted only at its template text (LF, byte for byte; no
// placeholder) and its path, like the scheduler: an edited copy decides who pushes images or tags, and no waiver covers it.
// A `release/tag/**` push in any other workflow fails. `texts` lists each accepted text, newest first, with the tags that
// hold it (v1.13.0 and v1.14.0 hold v1.12.0's texts of both): release-tag.yml is the same at v1.11.0 to v1.23.0 and changed at v1.24.0 (its `cleanup` job fails closed, T-4628; v1.25.0 to v1.28.0 keep it), and v1.11.0's text stays accepted; image-build.yml changed at v1.12.0 (two git calls run with
// `-c core.fsmonitor= -c core.hooksPath=/dev/null`), and v1.11.0's text stays accepted while v1.11.0 is; it changed again at v1.15.0 (the same
// options on its `ls-tree`, platform T-3752, INFO S-T3749-4; v1.16.0 to v1.28.0 keep it), and v1.12.0's text stays accepted with any pipeline.
const TEXT_WORKFLOWS = {
  '.github/workflows/image-build.yml': { name: 'image-build', texts: [{ template: 'image-build.v1.15.0.yml', tags: 'v1.15.0 to v1.28.0' }, { template: 'image-build.v1.12.0.yml', tags: 'v1.12.0' }, { template: 'image-build.yml', tags: 'v1.11.0', untilPipeline: 'v1.12.0' }] },
  '.github/workflows/release-tag.yml': { name: 'release-tag', texts: [{ template: 'release-tag.v1.24.0.yml', tags: 'v1.24.0 to v1.28.0' }, { template: 'release-tag.yml', tags: 'v1.11.0 to v1.23.0' }] },
};
// `untilPipeline` (coordinator decision after claude PR 194's review): v1.11.0's image-build text is accepted only while the
// repo's pipeline is older than that tag. v1.12.0's image-build fixes platform T-3736 (MEDIUM: at v1.11.0 a tag named
// `origin/main` passes the "commit is on main" check, `merge-base --is-ancestor "$SHA" origin/main`, the only such check in
// dev and staging), so a repo that moved its pipeline to v1.12.0 or later must copy that image-build too; no waiver covers it.
const semver = (tag) => String(tag).replace(/^v/, '').split('.').map(Number);
const tagBefore = (a, b) => { const x = semver(a); const y = semver(b); for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] < y[i]; return false; };
const pipelineJobsOf = (variant) => { const T = templates(variant); return { ...T.whole, release: T.releaseJob }; };
const fromTagCache = {};
/** The pipeline jobs that first appear, as compared whole, in a variant whose accepted tags are all `from` or later. */
function jobsFromTag(from) {
  if (fromTagCache[from]) return fromTagCache[from];
  const tagsOf = (v) => Object.keys(ACCEPTED_TEMPLATE_TAGS).filter((t) => ACCEPTED_TEMPLATE_TAGS[t] === v);
  const variants = [...new Set(Object.values(ACCEPTED_TEMPLATE_TAGS))];
  const newer = variants.filter((v) => tagsOf(v).every((t) => !tagBefore(t, from)));
  const first = (v) => tagsOf(v).sort((a, b) => (tagBefore(a, b) ? -1 : 1))[0];
  const out = [];
  for (const v of newer) {
    // A job is listed once, under the first tag that has it: skip one equal to the same job of any earlier variant (an
    // older one, or a newer one such as v1.12.0's `build`, which v1.13.0 keeps).
    const earlier = variants.filter((o) => tagBefore(first(o), first(v)));
    for (const [id, ref] of Object.entries(pipelineJobsOf(v))) {
      if (!isObj(ref) || earlier.some((o) => { const r = pipelineJobsOf(o)[id]; return isObj(r) && jobDiff(r, {}, ref) === null; })) continue;
      out.push({ id, ref, tag: first(v) });
    }
  }
  return (fromTagCache[from] = out);
}
/** Why the repo's tools/pipeline is at `from` or later, or null: a workflow with a capability-marker line (any
 * `# tools/pipeline-capabilities:` line; the marker first appears at v1.12.0), or with a job equal, compared whole after the
 * leading A11.2 event-refusal step CI-01 allows (`withoutRefusal`; review of claude PR 195), to a pipeline job that first
 * appears at `from` or later; or, for `from` up to v1.12.0, a `scripts/pipeline/release_gate.py` whose sha256 is on
 * WINDOW_PREREQ_9_10_GATE_SHA256 (every value there is v1.12.0's or a later tag's; a partly re-vendored repo counts).
 * Step names count for nothing (CI-01 compares jobs without them). */
function pipelineFrom(from, files, readText, wfAt, readBytes) {
  if (!tagBefore('v1.12.0', from) && readBytes) {
    const b = readBytes(WINDOW_GATE);
    if (b != null && WINDOW_PREREQ_9_10_GATE_SHA256.includes(crypto.createHash('sha256').update(b).digest('hex'))) return `${WINDOW_GATE} is a listed v1.12.0-or-later gate (WINDOW_PREREQ_9_10_GATE_SHA256)`;
  }
  for (const f of files) {
    const t = readText(f);
    if (t != null && /^# tools\/pipeline-capabilities:/m.test(lf(String(t)))) return `${f} carries a \`# tools/pipeline-capabilities:\` line`;
  }
  const refs = jobsFromTag(from);
  for (const f of files) {
    const wf = wfAt(f);
    for (const [id, job] of Object.entries(jobsOf(wf))) {
      const hit = refs.find((r) => jobDiff(withoutRefusal(job), wf, r.ref) === null);
      if (hit) return `${f} job ${id} is ${hit.tag}'s \`${hit.id}\` job`;
    }
  }
  return null;
}
const textWorkflowCache = {};
const textWorkflowText = (t) => (textWorkflowCache[t] !== undefined ? textWorkflowCache[t] : (textWorkflowCache[t] = fs.readFileSync(path.join(TEMPLATE_DIR, t), 'utf8')));
/** { text } (the accepted text of `tw` that `text`, the raw file, is byte for byte), or { why } it is none of them. */
function textWorkflowMatch(tw, text) {
  const got = String(text);
  if (/\r/.test(got)) return { why: 'it has CR (CRLF) line endings; the template is LF only' };
  const hit = tw.texts.find((t) => got === textWorkflowText(t.template));
  if (hit) return { text: hit };
  // Name the first differing line against the text it shares the longest prefix with.
  const have = got.split('\n');
  const at = (t) => { const w = textWorkflowText(t.template).split('\n'); let i = 0; while (i < have.length && i < w.length && have[i] === w[i]) i++; return i; };
  const best = tw.texts.map((t) => [t, at(t)]).sort((a, b) => b[1] - a[1])[0];
  return { why: `differs from the template at line ${best[1] + 1} (closest: tools/pipeline ${best[0].tags} \`templates/workflows/${tw.name}.yml\`)` };
}
/** The path at which `text` (line endings aside) would be an accepted text workflow, or null. */
function textWorkflowPathOf(text) {
  const got = lf(String(text));
  for (const [file, tw] of Object.entries(TEXT_WORKFLOWS)) if (tw.texts.some((t) => got === lf(textWorkflowText(t.template)))) return file;
  return null;
}
// A GitHub branch filter pattern as a RegExp, per GitHub's filter pattern cheat sheet: `*` is any run of characters but
// `/`, `**` any run of characters, `?` zero or one of the preceding character, `+` one or more of it, `[...]` one listed
// character or range, `\` escapes the next character. The whole ref must match. (A leading `!` is handled by the caller.)
function ghGlob(pattern) {
  const p = String(pattern);
  const atoms = [];
  for (let i = 0; i < p.length; i++) {
    const c = p[i];
    if (c === '\\' && i + 1 < p.length) { atoms.push(p[++i].replace(/[.*+?^${}()|[\]\\/-]/g, '\\$&')); }
    else if (c === '*') { if (p[i + 1] === '*') { atoms.push('.*'); i++; } else atoms.push('[^/]*'); }
    else if (c === '[') {
      const j = p.indexOf(']', i + 1);
      if (j < 0) atoms.push('\\[');
      else { atoms.push(`[${p.slice(i + 1, j).replace(/[\\\]^]/g, '\\$&')}]`); i = j; }
    } else if ((c === '?' || c === '+') && atoms.length) atoms.push(`(?:${atoms.pop()})${c}`);
    else atoms.push(c.replace(/[.*+?^${}()|[\]\\/-]/g, '\\$&'));
  }
  return new RegExp(`^${atoms.join('')}$`);
}
/** Would GitHub start a `push` workflow with this trigger config (`null`/`{}` for a bare `push`) for a push to branch `ref`? */
function pushRunsFor(cfg, ref) {
  const c = isObj(cfg) ? cfg : {};
  if (c.branches != null) {
    // Patterns are read in order and the last one that matches decides; `!` excludes.
    let on = false;
    for (const pat of asArray(c.branches).map(String)) {
      const neg = pat.startsWith('!');
      if (ghGlob(neg ? pat.slice(1) : pat).test(ref)) on = !neg;
    }
    return on;
  }
  if (c['branches-ignore'] != null) return !asArray(c['branches-ignore']).map(String).some((pat) => ghGlob(pat).test(ref));
  // Only `tags`/`tags-ignore` (no branch filter): a branch push does not start it. Anything else runs on every branch.
  return !(c.tags != null || c['tags-ignore'] != null);
}
// Sample version-tag request branches (release-tag.yml: release/tag/<tag>/<sha>, tag modules/<name>/vX.Y.Z or tools/<family>/vX.Y.Z).
const TAG_SAMPLE_SHA = '0123456789abcdef0fedcba9876543210a1b2c3d';
const TAG_REQUEST_SAMPLES = ['release/tag/x', `release/tag/x/${'0'.repeat(40)}`, `release/tag/modules/x/v1.0.0/${TAG_SAMPLE_SHA}`,
  `release/tag/tools/x/v1.0.0/${TAG_SAMPLE_SHA}`];
// The floor under the samples (review of PR 187): a positive pattern that starts with `release/tag/` names version-tag
// requests whatever the samples miss (`release/tag/tools/**`, `release/tag/*/[1-9a-f]*`), as the check before it did.
// A `workflow_run` that names the release-tag workflow (`name: release-tag` in the template), `"*"` or a pattern covering it
// (case aside), or no workflow at all, runs after every version-tag request (coordinator decision, P-8, after PR 187's review).
// Its file names count too. A null-like or empty name is no name. YAML the reader does not resolve (an anchor, alias, merge
// key or tag anywhere in the file, or a backslash escape in a name) fails closed (review of PR 189).
const RELEASE_TAG_NAMES = ['release-tag', 'release-tag.yml', '.github/workflows/release-tag.yml'];
/** The raw text of the top-level `on:` section (its line and every line up to the next column-0 key): the reader drops a
 * backslash, and `workflows` may be written inline (`on: { workflow_run: { workflows: [...] } }`); no run body is in it. */
function onRaw(text) {
  const lines = lf(String(text)).split('\n');
  const out = [];
  for (let i = 0; i < lines.length; i++) {
    if (!/^["']?(on|true)["']?\s*:/.test(lines[i])) continue;
    out.push(lines[i]);
    for (let j = i + 1; j < lines.length && !/^[^\s#]/.test(lines[j]); j++) out.push(lines[j]);
  }
  return out.join('\n');
}
function workflowRunAfterReleaseTag(cfg, text) {
  if (hasYamlIndirection(text) || onRaw(text).includes('\\')) return true;
  const names = asArray(isObj(cfg) ? cfg.workflows : null).map((n) => (n == null ? '' : String(n).trim())).filter((n) => !/^(~|null|Null|NULL)?$/.test(n));
  if (!names.length) return true;
  return names.some((n) => { try { const re = new RegExp(ghGlob(n.toLowerCase()).source, 'i'); return RELEASE_TAG_NAMES.some((t) => re.test(t)); } catch { return true; } });
}
const runsOnTagRequest = (cfg) => TAG_REQUEST_SAMPLES.some((ref) => pushRunsFor(cfg, ref))
  || (isObj(cfg) && asArray(cfg.branches).map(String).some((pat) => pat.startsWith('release/tag/')));

// The image build is the template `image-build.yml`'s alone (coordinator decision after PR 186's review): another
// workflow that calls an `image-build.yml` reusable workflow, or carries its build job's steps (`release_gate.py
// image-build-check`, or a `run` step equal to one of the template build job's), fails CI-01. The backstop for anything this
// misses is platform's `image-check` in the release and the push role's trust (README).
const IMAGE_BUILD_CALL = /(^|\/)\.github\/workflows\/image-build\.ya?ml(@|$)/;
let imageBuildSteps;
function imageBuildRunSteps() {
  if (!imageBuildSteps) {
    // Every accepted image-build text's `run` steps (v1.12.0 and v1.11.0).
    imageBuildSteps = TEXT_WORKFLOWS['.github/workflows/image-build.yml'].texts.flatMap((t) => {
      const wf = parseYaml(lf(textWorkflowText(t.template)));
      return Object.values(wf.jobs || {}).flatMap((j) => asArray(isObj(j) ? j.steps : [])).filter((s) => isObj(s) && s.run != null);
    });
  }
  return imageBuildSteps;
}
/** CI-01 messages for jobs of `wf` that call or carry the image build. */
function imageBuildCarriers(wf) {
  const out = [];
  for (const [id, job] of Object.entries(isObj(wf) && isObj(wf.jobs) ? wf.jobs : {})) {
    if (!isObj(job)) continue;
    if (job.uses != null && IMAGE_BUILD_CALL.test(String(job.uses))) {
      out.push(`job ${id} calls ${job.uses}: the image build runs only as the platform image-build template, dispatched on its own (tools/pipeline v1.11.0 and later); no workflow may call it`);
      continue;
    }
    const steps = asArray(job.steps);
    // The `run` body alone (whitespace collapsed), whatever keys sit beside it (`shell:`, `env:`), and the gate call with
    // shell quoting removed (`"image-build"-check`) (review of PR 187).
    const body = (s) => String(s.run).replace(/\s+/g, ' ').trim();
    const k = steps.findIndex((s) => isObj(s) && s.run != null && (/\bimage-build-check\b/.test(String(s.run).replace(/["'\\]/g, ''))
      || imageBuildRunSteps().some((t) => body(t) === body(s))));
    if (k >= 0) out.push(`job ${id} carries the image build (step ${k + 1}${steps[k].name ? ` (${steps[k].name})` : ''} is the platform image-build template's); only .github/workflows/image-build.yml at the template text may hold it`);
  }
  return out;
}
const templateCache = {};
// v1.4.0 and v1.5.0 (which pass CI-01, see above) have the v1.6.1 apply step without its `&& steps.promote.outputs.strict_no_op != 'true'`
// clause (they have no 'Promote-only check' step to set it). Derived from the matched text, so only a text that holds the clause allows it.
const STRICT_NO_OP = / && steps\.promote\.outputs\.strict_no_op != 'true'/;
function applyForms(apply) {
  if (!isObj(apply)) return [];
  const forms = [apply];
  if (typeof apply.if === 'string' && STRICT_NO_OP.test(apply.if)) forms.push({ ...apply, if: apply.if.replace(STRICT_NO_OP, '') });
  return forms;
}
/** The platform template steps the checks compare with: the `release` job's steps through `compare`, the dev suite's
 * `guard` job, and the `cleanup` jobs of the release caller and the dev suite. `variant` picks the `terraform-pipeline.yml`
 * and `dev-integration-suite.yml` texts: `v161` (v1.6.0, v1.6.1), `current` (v1.3.0, and v1.3.1), `v123` (v1.2.3), `v122` (v1.2.0 to v1.2.2) or
 * `v112` (v1.1.2). */
function templates(variant = 'current') {
  if (templateCache[variant]) return templateCache[variant];
  const read = (f) => parseYaml(lf(fs.readFileSync(path.join(TEMPLATE_DIR, f), 'utf8')));
  const pipe = read(TEMPLATE_VARIANTS[variant]);
  const suite = read(SUITE_VARIANTS[variant]);
  const caller = read(CALLER_VARIANTS[variant] || 'terraform-release.yml');
  const release = asArray(jobsOf(pipe).release && jobsOf(pipe).release.steps);
  const guard = asArray(jobsOf(suite).guard && jobsOf(suite).guard.steps);
  const at = (steps, re) => steps.findIndex((s) => isObj(s) && re.test(String(s.run || '')));
  const T = {
    release, guard, releaseJob: jobsOf(pipe).release, guardJob: jobsOf(suite).guard, callerJob: jobsOf(caller).release, callerOn: triggers(caller),
    pipeJobs: Object.keys(jobsOf(pipe)), callerJobs: Object.keys(jobsOf(caller)),
    // tools/pipeline v1.1.0 (FA-FR-78, FA-FR-80): the `settings`, `build` and `smoke` jobs, compared whole (T-519 RC-4), and
    // the release job's download, `build-check` and `publish` steps, which an adopting repo must carry unchanged.
    // v1.10.0 adds `watch`, `verdict`, `rollback`, `rollback-smoke` and `result` (the B-170 window chain): every pipeline job but
    // `release` and the pull-request `plan` is template text, compared whole. For v1.1.0 to v1.7.0 that is settings, build, smoke.
    whole: Object.fromEntries(Object.entries(jobsOf(pipe)).filter(([k]) => k !== 'release' && k !== 'plan')),
    // v1.10.0's caller adds `window-next` and `tag` (workflow_dispatch window runs only): compared whole, like `whole`.
    callerWhole: Object.fromEntries(Object.entries(jobsOf(caller)).filter(([k, j]) => k !== 'cleanup' && isObj(j) && !j.uses)),
    tail: {
      download: release.find((s) => isObj(s) && /^actions\/download-artifact@/.test(String(s.uses || ''))),
      buildCheck: release.find((s) => isObj(s) && /release_gate\.py\s+build-check\b/.test(String(s.run || ''))),
      publish: release.find((s) => isObj(s) && /\bhook_publish\b/.test(String(s.if || '')) && /\$HOOK_PATH/.test(String(s.run || ''))),
    },
    // The `cleanup` jobs (tools/pipeline v1.0.1+, T-500): the caller's and the suite's, each deleting its own request branch.
    cleanup: { release: jobsOf(caller).cleanup, suite: jobsOf(suite).cleanup },
    gates: {
      request: at(release, /release_gate\.py\s+request\b/), evidence: at(release, /release_gate\.py\s+evidence\b/),
      prodEvidence: at(release, /release_gate\.py\s+prod-evidence\b/), compare: at(release, /release_gate\.py\s+compare\b/),
    },
    suiteGuard: at(guard, /release_gate\.py\s+suite-guard\b/),
    // The owner-control steps THIS version's text holds (decided from the text, not a version table): a version that lacks
    // one (v1.2.x and v1.1.2 hold only 'Anchor check') does not require it. 'Promote-only check' is deliberately not listed.
    // The apply step (CI-01 finds it by body, not name): the one release step that runs a terraform apply.
    apply: release.find((s) => isObj(s) && TF_APPLY.test(String(s.run || ''))),
    owner: OWNER_STEP_NAMES.map((name) => release.find((s) => isObj(s) && s.name === name)).filter(Boolean),
    // v1.10.0 on (a text with the window chain): the release job is compared whole (WINDOW_TEXT_STEPS above).
    releaseWhole: release.some((s) => isObj(s) && WINDOW_TEXT_STEPS.has(s.name)),
  };
  templateCache[variant] = T;
  return T;
}

/** True when step `s` is template step `t` (exact): a `uses:` with the same action at the same pinned SHA and no `env`;
 * a `run:` with the same whitespace-collapsed text, the same `env` and the same `if:`, and no other key (no `shell`,
 * `working-directory`, `continue-on-error`). */
function sameStep(s, t) {
  if (!isObj(s) || !isObj(t)) return false;
  // Every key but `name` is compared, and the step has exactly the template step's keys: `id` included (review 4 of
  // #58: the later gates' `if:` reads `steps.gate.outputs`, so a renamed id switches them off), `with:` (a checkout may
  // not land another ref on the trusted path), `env`, `if:`, and no added `shell`, `working-directory` or
  // `continue-on-error`. Text values compare whitespace-collapsed; an action must be the template's pinned SHA.
  const keys = (o) => Object.keys(o).filter((k) => k !== 'name').sort();
  if (keys(s).join() !== keys(t).join()) return false;
  for (const k of keys(t)) {
    const a = checkoutMain(s, k); const b = checkoutMain(t, k);
    if (isObj(b) || isObj(a)) { if (normEnv(a) !== normEnv(b)) return false; } else if (norm(a) !== norm(b)) return false;
  }
  // A template step that is platform's own local action (request-gate, request-cleanup; `uses` equal above) has no SHA to pin.
  return !t.uses || /^\.\/\.github\/actions\/request-(gate|cleanup)$/.test(String(t.uses)) || /@[0-9a-f]{40}$/.test(String(s.uses));
}

/** Key `k` of step `s`, with `ref: main` of an `actions/checkout` step read as the template's `ref: refs/heads/main` (ADR-015
 * A11.2 rule 2 writes `main`; the action resolves both to the branch). No other `with:` value is touched. */
function checkoutMain(s, k) {
  const v = s[k];
  return k === 'with' && isObj(v) && /^actions\/checkout@/i.test(String(s.uses || '')) && v.ref === 'main' ? { ...v, ref: 'refs/heads/main' } : v;
}

// ADR-015 Amendment 11, A11.2 rule 4 (GenCast, owner card GC-264 B): a privileged job of a `workflow_call` file begins with this
// step, which refuses every event but `push` and `workflow_dispatch` (a reusable workflow sees the caller's event). It is
// compared by exact text like a platform template step (`sameStep`: shell, env, run; no `if`, no `id`).
const EVENT_REFUSAL_STEP = {
  shell: 'bash',
  env: { EVENT_NAME: '${{ github.event_name }}' },
  run: 'case "$EVENT_NAME" in\n  push | workflow_dispatch) ;;\n  *) echo "::error::event $EVENT_NAME is refused; this job starts only from push or workflow_dispatch"; exit 1 ;;\nesac\n',
};
const startsWithRefusal = (job) => isObj(job) && sameStep(asArray(job.steps)[0], EVENT_REFUSAL_STEP);
/** `job` without its leading A11.2 event-refusal step (a copy), or `job` itself when it does not begin with that exact step.
 * The release and suite shapes compare the rest of the job with the platform template as before. */
function withoutRefusal(job) {
  return startsWithRefusal(job) ? { ...job, steps: asArray(job.steps).slice(1) } : job;
}

/** Job-level settings that differ from the template job `ref` and would change how its steps run: an image, a default
 * shell, an env such as BASH_ENV or NODE_OPTIONS, a job allowed to fail, a GitHub Environment (its vars and secrets
 * override the repository's), another runner. */
function jobOverrides(job, wf, ref = {}) {
  const bad = ['env', 'defaults', 'container', 'services', 'continue-on-error', 'environment', 'runs-on']
    .filter((k) => JSON.stringify(job[k] ?? null) !== JSON.stringify((isObj(ref) && ref[k]) ?? null));
  for (const k of ['env', 'defaults']) if (isObj(wf) && wf[k] != null) bad.push(`workflow ${k}`);
  return bad;
}

/** Findings for one job against a template prefix: every step up to and including each named gate must be a template
 * step from before (or the same as) that gate. `gates` = [{cmd, t}] in order, `t` the gate's index in `ref`. */
function prefixFindings(where, steps, ref, gates) {
  const out = [];
  let prev = -1;
  for (const { cmd, t } of gates) {
    const k = steps.findIndex((s) => sameStep(s, ref[t]));
    if (k < 0) { out.push(`${where}: no step equal to the platform template's \`release_gate.py ${cmd}\` step (every key but name: text, id, env, with, if:)`); return out; }
    if (k < prev) { out.push(`${where}: the \`release_gate.py ${cmd}\` step comes before an earlier gate step`); return out; }
    for (let j = 0; j < k; j++) {
      if (ref.slice(0, t).some((r) => sameStep(steps[j], r))) continue;
      out.push(`${where}: step ${j + 1} (${(isObj(steps[j]) && (steps[j].name || steps[j].uses)) || 'run'}) runs before the \`release_gate.py ${cmd}\` step and is not one of the platform template's steps before it (every key but name equal: text, id, env, with, if:, the pinned action)`);
      return out;
    }
    prev = k;
  }
  return out;
}

const canon = (v) => (Array.isArray(v) ? v.map(canon)
  : isObj(v) ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([k, x]) => [k, canon(x)]))
    : typeof v === 'string' ? norm(v) : v);
const canonJson = (v) => JSON.stringify(canon(v) ?? null);

/** Why `job` is not the template job `ref` compared whole (T-519 RC-4), or null when it is: the same keys but `name`, each
 * value equal (whitespace-collapsed text; `if`, `needs`, `timeout-minutes`, `permissions`, `outputs`, `runs-on`), every
 * step equal to the template step (`sameStep`: text, id, env, with, if:, the pinned action), and no workflow `env` or
 * `defaults`. */
function jobDiff(job, wf, ref) {
  if (!isObj(job) || !isObj(ref)) return 'it is not a job';
  const keys = (o) => Object.keys(o).filter((k) => k !== 'name').sort();
  if (keys(job).join() !== keys(ref).join()) return `its keys (${keys(job).join(', ')}) differ from the template's (${keys(ref).join(', ')})`;
  for (const k of keys(ref).filter((x) => x !== 'steps')) if (canonJson(job[k]) !== canonJson(ref[k])) return `\`${k}\` differs`;
  const steps = asArray(job.steps); const rs = asArray(ref.steps);
  if (steps.length !== rs.length) return `it has ${steps.length} steps, the template job ${rs.length}`;
  const i = steps.findIndex((s, n) => !sameStep(s, rs[n]));
  if (i >= 0) return `step ${i + 1} (${(isObj(steps[i]) && (steps[i].name || steps[i].uses)) || 'run'}) is not the template's step (every key but name equal: text, id, env, with, if:, the pinned action)`;
  const wfKey = ['env', 'defaults'].find((k) => isObj(wf) && wf[k] != null);
  return wfKey ? `the workflow sets ${wfKey}` : null;
}

/** The template's `cleanup` job, which only deletes its own request branch (a cloud session cannot delete a branch):
 * its steps and permissions equal the template job of that `kind` (`release` caller or `suite`) exactly, and its job
 * settings match, with nothing else that could run code. */
function isRefCleanup(job, wf, kind = 'release', T = templates()) {
  const ref = T.cleanup[kind];
  if (!isObj(job) || !isObj(ref) || job.uses || jobOverrides(job, wf, ref).length) return false;
  const steps = asArray(job.steps); const rs = asArray(ref.steps);
  const perms = job.permissions != null ? job.permissions : wf && wf.permissions;
  return steps.length === rs.length && steps.every((s, i) => sameStep(s, rs[i])) && JSON.stringify(perms) === JSON.stringify(ref.permissions);
}

/** True when `job` is, whole, one of the platform template caller's own jobs of an accepted variant: the `cleanup` job, or
 * v1.10.0's `window-next` and `tag`. They hold no AWS credential and apply nothing (branch deletes, a workflow dispatch, a
 * git tag), so CI-03 does not count them as deploy jobs; a v1.10.0 caller names `terraform-release.yml` in a step's text,
 * which would otherwise make every job of the caller a deploy job. */
function isTemplateCallerJob(job, wf) {
  if (!isObj(job) || job.uses) return false;
  for (const variant of Object.keys(TEMPLATE_VARIANTS)) {
    let T;
    try { T = templates(variant); } catch { return false; }
    if (isRefCleanup(job, wf, 'release', T)) return true;
    if (Object.values(T.callerWhole).some((ref) => !jobDiff(withoutRefusal(job), wf, ref))) return true;
  }
  return false;
}

/** CI-01 findings (messages) for a `push` on request branches; [] when the workflow carries the gates. */
function requestPushFindings(wf, cfg, branches, wfAt, slug) {
  let best;
  for (const variant of Object.keys(TEMPLATE_VARIANTS)) {
    let T;
    try { T = templates(variant); } catch (e) { return [`the platform template reference in scripts/checks/lib/platform-templates cannot be read (${e.message}), so no request workflow can be checked`]; }
    const found = requestPushFindingsFor(T, wf, cfg, branches, wfAt, slug);
    if (!found.length) return found;
    if (!best || found.length < best.length) best = found; // a tie keeps the current (v1.3.0) variant's findings
  }
  return best;
}

function requestPushFindingsFor(T, wf, cfg, branches, wfAt, slug) {
  const other = branches.filter((b) => !REQUEST_BRANCH.test(b) && !SUITE_BRANCH.test(b));
  if (other.length) return [`\`push\` mixes request branches with ${other.join(', ')} (the filters are exactly \`release/<dev|staging|prod>/*\` or \`test/dev/*\`, FA-FR-76)`];
  const extra = ['paths', 'paths-ignore', 'tags', 'tags-ignore', 'branches-ignore'].filter((k) => cfg[k] != null);
  if (extra.length) return [`request-branch \`push\` also filters on ${extra.join(', ')} (a filtered request starts no run; the branch patterns are the only filter)`];
  const envs = branches.map((b) => (REQUEST_BRANCH.exec(b) || [])[1]).filter(Boolean);
  const suite = branches.some((b) => SUITE_BRANCH.test(b));
  if (suite && envs.length) return ['one workflow takes both `release/*` and `test/dev/*` pushes (the release and the dev integration suite are separate workflows)'];
  const out = [];
  // v1.10.0 on (platform T-3457): the caller's `on:` is the template caller's exactly (the release-request push and the
  // `window_run` workflow_dispatch). A window run is a dispatch; any other trigger would start the pipeline unchecked.
  if (!suite && T.releaseWhole && Object.values(jobsOf(wf)).some((j) => isObj(j) && j.uses) && canonJson(triggers(wf)) !== canonJson(T.callerOn)) {
    out.push(`the caller's \`on:\` ${canonJson(triggers(wf))} is not the platform template caller's ${canonJson(T.callerOn)} (from v1.10.0 the caller's triggers are the template's exactly; a window run is a workflow_dispatch, platform T-3457)`);
  }
  // v1.10.0 on: no job beside the template caller's. A job that runs only on the dispatch is no unit below (units are what
  // the push reaches), yet in a window run it shares the run's artifacts and could upload over the gate result.
  if (!suite && T.releaseWhole && Object.values(jobsOf(wf)).some((j) => isObj(j) && j.uses)) {
    const extra = Object.keys(jobsOf(wf)).filter((k) => !T.callerJobs.includes(k));
    if (extra.length) out.push(`the caller has job(s) ${extra.join(', ')} that the platform template caller does not (from v1.10.0 its jobs are exactly ${T.callerJobs.join(', ')}; a job beside them shares a window run's artifacts, platform T-3457)`);
  }
  // Every job this push reaches: the workflow's own, and those of the reusable workflow a job calls (the release caller).
  // A call this check cannot read, or a call nested inside the callee, is a finding: its gate cannot be checked.
  const units = [];
  for (const [id, job] of Object.entries(jobsOf(wf))) {
    if (!isObj(job) || !runsOnEvent(job, 'push')) continue;
    if (!job.uses) { units.push({ where: `job ${id}`, id, job: withoutRefusal(job), wf }); continue; }
    // The caller job's permissions are the template caller job's, exactly (T-519 RC-4): they cap the callee's token.
    if (!suite && isObj(T.callerJob) && canonJson(effPerms(job, wf)) !== canonJson(T.callerJob.permissions)) {
      out.push(`job ${id}: permissions ${canonJson(effPerms(job, wf))} differ from the platform template's caller job ${canonJson(T.callerJob.permissions)} (they cap the called workflow's token)`);
    }
    const callee = calledWorkflow(job.uses, slug);
    const cwf = callee && wfAt(callee);
    if (!isObj(cwf)) {
      out.push(callee
        ? `job ${id} calls \`${job.uses}\`, which is not a readable workflow in this repo, so its gate cannot be checked`
        : `job ${id} calls \`${job.uses}\`, which is neither \`./.github/workflows/...\` nor ${slug ? `\`${slug}/.github/workflows/...@main\`` : 'this repo at @main (its origin is unknown: pass --slug)'}, so its gate cannot be checked`);
      continue;
    }
    for (const [cid, cj] of Object.entries(jobsOf(cwf))) {
      if (!isObj(cj) || !runsOnEvent(cj, 'push')) continue;
      if (cj.uses) out.push(`${callee} job ${cid} calls \`${cj.uses}\`, a nested reusable workflow, so its gate cannot be checked`);
      else units.push({ where: `${callee} job ${cid}`, file: callee, id: cid, job: withoutRefusal(cj), wf: cwf });
    }
  }
  // v1.1.0: the release pipeline's `settings`, `build` and `smoke` jobs cannot be deleted (a missing `smoke` job would let a
  // failed smoke pass, and the `release` job's `needs` read the other two).
  if (!suite) {
    const seen = new Set();
    for (const u of units) {
      if (seen.has(u.wf) || !asArray(u.job.steps).some((s) => sameStep(s, T.release[T.gates.request]))) continue;
      seen.add(u.wf);
      // v1.10.0 on: no job beside the template's (a dispatch-only one is no unit, yet shares a window run's artifacts).
      if (T.releaseWhole) {
        const extra = Object.keys(jobsOf(u.wf)).filter((k) => !T.pipeJobs.includes(k));
        if (extra.length) out.push(`${u.file || 'the workflow'} has job(s) ${extra.join(', ')} that the platform template pipeline does not (from v1.10.0 its jobs are exactly ${T.pipeJobs.join(', ')}; a job beside them shares a window run's artifacts, platform T-3457)`);
      }
      for (const k of Object.keys(T.whole)) {
        const j = jobsOf(u.wf)[k];
        if (!isObj(j)) { out.push(`${u.file || 'the workflow'} has no \`${k}\` job (the template's ${k} job is part of the release pipeline, FA-FR-78, FA-FR-80)`); continue; }
        // A template job no push reaches (v1.10.0 `rollback`, workflow_dispatch only) is not a unit below: compare it whole here.
        const why = !runsOnEvent(j, 'push') && jobDiff(withoutRefusal(j), u.wf, T.whole[k]);
        if (why) out.push(`${u.file || 'the workflow'} job ${k}: is not the platform template's \`${k}\` job, compared whole (every key but name, each step's text, id, env, with and if:, the job permissions): ${why}`);
      }
    }
    // The caller's own template jobs (v1.10.0 `window-next`, `tag`): present and equal to the template whole.
    if (Object.values(jobsOf(wf)).some((j) => isObj(j) && j.uses)) {
      for (const [k, ref] of Object.entries(T.callerWhole)) {
        const j = jobsOf(wf)[k];
        const why = isObj(j) ? jobDiff(withoutRefusal(j), wf, ref) : 'it is missing';
        if (why) out.push(`job ${k}: is not the platform template caller's \`${k}\` job, compared whole (every key but name, each step's text, id, env, with and if:, the job permissions): ${why}`);
      }
    }
  }
  const overrides = (u, ref) => { const b = jobOverrides(u.job, u.wf, ref); if (b.length) out.push(`${u.where}: sets ${b.join(', ')}, which differ from the platform template's job (they would change how the gate steps run)`); };
  if (suite) {
    const guards = units.filter((u) => asArray(u.job.steps).some((s) => sameStep(s, T.guard[T.suiteGuard])));
    if (!guards.length) return [...out, 'a `test/dev/*` push with no job whose steps include the platform template\'s `release_gate.py suite-guard` step (the dev suite runs only for a commit on main already released to dev, FA-FR-74)'];
    for (const g of guards) {
      out.push(...prefixFindings(g.where, asArray(g.job.steps), T.guard, [{ cmd: 'suite-guard', t: T.suiteGuard }]));
      overrides(g, T.guardJob);
      if (g.job.environment != null || usesSecrets(g.job) || grantsToken(effPerms(g.job, g.wf))) out.push(`${g.where}: the guard job holds an Environment, a secret or an OIDC token (it only reads the Actions API)`);
    }
    const guardIds = new Set(guards.map((g) => g.id));
    const reaches = (u, seen = new Set()) => asArray(u.job.needs).map(String).some((n) => guardIds.has(n)
      || (!seen.has(n) && seen.add(n) && isObj(jobsOf(u.wf)[n]) && reaches({ job: jobsOf(u.wf)[n], wf: u.wf }, seen)));
    for (const u of units) {
      if (guardIds.has(u.id)) continue;
      if (!reaches(u)) out.push(`${u.where} does not need the suite guard (every suite job runs after \`guard\`, FA-FR-74)`);
      else if (/\b(always|failure|cancelled)\s*\(/.test(String(u.job.if || '')) && !isRefCleanup(u.job, u.wf, 'suite', T)) out.push(`${u.where} runs even when the guard fails (\`${u.job.if}\`); only the job that deletes the request branch may`);
      if (DEPLOY_STEP.test(stepsText(u.job))) out.push(`${u.where} applies or deploys (the dev integration suite never runs \`terraform apply\` or writes an environment)`);
    }
    return out;
  }
  const gates = [{ cmd: 'request', t: T.gates.request }];
  if (envs.includes('staging')) gates.push({ cmd: 'evidence', t: T.gates.evidence });
  // Prod: a successful staging release of this commit (`prod-evidence`, CI-09; tools/pipeline v1.0.1+) and the
  // approved change hash (`compare`).
  if (envs.includes('prod')) gates.push({ cmd: 'prod-evidence', t: T.gates.prodEvidence }, { cmd: 'compare', t: T.gates.compare });
  for (const u of units) {
    if (isRefCleanup(u.job, u.wf, 'release', T)) continue;
    // The caller's own template jobs are checked whole above; a job of that name that is not the template text gets every check.
    if (!u.file && u.id in T.callerWhole && !jobDiff(u.job, u.wf, T.callerWhole[u.id])) continue;
    // v1.1.0: the `settings`, `build` and `smoke` jobs are template text, accepted only when equal to it whole (T-519 RC-4).
    if (u.id in T.whole && isObj(T.whole[u.id])) {
      const why = jobDiff(u.job, u.wf, T.whole[u.id]);
      if (why) out.push(`${u.where}: is not the platform template's \`${u.id}\` job, compared whole (every key but name, each step's text, id, env, with and if:, the job permissions): ${why}`);
      continue;
    }
    const found = prefixFindings(u.where, asArray(u.job.steps), T.release, gates);
    out.push(...found);
    overrides(u, T.releaseJob);
    // v1.10.0 on: the whole release job is the template's (WINDOW_TEXT_STEPS above), reported whatever the prefix found.
    if (T.releaseWhole) {
      const why = jobDiff(u.job, u.wf, T.releaseJob);
      if (why) out.push(`${u.where}: is not the platform template's \`release\` job, compared whole from v1.10.0 (every key but name, the outputs and permissions included, and exactly the template's steps in order, none added, dropped, moved or changed but the names, after the one leading A11.2 event-refusal step the check allows; the window verdict, the rollback and the next window run read this job, platform T-3457): ${why}`);
    }
    if (!found.length) out.push(...releaseTailFindings(u, T, gates));
  }
  return out;
}

/** The release job in v1.1.0: its `permissions` equal the template's exactly, and it carries the template's download,
 * `build-check` and `publish` steps unchanged, in that order and after the last gate it needs (FA-FR-78: the `publish` hook
 * runs only after the compare, the apply and the clean re-plan, with no job token; a changed step could pass the token or
 * run the artifact earlier). */
function releaseTailFindings(u, T, gates) {
  const out = [];
  if (isObj(T.releaseJob) && canonJson(effPerms(u.job, u.wf)) !== canonJson(T.releaseJob.permissions)) {
    out.push(`${u.where}: permissions ${canonJson(effPerms(u.job, u.wf))} differ from the platform template's release job ${canonJson(T.releaseJob.permissions)}`);
  }
  const steps = asArray(u.job.steps);
  for (const ref of T.owner) {
    if (!steps.some((s) => sameStep(s, ref))) out.push(`${u.where}: no step equal to the platform template's \`${ref.name}\` step (every key but name: text, id, env, with, if:, the pinned action; the owner's release controls may not be deleted or changed, whatever environments the caller releases to)`);
  }
  // The apply step, found by its BODY (`sameStep` against the template version's apply step), never by its name: a name-only
  // rename passes, as for the four gate steps. It must be present and unchanged (an altered body, e.g. an apply without the
  // saved plan file, applies something other than the plan the card, the change hash and the anchor check were computed on).
  // Position: each owner step runs before it (a check after the apply protects nothing). Measured against the apply step, not
  // the last gate: a dev-only caller's last gate is `request`, so a rule against it would miss the move.
  if (T.apply) {
    const forms = applyForms(T.apply);
    const applyAt = steps.findIndex((s) => forms.some((f) => sameStep(s, f)));
    if (applyAt < 0) out.push(`${u.where}: no step equal to the platform template's \`${T.apply.name}\` step (every key but name: text, id, env, with, if:; the apply must be the template's, applying the saved plan)`);
    else {
      for (const ref of T.owner) {
        const k = steps.findIndex((s) => sameStep(s, ref));
        if (k > applyAt) out.push(`${u.where}: the \`${ref.name}\` step comes after the apply step (the template's \`${T.apply.name}\`; it must run before the apply)`);
      }
    }
  }
  // No step that runs a terraform/tofu apply (`TF_APPLY`, the apply part of `DEPLOY_STEP`) may come before the last owner step:
  // an apply above the checks changes the environment before they run, whatever the gate prefix reaches.
  const ownerAts = T.owner.map((ref) => steps.findIndex((s) => sameStep(s, ref))).filter((k) => k >= 0);
  if (ownerAts.length) {
    const first = Math.max(...ownerAts);
    steps.slice(0, first).forEach((s, i) => {
      if (isObj(s) && TF_APPLY.test(String(s.run || ''))) out.push(`${u.where}: step ${i + 1}${s.name ? ` (\`${s.name}\`)` : ''} runs a terraform apply before the owner steps (no apply may run before \`${T.owner.map((o) => o.name).join('\`, \`')}\`)`);
    });
  }
  const want = [['download', 'download the build artifact'], ['buildCheck', '`release_gate.py build-check`'], ['publish', 'publish hook']];
  const at = [];
  for (const [key, label] of want) {
    const ref = T.tail[key];
    const k = ref ? steps.findIndex((s) => sameStep(s, ref)) : -1;
    if (k < 0) out.push(`${u.where}: no step equal to the platform template's ${label} step (every key but name: text, id, env, with, if:, the pinned action; FA-FR-78)`);
    at.push(k);
  }
  if (at.every((k) => k >= 0)) {
    const lastGate = Math.max(...gates.map((g) => steps.findIndex((s) => sameStep(s, T.release[g.t]))));
    if (!(at[0] < at[1] && at[1] < at[2])) out.push(`${u.where}: the download, \`build-check\` and publish steps are not in the template's order`);
    if (at[2] < lastGate) out.push(`${u.where}: the publish step comes before the \`release_gate.py ${gates[gates.length - 1].cmd}\` gate step`);
  }
  return out;
}

// ---- Run-request branches (GenCast relay R-gencast-20261108-3, 2026-11-08; fleet relay R-fleet-20261108-2 Fix 1, GenCast D-686)
// A cloud session cannot dispatch an operational workflow either (place-secrets, place-parameters, stripe-reconcile),
// so such a workflow may also start from a pushed `run/<workflow>/<env>/...` branch that the workflow itself parses.
// The gate stays where it already is: GitHub Environment protection on the job (`environment: <env>-deploy`), with the
// owner card behind it. The filter names the workflow's own file (`.github/workflows/place-secrets.yml` takes
// `run/place-secrets/**` only, so one branch starts one workflow), stands alone (no other branch, no `paths`, `tags` or
// `branches-ignore`), and every job the push reaches that can reach AWS, a secret or an environment (AWS credentials, a
// repository secret, an effective `id-token: write`, a deploy step, or a local action this check cannot read; review 1
// of #92) declares `environment:`. The platform template's gate steps are not required: these workflows release nothing.
const RUN_BRANCH = /^run\/([A-Za-z0-9._-]+)\/\*{1,2}$/;

/** Why a run-request job needs an Environment, or null when it holds nothing: the first of AWS credentials, a
 * repository secret, an effective `id-token: write` (its own or the workflow's), a deploy step, or a local
 * `uses: ./...` action whose steps this check cannot read (fail closed, as for the dev suite's guard job). */
function runRequestPrivilege(job, wf) {
  const text = stepsText(job);
  if (SIDE_EFFECT.test(text)) return 'AWS credentials';
  if (usesSecrets(job)) return 'a repository secret';
  if (grantsToken(effPerms(job, wf))) return '`id-token: write`';
  if (DEPLOY_STEP.test(text)) return 'a deploy step';
  const local = asArray(job.steps).find((s) => isObj(s) && /^\.\//.test(String(s.uses || '')));
  return local ? `the local action \`${local.uses}\` (which this check cannot read)` : null;
}

/** CI-01 findings (messages) for a `push` on run-request branches; [] when the filter names this workflow and every
 * privileged job the push reaches is environment-gated. */
function runRequestPushFindings(file, wf, cfg, branches, wfAt, slug, pinFor = () => false, raw = () => null) {
  const other = branches.filter((b) => !/^run\//.test(b));
  if (other.length) return [`\`push\` mixes run-request branches with ${other.join(', ')} (a run-request push filters on \`run/<workflow>/**\` alone, R-gencast-20261108-3)`];
  const malformed = branches.filter((b) => !RUN_BRANCH.test(b));
  if (malformed.length) return [`\`push\` on ${malformed.map((b) => `\`${b}\``).join(', ')} is not a run-request pattern (\`run/<basename>/**\` or \`run/<basename>/*\`, the workflow's own file name as the second segment)`];
  const extra = ['paths', 'paths-ignore', 'tags', 'tags-ignore', 'branches-ignore'].filter((k) => cfg[k] != null);
  if (extra.length) return [`run-request \`push\` also filters on ${extra.join(', ')} (a filtered request starts no run; the branch patterns are the only filter)`];
  const name = path.basename(file).replace(/\.ya?ml$/, '');
  const wrong = branches.filter((b) => RUN_BRANCH.exec(b)[1] !== name);
  if (wrong.length) return [`\`push\` on ${wrong.map((b) => `\`${b}\``).join(', ')} names another workflow: this file is ${path.basename(file)}, so its request branches are \`run/${name}/**\``];
  const out = [];
  // The in-repo YAML reader does not resolve anchors, aliases, merge keys or tags: it drops a node and the jobs after it, so a
  // privileged job could be unread. A workflow this push reaches that holds one is a finding.
  for (const m of casedKeys(wf)) out.push(`${m}, so a job or step may be unread`);
  const own = raw(file);
  if (own != null && hasYamlIndirection(own)) out.push('holds a YAML anchor, alias, merge key or tag, which this check does not resolve (a job behind one is unread), so its Environment gate cannot be checked');
  // Every job this push reaches: the workflow's own, and those of a reusable workflow a job calls (read as for release
  // requests). A call this check cannot read, or a call nested inside the callee, is a finding: its gate cannot be seen.
  const units = [];
  for (const [id, job] of Object.entries(jobsOf(wf))) {
    if (!isObj(job) || !runsOnEvent(job, 'push')) continue;
    if (!job.uses) { units.push({ where: `job ${id}`, job, wf }); continue; }
    const callee = calledWorkflow(job.uses, slug);
    const cwf = callee && wfAt(callee);
    if (!isObj(cwf)) { out.push(`job ${id} calls \`${job.uses}\`, which is not a readable workflow in this repo, so its Environment gate cannot be checked`); continue; }
    for (const m of casedKeys(cwf)) out.push(`${callee}: ${m}, so a job or step may be unread`);
    const craw = raw(callee);
    if (craw != null && hasYamlIndirection(craw)) { out.push(`${callee} holds a YAML anchor, alias, merge key or tag, which this check does not resolve (a job behind one is unread), so its Environment gate cannot be checked`); continue; }
    for (const [cid, cj] of Object.entries(jobsOf(cwf))) {
      if (!isObj(cj) || !runsOnEvent(cj, 'push')) continue;
      if (cj.uses) out.push(`${callee} job ${cid} calls \`${cj.uses}\`, a nested reusable workflow, so its Environment gate cannot be checked`);
      else units.push({ where: `${callee} job ${cid}`, job: cj, wf: cwf, callee, callerJob: job, callerFile: file, atMain: !/^\.\//.test(String(job.uses)) });
    }
  }
  // A job that parses the branch and holds nothing (GenCast's `gate`, with job-level `permissions` that drop a
  // workflow-level OIDC token) needs no Environment; one that can reach AWS, a secret or an environment does, since the
  // Environment's reviewers and secrets are the whole gate on this push.
  const envName = (j) => String(isObj(j.environment) ? j.environment.name : j.environment || '').trim();
  for (const u of units) {
    const why = runRequestPrivilege(u.job, u.wf);
    if (!why || envName(u.job)) continue;
    // ADR-015 A11.2 (GenCast GC-264 B): a trust pin on the called file may replace the Environment gate. Only for a job of a
    // reusable workflow called at `@main` (not by a path at the caller's ref), whose only trigger is `workflow_call`, whose
    // first step is the A11.2 event refusal, and which Terraform in this repo pins by `job_workflow_ref`.
    const missing = u.callee ? pinMissing(u, pinFor, raw) : null;
    if (missing && !missing.length) continue;
    out.push(`${u.where}: a run-request job that holds ${why} is not environment-gated (no \`environment:\`; GitHub Environment protection is the gate on a \`run/${name}/**\` push)${missing ? `; the \`workflow_call\`-only exemption (ADR-015 A11.2) does not apply: ${missing.join('; ')}` : ''}`);
  }
  return out;
}

/** What a callee job lacks to stand without an Environment (ADR-015 A11.2); [] when nothing. */
function pinMissing(u, pinFor, raw) {
  const miss = [];
  const ev = Object.keys(triggers(u.wf));
  // A second `on` key of another case is read by no rule here, so it fails closed (GitHub's reading of it is not relied on).
  if (Object.keys(u.wf).filter((k) => /^"?on"?$/i.test(k) || k === 'true').length > 1) miss.push('the called file has more than one `on` key (spelled differently)');
  if (!u.atMain) miss.push('the call is a path at the caller\'s ref, not `<this repo>/.github/workflows/<file>@main`');
  if (ev.length !== 1 || ev[0] !== 'workflow_call') miss.push(`the called file's triggers are ${ev.length ? ev.join(', ') : 'none'}, not \`workflow_call\` alone`);
  if (!startsWithRefusal(u.job)) miss.push('the job\'s first step is not the A11.2 event-refusal step (exact text)');
  if (!pinFor(u.callee)) miss.push(`no Terraform file in this repo holds \`job_workflow_ref\` and the string \`<this repo>/${u.callee}@refs/heads/main\` (the role trust pin; a pin for another repo's file of the same name does not count)`);
  miss.push(...codeOriginProblems(u, raw));
  return miss;
}

// ADR-015 A11.2: the pin protects the workflow file, not what a job runs. The exemption is therefore an ALLOW-LIST over the
// WHOLE called file (every job, not only the credentialed one), and anything it cannot classify fails:
//  - the file and the calling file hold no YAML anchor, alias, merge key or tag (the in-repo reader does not resolve them, so
//    anything behind one is unread), and the parsed tree has the shapes the walker understands (mappings and lists where those belong);
//  - every workflow, job and step key that GitHub knows is spelled in lower case;
//  - the only `uses:` in the file are the actions below, compared case-insensitively (GitHub resolves action names so); no
//    nested workflow, local action, artifact or cache action, so no code from another job's checkout reaches the job (rule 2);
//  - every checkout in every job is of `main` (rule 1; `github.job_workflow_sha` is empty inside a called workflow body), with no `repository:`;
//  - every `${{ }}` in every string field of the file, and every `if:`, names only the contexts below, compared case-insensitively
//    (GitHub's contexts are), and holds no double quote. A branch name or an input (`github.ref_name`, `github.event.inputs.X`,
//    `inputs.X`) is allowed only as the value of an `env:` entry under a key with a project prefix (`DISPATCH_` or `REQUEST_`, the
//    form rule 3 approves); the ADR allows `needs.*.outputs.*` and `steps.*.outputs.*`, whose values this check does not trace;
//  - the `secrets` context appears nowhere (A11.2 (b), A11.9: keys are read from AWS; the ADR names no secret that may stay), and the
//    caller job passes none (`secrets:`, `secrets: inherit`);
//  - `cache:` on actions/setup-python needs `--require-hashes` in a step of the job (a pusher can pre-seed a branch-scoped cache; a
//    pip cache is not integrity-checked otherwise). `cache:` on actions/setup-node is tolerated: `npm ci` checks the lockfile hashes;
//  - the git and download patterns below are a best-effort tripwire only; no pattern list can be complete.
// `main` and `refs/heads/main` are the same for actions/checkout, which resolves the remote branch before a tag of the same name.
// `github.actor` and `triggering_actor` are allowed: a login is only letters, digits and hyphens (plus `[bot]`), so it cannot carry code.
const CHECKOUT_REFS = new Set(['main', 'refs/heads/main']);
// The four GenCast ops files at PR 3141's head use exactly these.
const ALLOWED_ACTIONS = new Set(['actions/checkout', 'aws-actions/configure-aws-credentials', 'actions/setup-python', 'actions/setup-node']);
const SAFE_REFS = [/^needs\.[\w-]+\.outputs\.[\w-]+$/, /^steps\.[\w-]+\.outputs\.[\w-]+$/, /^vars\.[\w-]+$/, /^runner\.\w+$/,
  /^github\.(sha|repository|repository_owner|run_id|run_number|run_attempt|event_name|workspace|job_workflow_sha|server_url|token|triggering_actor|actor)$/];
const INPUT_REFS = [/^github\.event\.inputs\.[\w-]+$/, /^inputs\.[\w-]+$/, /^github\.(ref_name|ref|head_ref)$/];
// GenCast's four ops files put inputs only under DISPATCH_* keys; REQUEST_* is the other project-own prefix allowed.
const INPUT_ENV_KEY = /^(DISPATCH|REQUEST)_[A-Z0-9_]+$/;
const CODE_FETCH = [/\bgit\b[^\n;|&]*\b(clone|fetch|checkout|switch|pull|init|remote|submodule|worktree|archive)\b/, /\bgh\s+repo\s+clone\b/, /\bsvn\s+co\b/,
  /\b(curl|wget)\b[^\n]*(archive|tarball|zipball)/, /\bgh\s+api\b[^\n]*(tarball|zipball)/];
const nameOf = (uses) => String(uses || '').split('@')[0].trim().toLowerCase();
// Keys GitHub reads, by level; one that is not spelled in lower case is not read by this check, so it fails the exemption.
const WF_KEYS = new Set(['name', 'run-name', 'on', 'env', 'defaults', 'jobs', 'permissions', 'concurrency']);
const JOB_KEYS = new Set(['name', 'needs', 'if', 'runs-on', 'steps', 'uses', 'with', 'secrets', 'env', 'environment', 'outputs', 'permissions', 'timeout-minutes', 'strategy', 'container', 'services', 'defaults', 'concurrency', 'continue-on-error']);
const STEP_KEYS = new Set(['name', 'id', 'if', 'uses', 'run', 'with', 'env', 'shell', 'working-directory', 'continue-on-error', 'timeout-minutes']);

/** Keys GitHub may read that are not spelled in lower case (workflow, job and step level), which this check does not read. */
function casedKeys(wf) {
  const out = [];
  const lower = (m, set, where) => { for (const k of Object.keys(m)) if (set.has(k.toLowerCase()) && k !== k.toLowerCase()) out.push(`${where} has the key \`${k}\`, not spelled in lower case (this check reads lower-case keys only)`); };
  if (!isObj(wf)) return out;
  lower(wf, WF_KEYS, 'the workflow');
  for (const [id, job] of Object.entries(jobsOf(wf))) {
    if (!isObj(job)) continue;
    lower(job, JOB_KEYS, `job ${id}`);
    asArray(job.steps).forEach((x, n) => { if (isObj(x)) lower(x, STEP_KEYS, `job ${id} step ${n + 1}`); });
  }
  return out;
}

/** The context references in an expression body (string literals removed), whitespace-free and lower case: `github.event.inputs.x`. */
function exprRefs(body) {
  const b = String(body).replace(/'(?:[^']|'')*'/g, "''");
  return [...b.matchAll(/(?<![\w.-])(github|inputs|needs|steps|vars|env|secrets|matrix|job|jobs|runner|strategy)\b((?:\s*\.\s*[\w*-]+|\s*\[[^\]]*\])*)/gi)].map((m) => (m[1] + m[2]).replace(/\s+/g, '').toLowerCase());
}

/** The `${{ }}` bodies in `s`, reading single-quoted literals so a `}}` inside one does not end the expression. `bad` is set for an
 * expression that never closes or holds a double quote outside a single-quoted literal (not an expression form GitHub accepts;
 * fail closed). A double quote inside a literal is a character of that string: FL-51's runner label
 * `fromJSON(vars.NONPROD_RUNNER_LABELS || '"ubuntu-24.04"')` falls back to a JSON string literal. `exprRefs` drops literals
 * before it reads contexts, so nothing in one is read as a reference. */
function exprBodies(s) {
  const out = []; let bad = false; let i = 0;
  while ((i = s.indexOf('${{', i)) >= 0) {
    const e = exprAt(s, i);
    out.push(e.body);
    if (e.end < 0) { bad = true; break; }
    if (e.dq) bad = true;
    i = e.end + 2;
  }
  return { bodies: out, bad };
}

/** The expression that opens at `s[i]` (`${{`): {body, end (index of its `}}`, -1 when it never closes), dq}. */
function exprAt(s, i) {
  let q = false; let dq = false;
  for (let j = i + 3; j < s.length; j++) {
    const c = s[j];
    if (c === "'") q = !q;
    else if (!q && c === '"') dq = true;
    else if (!q && c === '}' && s[j + 1] === '}') return { body: s.slice(i + 3, j), end: j, dq };
  }
  return { body: s.slice(i + 3), end: -1, dq };
}

/** Every string in `v` with its path of keys (arrays by index). */
function* strings(v, p = []) {
  if (typeof v === 'string') yield [v, p];
  else if (Array.isArray(v)) for (let i = 0; i < v.length; i++) yield* strings(v[i], [...p, i]);
  else if (isObj(v)) for (const [k, x] of Object.entries(v)) yield* strings(x, [...p, k]);
}

/** True when the YAML text holds an anchor, alias, merge key or tag outside a block scalar, a quoted string, an expression or a
 * comment. A false positive (a `*glob` or `&word` in a one-line command) fails closed. */
function hasYamlIndirection(text) {
  const lines = String(text).replace(/\r\n?/g, '\n').split('\n');
  let blockIndent = -1;
  for (const raw of lines) {
    const indent = raw.length - raw.trimStart().length;
    if (blockIndent >= 0) { if (!raw.trim() || indent > blockIndent) continue; blockIndent = -1; }
    const l = raw.replace(/\$\{\{.*?\}\}/g, '""').replace(/"(?:[^"\\]|\\.)*"|'(?:[^']|'')*'/g, '""').replace(/(^|\s)#.*$/, '$1');
    if (/(^|[\s:[{,-])[&*][A-Za-z0-9_-]+/.test(l) || /(^|[\s:[{,-])!(?:!|<|[A-Za-z])\S*/.test(l) || /(^|\s)<<\s*:/.test(l)) return true;
    if (/[|>][+-]?\d*\s*$/.test(l.trimEnd()) && /(:|-)\s+[|>]/.test(l)) blockIndent = indent;
  }
  return false;
}

/** Problems with the whole called file against the allow-list above ([] when it meets it). `caller` is the calling job. */
function fileProblems(wf, caller) {
  const out = [];
  const shape = (v, kind, where) => {
    const ok = kind === 'map' ? isObj(v) : Array.isArray(v);
    if (v != null && !ok) out.push(`${where} is not a ${kind === 'map' ? 'mapping' : 'list'} (a form this check cannot read)`);
    return v != null && ok;
  };
  if (isObj(caller) && caller.secrets != null) out.push('the calling job passes `secrets:` (A11.2 (b): keys are read from AWS)');
  const wc = triggers(wf).workflow_call;
  if (isObj(wc) && wc.secrets != null) out.push('the called file declares `workflow_call` secrets (A11.2 (b))');
  out.push(...casedKeys(wf));
  if (wf.env != null) shape(wf.env, 'map', 'workflow env');
  if (wf.jobs != null) shape(wf.jobs, 'map', 'jobs'); else out.push('the called file has no `jobs` mapping');
  for (const [id, job] of Object.entries(jobsOf(wf))) {
    if (!shape(job, 'map', `job ${id}`)) continue;
    for (const k of ['env', 'with', 'outputs']) if (job[k] != null) shape(job[k], 'map', `job ${id} ${k}`);
    if (job.uses) out.push(`job ${id} calls \`${job.uses}\`, a nested reusable workflow (A11.2 rule 2)`);
    if (job.steps == null) { if (!job.uses) out.push(`job ${id} has no steps list`); continue; }
    if (!shape(job.steps, 'list', `job ${id} steps`)) continue;
    const steps = [];
    job.steps.forEach((x, n) => {
      if (!shape(x, 'map', `job ${id} step ${n + 1}`)) return;
      for (const k of ['env', 'with']) if (x[k] != null) shape(x[k], 'map', `job ${id} step ${n + 1} ${k}`);
      steps.push(x);
    });
    for (const x of steps) {
      if (x.uses == null) continue;
      const n = nameOf(x.uses);
      if (!ALLOWED_ACTIONS.has(n)) { out.push(`job ${id} uses \`${x.uses}\`, which is not one of ${[...ALLOWED_ACTIONS].map((a) => `\`${a}\``).join(', ')} (a local, artifact, cache or unknown action can carry code from another job or the caller's ref; A11.2 rule 2)`); continue; }
      const w = isObj(x.with) ? x.with : {};
      if (n === 'actions/checkout') {
        if (!CHECKOUT_REFS.has(String(w.ref == null ? '' : w.ref).trim())) out.push(`job ${id} has a checkout with ${w.ref == null ? 'no `ref:` (the pushed branch)' : `\`ref: ${w.ref}\``} (A11.2 rule 1: \`ref: main\` only)`);
        if (w.repository != null) out.push(`job ${id} checks out another repository`);
      }
      if (n === 'actions/setup-python' && w.cache != null && !steps.some((y) => typeof y.run === 'string' && /--require-hashes\b/.test(y.run))) out.push(`job ${id} sets \`cache:\` on actions/setup-python with no \`--require-hashes\` install (a pusher can pre-seed a branch-scoped pip cache)`);
    }
    for (const x of steps) {
      const code = [x.run, isObj(x.with) ? x.with.script : null].filter((v) => typeof v === 'string').join('\n');
      if (CODE_FETCH.some((re) => re.test(code))) out.push(`job ${id} step ${x.name || x.run} fetches code with git or a download (A11.2 rule 1 allows only a checkout of main; best-effort pattern)`);
    }
  }
  const isEnvPath = (p) => (p.length === 2 && p[0] === 'env') || (p.length === 4 && p[0] === 'jobs' && p[2] === 'env')
    || (p.length === 6 && p[0] === 'jobs' && p[2] === 'steps' && typeof p[3] === 'number' && p[4] === 'env');
  for (const [s, p] of strings(wf)) {
    const last = p[p.length - 1];
    const { bodies, bad } = exprBodies(s);
    if (bad) out.push(`${p.join('.')} holds an expression this check cannot read (unterminated, or a double quote inside \`\${{ }}\`)`);
    if (last === 'if' && !bodies.length) bodies.push(s);
    const inputOk = isEnvPath(p) && INPUT_ENV_KEY.test(String(last));
    for (const b of bodies) {
      for (const r of exprRefs(b)) {
        if (/^secrets\b/.test(r)) out.push(`the file reads the \`secrets\` context (\`${r}\`; A11.2 (b): keys are read from AWS)`);
        else if (SAFE_REFS.some((re) => re.test(r))) continue;
        else if (inputOk && INPUT_REFS.some((re) => re.test(r))) continue;
        else out.push(`\`${r}\` in ${p.join('.')} is not an allowed expression (a branch name or input goes only into an \`env:\` value under a \`DISPATCH_\` or \`REQUEST_\` key, and is validated in the script, A11.2 rule 3)`);
      }
    }
  }
  return [...new Set(out)];
}

/** What stops this callee job standing without an Environment, beyond the trigger, refusal and pin checks. `raw` reads a file's text. */
function codeOriginProblems(u, raw = () => null) {
  const out = [];
  if (!SIDE_EFFECT.test(stepsText(u.job)) && !grantsToken(effPerms(u.job, u.wf))) out.push('the job holds no AWS credentials or OIDC token, which is all the role pin protects');
  for (const [what, f] of [['the called file', u.callee], ['the calling file', u.callerFile]]) {
    const t = f ? raw(f) : null;
    if (t == null) out.push(`${what} cannot be read as text`);
    else if (hasYamlIndirection(t)) out.push(`${what} holds a YAML anchor, alias, merge key or tag (this check does not resolve them, so what they hide is unread)`);
  }
  out.push(...fileProblems(u.wf, u.callerJob));
  return out;
}

/** The secrets a text names, in every spelling GitHub evaluates: `secrets.X`, `secrets['X']`, `secrets["X"]` (also with the double
 * quotes JSON-escaped, as in a job's JSON text) give X as spelled; a computed index (`secrets[matrix.k]`) or the whole context
 * inside an expression (`toJSON(secrets)`, a bare `secrets`, the object filter `secrets.*`) gives `*`. The named forms count anywhere in the text, any case
 * (as `usesSecrets` always read `secrets.X`); the whole context and a computed index are read from the expressions only, through
 * `secretsRefs` (the reader `secretsInExpressions` uses), since GitHub resolves the context only inside `${{ }}`: a prose `secrets`,
 * a `'secrets'` literal or a shell or jq index outside an expression (`jq '.secrets[].name'`) names nothing. */
function secretNames(text) {
  const s = String(text);
  const out = new Set();
  for (const m of s.matchAll(/\bsecrets\s*(?:\.\s*([A-Za-z_][A-Za-z0-9_-]*)|\[\s*(?:'([^']*)'|\\?"([^"\\]*)\\?")\s*\])/gi)) out.add(m[1] ?? m[2] ?? m[3]);
  // Any `secrets` ref that is not one named secret (bare `secrets`, the object filter `secrets.*`, a computed index) is the whole context.
  for (let i = 0; (i = s.indexOf('${{', i)) >= 0; i += 3) {
    if (secretsRefs(exprAt(s, i).body).some((r) => !/^secrets(?:\.[a-z_][\w-]*|\[(?:''|\\?"[^"\\]*\\?")\])$/.test(r))) out.add('*');
  }
  return out;
}

/** The `secrets` references among an expression body's contexts (lower case, literals dropped): `secrets`, `secrets.x`, `secrets['']`. */
const secretsRefs = (body) => exprRefs(body).filter((r) => /^secrets\b/.test(r));

/** Secrets other than the job token in a job, in any spelling (`secretNames`; only the exact name GITHUB_TOKEN is the token). Read
 * from the job's JSON text (keys included, as before) and from each string value as written: JSON turns a newline into `\n`, whose
 * `n` would hide a `secrets` that starts a line of a multi-line expression. */
const usesSecrets = (job) => [JSON.stringify(job || {}), ...[...strings(job || {})].map(([v]) => v)]
  .some((t) => [...secretNames(t)].some((n) => n !== 'GITHUB_TOKEN'));
const effPerms = (job, wf) => (job && job.permissions != null ? job.permissions : wf && wf.permissions);
const grantsToken = (p) => p === 'write-all' || (isObj(p) && String(p['id-token'] || '') === 'write');

// ---- Gated run-request branches (platform relay R-platform-20261116-4; spec pl1-fleet-agent-access 1.26.4 section 12.74.10;
// reference tools/request-gate/v1.0.0, platform commit 464eb295; v1.1.0, platform commit f049c806, also accepted)
// A `run/<workflow>/*/*` push (the spec's filter) must run platform's `request-gate` local action first, and nothing on the path may
// name an Environment or a secret (rules 1 and 8). Two forms only, both compared with the tag's own example text in
// lib/platform-templates/: the direct form (one file; its jobs hold no credential) and the credentialed form (a caller of one job
// that calls this repo's `<workflow>-gated.yml@main`, whose first job is the gate). Anything else is refused. The older
// Environment-gated `run/<workflow>/**` form above is unchanged. Not checked: rule 10's per-environment concurrency group and the
// adopter's role trust (rules 3 and 9), which are not in the files this check reads (availability and IAM, not the gate).
const GATED_BRANCH = /^run\/([A-Za-z0-9._-]+)\/\*\/\*$/;
// The action files each accepted tag ships, newest first. A repo's three files must all be ONE tag's (the vendor command copies
// them together). v1.1.0 (T-4628, T-4629, PR 902; tag object dce8ea05 -> f049c806; platform request
// docs/requests/tools-pipeline-v1.25.0-ci01-request.md) makes the cleanup fail closed: `request_gate.py` (blob 177e8583) and
// `request-cleanup/action.yml` (blob 10427baa) changed; `request-gate/action.yml` and the example workflows are v1.0.0's. v1.0.0
// stays accepted while repos still vendor it.
const REQUEST_GATE_TAGS = {
  'tools/request-gate/v1.1.0': {
    '.github/actions/request-gate/action.yml': 'request-gate/action.yml',
    '.github/actions/request-gate/request_gate.py': 'request-gate/request_gate.v1.1.0.py',
    '.github/actions/request-cleanup/action.yml': 'request-cleanup/action.v1.1.0.yml',
  },
  'tools/request-gate/v1.0.0': {
    '.github/actions/request-gate/action.yml': 'request-gate/action.yml',
    '.github/actions/request-gate/request_gate.py': 'request-gate/request_gate.py',
    '.github/actions/request-cleanup/action.yml': 'request-cleanup/action.yml',
  },
};
const GATE_USES = './.github/actions/request-gate';
const CLEANUP_USES = './.github/actions/request-cleanup';
let gateRef;
function gateReference() {
  if (gateRef) return gateRef;
  const y = (f) => parseYaml(lf(fs.readFileSync(path.join(TEMPLATE_DIR, f), 'utf8')));
  const gated = jobsOf(y('request-workflow-gated.example.yml'));
  const call = y('request-workflow-call.example.yml');
  gateRef = {
    gate: gated.gate, cleanup: gated.cleanup, callerPerms: jobsOf(call).call.permissions, concurrency: call.concurrency,
    fileSets: Object.entries(REQUEST_GATE_TAGS).map(([tag, set]) => ({ tag, files: Object.fromEntries(Object.entries(set).map(([dest, f]) => [dest, lf(fs.readFileSync(path.join(TEMPLATE_DIR, f), 'utf8'))])) })),
  };
  return gateRef;
}

/** Why the raw text of a file on the gated path cannot be trusted to the in-repo YAML reader (which drops or misreads what it does
 * not model). The text must be made of lines this check positively recognises, or the file is refused: tabs, document markers,
 * quoted keys, `? key`, anchors, aliases, merge keys, tags, a backslash in a double-quoted scalar, block scalars (the tag's
 * templates hold none), flow collections other than the template's own three, keys named `__proto__`, `constructor` or `prototype`,
 * a duplicate key at any level, and a scalar that continues on a deeper line (the reader would take it into the value or lose the
 * lines after it). `lines` are LF text. */
function strictYamlProblems(raw) {
  const out = [];
  const add = (n, why) => { if (out.length < 8) out.push(`line ${n}: ${why}`); };
  const FLOW_OK = [/^branches: \[ '[A-Za-z0-9._\/*-]+' \]$/, /^needs: \[ ?[A-Za-z0-9_-]+( ?, ?[A-Za-z0-9_-]+)* ?\]$/, /^permissions: \{\}$/];
  const frames = [];
  let prev = null; // a plain or quoted scalar value on the line above: {col}
  String(raw).replace(/^\ufeff/, '').split('\n').forEach((ln, i) => {
    const n = i + 1;
    if (ln.includes('\t')) { add(n, 'a tab'); return; }
    if (/^(---|\.\.\.)(\s|$)/.test(ln)) { add(n, 'a document marker'); return; }
    const body = stripComment(ln);
    if (!body.trim()) return;
    const indent = body.match(/^ */)[0].length;
    let text = body.slice(indent);
    if (prev && indent > prev.col) add(n, 'continues the scalar above it (a multi-line scalar; the reader would fold it or lose the lines after it)');
    prev = null;
    let col = indent; let item = false;
    if (text === '-' || text.startsWith('- ')) {
      const rest = text.slice(1).replace(/^ +/, '');
      if (!rest) { while (frames.length && frames[frames.length - 1].col > indent) frames.pop(); return; }
      if (rest === '-' || rest.startsWith('- ')) { add(n, 'a nested sequence item'); return; }
      col = indent + (text.length - rest.length); item = true; text = rest;
      while (frames.length && frames[frames.length - 1].col >= col) frames.pop();
      frames.push({ col, keys: new Set() });
    }
    const m = /^([A-Za-z0-9_.][A-Za-z0-9_.-]*):(?: +(.*))?$/.exec(text);
    if (!m) {
      // A sequence of scalars: `- plain`, `- 'x'`, `- "x"` (no escape); anything else is not a line this check reads.
      if (item && (/^'(?:[^']|'')*'$/.test(text) || /^"[^"\\]*"$/.test(text) || (/^[A-Za-z0-9_.\/$][^:]*$/.test(text) && !/ #/.test(text)))) { prev = { col: indent }; return; }
      add(n, `\`${text.slice(0, 40)}\` is not a line this check reads (quoted or explicit key, or a form it does not model)`);
      return;
    }
    if (!item) {
      while (frames.length && frames[frames.length - 1].col > indent) frames.pop();
      if (!frames.length || frames[frames.length - 1].col !== indent) frames.push({ col: indent, keys: new Set() });
    }
    const key = m[1]; const v = (m[2] || '').trim();
    if (['__proto__', 'constructor', 'prototype'].includes(key)) add(n, `the key \`${key}\``);
    const top = frames[frames.length - 1];
    if (top.keys.has(key)) add(n, `the key \`${key}\` twice in one mapping`); else top.keys.add(key);
    if (!v) return;
    if (/^[|>]/.test(v)) add(n, 'a block scalar (the tag\'s templates hold none)');
    else if (/^[[{]/.test(v)) { if (!FLOW_OK.some((re) => re.test(`${key}: ${v}`))) add(n, `a flow collection (\`${v.slice(0, 30)}\`) other than the template's`); }
    else if (v[0] === '"') { if (!/^"[^"\\]*"$/.test(v)) add(n, 'a double-quoted scalar with a backslash escape, an inner quote, or no closing quote on the line'); else prev = { col }; }
    else if (v[0] === "'") { if (!/^'(?:[^']|'')*'$/.test(v)) add(n, 'a single-quoted scalar not closed on its line'); else prev = { col }; }
    else if (/^[&*!%@`]/.test(v) || /^-(\s|$)/.test(v) || /^\?(\s|$)/.test(v)) add(n, 'an anchor, alias, tag or indicator at the start of a value');
    else prev = { col };
  });
  return out;
}

/** Every `secrets` context named in an expression of `raw`, in any spelling (`secrets.X`, `secrets['X']`, `toJSON(secrets)`), or an
 * expression this check cannot read. Comments count: a commented `${{ secrets }}` is refused too (fail closed). The text is raw
 * YAML, so a quote in a comment or another scalar (`# ${{ '`) would open a literal that runs on across lines and hide a later
 * expression inside it: every `${{` is therefore read as an expression of its own, wherever it stands (one inside another's
 * literal included, fail closed), on top of the left-to-right reading that sets `bad`. `decoded` are the file's parsed string
 * values, read the same way. */
function secretsInExpressions(raw, decoded = []) {
  const out = [];
  const { bad } = exprBodies(String(raw));
  if (bad) out.push('an expression this check cannot read (unterminated, or a double quote inside `${{ }}`)');
  // The raw text also sees comments; the decoded scalars are what GitHub evaluates (`''` in a single-quoted scalar is one quote,
  // which the raw text reads as an empty literal). Both are read; either naming the context is a finding.
  for (const s of [String(raw), ...decoded.map(String)]) {
    const b = secretsExprIn(s);
    if (b != null) { out.push(`the \`secrets\` context in \`\${{ ${b.trim().slice(0, 40)} }}\``); break; }
  }
  return out;
}

/** The body of the first expression in `s` that names the `secrets` context, reading every `${{` as its own start; null if none. */
function secretsExprIn(s) {
  for (let i = 0; (i = s.indexOf('${{', i)) >= 0; i += 3) {
    const b = exprAt(s, i).body;
    if (secretsRefs(b).length) return b;
  }
  return null;
}

const runsStep = (job, uses) => asArray(job && job.steps).some((s) => isObj(s) && s.uses === uses);
const reachesJob = (jobs, id, target, seen = new Set()) => asArray(jobs[id] && jobs[id].needs).map(String)
  .some((n) => n === target || (!seen.has(n) && seen.add(n) && isObj(jobs[n]) && reachesJob(jobs, n, target, seen)));
const WORDS = (v, max) => typeof v === 'string' && /^[A-Za-z0-9._[\]-]+( [A-Za-z0-9._[\]-]+)*$/.test(v) && v.split(' ').length <= max;

/** Findings for the action files the gate steps run: all of them must equal one accepted tag's texts (line endings aside, as for
 * every file read here). With no tag matching, the findings against the closest tag (fewest; the newest on a tie). */
function gateActionFindings(raw, rawText) {
  const tags = Object.keys(REQUEST_GATE_TAGS);
  let best;
  for (const { tag, files } of gateReference().fileSets) {
    const out = [];
    for (const [dest, want] of Object.entries(files)) {
      const got = raw(dest);
      if (got == null) out.push(`\`${dest}\` is missing (the gate runs the local action; it must be the ${tag} file)`);
      else if (asciiProblems(dest, rawText(dest)).length) out.push(...asciiProblems(dest, rawText(dest)));
      else if (lf(got) !== want) out.push(`\`${dest}\` is not the ${tag} file (compared byte for byte; re-vendor it, never edit it; the three action files are one accepted tag's: ${tags.join(' or ')})`);
    }
    if (!out.length) return out;
    if (!best || out.length < best.length) best = out;
  }
  return best;
}

/** Findings common to both forms for one workflow file: no Environment, no secret (12.74.10 rules 1 and 8). */
function gateNoSecretFindings(where, wf, raw) {
  const out = [];
  for (const [id, job] of Object.entries(jobsOf(wf))) {
    if (!isObj(job)) continue;
    if ('environment' in job) out.push(`${where} job ${id} names \`environment:\` (no job on a \`run/**\` path may, 12.74.10 rule 8)`);
    if ('secrets' in job) out.push(`${where} job ${id} has \`secrets:\` (no job on a \`run/**\` path may pass or inherit secrets, 12.74.10 rule 1)`);
  }
  const wc = triggers(wf).workflow_call;
  if (isObj(wc) && wc.secrets != null) out.push(`${where} declares \`workflow_call\` secrets (12.74.10 rule 2)`);
  if (/\bsecrets\s*[.[]/i.test(JSON.stringify(wf))) out.push(`${where} references \`secrets.\` (no job on a \`run/**\` path may, 12.74.10 rule 1)`);
  for (const w of secretsInExpressions(raw, [...strings(wf)].map(([v]) => v))) out.push(`${where} names ${w} (no job on a \`run/**\` path may use the secrets context in any form, 12.74.10 rule 1)`);
  return out;
}

/** The ASCII rule for a file of the gated form: printable ASCII and LF only (CR only before LF). A NEL, LS, PS, lone CR, no-break or
 * zero-width space, BOM or any other character can end a line or hide content for GitHub's reader and not for the LF split here. */
function asciiProblems(where, rawText) {
  if (rawText == null) return [];
  const m = /[^\x20-\x7e\r\n]|\r(?!\n)/.exec(String(rawText));
  if (!m) return [];
  const c = m[0] === '\r' ? 'a lone CR' : `U+${m[0].codePointAt(0).toString(16).toUpperCase().padStart(4, '0')}`;
  return [`${where} holds ${c} at offset ${m.index}: this form allows printable ASCII and LF only (a CR only before LF), comments included`];
}

/** Text of a file on the gated path that this check cannot read with its own reader (see `strictYamlProblems`), or a parse that left
 * lines unread; [] when the file is made only of lines it recognises. */
function gateUnreadable(where, text, rawText) {
  if (text == null) return [`${where} cannot be read as text`];
  const ascii = asciiProblems(where, rawText);
  if (ascii.length) return ascii;
  const why = [...strictYamlProblems(text)];
  if (hasYamlIndirection(text)) why.push('an anchor, alias, merge key or tag');
  const st = {};
  try { parseYaml(text, st); } catch (e) { why.push(`a parse error (${e.message})`); }
  if (st.unread || st.skipped) why.push('lines the reader did not read, or a map line that is not `key: value`');
  return why.length ? [`${where} holds text this check cannot read, so what it hides is unseen: ${why.join('; ')}`] : [];
}

const GATE_CALLER_TOP = new Set(['name', 'on', 'permissions', 'concurrency', 'jobs']);
const GATE_CALLEE_TOP = new Set(['name', 'on', 'permissions', 'jobs']);
const topKeyFindings = (where, wf, allowed) => Object.keys(wf).filter((k) => !allowed.has(k)).map((k) => `${where} has the top-level key \`${k}\`, which is not in the template (allowed: ${[...allowed].join(', ')})`);

/** The gate job: the file's first job, equal to the tag's gate job whole (its two steps, outputs, permissions, timeout) but for
 * the three literal `with:` values, which are the adopter's (12.74.2: workflow, environments, authorized-actors). */
function gateJobFindings(where, jobs, wf, name) {
  const R = gateReference();
  const [id, job] = Object.entries(jobs)[0] || [];
  if (!isObj(job) || !runsStep(job, GATE_USES)) return { id, out: [`${where}: the first job (${id || 'none'}) does not run \`${GATE_USES}\` (the gate job comes first, so no job runs without it)`] };
  const g = asArray(job.steps)[1];
  const w = isObj(g) && isObj(g.with) ? g.with : {};
  const out = [];
  if (w.workflow !== name) out.push(`${where}: the gate's \`workflow: ${w.workflow}\` is not this workflow's name \`${name}\``);
  if (!WORDS(w.environments, 8)) out.push(`${where}: the gate's \`environments:\` must be a literal list of 1 to 8 names, not an expression`);
  if (!WORDS(w['authorized-actors'], 32)) out.push(`${where}: the gate's \`authorized-actors:\` must be a literal list of 1 to 32 logins, not an expression`);
  const ref = { ...R.gate, steps: [R.gate.steps[0], { ...R.gate.steps[1], with: { workflow: w.workflow, environments: w.environments, 'authorized-actors': w['authorized-actors'] } }] };
  const why = jobDiff(job, wf, ref);
  if (why) out.push(`${where}: the gate job (${id}) is not the tag's: ${why}`);
  return { id, out };
}

/** The remaining jobs of a gated file. Each lists the gate itself in `needs`; one is the tag's cleanup job, compared on its whole key
 * set; the others take only the keys below, no `if:` and no `continue-on-error` (a status function in an `if:` would run the job
 * after the gate failed), no step-level `if:` or `continue-on-error`, and no nested workflow. A credential (an OIDC token, AWS, a
 * deploy step, a local action) only in the credentialed form, and there only `id-token: write` with `contents: read`. */
const OTHER_JOB_KEYS = new Set(['name', 'needs', 'runs-on', 'timeout-minutes', 'concurrency', 'permissions', 'outputs', 'env', 'steps']);
function gateOtherJobFindings(where, jobs, wf, gateId, credentialedForm) {
  const R = gateReference();
  const out = [];
  const cleanups = Object.keys(jobs).filter((id) => runsStep(jobs[id], CLEANUP_USES));
  if (cleanups.length !== 1) out.push(`${where}: exactly one job must run \`${CLEANUP_USES}\` (the tag's cleanup job), found ${cleanups.length}`);
  const keys = (o) => Object.keys(o).filter((k) => k !== 'name').sort();
  for (const [id, job] of Object.entries(jobs)) {
    if (id === gateId) continue;
    const at = `${where} job ${id}`;
    if (!isObj(job)) { out.push(`${at} is not a job`); continue; }
    if (job.uses) out.push(`${at} calls \`${job.uses}\`, a nested reusable workflow (not allowed on a gated path)`);
    if (!asArray(job.needs).map(String).includes(gateId)) out.push(`${at} does not list the gate job in \`needs\` (\`needs\` must include \`${gateId}\` itself)`);
    if (cleanups.includes(id)) {
      const steps = asArray(job.steps); const rs = asArray(R.cleanup.steps);
      const same = keys(job).join() === keys(R.cleanup).join() && steps.length === rs.length && steps.every((s, i) => sameStep(s, rs[i]))
        && ['permissions', 'if', 'timeout-minutes', 'runs-on'].every((k) => canonJson(job[k]) === canonJson(R.cleanup[k]))
        && jobOverrides(job, wf, R.cleanup).length === 0;
      if (!same) out.push(`${at} is not the tag's cleanup job (its keys, steps, permissions \`contents: write\`, \`if: \${{ always() }}\`, timeout and runner equal the template's; \`needs\` is the adopter's)`);
      continue;
    }
    for (const k of Object.keys(job)) {
      if (k === 'if') out.push(`${at} has an \`if:\` (a status function in it runs the job after the gate failed; only the tag's cleanup job has one)`);
      else if (k === 'continue-on-error') out.push(`${at} has \`continue-on-error\` (not allowed on a gated path)`);
      else if (!OTHER_JOB_KEYS.has(k)) out.push(`${at} has the key \`${k}\`, which is not allowed on a gated path (allowed: ${[...OTHER_JOB_KEYS].join(', ')})`);
    }
    asArray(job.steps).forEach((s, n) => {
      if (!isObj(s)) return;
      if ('if' in s) out.push(`${at} step ${n + 1} has an \`if:\` (not allowed on a gated path)`);
      if ('continue-on-error' in s) out.push(`${at} step ${n + 1} has \`continue-on-error\` (not allowed on a gated path)`);
    });
    const perms = job.permissions;
    const okPerm = (k, v) => String(v) === 'none' || (k === 'contents' && v === 'read') || (credentialedForm && k === 'id-token' && v === 'write');
    if (perms != null && (!isObj(perms) || !Object.entries(perms).every(([k, v]) => okPerm(k, v)))) {
      out.push(`${at}: permissions ${canonJson(perms)} are more than ${credentialedForm ? '`contents: read` and `id-token: write`' : '`contents: read`'} (12.74.10 rule 2)`);
    }
    if (!credentialedForm) {
      const rest = { ...job, steps: asArray(job.steps).filter((s) => !(isObj(s) && s.uses === CLEANUP_USES)) };
      const why = runRequestPrivilege(rest, wf);
      if (why) out.push(`${at} holds ${why}; a job that holds a credential belongs in the credentialed form (12.74.10), not the direct form`);
    }
  }
  return out;
}

/** CI-01 findings (messages) for a `push` on `run/<workflow>/*` plus `/*` branches; [] when it is exactly one of the two forms. */
function gatedRunFindings(file, wf, cfg, branches, wfAt, slug, raw, rawText = raw) {
  const R = gateReference();
  const unread = gateUnreadable('the workflow', raw(file), rawText(file));
  if (unread.length) return unread;
  const name = path.basename(file).replace(/\.ya?ml$/, '');
  const other = branches.filter((b) => !GATED_BRANCH.test(b));
  if (other.length) return [`\`push\` mixes run-request branches \`run/<workflow>/*/*\` with ${other.join(', ')} (that filter stands alone)`];
  const wrong = branches.filter((b) => GATED_BRANCH.exec(b)[1] !== name);
  if (wrong.length) return [`\`push\` on ${wrong.map((b) => `\`${b}\``).join(', ')} names another workflow: this file is ${path.basename(file)}, so its request branches are \`run/${name}/*/*\``];
  const extra = ['paths', 'paths-ignore', 'tags', 'tags-ignore', 'branches-ignore'].filter((k) => cfg[k] != null);
  if (extra.length) return [`run-request \`push\` also filters on ${extra.join(', ')} (a filtered request starts no run; the branch pattern is the only filter)`];
  const out = [...gateActionFindings(raw, rawText)];
  const events = Object.keys(triggers(wf));
  if (events.join() !== 'push' || Object.keys(cfg).join() !== 'branches' || Object.keys(wf).filter((k) => /^"?on"?$/i.test(k) || k === 'true').length > 1) out.push(`the triggers are ${events.join(', ') || 'none'} with keys ${Object.keys(cfg).join(', ') || 'none'}; the file takes push with the one branches filter and no other trigger`);
  out.push(...topKeyFindings('the workflow', wf, GATE_CALLER_TOP));
  out.push(...casedKeys(wf));
  if (canonJson(wf.permissions) !== canonJson({})) out.push('the top-level `permissions: {}` is required (a job holds only what it declares)');
  if (canonJson(wf.concurrency) !== canonJson(R.concurrency)) out.push('the top-level `concurrency` is not the template\'s (`group: run-${{ github.ref }}`, `cancel-in-progress: false`)');
  for (const k of ['env', 'defaults']) if (wf[k] != null) out.push(`the workflow sets ${k}`);
  out.push(...gateNoSecretFindings('the workflow', wf, raw(file)));
  const jobs = jobsOf(wf);
  const ids = Object.keys(jobs);
  if (!ids.length) return [...out, 'the workflow has no jobs'];
  if (!ids.every((id) => isObj(jobs[id]) && jobs[id].uses)) {
    // Direct form: the first job is the gate, the rest need it and hold no credential, one is the cleanup.
    const calls = ids.filter((id) => isObj(jobs[id]) && jobs[id].uses);
    if (calls.length) out.push(`job ${calls[0]} calls a reusable workflow in a file that also has jobs of its own (the credentialed caller is exactly one job)`);
    const g = gateJobFindings('the workflow', jobs, wf, name);
    out.push(...g.out);
    if (runsStep(jobs[g.id], GATE_USES)) out.push(...gateOtherJobFindings('the workflow', jobs, wf, g.id, false));
    return out;
  }
  // Credentialed form: one job, `uses` this repo's -gated file at @main, the two permissions, nothing else.
  if (ids.length !== 1) out.push(`the caller has ${ids.length} jobs; the credentialed caller is exactly one job`);
  const [id] = ids; const job = jobs[id];
  for (const k of Object.keys(job).filter((x) => x !== 'uses' && x !== 'permissions')) out.push(`caller job ${id} has \`${k}:\` (the credentialed caller is \`uses\` and \`permissions\` only: no \`with:\`, no \`secrets:\`, no \`environment:\`)`);
  const gatedPath = `.github/workflows/${name}-gated.yml`;
  const m = /^([^/\s]+\/[^/\s]+)\/(\.github\/workflows\/[^@\s]+)@(\S+)$/.exec(String(job.uses));
  if (!slug) out.push(`caller job ${id} cannot be checked: this repo's origin is unknown (pass --slug)`);
  else if (!m) out.push(`caller job ${id} calls \`${job.uses}\`; it must be \`${slug}/${gatedPath}@main\` (a \`./\` path runs the pushed commit's copy)`);
  else if (m[1].toLowerCase() !== slug.toLowerCase()) out.push(`caller job ${id} calls another repository (\`${m[1]}\`); it must be \`${slug}/${gatedPath}@main\``);
  else if (m[2] !== gatedPath) out.push(`caller job ${id} calls \`${m[2]}\`; it must be \`${gatedPath}\``);
  else if (m[3] !== 'main') out.push(`caller job ${id} calls \`${job.uses}\`; it must be at \`@main\` exactly`);
  if (canonJson(job.permissions) !== canonJson(R.callerPerms)) out.push(`caller job ${id}: permissions ${canonJson(job.permissions)} differ from \`contents: write\` and \`id-token: write\``);
  if (out.length) return out;
  const cwf = wfAt(gatedPath);
  if (!isObj(cwf)) return [`caller job ${id} calls \`${gatedPath}\`, which is not a readable workflow in this repo`];
  const craw = raw(gatedPath);
  const cun = gateUnreadable(gatedPath, craw, rawText(gatedPath));
  if (cun.length) return cun;
  out.push(...topKeyFindings(gatedPath, cwf, GATE_CALLEE_TOP));
  out.push(...casedKeys(cwf).map((x) => `${gatedPath}: ${x}`));
  const ev = Object.keys(triggers(cwf));
  const wc = triggers(cwf).workflow_call;
  if (ev.length !== 1 || ev[0] !== 'workflow_call' || Object.keys(cwf).filter((k) => /^"?on"?$/i.test(k) || k === 'true').length > 1) out.push(`${gatedPath}: the triggers are ${ev.join(', ') || 'none'}, not \`workflow_call\` alone`);
  else if (wc != null && !(isObj(wc) && !Object.keys(wc).length)) out.push(`${gatedPath}: \`workflow_call\` takes no inputs and no secrets (12.74.10 rule 2)`);
  if (canonJson(cwf.permissions) !== canonJson({})) out.push(`${gatedPath}: the top-level \`permissions: {}\` is required`);
  if (cwf.concurrency != null) out.push(`${gatedPath}: no top-level \`concurrency\` (the caller's group is the only one; 12.74.10 rule 2)`);
  for (const k of ['env', 'defaults']) if (cwf[k] != null) out.push(`${gatedPath}: the workflow sets ${k}`);
  out.push(...gateNoSecretFindings(gatedPath, cwf, craw));
  const cjobs = jobsOf(cwf);
  const g = gateJobFindings(gatedPath, cjobs, cwf, name);
  out.push(...g.out);
  if (runsStep(cjobs[g.id], GATE_USES)) out.push(...gateOtherJobFindings(gatedPath, cjobs, cwf, g.id, true));
  return out;
}

// CI-04: the role names the platform spec gives the read-only plan tier (pl1 FA-FR-42 to FA-FR-50): the repo's
// pipeline plan role `pipeline/<repo>-plan` or a plan hub `fleet/FleetPlanHub-<project>` first, then role-chained the
// read-only spoke `fleet/FleetPlanReadOnly`; or the template's repository variables for exactly those roles.
const ACCT = String.raw`(?:\d{12}|\$\{\{\s*vars\.[A-Z0-9_]+\s*\}\})`;
const PLAN_FIRST = [new RegExp(`^arn:aws:iam::${ACCT}:role/(?:pipeline/[a-z0-9-]+-plan|fleet/FleetPlanHub-[a-z0-9-]+)$`), /^\$\{\{\s*vars\.PIPELINE_PLAN_ROLE_ARN\s*\}\}$/];
// (Spec v1.5.0 and later: only the pull-request plan reads role variables; the release job takes its role ARNs from the gate.)
const PLAN_SPOKE = [new RegExp(`^arn:aws:iam::${ACCT}:role/fleet/FleetPlanReadOnly$`), /^\$\{\{\s*vars\.PIPELINE_PR_SPOKE_ARN\s*\}\}$/];

/** CI-04: why a pull_request job may not hold `id-token: write`, or null when every role it assumes is a read-only plan
 * role (FA-FR-50's pull-request subject) and it has no deploy step. */
function prTokenProblem(job) {
  const steps = asArray(job.steps).filter(isObj);
  const creds = steps.filter((s) => /^aws-actions\/configure-aws-credentials@/i.test(String(s.uses || '')));
  const w = (s) => (isObj(s.with) ? s.with : {});
  if (!creds.length) return 'and assumes no role';
  if (steps.some((s) => DEPLOY_STEP.test(stepText(s)))) return 'and runs a deploy step';
  const role = (s) => String(w(s)['role-to-assume'] || '').trim();
  if (!PLAN_FIRST.some((re) => re.test(role(creds[0])))) return `for \`${role(creds[0]) || 'no role'}\`, not a read-only plan role (\`pipeline/<repo>-plan\`, \`fleet/FleetPlanHub-<project>\` or \`vars.PIPELINE_PLAN_ROLE_ARN\`)`;
  for (const s of creds.slice(1)) {
    const chained = String(w(s)['role-chaining']) === 'true';
    if (!(PLAN_FIRST.some((re) => re.test(role(s))) || (chained && PLAN_SPOKE.some((re) => re.test(role(s)))))) {
      return `and then assumes \`${role(s) || 'no role'}\`, not a read-only plan role or a \`fleet/FleetPlanReadOnly\` spoke chained from one`;
    }
  }
  return null;
}

/** A deploy whose name, file name or a job's environment names staging or prod. */
function deploysStagingOrProd(file, wf) {
  if (!isDeployWorkflow(file, wf)) return false;
  const envName = (j) => String(isObj(j.environment) ? j.environment.name : j.environment || '');
  return STAGE_PROD.test(path.basename(file)) || STAGE_PROD.test(String(wf.name || ''))
    || Object.values(jobsOf(wf)).filter(isObj).some((j) => STAGE_PROD.test(envName(j)));
}

/** A deploy workflow: a job runs a deploy step (`terraform apply`, `aws s3 sync`, `aws lambda update-*`, a CloudFront
 * invalidation, an ECS update), or its name or file name says deploy/release/promote/apply/publish/secret and a job has a
 * side effect (a GitHub Environment, AWS credentials, terraform, the aws CLI). */
function isDeployWorkflow(file, wf) {
  const jobs = Object.values(jobsOf(wf)).filter(isObj);
  if (jobs.some((j) => DEPLOY_STEP.test(stepsText(j)))) return true;
  if (!DEPLOY_NAME.test(path.basename(file)) && !DEPLOY_NAME.test(String((wf && wf.name) || ''))) return false;
  return jobs.some((j) => j.environment != null || SIDE_EFFECT.test(stepsText(j)));
}

/** Jobs gated by a path filter: a `changes`-style job and every job that needs it (directly or through another gated job). */
function pathGatedJobs(jobs) {
  const ids = Object.keys(jobs);
  const filters = ids.filter((id) => /^(changes|paths|filter|path-filter|detect-changes)$/.test(id)
    || /dorny\/paths-filter|tj-actions\/changed-files|\bgit\b(\s+-\S+(\s+\S+)?)*?\s+diff\s+--name-only/.test(stepsText(jobs[id])));
  if (!filters.length) return null;
  const gated = new Set(filters);
  let grew = true;
  while (grew) {
    grew = false;
    for (const id of ids) {
      if (gated.has(id)) continue;
      const needs = asArray(jobs[id] && jobs[id].needs).map(String);
      if (needs.some((n) => gated.has(n)) && jobs[id].if) { gated.add(id); grew = true; }
    }
  }
  // A job whose `if:` keeps it off pull_request runs (the template's push-only `release` job) runs no PR check.
  return { filters, ungated: ids.filter((id) => !gated.has(id) && runsOnEvent(jobs[id], 'pull_request')) };
}

// ------------------------------------------------------------------ workflow rules

function checkWorkflows(source, { slug = null } = {}) {
  const files = source.files.filter((f) => /^\.github\/workflows\/[^/]+\.ya?ml$/.test(f));
  const F = Object.fromEntries(['CI-01', 'CI-02', 'CI-03', 'CI-04', 'AWS-02'].map((id) => [id, { findings: [], ok: [], applicable: false }]));
  const templateProdGuard = []; // release/prod/* workflows that match the template exactly (read by IAC-04)
  Object.defineProperty(F, 'templateProdGuard', { value: templateProdGuard, enumerable: false });
  if (source.prefetch) source.prefetch(files);
  // Other workflow files, parsed once: a release caller's gate lives in the reusable workflow it calls, and that
  // workflow's deploy job takes its concurrency from the calling job.
  const parsedAt = new Map();
  const wfAt = (p) => {
    if (!parsedAt.has(p)) {
      const t = files.includes(p) ? source.read(p) : null;
      let v = null;
      try { v = t == null ? null : parseYaml(t); } catch { v = null; }
      parsedAt.set(p, v);
    }
    return parsedAt.get(p);
  };
  // ADR-015 A11.2/A11.6: is a role trust pin for this called file written in the repo's Terraform? Presence only: a .tf or
  // .tfvars file (comments stripped) that holds job_workflow_ref and a string <this repo>/.github/workflows/<file>@refs/heads/main
  // (case-insensitive), written out or as ${local.NAME} where NAME is a string literal assigned in a `locals { }` block of the same
  // directory as the pin. Anything the check cannot resolve (a variable, a function, a local elsewhere) does not count. It does not
  // prove which role, the operator, or Allow vs Deny.
  let tfFiles;
  const pinFor = (callee) => {
    if (!slug) return false;
    tfFiles = tfFiles || source.files.filter((x) => /\.(tf|tfvars)$/.test(x)).map((f) => ({ dir: path.posix.dirname(f), t: stripHclComments(lf(source.read(f) || '')) }));
    const want = (slug + '/' + callee + '@refs/heads/main').toLowerCase();
    const local = (dir, name) => { for (const x of tfFiles.filter((y) => y.dir === dir)) for (const blk of hclBlocks(x.t).filter((b) => b.type === 'locals')) { const m = /^"([^"$\n]*)"$/.exec(hclAttrs(blk.body).get(name) || ''); if (m) return m[1]; } return null; };
    return tfFiles.some(({ dir, t }) => t.includes('job_workflow_ref') && [...t.matchAll(/"([^"\n]*@refs\/heads\/main)"/g)].some((m) => {
      const lit = m[1].replace(/^\$\{local\.([A-Za-z_][\w-]*)\}/, (_, n) => { const v = local(dir, n); return v == null ? '\u0000' : v; });
      return lit.toLowerCase() === want;
    }));
  };
  const callerConcurrency = (target) => files.flatMap((f) => {
    const cwf = wfAt(f);
    return Object.entries(jobsOf(cwf)).filter(([, j]) => isObj(j) && calledWorkflow(j.uses, slug) === target)
      .map(([id, j]) => ({ where: `${f} job ${id}`, concurrency: j.concurrency }));
  });
  for (const file of files) {
    const text = source.read(file);
    if (text == null) continue;
    const waive = waiversIn(text);
    const add = (id, level, msg, { noWaive = false, kind } = {}) => F[id].findings.push({ file, level, msg, waived: waiverFor(waive, id, kind, noWaive) });
    // An unreadable file can be checked by no rule: every workflow rule fails for it, and no waiver covers that.
    const unreadable = (why) => {
      for (const id of ['CI-01', 'CI-02', 'CI-03', 'CI-04', 'AWS-02']) {
        F[id].applicable = true;
        add(id, 'fail', id === 'CI-01' ? `${file}: unreadable workflow (${why})` : `${file}: cannot be checked, the workflow is unreadable (${why})`, { noWaive: true });
      }
    };
    for (const id of malformedWaivers(text)) if (F[id]) { F[id].applicable = true; add(id, 'fail', `${file}: \`standards-waive: ${id}\` names no decision id (a waiver must cite one, e.g. \`# standards-waive: ${id} WS-3\`)`, { noWaive: true }); }
    let wf;
    // A file the reader cannot parse fails: a check that grants an exception must not pass what it cannot read.
    if (/[\u0000\ufffd]/.test(text) || /^\ufeff?(\ufffe|\u00ff\u00fe|\u00fe\u00ff)/.test(text)) { unreadable('not UTF-8 text: NUL or invalid bytes, for example UTF-16 or a Windows-1252 smart quote'); continue; }
    try { wf = parseYaml(text); } catch (e) { unreadable(`YAML: ${e.message}`); continue; }
    if (!isObj(wf)) { unreadable('not a YAML mapping'); continue; }
    const jobs = jobsOf(wf);
    const trig = triggers(wf);

    // CI-01
    F['CI-01'].applicable = true;
    const events = Object.keys(trig);
    if (!events.length) { unreadable('no `on:` triggers found'); continue; }
    // A workflow that carries the platform release pipeline (calls it, or holds its request gate or window steps) is checked
    // by the release-request rule below only through its release-request `push`. Without one, any trigger that can start it
    // (a workflow_dispatch, a schedule, another push) would run the pipeline with no CI-01 check at all; a window run is a
    // dispatch (platform T-3457). Only `workflow_call`, and `pull_request` on the file that holds the pipeline (its plan job),
// start it without that push. Calls are followed at any depth (`carriesPipeline`).
    const carries = carriesPipeline(wf, wfAt, slug);
    const releasePush = isObj(trig.push) && asArray(trig.push.branches).map(String).some((br) => /^release\//.test(br));
    if (carries && !releasePush) {
      // `pull_request` starts only the pipeline's own plan job; a caller started by it is not the template's.
      // A `push` on `run/**` or `test/**` request branches only is checked in full by its own request rule below.
      const requestPush = (e) => e === 'push' && isObj(trig.push) && asArray(trig.push.branches).length
        && asArray(trig.push.branches).map(String).every((br) => /^(run|test)\//.test(br));
      const starts = events.filter((e) => e !== 'workflow_call' && !(e === 'pull_request' && holdsPipelineSteps(wf)) && !requestPush(e));
      // The one exception: platform's management caller, a `workflow_dispatch` at its template text and path (MGMT_CALLER_FILE).
      const mgmt = file === MGMT_CALLER_FILE && starts.length === 1 && starts[0] === 'workflow_dispatch'
        ? MGMT_CALLER_TEMPLATES.find((t) => schedulerDiff(source.readRaw ? source.readRaw(file) : text, slug, t.template) === null) : undefined;
      const calledPipeline = mgmt && mgmt.pipelines && source.files.includes(WINDOW_PIPELINE) ? (source.readRaw ? source.readRaw(WINDOW_PIPELINE) : source.read(WINDOW_PIPELINE)) : null;
      if (mgmt && mgmt.pipelines && !mgmt.pipelines.some((t) => String(calledPipeline) === textWorkflowText(t))) add('CI-01', 'fail', `${file}: is the management caller of tools/pipeline ${mgmt.tags}, but ${WINDOW_PIPELINE} is neither version's text byte for byte. The two must come from the same tag: an older pipeline does not read this caller's \`mode\` or \`release_card\`. Copy both files from the same tag; no waiver covers it`, { noWaive: true });
      else if (mgmt) F['CI-01'].ok.push(`${file}: the platform management caller at the template text (workflow_dispatch; tools/pipeline ${mgmt.tags})`);
      else if (starts.length) add('CI-01', 'fail', `${file}: ${carries}, but starts on ${starts.join(', ')} with no release-request \`push\` (\`release/<env>/*\`), so CI-01 cannot check what it runs; a caller of the pipeline has the template caller's \`on:\` (from v1.10.0 the push and the \`window_run\` dispatch; a window run is a dispatch, platform T-3457)`, { noWaive: true });
    }
    let gating;
    let schedulerOk = false;
    // The image-build and release-tag workflows (v1.11.0 on): an accepted template text at their path, nothing else (TEXT_WORKFLOWS).
    const tw = TEXT_WORKFLOWS[file];
    const twElsewhere = tw ? null : textWorkflowPathOf(text);
    let textOk = false;
    if (tw) {
      const m = textWorkflowMatch(tw, source.readRaw ? source.readRaw(file) : text);
      const newer = m.text && m.text.untilPipeline ? pipelineFrom(m.text.untilPipeline, files, (f) => source.read(f), wfAt, (f) => (source.files.includes(f) && source.readBytes ? source.readBytes(f) : null)) : null;
      if (newer) add('CI-01', 'fail', `${file}: is ${m.text.tags}'s ${tw.name} text, but this repo's pipeline is tools/pipeline ${m.text.untilPipeline} or later (${newer}), which requires ${tw.texts[0].tags}'s \`templates/workflows/${tw.name}.yml\`: platform T-3736 (MEDIUM): at ${m.text.tags} a tag named \`origin/main\` passes its "commit is on main" check, the only one in dev and staging. Copy ${tw.texts[0].tags}'s text byte for byte; no waiver covers it`, { noWaive: true });
      else if (m.text) { textOk = true; F['CI-01'].ok.push(`${file}: the platform ${tw.name} template at its text (tools/pipeline ${m.text.tags})`); }
      else add('CI-01', 'fail', `${file}: is not the platform ${tw.name} template (\`templates/workflows/${tw.name}.yml\` at tools/pipeline ${tw.texts.map((t) => t.tags).join(' or ')}): ${m.why}. Copy it byte for byte; no waiver covers it`, { noWaive: true });
    } else if (twElsewhere) add('CI-01', 'fail', `${file}: is the platform ${TEXT_WORKFLOWS[twElsewhere].name} template, which is accepted only as ${twElsewhere}`, { noWaive: true });
    else for (const msg of imageBuildCarriers(wf)) add('CI-01', 'fail', `${file}: ${msg}`, { noWaive: true });
    for (const ev of (tw || twElsewhere ? [] : events)) {
      const cfg = isObj(trig[ev]) ? trig[ev] : {};
      if (ev === 'workflow_dispatch' || ev === 'workflow_call') continue;
      if (ev === 'pull_request_target') {
        // Runs fork code with the base repo's secrets and a write token: never allowed, filtered or not.
        add('CI-01', 'fail', `${file}: \`pull_request_target\` trigger (runs with base-repo secrets and a write token; never allowed, not waivable)`, { noWaive: true });
      } else if (ev === 'pull_request') {
        if (cfg.paths || cfg['paths-ignore']) continue;
        gating = gating === undefined ? pathGatedJobs(jobs) : gating;
        if (gating && !gating.ungated.length) continue;
        // An unfiltered required check (WS-3: a path-filtered required check never starts) is allowed only through a
        // `# standards-waive: CI-01 <decision>` comment, which reports `waived` and the reviewer verifies.
        add('CI-01', 'fail', `${file}: unfiltered \`${ev}\` trigger${gating ? ` (jobs not gated by ${gating.filters.join(', ')}: ${gating.ungated.join(', ')})` : ''}`, { kind: 'unfiltered-pr' });
      } else if (ev === 'push') {
        const branches = asArray(cfg.branches).map(String);
        const planOnly = branches.length && branches.every((br) => /^plan\//.test(br));
        // GitHub's own matching, against sample release/tag/<tag>/<sha> branches: a wider filter (`**`, `rel*/tag/**`, only
        // `paths`, `branches-ignore`) starts the workflow on a version-tag request too.
        if (runsOnTagRequest(trig[ev])) add('CI-01', 'fail', `${file}: \`push\` runs on release/tag/** branches (GitHub matches its filter to release/tag/<tag>/<sha>), which is accepted only in ${Object.keys(TEXT_WORKFLOWS).find((f) => /release-tag/.test(f))}, at the platform release-tag template text (tools/pipeline v1.11.0; it cuts version tags)`, { noWaive: true });
        if (branches.some((br) => /^release\/tag\//.test(br))) {
          // Reported above; not a release request.
        } else if (branches.some((br) => /^(release|test)\//.test(br))) {
          // A release-request or dev-suite push (FL-19 B, FL-20 B): allowed only with the template's gates in the job.
          const msgs = requestPushFindings(wf, cfg, branches, wfAt, slug);
          for (const msg of msgs) add('CI-01', 'fail', `${file}: ${msg}`);
          // CI-08 / IAC-04: an exact template match on release/prod/* carries the approved-hash destroy guard.
          if (!msgs.length && branches.includes('release/prod/*')) templateProdGuard.push(file);
        } else if (branches.some((br) => /^run\//.test(br))) {
          // A run request (R-gencast-20261108-3): the filter names this workflow, and its Environment stays the gate.
          const runFindings = branches.some((br) => GATED_BRANCH.test(br)) ? gatedRunFindings(file, wf, cfg, branches, wfAt, slug, (f) => source.read(f), (f) => (source.readRaw ? source.readRaw(f) : source.read(f)))
            : runRequestPushFindings(file, wf, cfg, branches, wfAt, slug, pinFor, (f) => source.read(f));
          for (const msg of runFindings) add('CI-01', 'fail', `${file}: ${msg}`);
        } else if (planOnly) {
          if (applies(jobs)) add('CI-01', 'fail', `${file}: a \`plan/**\` push workflow runs an apply (plan-only workflows only, GC-200)`);
        } else if (deploysStagingOrProd(file, wf)) add('CI-01', 'fail', `${file}: \`push\` trigger on a staging or prod deploy (staging and prod are workflow_dispatch only)`);
        else if (cfg.paths || cfg['paths-ignore']) {
          if (!isDeployWorkflow(file, wf)) add('CI-01', 'warn', `${file}: path-filtered \`push\` that deploys nothing (CI-01 allows a push only for a dev deploy; checks run on pull_request or dispatch)`);
        }
        else if (cfg.tags && !cfg.branches && !cfg['branches-ignore']) add('CI-01', 'warn', `${file}: tag-push trigger (tag pushes need an owner decision, CI-13)`);
        else add('CI-01', 'fail', `${file}: unfiltered \`push\` trigger`);
      } else if (ev === 'create') {
        add('CI-01', 'fail', `${file}: \`create\` trigger (it runs for every new branch or tag, release/tag/** version-tag requests included, which are accepted only in .github/workflows/release-tag.yml)`, { noWaive: true });
      } else if (ev === 'schedule') {
        // The one exception: the platform release-window scheduler, at its template text and path (SCHEDULER_FILE).
        // The raw text: `read` normalizes line endings, and a CRLF scheduler can never pass platform's exact-blob compare.
        const raw = source.readRaw ? source.readRaw(file) : text;
        const why = file === SCHEDULER_FILE ? schedulerDiff(raw, slug) : (schedulerDiff(text, slug) === null ? 'wrong-path' : 'other');
        if (why === null) { schedulerOk = true; continue; }
        if (file === SCHEDULER_FILE) add('CI-01', 'fail', `${file}: \`schedule\` trigger, and the file is not the platform release-window scheduler template (tools/pipeline v1.10.0 \`templates/workflows/release-window.yml\`, \`__REPOSITORY__\` replaced): ${why}. Copy it byte for byte; it is the only scheduled workflow CI-01 accepts`, { noWaive: true });
        else if (why === 'wrong-path') add('CI-01', 'fail', `${file}: \`schedule\` trigger; the release-window scheduler template is accepted only as ${SCHEDULER_FILE} (platform "Window check" rule 2 reads that path)`);
        else add('CI-01', 'fail', `${file}: \`schedule\` trigger`);
      }
      else if (PR_REACHABLE.has(ev)) {
        if (ev === 'workflow_run' && workflowRunAfterReleaseTag(trig[ev], text)) add('CI-01', 'fail', `${file}: \`workflow_run\` names the release-tag workflow (or \`"*"\`, or none, or hides its names behind YAML this check does not resolve), so it runs after every release/tag version-tag request, which is accepted only in .github/workflows/release-tag.yml at the platform release-tag template text (tools/pipeline v1.11.0)`, { noWaive: true });
        // These run with the base repo's secrets on input a PR can shape (a PR run's artifacts, a comment, a review).
        const routes = secretRoutes(wf, text);
        if (routes.length) add('CI-01', 'fail', `${file}: \`${ev}\` trigger (reachable from a pull request) and it ${routes.join('; ')}`);
        else add('CI-01', 'warn', `${file}: \`${ev}\` trigger is outside CI-01's list`);
      } else add('CI-01', 'warn', `${file}: \`${ev}\` trigger is outside CI-01's list`);
    }
    // The accepted scheduler is reported without its path: TC-PL4-3376-01 pins that no CI-01 line names it once it is accepted.
    if (events.length && !textOk && !F['CI-01'].findings.some((f) => f.file === file)) F['CI-01'].ok.push(schedulerOk ? 'the platform release-window scheduler at the template text (schedule)' : `${file}: ${events.join(', ')}`);

    // CI-02
    const jobIds = Object.keys(jobs);
    if (jobIds.length) F['CI-02'].applicable = true;
    const noTimeout = jobIds.filter((id) => isObj(jobs[id]) && !jobs[id].uses && jobs[id]['timeout-minutes'] == null);
    if (noTimeout.length) add('CI-02', 'fail', `${file}: no timeout-minutes on job(s) ${noTimeout.join(', ')}`);
    else if (jobIds.length) F['CI-02'].ok.push(`${file}: ${jobIds.length} job(s)`);

    // CI-03
    if (isDeployWorkflow(file, wf)) {
      F['CI-03'].applicable = true;
      const cc = (c) => (isObj(c) ? String(c['cancel-in-progress'] ?? 'false') : 'false');
      const wfc = wf.concurrency;
      if (wfc) {
        if (cc(wfc) === 'true') add('CI-03', 'fail', `${file}: concurrency cancels in progress (a cancelled apply leaves state locked)`);
        else F['CI-03'].ok.push(`${file}: workflow concurrency ${isObj(wfc) ? wfc.group : wfc}`);
      } else {
        // Job-level: only the jobs that deploy need it; test, e2e, verify and smoke jobs may cancel in progress.
        const deployers = deployingJobs(jobs).filter((id) => !isTemplateCallerJob(jobs[id], wf));
        // A reusable workflow's deploy job may take its concurrency from the job that calls it (the release caller).
        const callers = 'workflow_call' in trig ? callerConcurrency(file) : [];
        const viaCaller = callers.length > 0 && callers.every((c) => c.concurrency); // a cancelling one is reported below
        // Only a job that runs on no trigger of its own besides workflow_call takes the caller's concurrency.
        const onlyCalled = (id) => Object.keys(trig).every((e) => e === 'workflow_call' || !runsOnEvent(jobs[id], e));
        // No caller here (Platform commits only the reusable workflow, plan-only, FA-FR-77): the caller elsewhere sets it.
        const uncalled = deployers.filter((id) => !jobs[id].concurrency && 'workflow_call' in trig && !callers.length && onlyCalled(id));
        if (uncalled.length) add('CI-03', 'warn', `${file}: deploy job(s) ${uncalled.join(', ')} run only under workflow_call and no workflow in this repo calls them; the calling job must set concurrency`);
        const missing = deployers.filter((id) => !jobs[id].concurrency && !(viaCaller && onlyCalled(id)) && !uncalled.includes(id));
        const cancels = [...deployers.filter((id) => jobs[id].concurrency && cc(jobs[id].concurrency) === 'true'),
          ...callers.filter((c) => c.concurrency && cc(c.concurrency) === 'true').map((c) => c.where)];
        if (missing.length) add('CI-03', 'fail', `${file}: deploy job(s) without concurrency: ${missing.join(', ')}`);
        else if (cancels.length) add('CI-03', 'fail', `${file}: concurrency cancels in progress on deploy job(s) ${cancels.join(', ')}`);
        else F['CI-03'].ok.push(`${file}: job-level concurrency on deploy job(s) ${deployers.join(', ')}${viaCaller ? ` (from the caller: ${callers.map((c) => c.where).join(', ')})` : ''}`);
      }
    }

    // CI-04
    F['CI-04'].applicable = true;
    const jobsWithout = jobIds.filter((id) => isObj(jobs[id]) && jobs[id].permissions == null);
    if (wf.permissions == null && (jobsWithout.length || !jobIds.length)) add('CI-04', 'fail', `${file}: no \`permissions\` at the top level${jobIds.length ? ` or on job(s) ${jobsWithout.join(', ')}` : ''}`);
    const idTok = (p) => isObj(p) && String(p['id-token'] || '') === 'write' || p === 'write-all';
    const tokenJobs = jobIds.filter((id) => isObj(jobs[id]) && idTok(jobs[id].permissions ?? wf.permissions));
    if (events.includes('pull_request_target') && (idTok(wf.permissions) || tokenJobs.length)) {
      add('CI-04', 'fail', `${file}: a pull_request_target workflow grants \`id-token: write\` (a PR could mint an AWS token)`);
    } else if (events.includes('pull_request')) {
      if (!jobIds.length && idTok(wf.permissions)) add('CI-04', 'fail', `${file}: a pull_request workflow grants \`id-token: write\` (a PR could mint an AWS token)`);
      // A PR job may mint a token only for a read-only plan role (FA-FR-50's pull-request subject); a job whose
      // `if:` keeps it off pull_request runs is judged by its other triggers, and a reusable-workflow call never.
      for (const id of tokenJobs.filter((j) => runsOnEvent(jobs[j], 'pull_request'))) {
        const why = jobs[id].uses ? 'through a reusable-workflow call' : prTokenProblem(jobs[id]);
        if (why) add('CI-04', 'fail', `${file}: pull_request job ${id} grants \`id-token: write\` ${why} (a PR could mint an AWS token; only a read-only plan role may, FA-FR-50)`);
        else F['CI-04'].ok.push(`${file}: pull_request job ${id} mints a token only for a read-only plan role`);
      }
    }
    if (!F['CI-04'].findings.some((f) => f.file === file)) F['CI-04'].ok.push(`${file}: permissions declared`);

    // AWS-02
    const envKeys = (e) => (isObj(e) ? Object.entries(e) : []);
    // A secret in any spelling (`secretNames`, the job token included); the bare `secrets.` substring test is kept as it was.
    const secretKeyEnv = (e) => envKeys(e).filter(([k, v]) => /^AWS_(ACCESS_KEY_ID|SECRET_ACCESS_KEY|SESSION_TOKEN)$/.test(k) && (/secrets\./.test(String(v)) || secretNames(v).size > 0));
    for (const [k] of secretKeyEnv(wf.env)) { F['AWS-02'].applicable = true; add('AWS-02', 'fail', `${file}: workflow env ${k} from a secret`); }
    for (const id of jobIds) {
      const job = jobs[id];
      if (!isObj(job)) continue;
      for (const [k] of secretKeyEnv(job.env)) { F['AWS-02'].applicable = true; add('AWS-02', 'fail', `${file}: job ${id} env ${k} from a secret`); }
      for (const step of asArray(job.steps)) {
        if (!isObj(step)) continue;
        for (const [k] of secretKeyEnv(step.env)) { F['AWS-02'].applicable = true; add('AWS-02', 'fail', `${file}: job ${id} step env ${k} from a secret`); }
        if (!/^aws-actions\/configure-aws-credentials@/i.test(String(step.uses || ''))) continue;
        F['AWS-02'].applicable = true;
        const w = isObj(step.with) ? step.with : {};
        if (w['aws-access-key-id'] || w['aws-secret-access-key']) add('AWS-02', 'fail', `${file}: job ${id} passes access keys to configure-aws-credentials`);
        else if (!w['role-to-assume']) add('AWS-02', 'fail', `${file}: job ${id} configure-aws-credentials without role-to-assume`);
        else F['AWS-02'].ok.push(`${file}: job ${id} role-to-assume`);
      }
    }
  }
  if (!files.length) for (const id of Object.keys(F)) F[id].na = 'no workflows in .github/workflows';
  else {
    if (!F['CI-03'].applicable) F['CI-03'].na = 'no deploy workflow';
    if (!F['AWS-02'].applicable) F['AWS-02'].na = 'no workflow calls AWS';
    if (!F['CI-02'].applicable) F['CI-02'].na = 'no jobs';
  }
  const migrateMsg = migrateRefusalFinding(source, files, wfAt);
  if (migrateMsg) {
    delete F['CI-01'].na;
    F['CI-01'].applicable = true;
    F['CI-01'].findings.push({ file: MIGRATE_PATH_VENDORED, level: 'fail', msg: migrateMsg, waived: null });
  }
  const windowMsg = windowUnbuiltFinding(source);
  if (windowMsg) {
    delete F['CI-01'].na;
    F['CI-01'].applicable = true;
    F['CI-01'].findings.push({ file: PIPELINE_CONFIG, level: 'fail', msg: windowMsg, waived: null });
  }
  return F;
}

const PIPELINE_CONFIG = '.github/pipeline-config.json';
/** The ruled marker check (12.83.42 (B) 1): null when it holds, else why not. */
function windowMarkerMissing(source) {
  // The file's own bytes (a symlink is not the file, as in a git blob), decoded only to find ASCII lines.
  const bytes = !source.files.includes(WINDOW_PIPELINE) ? null : source.readBytes ? source.readBytes(WINDOW_PIPELINE) : null;
  if (bytes == null) return `${WINDOW_PIPELINE} is absent, or not a regular file`;
  // Each line compared without its line ending: `\r\n`, `\n` or a lone `\r` (YAML reads each as a line break).
  const lines = bytes.toString('utf8').split(/\r\n|\r|\n/).filter((l) => WINDOW_MARKER_LINE.test(l));
  if (lines.length !== 1) return `${WINDOW_PIPELINE} has ${lines.length} lines matching the capability-line grammar (\`# tools/pipeline-capabilities: <tokens>\`), not exactly one`;
  if (!lines[0].slice(lines[0].indexOf(': ') + 2).split(' ').includes(WINDOW_MARKER_TOKEN)) return `its capability line has no \`${WINDOW_MARKER_TOKEN}\``;
  return null;
}
/** The ruled gate-hash check (12.83.42 (B) 2): null when it holds, else why not. */
function windowGateMissing(source) {
  const bytes = !source.files.includes(WINDOW_GATE) ? null : source.readBytes ? source.readBytes(WINDOW_GATE) : null;
  if (bytes == null) return `${WINDOW_GATE} is absent, or not a regular file`;
  const h = crypto.createHash('sha256').update(bytes).digest('hex');
  return WINDOW_PREREQ_9_10_GATE_SHA256.includes(h) ? null : `the sha256 of ${WINDOW_GATE} (${h}) is not on WINDOW_PREREQ_9_10_GATE_SHA256`;
}
/** Why the repo's tools/pipeline is after MIGRATE_REFUSAL_AFTER, or null (fail closed; any one reason counts): its
 * vendor.lock.json names a later `tools/pipeline/vX.Y.Z` (the parsed strings and the raw text, so an escape or a broken file
 * still counts); its migrate.py sets `REFUSE_UNPARSED_ADDED` to anything but `False` (v1.12.0 ships False); its release_gate.py
 * is on WINDOW_PREREQ_9_10_GATE_SHA256 and is not v1.12.0's; a workflow has a capability token v1.12.0 does not carry; or a
 * workflow job equals, after the A11.2 refusal step, a pipeline job that first appears after v1.12.0. */
function migrateRefusalTrigger(source, files, wfAt) {
  const after = (v) => tagBefore(MIGRATE_REFUSAL_AFTER, v);
  const has = (f) => source.files.includes(f);
  if (has(VENDOR_LOCK)) {
    const text = source.read(VENDOR_LOCK);
    if (text != null) {
      const tags = [...String(text).matchAll(/tools\\?\/pipeline\\?\/v(\d+\.\d+\.\d+)/g)].map((m) => `v${m[1]}`);
      let o;
      try { o = JSON.parse(text); } catch { o = undefined; }
      // Iterative, one value at a time, so a deep or wide lock cannot overflow the stack; past 100,000 values the raw-text scan
      // above stands alone.
      const stack = [o];
      for (let n = 0; stack.length && n < 100000; n++) {
        const x = stack.pop();
        if (typeof x === 'string') { const m = /^tools\/pipeline\/(v\d+\.\d+\.\d+)$/.exec(x); if (m) tags.push(m[1]); } else if (x && typeof x === 'object') { for (const v of Object.values(x)) { if (stack.length >= 100000) break; stack.push(v); } }
      }
      const late = tags.find(after);
      if (late) return `${VENDOR_LOCK} names tools/pipeline/${late}`;
    }
  }
  if (has(MIGRATE_PATH_VENDORED)) {
    const t = source.read(MIGRATE_PATH_VENDORED);
    for (const m of String(t == null ? '' : t).matchAll(/^[ \t]*REFUSE_UNPARSED_ADDED[ \t]*(?::[^=\n]*)?=(?!=)[ \t]*([^#\n]*)/gm)) {
      if (m[1].trim() !== 'False') return `${MIGRATE_PATH_VENDORED} sets REFUSE_UNPARSED_ADDED = ${m[1].trim() || '(empty)'}`;
    }
  }
  if (has(WINDOW_GATE) && source.readBytes) {
    const b = source.readBytes(WINDOW_GATE);
    const h = b == null ? null : crypto.createHash('sha256').update(b).digest('hex');
    if (h && h !== WINDOW_GATE_V1120 && WINDOW_PREREQ_9_10_GATE_SHA256.includes(h)) return `${WINDOW_GATE} is a listed gate of a tag after v1.12.0`;
  }
  for (const f of files) {
    const t = source.read(f);
    for (const m of lf(String(t == null ? '' : t)).matchAll(/^# tools\/pipeline-capabilities:(.*)$/gm)) {
      const extra = m[1].trim().split(/\s+/).filter((k) => k && k !== WINDOW_MARKER_TOKEN);
      if (extra.length) return `${f} carries the capability token ${extra[0]}, which v1.12.0 does not`;
    }
  }
  const [x, y, z] = semver(MIGRATE_REFUSAL_AFTER);
  const refs = jobsFromTag(`v${x}.${y}.${z + 1}`);
  for (const f of files) {
    const wf = wfAt(f);
    for (const [id, job] of Object.entries(jobsOf(wf))) {
      const hit = refs.find((r) => jobDiff(withoutRefusal(job), wf, r.ref) === null);
      if (hit) return `${f} job ${id} is ${hit.tag}'s \`${hit.id}\` job`;
    }
  }
  return null;
}
/** CI-01's migrate.py refusal check (T-3763, D-830), or null. */
function migrateRefusalFinding(source, files, wfAt) {
  const why = migrateRefusalTrigger(source, files, wfAt);
  if (!why) return null;
  const head = `${MIGRATE_PATH_VENDORED}: this repo's tools/pipeline is after ${MIGRATE_REFUSAL_AFTER} (${why}), where migrate.py refuses an unparsed added migration (PL-147, \`REFUSE_UNPARSED_ADDED = True\`; platform T-3763, D-830)`;
  const bytes = source.files.includes(MIGRATE_PATH_VENDORED) && source.readBytes ? source.readBytes(MIGRATE_PATH_VENDORED) : null;
  if (bytes == null) return `${head}, but ${MIGRATE_PATH_VENDORED} is absent, or not a regular file. Copy the tag's migrate.py byte for byte; no waiver covers it`;
  const h = crypto.createHash('sha256').update(bytes).digest('hex');
  if (MIGRATE_REFUSAL_SHA256.includes(h)) return null;
  return `${head}, but its sha256 (${h}) is not on MIGRATE_REFUSAL_SHA256. Copy the tag's migrate.py byte for byte; if it is already the tag's file, the tag's value may not be on the list yet (platform relays it in the tag's adoption relay and a reviewed claude PR adds it). No waiver covers it`;
}
/** CI-01's release-window stopgap for a repo (the source at the commit checked), or null. */
function windowUnbuiltFinding(source) {
  const text = source.files.includes(PIPELINE_CONFIG) ? source.read(PIPELINE_CONFIG) : null;
  if (text == null) return null;
  let o;
  try { o = JSON.parse(text); } catch { o = undefined; }
  let keys;
  let unread = false;
  if (isObj(o)) {
    keys = [];
    if (Object.prototype.hasOwnProperty.call(o, 'release_window') && o.release_window !== false && o.release_window !== null) keys.push('`release_window`');
    if (o.verify_release === true) keys.push('`verify_release: true`');
  } else {
    // Not a JSON object: fail closed when it names either key.
    keys = ['release_window', 'verify_release'].filter((k) => text.includes(k)).map((k) => `\`${k}\``);
    unread = true;
  }
  if (!keys.length) return null;
  const why = [['marker', windowMarkerMissing(source)], ['gate-sha256', windowGateMissing(source)]].filter(([, w]) => w);
  if (!why.length) return null;
  return `${PIPELINE_CONFIG}: ${unread ? 'is not a readable JSON object and names' : 'sets'} ${keys.join(' and ')}, but tools/pipeline v1.11.0's \`settings\` opens the release window `
    + 'with no working verification (platform B-157: `verify_release: true` is only read as a flag) and no rollback (B-158: every rollback ends `rollback-failed`), '
    + `and this repo does not show T-3720's items 9 and 10 as platform spec 12.83.42 rules (missing: ${why.map(([k]) => k).join(', ')}; ${why.map(([, w]) => w).join('; ')}). `
    + `Re-vendor a tools/pipeline tag that carries \`${WINDOW_MARKER_TOKEN}\` (\`vendor.py vendor\`); if the repo already has one, that tag's release_gate.py value may not be on the list yet `
    + "(it is added from platform's adoption relay by a reviewed claude PR). Or remove the key; no waiver covers it";
}

// ------------------------------------------------------------------ Terraform rules

const STATEFUL = new Set([
  'aws_db_instance', 'aws_rds_cluster', 'aws_dynamodb_table', 'aws_s3_bucket', 'aws_efs_file_system',
  'aws_cognito_user_pool', 'aws_kms_key', 'aws_elasticache_replication_group', 'aws_elasticache_cluster',
  'aws_opensearch_domain', 'aws_elasticsearch_domain', 'aws_docdb_cluster', 'aws_neptune_cluster',
  'aws_redshift_cluster', 'aws_backup_vault', 'aws_secretsmanager_secret',
]);
const SECRET_NAME = /(password|passwd|secret|token|api[_-]?key|private[_-]?key|access[_-]?key|credential)/i;
const SECRET_EXPR = /(password|passwd|token|secret_string|random_password|private_key)/i;
const NOT_ROOT_DIR = /(^|\/)(modules?|examples?|tests?|fixtures|\.terraform)(\/|$)/;

function checkTerraform(source, workflowTexts, opts = {}) {
  const tfFiles = source.files.filter((f) => /\.tf$/.test(f) && !/(^|\/)\.terraform\//.test(f));
  const F = Object.fromEntries(['IAC-01', 'IAC-03', 'IAC-04', 'SEC-02'].map((id) => [id, { findings: [], ok: [], applicable: tfFiles.length > 0 }]));
  const rootDirs = []; // every Terraform root IAC-01 judges, whatever its backend (read by CI-17)
  Object.defineProperty(F, 'roots', { value: rootDirs, enumerable: false });
  // IAC-03 applies to any repo that tracks state or plan files, Terraform or not.
  const stateFiles = source.files.filter((f) => /\.(tfstate|tfstate\.backup|tfplan)$/.test(f) || /(^|\/)terraform\.tfstate\.d\//.test(f));
  for (const f of stateFiles) F['IAC-03'].findings.push({ file: f, level: 'fail', msg: `${f}: ${source.kind === 'git' ? 'tracked in git' : 'present in the tree (not a git checkout)'}` });
  if (stateFiles.length) F['IAC-03'].applicable = true;
  if (!tfFiles.length) {
    for (const id of ['IAC-01', 'IAC-04', 'SEC-02']) F[id].na = 'no Terraform files';
    if (!stateFiles.length) F['IAC-03'].na = 'no Terraform files';
    return F;
  }
  if (source.prefetch) source.prefetch([...tfFiles, '.gitignore']);

  // IAC-03: .gitignore patterns.
  const gi = (source.read('.gitignore') || '').split(/\r?\n/).map((l) => l.trim());
  const ignores = (ext) => gi.some((l) => l === `*${ext}` || l === `**/*${ext}` || l === `*${ext}*` || l === `**/*${ext}*`);
  const missing = ['.tfstate', '.tfplan'].filter((e) => !ignores(e));
  if (missing.length) F['IAC-03'].findings.push({ file: '.gitignore', level: 'warn', msg: `.gitignore lacks ${missing.map((e) => `*${e}`).join(' and ')}` });
  else F['IAC-03'].ok.push('.gitignore lists *.tfstate and *.tfplan');
  if (!stateFiles.length) F['IAC-03'].ok.push('no state or plan files tracked');

  const parsed = [];
  for (const file of tfFiles) {
    const raw = source.read(file);
    if (raw == null) continue;
    const clean = stripHclComments(raw);
    parsed.push({ file, raw, waive: waiversIn(raw), blocks: hclBlocks(clean) });
  }
  const add = (id, p, level, msg) => F[id].findings.push({ file: p.file, level, msg, waived: p.waive[id] });
  for (const p of parsed) for (const id of malformedWaivers(p.raw)) if (F[id]) F[id].findings.push({ file: p.file, level: 'fail', msg: `${p.file}: \`standards-waive: ${id}\` names no decision id (a waiver must cite one)` });

  // IAC-01: roots and their backends.
  const byDir = new Map();
  for (const p of parsed) {
    const dir = path.posix.dirname(p.file);
    if (!byDir.has(dir)) byDir.set(dir, []);
    byDir.get(dir).push(p);
  }
  const lockHint = source.files.filter((f) => /\.tfbackend$|backend[^/]*\.(hcl|tfvars)\.example$|backend\.hcl\.example$/.test(f))
    .some((f) => /dynamodb_table|use_lockfile\s*=\s*true/.test(source.read(f) || ''));
  let roots = 0;
  for (const [dir, ps] of byDir) {
    const tfBlocks = ps.flatMap((p) => p.blocks.filter((b) => b.type === 'terraform').map((b) => ({ p, b, inner: hclBlocks(b.body) })));
    const backends = tfBlocks.flatMap(({ p, inner }) => inner.filter((x) => x.type === 'backend' || x.type === 'cloud').map((x) => ({ p, x })));
    const hasProvider = ps.some((p) => p.blocks.some((b) => b.type === 'provider'));
    if (!backends.length && (!hasProvider || NOT_ROOT_DIR.test(dir))) continue;
    roots++;
    const where = dir === '.' ? '(repo root)' : dir;
    rootDirs.push(where);
    if (!backends.length) { add('IAC-01', ps[0], 'fail', `${where}: root with no backend (local state)`); continue; }
    const { p, x } = backends[0];
    const kind = x.type === 'cloud' ? 'cloud' : x.labels[0];
    const attrs = hclAttrs(x.body);
    if (kind === 'cloud' || kind === 'remote') F['IAC-01'].ok.push(`${where}: ${kind} backend`);
    else if (kind === 'local') add('IAC-01', p, 'fail', `${where}: backend "local"`);
    else if (kind === 's3') {
      if (attrs.has('dynamodb_table') || /^true$/.test(attrs.get('use_lockfile') || '')) F['IAC-01'].ok.push(`${where}: s3 backend with locking`);
      else if (!attrs.has('bucket')) {
        if (lockHint) F['IAC-01'].ok.push(`${where}: partial s3 backend; a committed backend example sets locking`);
        else add('IAC-01', p, 'warn', `${where}: partial s3 backend (values at init); locking cannot be seen: commit a backend.hcl.example with dynamodb_table or use_lockfile`);
      } else add('IAC-01', p, 'fail', `${where}: s3 backend without dynamodb_table or use_lockfile = true`);
    } else if (['gcs', 'azurerm', 'consul', 'pg', 'kubernetes'].includes(kind)) F['IAC-01'].ok.push(`${where}: ${kind} backend (native locking)`);
    else add('IAC-01', p, 'warn', `${where}: backend "${kind}" not recognised`);
  }
  if (!roots) F['IAC-01'].na = 'no Terraform root (only modules)';

  // IAC-04: stateful resources.
  const guardFile = source.files.find((f) => /destroy[-_]?guard/i.test(path.posix.basename(f)) && !/(^|\/)(tests?|__tests__)\/|(^|\/)test_|\.test\./.test(f));
  // A workflow guard: one that reads `terraform show -json` and names deletes (the non-template route, a text heuristic),
  // or a `release/prod/*` workflow that CI-01 matched exactly against the release-request template (CI-08: the approved
  // change hash covers every delete and replace). A mention of `release_gate.py compare` is not the template.
  const guardWf = workflowTexts.some((t) => /terraform\s+show\s+-json/.test(t) && /delete/.test(t));
  const templateGuard = (opts.templateProdGuard || [])[0];
  const unprotected = [];
  let stateful = 0;
  for (const p of parsed) {
    for (const b of p.blocks) {
      if (b.type !== 'resource' || !STATEFUL.has(b.labels[0])) continue;
      stateful++;
      const lc = hclBlocks(b.body).find((x) => x.type === 'lifecycle');
      const ok = lc && /^true$/.test(hclAttrs(lc.body).get('prevent_destroy') || '');
      if (!ok) unprotected.push({ p, addr: `${b.labels[0]}.${b.labels[1]}`, line: b.line });
    }
  }
  if (!stateful) F['IAC-04'].na = 'no stateful resource types';
  else if (!unprotected.length) F['IAC-04'].ok.push(`${stateful} stateful resource(s), all prevent_destroy`);
  else if (guardFile || guardWf || templateGuard) F['IAC-04'].ok.push(`${unprotected.length} of ${stateful} stateful resource(s) without prevent_destroy, covered by a destroy guard (${guardFile || (guardWf ? 'workflow reads terraform show -json' : `the release-request template's approved change hash on prod, CI-08: ${templateGuard}`)})`);
  else for (const u of unprotected) add('IAC-04', u.p, 'warn', `${u.p.file}:${u.line} ${u.addr} has no prevent_destroy and the repo has no destroy guard`);

  // SEC-02: plaintext secrets.
  for (const p of parsed) {
    for (const b of p.blocks) {
      if (b.type === 'variable') {
        const a = hclAttrs(b.body);
        const def = a.get('default');
        const literal = def && /^"(?!\s*")[^"$]+"$/.test(def) && !/^"\s*"$/.test(def);
        if (literal && (SECRET_NAME.test(b.labels[0]) || /^true$/.test(a.get('sensitive') || ''))) add('SEC-02', p, 'warn', `${p.file}:${b.line} variable "${b.labels[0]}" has a literal default`);
      } else if (b.type === 'resource' && b.labels[0] === 'aws_ssm_parameter') {
        const a = hclAttrs(b.body);
        const v = a.get('value') || '';
        const type = (a.get('type') || '').replace(/"/g, '');
        const lc = hclBlocks(b.body).find((x) => x.type === 'lifecycle');
        const placeholder = lc && /\bvalue\b/.test(hclAttrs(lc.body).get('ignore_changes') || '');
        if (placeholder && /^"[^"$]+"$/.test(v)) continue; // a placeholder the pipeline overwrites out of band
        if (/^"[^"$]+"$/.test(v) && (type === 'SecureString' || SECRET_NAME.test(b.labels[1] + (a.get('name') || '')))) add('SEC-02', p, 'warn', `${p.file}:${b.line} aws_ssm_parameter.${b.labels[1]} holds a literal secret value`);
        else if (v && SECRET_EXPR.test(v)) add('SEC-02', p, 'warn', `${p.file}:${b.line} aws_ssm_parameter.${b.labels[1]} value carries a secret into state`);
      }
    }
  }
  if (!F['SEC-02'].findings.length) F['SEC-02'].ok.push('no literal secret defaults or SSM secret values');
  return F;
}

// ------------------------------------------------------------------ CLOUD-06 network allowlist

const BUILD_FILE = /(^|\/)(Dockerfile[^/]*|Makefile|[^/]+\.mk|[^/]+\.(sh|bash)|package\.json|requirements[^/]*\.txt)$/;
const SKIP_BUILD = /(^|\/)(tests?|__tests__|fixtures|node_modules|vendor)\//;
const FETCH = /\b(curl|wget|Invoke-WebRequest|iwr|aria2c|git\s+clone|pip3?\s+install|npm\s+(?:i|install)|fetch)\b|^\s*ADD\s/i;
const URL_HOST = /https?:\/\/([^/\s"'`)<>]+)/g;

function hostAllowed(host, list) {
  const h = host.toLowerCase().replace(/:\d+$/, '');
  return list.some((e) => (e.startsWith('*.') ? h.endsWith(e.slice(1)) || h === e.slice(2) : h === e));
}

function checkAllowlist(source, allowlistPath) {
  const F = { 'CLOUD-06': { findings: [], ok: [], applicable: false } };
  const text = source.read(allowlistPath);
  // No file is a finding, not n/a (D-14, A-140): no fleet repo had the file, so the rule applied to nothing. Without a
  // list nothing can FAIL, so this WARNs, names the file to create and lists the hosts the build files fetch from today.
  const absent = text == null;
  F['CLOUD-06'].applicable = true;
  const list = absent ? [] : text.split(/\r?\n/).map((l) => l.replace(/#.*/, '').trim().toLowerCase()).filter(Boolean);
  const files = source.files.filter((f) => BUILD_FILE.test(f) && !SKIP_BUILD.test(f));
  if (source.prefetch) source.prefetch(files);
  const seen = new Set();
  let fetches = 0;
  for (const file of files) {
    const body = source.read(file);
    if (body == null) continue;
    const waive = waiversIn(body);
    for (const id of malformedWaivers(body)) if (id === 'CLOUD-06') F['CLOUD-06'].findings.push({ file, level: 'fail', msg: `${file}: \`standards-waive: ${id}\` names no valid decision id (a waiver must cite one)` });
    body.split(/\r?\n/).forEach((line, k) => {
      if (/^\s*#/.test(line) || !FETCH.test(line)) return;
      for (const m of line.matchAll(URL_HOST)) {
        const host = m[1];
        if (/[$%{}]/.test(host) || /^(localhost|127\.0\.0\.1|0\.0\.0\.0)(:\d+)?$/i.test(host)) continue;
        fetches++;
        seen.add(host.toLowerCase().replace(/:\d+$/, ''));
        if (!absent && !hostAllowed(host, list)) F['CLOUD-06'].findings.push({ file, level: 'fail', msg: `${file}:${k + 1} fetches from ${host}, which ${allowlistPath} does not list`, waived: waive['CLOUD-06'] });
      }
    });
  }
  if (absent) {
    const hosts = [...seen].sort();
    const shown = hosts.length > 10 ? `${hosts.slice(0, 10).join(', ')} and ${hosts.length - 10} more` : hosts.join(', ');
    // A malformed waiver found above stays a fail of its own; the missing file is never waivable (no file carries it).
    F['CLOUD-06'].findings.push({ file: allowlistPath, level: 'warn', msg: `no ${allowlistPath}: create it (one host per line, \`*.\` wildcards allowed) with the hosts of the environment's Custom allowlist; `
      + `${fetches} build-time fetch(es) in ${files.length} build file(s) cannot be judged until it exists${hosts.length ? ` (hosts fetched: ${shown})` : ''}` });
    return F;
  }
  if (!F['CLOUD-06'].findings.length) F['CLOUD-06'].ok.push(`${fetches} build-time fetch(es) in ${files.length} build file(s), all on the allowlist (${list.length} host(s))`);
  return F;
}

// ------------------------------------------------------------------ CI-17 a deployable repo has a release workflow

// CI-17 (FL-6 and Q-9, the decisions behind CI-05 and CI-15; FL-31, owner 2026-11-25: nothing deterministic is left to an
// agent noticing): a repo that holds something deployable has a release workflow. What counts as deployable and as a
// release workflow is written out in docs/standards/ci-cd.md CI-17; keep the two in step. The rule reads no waiver: no
// single file owns the finding. It reports WARN, never FAIL, until a later standards PR raises it. (CI-16, the migration rule, is not here: platform spec 12.81.14 defines it.)
//
// A release step is narrower than CI-03's deploy step: no secret or parameter write, no destroy, no `aws s3 cp`, and no
// deploy-like workflow name. A workflow that only places secrets must not clear this rule.
const RELEASE_STEP = /\b(terraform|tofu)(\s+-\S+)*\s+apply\b|\baws\s+s3\s+sync\b|\baws\s+lambda\s+update-|\baws\s+cloudfront\s+create-invalidation\b|\baws\s+ecs\s+update-service\b/;
// The platform release pipeline, vendored (`./.github/workflows/terraform-pipeline.yml`) or called in another repo.
const PLATFORM_PIPELINE = /(^|\/)\.github\/workflows\/terraform-pipeline\.ya?ml(@\S+)?$/;
const ENV_CONFIG = /(^|\/)\.github\/pipeline-config\.json$|\.tfvars(\.json)?$|(^|\/)(envs|environments)\/[^/]+\/[^/]+$/;
const DOCKERFILE = /(^|\/)Dockerfile[^/]*$/;

/** Every workflow file, and those the YAML reader can parse. An unreadable one (CI-01 fails it) proves nothing here. */
function readWorkflows(source) {
  const files = source.files.filter((f) => /^\.github\/workflows\/[^/]+\.ya?ml$/.test(f));
  if (source.prefetch) source.prefetch(files);
  const parsed = [];
  for (const file of files) {
    const text = source.read(file);
    if (text == null || /[\u0000�]/.test(text)) continue;
    let wf;
    try { wf = parseYaml(text); } catch { continue; }
    if (isObj(wf)) parsed.push({ file, wf });
  }
  return { files, parsed };
}

/** A step's `run` text as the commands it runs: backslash-continued lines joined, whole-line `#` comments and the text
 * after ` #` on a line dropped, and a line that is only an `echo` or `printf` dropped (words in a message are not a
 * command). Cutting at ` #` inside a quoted string can only hide text, never add a match. */
const commandLines = (run) => String(run || '').replace(/\\\n/g, ' ').split('\n').map((l) => l.replace(/(^|\s)#.*$/, '').trim())
  .filter((l) => l && !(/^(echo|printf)\b/.test(l) && !/&&|\|\||;/.test(l))).join('\n');
/** `if: false` (or `${{ false }}`): the job or step never runs. Any other condition counts as running. */
const neverRuns = (x) => /^(\$\{\{\s*)?false(\s*\}\})?$/.test(String(x.if ?? '').trim());

/** Why `wf` carries the platform release pipeline, or null (claude PR 182). It carries it when a job of its own holds the
 * pipeline's steps (the request gate `release_gate.py request`, or a step named like a release step of a template text with
 * the window chain), when a job calls `terraform-pipeline.yml`, or when a job calls, at any depth, a workflow of this repo
 * that does. A call into this repo (a `./` path, or this repo's slug at any ref) that cannot be read counts as carrying it:
 * the check cannot rule the pipeline out, so it fails closed. A call into another repository is not followed. */
const PIPELINE_STEP_NAMES = new Set(['Release gate', 'Release outcome (window run)', 'Record that the apply starts', 'Approval guard', 'Window check']);
const holdsPipelineSteps = (w) => Object.values(jobsOf(w)).some((j) => isObj(j) && asArray(j.steps).some((s) => isObj(s)
  && (/release_gate\.py\s+request\b/.test(String(s.run || '')) || PIPELINE_STEP_NAMES.has(String(s.name || '')))));
const SAME_REPO_CALL = (uses, slug) => /^\.\//.test(String(uses || ''))
  || (!!slug && String(uses || '').toLowerCase().startsWith(`${String(slug).toLowerCase()}/.github/workflows/`));
function carriesPipeline(wf, wfAt, slug, seen = new Set()) {
  if (holdsPipelineSteps(wf)) return 'it holds the platform release pipeline\'s steps';
  for (const [id, j] of Object.entries(jobsOf(wf))) {
    if (!isObj(j) || !j.uses) continue;
    if (PLATFORM_PIPELINE.test(String(j.uses))) return `job ${id} calls the platform release pipeline (\`${j.uses}\`)`;
    if (!SAME_REPO_CALL(j.uses, slug)) continue;
    const callee = calledWorkflow(j.uses, slug);
    const cwf = callee && wfAt && wfAt(callee);
    if (!isObj(cwf)) return `job ${id} calls \`${j.uses}\`, a workflow of this repo the check cannot read (so it cannot rule out the platform release pipeline)`;
    if (seen.has(callee)) continue;
    seen.add(callee);
    const why = carriesPipeline(cwf, wfAt, slug, seen);
    if (why) return `job ${id} calls \`${callee}\`, which carries the platform release pipeline (${why})`;
  }
  return null;
}

/** The ids of a workflow's jobs that release: a step that can run holds a release step, or the job calls the platform pipeline. */
function releaseJobs(wf) {
  return Object.entries(jobsOf(wf)).filter(([, job]) => isObj(job) && !neverRuns(job) && (job.uses
    ? PLATFORM_PIPELINE.test(String(job.uses))
    : asArray(job.steps).some((s) => isObj(s) && !neverRuns(s) && RELEASE_STEP.test(commandLines(s.run))))).map(([id]) => id);
}

function checkRelease(source, { slug = null, roots = [] } = {}) {
  const F = { 'CI-17': { findings: [], ok: [], applicable: false } };
  const dockerfiles = source.files.filter((f) => DOCKERFILE.test(f) && !SKIP_BUILD.test(f) && !/(^|\/)\.devcontainer\//.test(f));
  const envConfig = source.files.find((f) => ENV_CONFIG.test(f) && !SKIP_BUILD.test(f));
  const deployable = [...roots.map((r) => `Terraform root ${r}`), ...(envConfig ? dockerfiles.map((d) => `container image ${d} (environment config ${envConfig})`) : [])];
  if (!deployable.length) {
    F['CI-17'].na = 'nothing deployable: no Terraform root, and no Dockerfile with an environment config (`.github/pipeline-config.json`, a `.tfvars` file, or a file under `envs/<env>/` or `environments/<env>/`)';
    return F;
  }
  F['CI-17'].applicable = true;
  const shown = deployable.length > 5 ? `${deployable.slice(0, 5).join(', ')} and ${deployable.length - 5} more` : deployable.join(', ');
  const { files, parsed } = readWorkflows(source);
  const release = parsed.map((w) => ({ ...w, ids: releaseJobs(w.wf) })).filter((w) => w.ids.length);
  if (!release.length) {
    // Introduced at WARN by the fleet coordinator (audit 2026-11-25), pending the owner's decision on how standing fails are
    // treated; a later standards PR raises it to FAIL. FL-31 backs the rule, not the level. Until then no repo fails the run on it.
    F['CI-17'].findings.push({ file: '.github/workflows', level: 'warn', msg: `${shown} ${deployable.length > 1 ? 'are' : 'is'} deployable and the repo has no release workflow: `
      + 'looked in .github/workflows for a workflow that runs a release step (`terraform apply`, `aws s3 sync`, `aws lambda update-*`, `aws cloudfront create-invalidation`, `aws ecs update-service`) or calls terraform-pipeline.yml; '
      + `found ${files.length ? `${files.map((f) => path.posix.basename(f)).join(', ')}, none of which does` : 'no workflow files'}` });
    return F;
  }
  // A release workflow something can start: a releasing job runs on a trigger of the file's own, or another workflow of
  // this repo calls the file. A reusable workflow nobody here calls starts nothing (CI-03 WARNs for the same case).
  const called = new Set(parsed.flatMap(({ file, wf }) => Object.values(jobsOf(wf)).filter(isObj).map((j) => calledWorkflow(j.uses, slug)).filter((c) => c && c !== file)));
  const startable = release.filter(({ file, wf, ids }) => called.has(file)
    || ids.some((id) => Object.keys(triggers(wf)).some((e) => e !== 'workflow_call' && runsOnEvent(jobsOf(wf)[id], e))));
  if (!startable.length) {
    F['CI-17'].findings.push({ file: release[0].file, level: 'warn', msg: `${release.map((w) => w.file).join(', ')}: the only release workflow(s) run under workflow_call alone and no workflow in this repo calls them, so nothing here can start a release of ${shown}` });
  } else F['CI-17'].ok.push(`release workflow(s): ${startable.map((w) => w.file).join(', ')}`, `deployable: ${shown}`);
  return F;
}

// ------------------------------------------------------------------ assemble

function cap(list) { return list.length > MAX_EVIDENCE ? [...list.slice(0, MAX_EVIDENCE), `+${list.length - MAX_EVIDENCE} more`] : list; }

function toResult(id, f) {
  if (!f) return { id, status: 'n/a', evidence: ['not checked'] };
  if (f.na) return { id, status: 'n/a', evidence: [f.na] };
  const fails = f.findings.filter((x) => x.level === 'fail' && !x.waived);
  const waived = f.findings.filter((x) => x.waived)
    .map((x) => ({ ...x, msg: `${x.msg} (waived by ${x.waived}: the reviewer verifies the decision)` }));
  const warns = f.findings.filter((x) => x.level === 'warn' && !x.waived);
  const by = [...new Set(waived.map((x) => x.waived))];
  if (fails.length) return { id, status: 'fail', evidence: cap([...fails, ...waived, ...warns].map((x) => x.msg)) };
  if (waived.length) return { id, status: 'waived', waived_by: by, evidence: cap([...waived, ...warns].map((x) => x.msg)) };
  if (warns.length) return { id, status: 'warn', evidence: cap(warns.map((x) => x.msg)) };
  return { id, status: 'pass', evidence: cap(f.ok.length ? f.ok : ['no findings']) };
}

function summarize(repoName, results) {
  const by = (s) => results.filter((r) => r.status === s).map((r) => r.id);
  const fail = by('fail'); const warn = by('warn'); const waived = by('waived');
  return `standards-check ${repoName}: ${by('pass').length} pass, ${fail.length} fail${fail.length ? ` (${fail.join(', ')})` : ''}, `
    + `${waived.length ? `${waived.length} waived (${waived.join(', ')}), ` : ''}`
    + `${warn.length} warn${warn.length ? ` (${warn.join(', ')})` : ''}, ${by('n/a').length} n/a`;
}

/** Run every rule over a file source. Returns {repo, checked_at, results, summary, exitCode}. */
function runChecks(source, { repo = '.', allowlist = DEFAULT_ALLOWLIST, now = new Date(), slug } = {}) {
  const wf = checkWorkflows(source, { slug: slug || source.slug || null });
  const workflowTexts = source.files.filter((f) => /^\.github\/workflows\/[^/]+\.ya?ml$/.test(f)).map((f) => source.read(f) || '');
  const tf = checkTerraform(source, workflowTexts, { templateProdGuard: wf.templateProdGuard });
  const net = checkAllowlist(source, allowlist);
  const rel = checkRelease(source, { slug: slug || source.slug || null, roots: tf.roots });
  const all = { ...wf, ...tf, ...net, ...rel };
  const results = RULES.map((id) => toResult(id, all[id]));
  const name = path.basename(path.resolve(repo));
  const summary = summarize(name, results);
  return {
    repo: path.resolve(repo), checked_at: now.toISOString(), results, summary,
    exitCode: results.some((r) => r.status === 'fail') ? EXIT.FAIL : EXIT.PASS,
  };
}

function main(argv = process.argv.slice(2)) {
  const { parseArgs } = require('node:util');
  let values;
  const usageOut = (msg) => {
    process.stderr.write(`${msg}\n\n${USAGE}\n`);
    process.stdout.write(JSON.stringify({ ok: false, check: CHECK, status: 'usage', summary: msg, exitCode: EXIT.USAGE }) + '\n');
    process.exit(EXIT.USAGE);
  };
  try {
    ({ values } = parseArgs({ args: argv, options: {
      help: { type: 'boolean', short: 'h' }, repo: { type: 'string' }, ref: { type: 'string' },
      allowlist: { type: 'string' }, format: { type: 'string' }, out: { type: 'string' }, slug: { type: 'string' },
    }, strict: true, allowPositionals: false }));
  } catch (e) { return usageOut(e.message); }
  if (values.help) { process.stdout.write(USAGE.trim() + '\n'); process.exit(EXIT.PASS); }
  const format = values.format || 'json';
  if (!['json', 'summary'].includes(format)) return usageOut(`--format must be json or summary, not ${format}`);
  const repo = values.repo || '.';
  let result;
  try {
    const source = openSource(repo, values.ref);
    result = runChecks(source, { repo, allowlist: values.allowlist || DEFAULT_ALLOWLIST, slug: values.slug });
  } catch (e) {
    const exitCode = e instanceof CheckError ? e.exitCode : EXIT.NOT_RUN;
    if (exitCode === EXIT.USAGE) return usageOut(e.message);
    const summary = `standards-check ${path.basename(path.resolve(repo))}: not run (${e.message})`;
    process.stderr.write(`${summary}\n`);
    process.stdout.write(format === 'summary' ? `${summary}\n` : JSON.stringify({ ok: false, check: CHECK, status: 'not_run', repo: path.resolve(repo), summary, exitCode }) + '\n');
    process.exit(exitCode);
  }
  const anyWaived = result.results.some((r) => r.status === 'waived');
  const full = { ok: result.exitCode === EXIT.PASS, check: CHECK, status: result.exitCode !== EXIT.PASS ? 'fail' : (anyWaived ? 'waived' : 'pass'), ...result };
  if (values.out) {
    fs.mkdirSync(values.out, { recursive: true });
    fs.writeFileSync(path.join(values.out, `${CHECK}.json`), JSON.stringify(full, null, 2) + '\n');
  }
  process.stderr.write(`${result.summary}\n`);
  process.stdout.write(format === 'summary' ? `${result.summary}\n` : JSON.stringify(full) + '\n');
  process.exit(result.exitCode);
}

if (require.main === module) main();

module.exports = {
  RULES, parseYaml, stripComment, secretsInExpressions, secretNames, splitKey, parseFlow, stripHclComments, hclBlocks, hclAttrs, waiversIn, triggers,
  malformedWaivers, parseWaivers, WAIVABLE_KINDS, pathGatedJobs, isDeployWorkflow, deploysStagingOrProd, deployingJobs, secretRoutes, hostAllowed, checkWorkflows, checkTerraform, checkAllowlist, checkRelease, releaseJobs, runChecks, summarize,
  memSource, fsSource, openSource, gitRefSource, runsOnEvent, calledWorkflow, isRefCleanup, sameStep, templates,
  TEMPLATE_VARIANTS, SUITE_VARIANTS, CALLER_VARIANTS, ACCEPTED_TEMPLATE_TAGS, WINDOW_PREREQ_9_10_GATE_SHA256, MIGRATE_REFUSAL_AFTER, MIGRATE_REFUSAL_SHA256, WINDOW_GATE_V1120, jobsFromTag, isTemplateCallerJob,
};
