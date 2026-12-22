#!/usr/bin/env node
'use strict';
/**
 * signoff-read: read the verifier's sign-off record, the front matter of .project/verification/<PR>.md
 * (docs/agent-conventions/verification-checks.md). Pure Node, no network.
 */
const fs = require('node:fs');
const path = require('node:path');
const { EXIT, CheckError, runMain, loadChecksConfig } = require('./lib/common');

const CHECK = 'signoff-read';
const USAGE = `
Usage: node signoff-read.js <project-dir> <pr> [--sha <merge sha>] [--out <dir>]
       node signoff-read.js <project-dir> release --sha <release sha> [--covers <pr>] [--out <dir>]

Parses the front matter of <project-dir>/.project/verification/<pr>.md and prints it as JSON.
--sha also requires the record's sha to match (prefix match, at least 7 characters).
"release" reads the release record .project/verification/release-<first 8 of the release sha>.md
(pr: release, covers: [<PR>, ...]); --sha is required and must match, and its ux-sweep and
release-smoke checks must be pass. Any record with result PASS beside a fail check is invalid, except
mutation-diff while the project's .project/checks.json leaves it advisory (mutation.blocking not true):
an advisory check's fail (survivors) or not-run (could not finish) is recorded but never decides the result.
A check's value is pass, fail, n/a (does not apply, or exempt) or not-run; not-run is valid only on an
advisory check (a required check that did not run is fail).
--covers <pr> also requires the release record's covers list to name that PR.
A release record of the window path names its commit in candidate: <sha> and then needs soak_tier (1, 2 or 3) and
version (X.Y.Z); the result carries candidate, soak_tier, version and expected_destroys (null when absent).

Exit: 0 result PASS, 1 result FAIL or record missing/invalid/sha mismatch, 2 usage.
`;

// not-run: an advisory check that applied but did not finish (over its cap, a red baseline, out of time). Distinct from
// n/a (does not apply, or exempt) so a reader can tell the two apart (GenCast B-614). Valid only on an advisory check.
const CHECK_VALUES = new Set(['pass', 'fail', 'n/a', 'not-run']);
const RELEASE_REQUIRED = ['ux-sweep', 'release-smoke']; // always run for a release record
const COVERS = /^\[\s*\d+(\s*,\s*\d+)*\s*\]$/; // covers: [412, 419]
const RELEASE_SHA = /^[0-9a-f]{8,40}$/i;
const SOAK_TIER = /^[123]$/; // sprint-cadence Soak tiers
const VERSION = /^\d+\.\d+\.\d+$/; // the release version the window's tag job pushes as v<X.Y.Z>

function scalar(v) {
  const s = String(v).trim();
  const q = s.match(/^(["'])(.*)\1$/);
  return q ? q[2] : s;
}

/** Parse "{a: pass, b: n/a}" or an indented block of "  a: pass" lines into an object. */
function parseMap(flow, block) {
  const out = {};
  const pairs = flow ? flow.replace(/^\{|\}$/g, '').split(',') : block;
  for (const p of pairs) {
    const m = String(p).match(/^\s*([^:]+?)\s*:\s*(.*?)\s*$/);
    if (m) out[scalar(m[1])] = scalar(m[2]);
  }
  return out;
}

/** Front matter between the first two "---" lines. Returns null when the text does not start with one. */
function parseFrontMatter(text) {
  const lines = String(text).replace(/^\uFEFF/, '').split(/\r?\n/);
  if (lines[0].trim() !== '---') return null;
  const end = lines.indexOf('---', 1);
  if (end === -1) return null;
  const body = lines.slice(1, end);
  const fm = {};
  for (let i = 0; i < body.length; i++) {
    const m = body[i].replace(/\s+#.*$/, '').match(/^([A-Za-z_][\w-]*)\s*:\s*(.*?)\s*$/); // drop " # comment"
    if (!m) continue;
    if (m[2].startsWith('{')) fm[m[1]] = parseMap(m[2]);
    else if (m[2] === '') {
      const block = [];
      while (i + 1 < body.length && /^\s+\S/.test(body[i + 1])) block.push(body[++i].replace(/\s+#.*$/, ''));
      fm[m[1]] = block.length ? parseMap(null, block) : '';
    } else fm[m[1]] = scalar(m[2]);
  }
  return fm;
}

/**
 * Checks that count toward `result` only when the project makes them blocking. mutation-diff is advisory unless
 * .project/checks.json sets mutation.blocking: true (verification-checks.md, "in result when blocking").
 */
const ADVISORY_UNLESS_BLOCKING = { 'mutation-diff': (cfg) => cfg && cfg.mutation && cfg.mutation.blocking === true };

/** The advisory checks for a project: those whose blocking switch is off. An unreadable checks.json makes none advisory (fail closed). */
function advisoryChecks(projectDir) {
  let cfg;
  try { cfg = loadChecksConfig(projectDir).config; } catch { return []; }
  return Object.entries(ADVISORY_UNLESS_BLOCKING).filter(([, isBlocking]) => !isBlocking(cfg)).map(([k]) => k);
}

/** Validate a parsed record. Returns a list of problems (empty when valid). `advisory` names checks whose fail does not bar PASS. */
function validate(fm, { pr, sha, advisory = [] } = {}) {
  const problems = [];
  if (fm.verify !== 'signoff') problems.push('verify is not "signoff"');
  if (!['PASS', 'FAIL'].includes(fm.result)) problems.push('result is not PASS or FAIL');
  if (String(fm.pr) !== String(pr)) problems.push(`pr ${fm.pr} does not match ${pr}`);
  if (!/^[0-9a-f]{7,40}$/i.test(fm.sha || '')) problems.push('sha missing or not hex');
  if (!fm.env) problems.push('env missing');
  if (!fm.verified_at) problems.push('verified_at missing');
  if (!fm.checks || typeof fm.checks !== 'object') problems.push('checks missing');
  else {
    for (const [k, v] of Object.entries(fm.checks)) if (!CHECK_VALUES.has(v)) problems.push(`checks.${k} is "${v}"`);
    const notRunRequired = Object.entries(fm.checks).filter(([k, v]) => v === 'not-run' && !advisory.includes(k)).map(([k]) => k);
    if (notRunRequired.length) problems.push(`not-run on a required check (${notRunRequired.join(', ')}); a required check that did not run is fail`);
    const failing = Object.entries(fm.checks).filter(([k, v]) => v === 'fail' && !advisory.includes(k)).map(([k]) => k);
    if (fm.result === 'PASS' && failing.length) problems.push(`result is PASS but a check is fail (${failing.join(', ')})`);
    if (pr === 'release') for (const k of RELEASE_REQUIRED) if (fm.checks[k] !== 'pass') problems.push(`release record needs checks.${k}: pass`);
  }
  if (pr === 'release' && !COVERS.test(String(fm.covers || ''))) problems.push('release record needs covers: [<PR>, ...]');
  // The window path's release record (platform spec pl1 12.83.12 item 3, B-171): `candidate: <sha>` marks it, and the gate reads
  // its `soak_tier` (criterion d) and `version` (the tag), so a window record without a valid one of either is invalid. A field
  // given on any release record must be well formed. A card-path record (no `candidate`) needs neither.
  if (pr === 'release') {
    const window = fm.candidate !== undefined;
    if (window && !/^[0-9a-f]{40}$/i.test(String(fm.candidate))) problems.push('candidate must be the 40-character sha of the release commit');
    else if (window && fm.sha && !String(fm.candidate).toLowerCase().startsWith(String(fm.sha).toLowerCase())) problems.push(`candidate ${fm.candidate} is not the record's sha ${fm.sha}`);
    if (fm.soak_tier !== undefined ? !SOAK_TIER.test(String(fm.soak_tier)) : window) problems.push('release record with a candidate needs soak_tier: 1, 2 or 3');
    if (fm.version !== undefined ? !VERSION.test(String(fm.version)) : window) problems.push('release record with a candidate needs version: X.Y.Z');
  }
  if (sha) {
    const a = String(sha).toLowerCase();
    const b = String(fm.sha || '').toLowerCase();
    if (a.length < 7 || !(a.startsWith(b) || b.startsWith(a)) || b.length < 7) problems.push(`sha ${fm.sha} does not match ${sha}`);
  }
  return problems;
}

/** File name of a record: <pr>.md, or release-<sha8>.md for the release record of a release commit. */
function recordName(pr, sha) {
  return pr === 'release' ? `release-${String(sha).slice(0, 8).toLowerCase()}.md` : `${pr}.md`;
}

function read(projectDir, pr, { sha, covers } = {}) {
  if (pr === 'release' && !RELEASE_SHA.test(sha || '')) return { exitCode: EXIT.FAIL, summary: 'release needs a sha (at least 8 hex characters)', file: null, result: null };
  const file = path.join(path.resolve(projectDir), '.project', 'verification', recordName(pr, sha));
  if (!fs.existsSync(file)) return { exitCode: EXIT.FAIL, summary: `no sign-off record: ${file}`, file, result: null };
  const fm = parseFrontMatter(fs.readFileSync(file, 'utf8'));
  if (!fm) return { exitCode: EXIT.FAIL, summary: `no front matter in ${file}`, file, result: null };
  const problems = validate(fm, { pr, sha, advisory: advisoryChecks(projectDir) });
  if (problems.length) return { exitCode: EXIT.FAIL, summary: `invalid sign-off record: ${problems.join('; ')}`, file, result: fm.result || null, record: fm, problems };
  if (covers !== undefined) {
    const listed = String(fm.covers || '').replace(/[\[\]\s]/g, '').split(',');
    if (pr !== 'release' || !listed.includes(String(covers))) return { exitCode: EXIT.FAIL, summary: `release record does not cover PR #${covers}`, file, result: fm.result, record: fm };
  }
  const pass = fm.result === 'PASS';
  return {
    exitCode: pass ? EXIT.PASS : EXIT.FAIL,
    summary: `${pr === 'release' ? 'release' : `PR #${pr}`} ${fm.result} @ ${String(fm.sha).slice(0, 7)} (${fm.verified_at})`,
    file, result: fm.result, record: fm,
    // The window path's fields (12.83.12 item 3); null when the record does not carry them.
    ...(pr === 'release' ? Object.fromEntries(['candidate', 'soak_tier', 'version', 'expected_destroys'].map((k) => [k, fm[k] === undefined ? null : fm[k]])) : {}),
  };
}

if (require.main === module) {
  runMain(CHECK, {
    usage: USAGE,
    options: { sha: { type: 'string' }, covers: { type: 'string' }, out: { type: 'string' } },
    run: (values, positionals) => {
      const [projectDir, pr] = positionals;
      if (!projectDir || !/^(\d+|release)$/.test(pr || '') || positionals.length > 2) throw new CheckError('need <project-dir> <pr>', EXIT.USAGE);
      if (pr === 'release' && !RELEASE_SHA.test(values.sha || '')) throw new CheckError('release needs --sha <release sha> (at least 8 hex characters)', EXIT.USAGE);
      if (values.covers !== undefined && (pr !== 'release' || !/^\d+$/.test(values.covers))) throw new CheckError('--covers <pr> goes with release', EXIT.USAGE);
      return read(projectDir, pr, { sha: values.sha, covers: values.covers });
    },
  });
}

module.exports = { parseFrontMatter, validate, read, recordName };
