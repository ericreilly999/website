'use strict';
// Optional keys on hook-written usage lines (2026-11-25), shared with the ledger validator
// (fleet/scripts/audit-rollup.js takes USAGE_OPTIONAL_KEYS from here).
//
// `usage_version: 2` marks a usage line that carries the tokens spent across the run, summed over every API
// response in the transcript (hooks/ledger-usage.js usageFromTranscript):
//   tokens_input        input_tokens (fresh, uncached input)
//   tokens_cache_write  cache_creation_input_tokens
//   tokens_cache_read   cache_read_input_tokens
//   tokens_output       output_tokens
//   tokens_total        the plain sum of the four
//   api_turns           the number of API responses summed
// All seven keys or none. `tokens` stays what it was on every line: the context size at the last API turn.
//
// tokens_total is a volume, not a cost. Nearly all of it is cache reads (93% to 99% on the five transcripts
// measured in the review of PR 143), so ranking by it mostly ranks by how many turns reused a large cached
// context. Cache reads are cheap per token but, at that share, can still be a large part of a bill. So compare
// the four components side by side, each priced differently: tokens_total alone and tokens_cache_read alone
// both mislead. No price is applied here, and the 5-minute/1-hour split of cache writes is not recorded.
//
// The sums are totals since the transcript began, on every line, with or without `cumulative: true`: a resumed
// agent's later line repeats the turns of its earlier one, exactly as its `tokens` and `tool_uses` do. So a
// reader takes the last line per agent_id and never adds lines of one agent_id together. `cumulative: true`
// keeps its one meaning: a per-project session's own line, whose agent_id spans runs, so a run's figure is
// its last line minus the run before (audit-rollup.js does this for `tokens`).
//
// A validator that does not know the keys rejects the line, and one rejected line makes the rollup exit 1 for
// the whole ledger. So the keys go into a ledger only when every validator that reads that ledger says it takes
// version 2: the audit-rollup.js in the ledger's own repo (a project vendors it as .claude/fleet/scripts/;
// fleet-state has scripts/), and the one beside these hooks, which fleet mode runs over every project. A project
// that vendors an older validator keeps getting the old line from a fleet-mode hook until it is re-synced.
//
// A validator says so in one line of its source, `const LEDGER_USAGE_VERSIONS = [1, 2];`, which it also uses to
// validate. The hook reads that line as text. A file in the repo a hook writes into is data to the hook: it is
// never loaded or run, whatever it contains, and a file that is not inside that repo is not that repo's file.

const fs = require('node:fs');
const path = require('node:path');

const USAGE_OPTIONAL_KEYS = ['usage_version', 'tokens_input', 'tokens_cache_write', 'tokens_cache_read', 'tokens_output', 'tokens_total', 'api_turns'];

// hooks/lib -> fleet/scripts, in the definitions checkout and in a project's vendored .claude/ alike.
const OWN_VALIDATOR = path.join(__dirname, '..', '..', 'fleet', 'scripts', 'audit-rollup.js');

// The declaration line, at the start of a line, with a literal list of integers.
const USAGE_VERSIONS_DECL = /^const LEDGER_USAGE_VERSIONS = \[([0-9, ]+)\];/m;
const MAX_VALIDATOR_BYTES = 1024 * 1024; // the real file is about 70 KB

const declared = new Map(); // file -> versions or null, so a file is read at most once per hook process

/** The usage versions the validator source `file` declares, or null: no such regular file, larger than
 * MAX_VALIDATOR_BYTES, unreadable, or without the declaration line. The file is read as text, once. */
function declaredUsageVersions(file) {
  if (declared.has(file)) return declared.get(file);
  let versions = null;
  let fd = null;
  try {
    if (fs.statSync(file).isFile()) {
      // O_NONBLOCK: if the path became a pipe after the check above, the open returns instead of waiting.
      fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK || 0));
      const st = fs.fstatSync(fd);
      if (st.isFile() && st.size <= MAX_VALIDATOR_BYTES) {
        const buf = Buffer.alloc(st.size);
        const n = fs.readSync(fd, buf, 0, st.size, 0);
        const m = USAGE_VERSIONS_DECL.exec(buf.toString('utf8', 0, n));
        if (m) versions = m[1].split(',').map((s) => s.trim()).filter(Boolean).map(Number).filter(Number.isInteger);
      }
    }
  } catch { versions = null; } finally {
    if (fd !== null) { try { fs.closeSync(fd); } catch { /* closed */ } }
  }
  declared.set(file, versions);
  return versions;
}

const realOrNull = (p) => { try { return fs.realpathSync(p); } catch { return null; } };

/**
 * The validator in the repo that owns the ledger `target`: {none: true} when there is none, {file} (its real
 * path) when there is one inside that repo, {refused: true} when something is at its place that is not that
 * repo's file: it resolves outside the repo (a link), or cannot be resolved. <repo>/.project/ledger*.jsonl ->
 * <repo>/.claude/fleet/scripts/audit-rollup.js; <fleet-state>/ledger.jsonl -> <fleet-state>/scripts/audit-rollup.js.
 * `ownReal` is the validator beside the hooks: <fleet-state>/scripts is a link to its directory, so that one
 * file outside the repo is the repo's validator.
 */
function repoValidator(target, ownReal) {
  const dir = path.dirname(target);
  const inProject = path.basename(dir) === '.project';
  const root = inProject ? path.dirname(dir) : dir;
  const file = inProject ? path.join(root, '.claude', 'fleet', 'scripts', 'audit-rollup.js') : path.join(root, 'scripts', 'audit-rollup.js');
  const real = realOrNull(file);
  if (!real) {
    // Nothing at that path at all is "no copy"; a link that leads nowhere, or a path that cannot be read, is not.
    try { fs.lstatSync(file); return { refused: true }; } catch (e) { return e && e.code === 'ENOENT' ? { none: true } : { refused: true }; }
  }
  if (real === ownReal) return { file: real };
  const rootReal = realOrNull(root);
  const rel = rootReal ? path.relative(rootReal, real) : null;
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return { refused: true };
  return { file: real };
}

/**
 * True when every validator that reads the ledger `target` declares usage `version`: the one in the ledger's
 * own repo when it has one, and the one beside the hooks (`own`; tests pass another path, nothing in the
 * environment names one). No validator at all, a copy that is refused, or one that does not declare the
 * version: false, and the hook writes the old line.
 */
function usageVersionAccepted(target, version = 2, own = OWN_VALIDATOR) {
  const ownReal = realOrNull(own);
  const files = [];
  if (target) {
    const v = repoValidator(target, ownReal);
    if (v.refused) return false;
    if (v.file) files.push(v.file);
  }
  if (ownReal && !files.includes(ownReal)) files.push(ownReal);
  return files.length > 0 && files.every((f) => (declaredUsageVersions(f) || []).includes(version));
}

module.exports = { USAGE_OPTIONAL_KEYS, OWN_VALIDATOR, USAGE_VERSIONS_DECL, MAX_VALIDATOR_BYTES, declaredUsageVersions, usageVersionAccepted };
