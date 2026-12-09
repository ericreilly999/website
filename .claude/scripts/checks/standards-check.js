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
  return { kind: git ? 'git' : 'files', files: Object.keys(map).sort(), read: (p) => (p in map ? lf(map[p]) : null), readRaw: (p) => (p in map ? String(map[p]) : null) };
}

function fsSource(dir) {
  const readRaw = (p) => { try { return fs.readFileSync(path.join(dir, p), 'utf8'); } catch { return null; } };
  return { kind: 'files', files: walk(dir, { skipDirs: SKIP_DIRS }), read: (p) => lf(readRaw(p)), readRaw };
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
  return { kind: 'git', files, read: (p) => lf(readRaw(p)), readRaw };
}

/** Files committed at `ref`, read in one `git cat-file --batch` call when first needed. */
function gitRefSource(dir, ref) {
  let files;
  try { files = gitOut(dir, ['ls-tree', '-r', '-z', '--name-only', ref]).toString().split('\0').filter(Boolean).sort(); } catch (e) {
    throw new CheckError(`cannot list ${ref} in ${dir}: ${String(e.stderr || e.message).trim().split('\n')[0]}`, EXIT.NOT_RUN);
  }
  const cache = new Map();
  const rawCache = new Map(); // the same blobs before line-ending normalisation (the ASCII check of the gated form reads them)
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
        rawCache.set(p, buf.slice(at, at + size).toString('utf8'));
        cache.set(p, lf(rawCache.get(p)));
        at += size + 1;
      }
    },
    read(p) { if (!cache.has(p)) this.prefetch([p]); return cache.get(p); },
    readRaw(p) { if (!rawCache.has(p)) this.prefetch([p]); return rawCache.has(p) ? rawCache.get(p) : null; },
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

// ---- Release-request branches (FL-19 B, FL-20 B, owner 2026-10-24; platform spec pl1 v1.6.0 FA-FR-72 to FA-FR-77, v1.8.2 FA-FR-78 to FA-FR-84; reference tools/pipeline/v1.3.0; v1.6.1, v1.6.0, v1.3.1, v1.2.3, v1.2.2, v1.2.1, v1.2.0 and v1.1.2 are also accepted)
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
// steps be absent, except 'Card check', 'Release record check' and 'Anchor check', which a version that holds them requires unchanged (OWNER_STEP_NAMES). Pinned by test fixtures copied from the tags. The `current` variant stays v1.3.0.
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
const TEMPLATE_VARIANTS = { current: 'terraform-pipeline.yml', v161: 'terraform-pipeline.v1.6.1.yml', v123: 'terraform-pipeline.v1.2.3.yml', v122: 'terraform-pipeline.v1.2.2.yml', v112: 'terraform-pipeline.v1.1.2.yml' };
const SUITE_VARIANTS = { current: 'dev-integration-suite.yml', v161: 'dev-integration-suite.yml', v123: 'dev-integration-suite.v1.2.3.yml', v122: 'dev-integration-suite.v1.2.2.yml', v112: 'dev-integration-suite.v1.2.2.yml' };
const ACCEPTED_TEMPLATE_TAGS = { 'v1.6.1': 'v161', 'v1.6.0': 'v161', 'v1.3.1': 'current', 'v1.3.0': 'current', 'v1.2.3': 'v123', 'v1.2.2': 'v122', 'v1.2.1': 'v122', 'v1.2.0': 'v122', 'v1.1.2': 'v112' };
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
const OWNER_STEP_NAMES = ['Card check', 'Release record check', 'Anchor check'];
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
  const caller = read('terraform-release.yml');
  const release = asArray(jobsOf(pipe).release && jobsOf(pipe).release.steps);
  const guard = asArray(jobsOf(suite).guard && jobsOf(suite).guard.steps);
  const at = (steps, re) => steps.findIndex((s) => isObj(s) && re.test(String(s.run || '')));
  const T = {
    release, guard, releaseJob: jobsOf(pipe).release, guardJob: jobsOf(suite).guard, callerJob: jobsOf(caller).release,
    // tools/pipeline v1.1.0 (FA-FR-78, FA-FR-80): the `settings`, `build` and `smoke` jobs, compared whole (T-519 RC-4), and
    // the release job's download, `build-check` and `publish` steps, which an adopting repo must carry unchanged.
    whole: { settings: jobsOf(pipe).settings, build: jobsOf(pipe).build, smoke: jobsOf(pipe).smoke },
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
      for (const k of Object.keys(T.whole)) if (!isObj(jobsOf(u.wf)[k])) out.push(`${u.file || 'the workflow'} has no \`${k}\` job (the template's ${k} job is part of the release pipeline, FA-FR-78, FA-FR-80)`);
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
    // v1.1.0: the `settings`, `build` and `smoke` jobs are template text, accepted only when equal to it whole (T-519 RC-4).
    if (u.id in T.whole && isObj(T.whole[u.id])) {
      const why = jobDiff(u.job, u.wf, T.whole[u.id]);
      if (why) out.push(`${u.where}: is not the platform template's \`${u.id}\` job, compared whole (every key but name, each step's text, id, env, with and if:, the job permissions): ${why}`);
      continue;
    }
    const found = prefixFindings(u.where, asArray(u.job.steps), T.release, gates);
    out.push(...found);
    overrides(u, T.releaseJob);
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
 * expression that never closes or holds a double quote (not an expression form GitHub accepts; fail closed). */
function exprBodies(s) {
  const out = []; let bad = false; let i = 0;
  while ((i = s.indexOf('${{', i)) >= 0) {
    let j = i + 3; let q = false; let end = -1;
    for (; j < s.length; j++) {
      const c = s[j];
      if (c === "'") q = !q;
      else if (!q && c === '}' && s[j + 1] === '}') { end = j; break; }
    }
    if (end < 0) { out.push(s.slice(i + 3)); bad = true; break; }
    const body = s.slice(i + 3, end);
    if (body.includes('"')) bad = true;
    out.push(body); i = end + 2;
  }
  return { bodies: out, bad };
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

/** Secrets other than the job token in a job's text (`secrets.X`, X not GITHUB_TOKEN). */
const usesSecrets = (job) => [...JSON.stringify(job || {}).matchAll(/\bsecrets\s*\.\s*([A-Za-z_][A-Za-z0-9_-]*)/g)].some((m) => m[1] !== 'GITHUB_TOKEN');
const effPerms = (job, wf) => (job && job.permissions != null ? job.permissions : wf && wf.permissions);
const grantsToken = (p) => p === 'write-all' || (isObj(p) && String(p['id-token'] || '') === 'write');

// ---- Gated run-request branches (platform relay R-platform-20261116-4; spec pl1-fleet-agent-access 1.26.4 section 12.74.10;
// reference tools/request-gate/v1.0.0, platform commit 464eb295)
// A `run/<workflow>/*/*` push (the spec's filter) must run platform's `request-gate` local action first, and nothing on the path may
// name an Environment or a secret (rules 1 and 8). Two forms only, both compared with the tag's own example text in
// lib/platform-templates/: the direct form (one file; its jobs hold no credential) and the credentialed form (a caller of one job
// that calls this repo's `<workflow>-gated.yml@main`, whose first job is the gate). Anything else is refused. The older
// Environment-gated `run/<workflow>/**` form above is unchanged. Not checked: rule 10's per-environment concurrency group and the
// adopter's role trust (rules 3 and 9), which are not in the files this check reads (availability and IAM, not the gate).
const GATED_BRANCH = /^run\/([A-Za-z0-9._-]+)\/\*\/\*$/;
const REQUEST_GATE_TAG = 'tools/request-gate/v1.0.0';
const GATE_ACTIONS = {
  '.github/actions/request-gate/action.yml': 'request-gate/action.yml',
  '.github/actions/request-gate/request_gate.py': 'request-gate/request_gate.py',
  '.github/actions/request-cleanup/action.yml': 'request-cleanup/action.yml',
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
    files: Object.fromEntries(Object.entries(GATE_ACTIONS).map(([dest, f]) => [dest, lf(fs.readFileSync(path.join(TEMPLATE_DIR, f), 'utf8'))])),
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
 * expression this check cannot read. Comments count: a commented `${{ secrets }}` is refused too (fail closed). */
function secretsInExpressions(raw) {
  const out = [];
  const { bodies, bad } = exprBodies(String(raw));
  if (bad) out.push('an expression this check cannot read (unterminated, or a double quote inside `${{ }}`)');
  for (const b of bodies) if (exprRefs(b).some((r) => /^secrets\b/.test(r))) { out.push(`the \`secrets\` context in \`\${{ ${b.trim().slice(0, 40)} }}\``); break; }
  return out;
}

const runsStep = (job, uses) => asArray(job && job.steps).some((s) => isObj(s) && s.uses === uses);
const reachesJob = (jobs, id, target, seen = new Set()) => asArray(jobs[id] && jobs[id].needs).map(String)
  .some((n) => n === target || (!seen.has(n) && seen.add(n) && isObj(jobs[n]) && reachesJob(jobs, n, target, seen)));
const WORDS = (v, max) => typeof v === 'string' && /^[A-Za-z0-9._[\]-]+( [A-Za-z0-9._[\]-]+)*$/.test(v) && v.split(' ').length <= max;

/** Findings for the action files the gate steps run: each must equal the tag's text (line endings aside, as for every file read here). */
function gateActionFindings(raw, rawText) {
  const out = [];
  for (const [dest, want] of Object.entries(gateReference().files)) {
    const got = raw(dest);
    if (got == null) out.push(`\`${dest}\` is missing (the gate runs the local action; it must be the ${REQUEST_GATE_TAG} file)`);
    else if (asciiProblems(dest, rawText(dest)).length) out.push(...asciiProblems(dest, rawText(dest)));
    else if (lf(got) !== want) out.push(`\`${dest}\` is not the ${REQUEST_GATE_TAG} file (compared byte for byte; re-vendor it, never edit it)`);
  }
  return out;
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
  for (const w of secretsInExpressions(raw)) out.push(`${where} names ${w} (no job on a \`run/**\` path may use the secrets context in any form, 12.74.10 rule 1)`);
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
    let gating;
    for (const ev of events) {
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
        if (branches.some((br) => /^(release|test)\//.test(br))) {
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
      } else if (ev === 'schedule') add('CI-01', 'fail', `${file}: \`schedule\` trigger`);
      else if (PR_REACHABLE.has(ev)) {
        // These run with the base repo's secrets on input a PR can shape (a PR run's artifacts, a comment, a review).
        const routes = secretRoutes(wf, text);
        if (routes.length) add('CI-01', 'fail', `${file}: \`${ev}\` trigger (reachable from a pull request) and it ${routes.join('; ')}`);
        else add('CI-01', 'warn', `${file}: \`${ev}\` trigger is outside CI-01's list`);
      } else add('CI-01', 'warn', `${file}: \`${ev}\` trigger is outside CI-01's list`);
    }
    if (events.length && !F['CI-01'].findings.some((f) => f.file === file)) F['CI-01'].ok.push(`${file}: ${events.join(', ')}`);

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
        const deployers = deployingJobs(jobs);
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
    const secretKeyEnv = (e) => envKeys(e).filter(([k, v]) => /^AWS_(ACCESS_KEY_ID|SECRET_ACCESS_KEY|SESSION_TOKEN)$/.test(k) && /secrets\./.test(String(v)));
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
  return F;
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
  RULES, parseYaml, stripComment, splitKey, parseFlow, stripHclComments, hclBlocks, hclAttrs, waiversIn, triggers,
  malformedWaivers, parseWaivers, WAIVABLE_KINDS, pathGatedJobs, isDeployWorkflow, deploysStagingOrProd, deployingJobs, secretRoutes, hostAllowed, checkWorkflows, checkTerraform, checkAllowlist, checkRelease, releaseJobs, runChecks, summarize,
  memSource, fsSource, openSource, gitRefSource, runsOnEvent, calledWorkflow, isRefCleanup, sameStep, templates,
  TEMPLATE_VARIANTS, SUITE_VARIANTS, ACCEPTED_TEMPLATE_TAGS,
};
