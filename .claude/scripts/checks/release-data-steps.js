#!/usr/bin/env node
'use strict';
/**
 * release-data-steps: which data steps (migrations, backfills, seeds, schema files) a release range
 * contains, computed from `git diff` between the last released commit and the release commit.
 * The answer is a fact about the commit range, never somebody's memory of recent PRs: the paths come
 * from git, and so does the project's config (read at both ends of the range, not from the checkout).
 *
 * It exists to prevent a false "none". When in doubt it lists the file: over-listing costs a glance,
 * a miss costs an outage. Every path that matched a glob and was still left out is reported, and the
 * one-line summary carries " (caveats: N; see below)" so it is never quoted alone as a clean "none".
 * Pure Node; git only, read-only, no network.
 */
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { parseArgs } = require('node:util');
const { EXIT, CheckError, globToRegExp, finish } = require('./lib/common');

const CHECK = 'release-data-steps';
const USAGE = `
Usage: node release-data-steps.js --repo <dir> --from <ref> --to <ref> [--format json|md] [--config <file>] [--out <dir>]

Lists the data steps in the release range <from>..<to> of the git repository at --repo (a working tree
or a bare repository): every changed path that is a migration, a backfill, a seed or a schema file, with
what happened to it (added, modified, deleted, renamed) and the last commit in the range that touched it.
--from is the last released commit, --to the commit being released.

A migration file that already existed at --from and was modified, deleted or renamed in the range is
flagged editedExisting: an applied migration must not be edited. Support files of a migrations directory
(__init__.py, env.py, script.py.mako, anything beside a versions/ directory) are listed and not flagged.

Default globs:
  **/alembic/versions/**  **/migrations/versions/**  **/migrations/**/*.{py,sql,js,ts}
  **/db/{seed,seeds}/**  **/{seed,seeds}/**/*.{sql,csv,json}  **/backfill*  **/backfill*/**
  **/schema.prisma  **/schema/**/*.sql
  **/migrate_*.{py,sql,js,ts,sh}  **/*_migration.{py,sql,js,ts}  **/seed_*.{py,sql,js,ts}  **/seed_data*

Config: "dataSteps" in .project/checks.json, read from git AT --to AND AT --from (never the working tree,
so the same range gives the same answer in every checkout):
  { "dataSteps": { "globs": ["ops/oneoff_*.py"], "ignore": ["docs/**"], "replaceDefaults": false } }
"globs" ADD to the defaults; the globs of both ends apply. "ignore" removes paths and "replaceDefaults":
true drops the defaults (and needs globs), each only when BOTH ends say so: a release cannot take its own
data steps off the list by editing the config in the same range. A glob removed in the range, an ignore or
replaceDefaults at one end only, a config at --from that cannot be parsed, and a glob that matches no file
at --to are warnings. A config at --to that cannot be parsed is exit 2.
--config <file> overrides the committed config, and is always a caveat.

Nothing that matched a glob is dropped silently. "excluded" lists every such path with its reason:
  test-directory     matched a default glob only, sits under a directory literally named test, tests or
                     __tests__ with no migrations, seed, backfill, schema or versions directory in its
                     path, AND has a test-style name (test_*.py, *_test.*, *.test.*, *.spec.*, conftest.py)
  ignore             matched dataSteps.ignore
  defaults-replaced  matched a default glob that replaceDefaults turned off
So deploy/test/migrate_orders.py, tests/migrations/0001_initial.py and 0031_drop_ab_test.py are listed.

The summary line (JSON "summary", and line 1 of --format md) has exactly these forms:
  Data steps in <from7>..<to7>: none
  Data steps in <from7>..<to7>: N migration, N backfill, N seed, N schema
  Data steps in <from7>..<to7>: none (caveats: N; see below)
  Data steps in <from7>..<to7>: N migration, N backfill, N seed, N schema (caveats: N; see below)
The suffix is there whenever something was set aside or could not be decided: a path was ignored by
dataSteps.ignore, the defaults were replaced, --config overrode the committed config, or there is a
warning (config edited in the range, a glob that matches nothing, --from not an ancestor of --to, a rename
git could not follow). N is the number of caveat lines; "clean" in the JSON is true only when there are
none. A "none" with the suffix is not a clean none: read the caveat lines.

Excluded test files (reason test-directory) are the one exclusion that depends on the listing, per class:
  An excluded test file is a "Note:" line only when every class its path names (migration, backfill, seed,
  schema) has at least one listed step. Otherwise it is a caveat. So migrate_seed_test.py needs both a
  migration and a seed listed. Only listed steps count: excluded files never vouch for one another.
  A file whose path names no class is a caveat. With nothing listed, every one is a caveat.
A "Note:" line is reported, stays in "excluded", is not counted in N, leaves clean true, and needs no
answer. So a range that adds a revision with its test file prints a clean counts line and
"Note: 1 path(s) under test directories not counted: ..."; a range that touches only that test file
prints "none (caveats: 1; see below)"; and a range that lists one seed and sets aside
deploy/test/migrate_orders_test.py prints "0 migration, 0 backfill, 1 seed, 0 schema (caveats: 1; see
below)", because that file might be the only migration.

--format json (default) prints one JSON result object: from and to as full shas, steps, counts per class,
hasDataSteps, clean, caveats, notes, excluded, warnings, configSource (to-commit, from-commit, --config or
none). --format md prints the summary line, a table a release card can paste, the caveat lines, for example
  N path(s) ignored by dataSteps.ignore not counted: ...
and then the "Note:" lines: excluded test files beside listed steps, and "Note: config (...)" when the
config only added globs.
--out <dir> also writes the JSON result to <dir>/release-data-steps.json.

Exit: 0 it ran (whether or not the range holds data steps), 2 usage or unusable config, 3 git failed or a
ref did not resolve. On 2 and 3 nothing is reported about the range: it never says "none" for a diff it
could not compute (md prints "Data steps: NOT COMPUTED (<reason>)").
`;

const CLASSES = ['migration', 'backfill', 'seed', 'schema'];
const STATUS_BY_EXIT = { 0: 'pass', 1: 'fail', 2: 'usage', 3: 'not_run' };

const DEFAULT_GLOBS = Object.freeze([
  '**/alembic/versions/**',
  '**/migrations/versions/**',
  '**/migrations/**/*.{py,sql,js,ts}',
  '**/db/{seed,seeds}/**',
  '**/{seed,seeds}/**/*.{sql,csv,json}',
  '**/backfill*',
  '**/backfill*/**',
  '**/schema.prisma',
  '**/schema/**/*.sql',
  // Runner-style names (drinkupapp scripts/migrate_*.py and seed_*.py, odds-analysis engine/db/seed_data*.py).
  '**/migrate_*.{py,sql,js,ts,sh}',
  '**/*_migration.{py,sql,js,ts}',
  '**/seed_*.{py,sql,js,ts}',
  '**/seed_data*',
]);
const CONFIG_KEYS = ['globs', 'ignore', 'replaceDefaults'];
const TEST_DIRS = new Set(['test', 'tests', '__tests__']); // literal names: testimonials/ and test_results/ are apps
const DATA_DIR = /^(?:migrations?|alembic|versions|seeds?|backfill.*|schemas?)$/;
const TEST_NAME = /^(?:test_.*\.py|.*_test\.[^.]+|.*\.test\.[^.]+|.*\.spec\.[^.]+|conftest\.py)$/; // test_*.py *_test.* *.test.* *.spec.* conftest.py
const RENAME_SKIPPED = /rename detection was skipped/i;
const REVISION_DIR = /(?:^|\/)(?:alembic|migrations)\/versions\//i;
const SUPPORT_NAMES = new Set(['__init__.py', 'env.py', 'script.py.mako']);
// A caller inside a hook, a rebase --exec or a bisect exports these; they would point git at another repository.
const GIT_ENV_DROP = new Set(['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_COMMON_DIR', 'GIT_NAMESPACE', 'GIT_PREFIX']);

const norm = (p) => String(p).replace(/\\/g, '/').replace(/^\.\//, '');

/** Case-insensitive matcher over a list of globs (lib/common globToRegExp syntax). */
function matcher(globs) {
  const res = globs.map((g) => new RegExp(globToRegExp(g).source, 'i'));
  return (p) => res.some((r) => r.test(norm(p)));
}

/**
 * A test file: under a directory literally named test, tests or __tests__, with no data directory anywhere
 * in the path, AND with a test-style file name. All three, because "test" is also an environment and an app
 * name (deploy/test/migrate_orders.py) and a real step can be named like a test (0031_drop_ab_test.py).
 */
function isExcludedTestFile(p) {
  const dirs = norm(p).toLowerCase().split('/');
  const base = dirs.pop();
  return dirs.some((d) => TEST_DIRS.has(d)) && !dirs.some((d) => DATA_DIR.test(d)) && TEST_NAME.test(base);
}

/**
 * The class a path names: migration, backfill, seed or schema, or null when the path says nothing.
 * A file in a revisions directory is a migration whatever its slug says (0012_fcs_backfill_*.py,
 * 0003_seed_teams.py).
 */
function classOf(p) {
  const f = norm(p).toLowerCase();
  const dirs = f.split('/');
  const base = dirs.pop();
  const inDir = (re) => dirs.some((d) => re.test(d));
  if (REVISION_DIR.test(f)) return 'migration';
  if (/^backfill/.test(base) || inDir(/^backfill/)) return 'backfill';
  if (inDir(/^seeds?$/)) return 'seed';
  if (inDir(/^(?:migrations?|alembic)$/)) return 'migration';
  if (base === 'schema.prisma' || inDir(/^schemas?$/)) return 'schema';
  if (/^seeds?(?:[^a-z]|$)/.test(base)) return 'seed'; // seed_data_fcs_backfill.py is seed data
  if (/backfill/.test(base)) return 'backfill';
  if (/(?:^|[^a-z])seeds?(?:[^a-z]|$)/.test(base)) return 'seed';
  if (/schema/.test(base)) return 'schema';
  if (/(?:^|[^a-z])migrat(?:e|ion)s?(?:[^a-z]|$)/.test(base)) return 'migration'; // migrate_x.py, x_migration.sql
  return null;
}

/**
 * The class of a path already selected by the globs. A path that says nothing is a migration, the class
 * that must not be missed.
 */
function classify(p) {
  return classOf(p) || 'migration';
}

/**
 * EVERY class a path names, in CLASSES order; [] when it names none. classOf picks one of these (its first
 * matching rule) and decides how a listed file is counted. This one is only for the Note-or-caveat
 * decision on an excluded test file, where a name such as migrate_seed_test.py names two classes and
 * either might be the one the reader is counting on. Always: classOf(p) is null exactly when this is
 * empty, and otherwise is one of these.
 */
function classesOf(p) {
  const f = norm(p).toLowerCase();
  const dirs = f.split('/');
  const base = dirs.pop();
  const inDir = (re) => dirs.some((d) => re.test(d));
  const named = new Set();
  if (REVISION_DIR.test(f) || inDir(/^(?:migrations?|alembic)$/) || /(?:^|[^a-z])migrat(?:e|ion)s?(?:[^a-z]|$)/.test(base)) named.add('migration');
  if (inDir(/^backfill/) || /backfill/.test(base)) named.add('backfill');
  if (inDir(/^seeds?$/) || /(?:^|[^a-z])seeds?(?:[^a-z]|$)/.test(base)) named.add('seed');
  if (base === 'schema.prisma' || inDir(/^schemas?$/) || /schema/.test(base)) named.add('schema');
  return CLASSES.filter((c) => named.has(c));
}

/** Directories that hold a versions/ subdirectory: files directly in them (env.py, helpers) are not revisions. */
function revisionRoots(allPaths) {
  const roots = new Set();
  for (const p of allPaths) {
    const m = /^((?:.*\/)?(?:alembic|migrations))\/versions\//i.exec(norm(p));
    if (m) roots.add(m[1].toLowerCase());
  }
  return roots;
}

/** A file of a migrations directory that is never applied to a database itself. */
function isSupportFile(p, roots) {
  const f = norm(p).toLowerCase();
  const i = f.lastIndexOf('/');
  return SUPPORT_NAMES.has(f.slice(i + 1)) || (i !== -1 && roots.has(f.slice(0, i)));
}

const ACTIONS = { A: 'added', C: 'added', M: 'modified', T: 'modified', D: 'deleted', R: 'renamed' };

/** Parse `git diff --name-status -z` output: "M\0path\0" and "R087\0old\0new\0" records. */
function parseNameStatus(raw) {
  const tokens = String(raw).split('\0');
  const out = [];
  for (let i = 0; i < tokens.length; i++) {
    const code = tokens[i];
    if (code === '') continue;
    const status = code[0];
    const action = ACTIONS[status];
    if (!action || !/^[A-Z]\d*$/.test(code)) throw new CheckError(`unrecognised status "${code}" in git diff --name-status output`, EXIT.NOT_RUN);
    if (status === 'R' || status === 'C') {
      const previousPath = tokens[++i];
      const p = tokens[++i];
      if (!previousPath || !p) throw new CheckError('truncated git diff --name-status output', EXIT.NOT_RUN);
      out.push(status === 'R' ? { status, action, path: p, previousPath } : { status, action, path: p });
    } else {
      const p = tokens[++i];
      if (!p) throw new CheckError('truncated git diff --name-status output', EXIT.NOT_RUN);
      out.push({ status, action, path: p });
    }
  }
  return out;
}

function gitEnv() {
  return Object.fromEntries(Object.entries(process.env).filter(([k]) => !GIT_ENV_DROP.has(k.toUpperCase())));
}

/** Run git with an argument array (no shell). Returns {status, stdout, stderr}; throws when git cannot start. */
function gitRaw(args, cwd) {
  const r = spawnSync('git', args, { cwd, env: gitEnv(), encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  if (r.error) {
    if (r.error.code === 'ENOENT' && fs.existsSync(cwd)) throw new CheckError('git not found on PATH', EXIT.NOT_RUN);
    throw new CheckError(`git ${args[0]} could not run: ${r.error.message}`, EXIT.NOT_RUN);
  }
  return { status: r.status, stdout: r.stdout || '', stderr: (r.stderr || '').trim() };
}

function git(args, cwd) {
  const r = gitRaw(args, cwd);
  if (r.status !== 0) throw new CheckError(`git ${args.join(' ')} failed (exit ${r.status}): ${r.stderr || 'no output'}`, EXIT.NOT_RUN);
  return r.stdout;
}

/** The directory git commands run in: the working tree's top level, or the bare repository itself. */
function repoRoot(repo) {
  const dir = path.resolve(repo);
  if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) throw new CheckError(`--repo is not a directory: ${dir}`, EXIT.NOT_RUN);
  const top = gitRaw(['rev-parse', '--show-toplevel'], dir);
  if (top.status === 0 && top.stdout.trim()) return path.resolve(top.stdout.trim());
  const gitDir = gitRaw(['rev-parse', '--git-dir'], dir);
  if (gitDir.status !== 0) throw new CheckError(`--repo is not a git repository: ${dir} (${gitDir.stderr || top.stderr})`, EXIT.NOT_RUN);
  return dir;
}

function resolveCommit(ref, flag, cwd) {
  const r = gitRaw(['rev-parse', '--verify', '--quiet', `${ref}^{commit}`], cwd);
  const sha = r.stdout.trim();
  if (r.status !== 0 || !/^[0-9a-f]{40,64}$/.test(sha)) {
    throw new CheckError(`${flag} "${ref}" does not resolve to a commit in ${cwd}${r.stderr ? ` (${r.stderr})` : ''}`, EXIT.NOT_RUN);
  }
  return sha;
}

function parseConfig(text, label) {
  let config;
  const raw = String(text);
  try { config = JSON.parse(raw.charCodeAt(0) === 0xFEFF ? raw.slice(1) : raw); } catch (e) { throw new CheckError(`invalid JSON in ${label}: ${e.message}`, EXIT.USAGE); }
  if (!config || typeof config !== 'object' || Array.isArray(config)) throw new CheckError(`${label} must hold a JSON object`, EXIT.USAGE);
  const ds = config.dataSteps;
  if (ds === undefined) return { globs: [], ignore: [], replaceDefaults: false };
  if (!ds || typeof ds !== 'object' || Array.isArray(ds)) throw new CheckError(`dataSteps in ${label} must be an object {globs, ignore, replaceDefaults}`, EXIT.USAGE);
  const unknown = Object.keys(ds).filter((k) => !CONFIG_KEYS.includes(k));
  if (unknown.length) throw new CheckError(`dataSteps in ${label} has unknown key(s) ${unknown.map((k) => `"${k}"`).join(', ')}; known: ${CONFIG_KEYS.join(', ')}`, EXIT.USAGE);
  const list = (key) => {
    const v = ds[key];
    if (v === undefined) return [];
    if (!Array.isArray(v) || v.some((g) => typeof g !== 'string' || !g.trim())) throw new CheckError(`dataSteps.${key} in ${label} must be a list of glob strings`, EXIT.USAGE);
    return v.map((g) => g.trim());
  };
  const globs = list('globs');
  const ignore = list('ignore');
  if (ds.replaceDefaults !== undefined && typeof ds.replaceDefaults !== 'boolean') throw new CheckError(`dataSteps.replaceDefaults in ${label} must be true or false`, EXIT.USAGE);
  const replaceDefaults = ds.replaceDefaults === true;
  if (replaceDefaults && globs.length === 0) throw new CheckError(`dataSteps.replaceDefaults in ${label} needs dataSteps.globs: with neither, no path could ever be a data step`, EXIT.USAGE);
  return { globs, ignore, replaceDefaults };
}

const EMPTY_CONFIG = Object.freeze({ globs: [], ignore: [], replaceDefaults: false });

/** .project/checks.json at a commit: null when the commit has none. There and unreadable is exit 3, never "no config". */
function readCommitConfig(sha, cwd) {
  const listed = git(['ls-tree', '--full-tree', '-z', '--name-only', sha, '--', '.project/checks.json'], cwd).split('\0').filter(Boolean);
  if (!listed.length) return null;
  const blob = `${sha}:.project/checks.json`;
  return { blob, text: git(['show', blob], cwd) };
}

/**
 * The dataSteps config in effect for the range, and what must be said about it.
 * --config <file> overrides the committed config (always a caveat). Otherwise .project/checks.json is
 * read at --to AND at --from, never from the working tree. Globs are the union of both ends. An ignore
 * glob or replaceDefaults counts only when both ends have it. So a release cannot take its own data
 * steps off the list by editing the config in the same range; each such edit is a warning.
 */
function loadDataStepsConfig({ configPath, cwd, fromSha, toSha }) {
  const f7 = fromSha.slice(0, 7);
  const t7 = toSha.slice(0, 7);
  const to = readCommitConfig(toSha, cwd);
  const warnings = [];
  if (configPath) {
    const file = path.resolve(configPath);
    if (!fs.existsSync(file)) throw new CheckError(`--config file not found: ${file}`, EXIT.USAGE);
    const cfg = parseConfig(fs.readFileSync(file, 'utf8'), file);
    return { ...cfg, currentGlobs: cfg.globs, configSource: '--config', configFile: file, fromConfigFile: null, overrides: to ? to.blob : null, configChanged: false, warnings };
  }
  const toCfg = to ? parseConfig(to.text, to.blob) : EMPTY_CONFIG; // unusable at --to: exit 2
  const from = readCommitConfig(fromSha, cwd);
  let fromCfg = EMPTY_CONFIG;
  if (from) {
    try {
      fromCfg = parseConfig(from.text, from.blob);
    } catch (e) {
      if (!(e instanceof CheckError) || e.exitCode !== EXIT.USAGE) throw e;
      warnings.push(`the config at --from ${f7} could not be used (${e.message}): only the config at --to ${t7} was read`);
    }
  }
  const only = (a, b) => a.filter((g) => !b.includes(g));
  const removed = only(fromCfg.globs, toCfg.globs);
  for (const g of removed) warnings.push(`dataSteps.globs "${g}" is at --from ${f7} only (removed in the range): still applied`);
  for (const g of only(toCfg.ignore, fromCfg.ignore)) warnings.push(`dataSteps.ignore "${g}" is at --to ${t7} only: not applied`);
  for (const g of only(fromCfg.ignore, toCfg.ignore)) warnings.push(`dataSteps.ignore "${g}" is at --from ${f7} only: not applied`);
  if (toCfg.replaceDefaults !== fromCfg.replaceDefaults) {
    warnings.push(`dataSteps.replaceDefaults is true at ${toCfg.replaceDefaults ? `--to ${t7}` : `--from ${f7}`} only: not applied, the default globs stay in effect`);
  }
  const canon = (c) => JSON.stringify([[...c.globs].sort(), [...c.ignore].sort(), c.replaceDefaults]);
  return {
    globs: [...toCfg.globs, ...removed],
    ignore: toCfg.ignore.filter((g) => fromCfg.ignore.includes(g)),
    replaceDefaults: toCfg.replaceDefaults && fromCfg.replaceDefaults,
    currentGlobs: toCfg.globs,
    configSource: to ? 'to-commit' : from ? 'from-commit' : 'none',
    configFile: to ? to.blob : null,
    fromConfigFile: from ? from.blob : null,
    overrides: null,
    configChanged: canon(toCfg) !== canon(fromCfg),
    warnings,
  };
}

function summaryLine(from, to, counts, hasDataSteps) {
  const range = `${from.slice(0, 7)}..${to.slice(0, 7)}`;
  if (!hasDataSteps) return `Data steps in ${range}: none`;
  return `Data steps in ${range}: ${CLASSES.map((c) => `${counts[c]} ${c}`).join(', ')}`;
}

/** One table cell: pipes escaped, control characters spelled out so a path cannot split its row. */
function cell(s) {
  const spell = (c) => (c === '\n' ? '\\n' : c === '\r' ? '\\r' : c === '\t' ? '\\t' : `\\x${c.charCodeAt(0).toString(16).padStart(2, '0')}`);
  return Array.from(String(s), (c) => (c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127 ? spell(c) : c)).join('').replace(/\|/g, '\\|');
}
const code = (s) => (String(s).includes('`') ? `\`\` ${cell(s)} \`\`` : `\`${cell(s)}\``);

const EXCLUDED_LINES = [
  ['test-directory', 'under test directories not counted'],
  ['ignore', 'ignored by dataSteps.ignore not counted'],
  ['defaults-replaced', 'matching the default globs not counted (defaults replaced)'],
];

/** "N path(s) <text>: `a`, `b`" for the given excluded paths, all of one reason; null when there are none. */
function excludedLine(hit, reason) {
  const text = EXCLUDED_LINES.find(([r]) => r === reason)[1];
  return hit.length ? `${hit.length} path(s) ${text}: ${hit.map((e) => code(e.path)).join(', ')}` : null;
}

/**
 * Excluded test files, split per class. One is a note only when EVERY class its path names has a listed
 * step: a test migration beside a listed migration tells the reader nothing new. Otherwise it is a
 * caveat: with a seed listed and deploy/test/migrate_orders_test.py set aside, "0 migration" must not
 * read as clean, because that file might be the only migration; and migrate_seed_test.py beside that
 * same seed names migration too, so it is a caveat as well. A file whose path names no class is a caveat.
 * With nothing listed, every one is a caveat. `counts` is listed steps only: an excluded file never makes
 * a class "listed" for another excluded file.
 * (Over 490 odds-analysis commits every suffix came from a test file riding with its own migration, and a
 * suffix that is almost always noise is a suffix nobody reads.) Every other exclusion is always a caveat.
 */
function splitTestExclusions(excluded, counts) {
  const caveat = [];
  const note = [];
  for (const e of excluded) {
    if (e.reason !== 'test-directory') continue;
    const named = classesOf(e.path);
    (named.length > 0 && named.every((c) => counts[c] > 0) ? note : caveat).push(e);
  }
  return { caveat, note };
}

/**
 * The caveat lines: everything that was set aside or could not be decided. One line per kind of
 * exclusion, one when the defaults were replaced, one when --config overrode the committed config, one
 * per warning. Their count goes on the summary line, so that line is never quoted alone as a clean answer.
 */
function caveatLines({ excluded, config, warnings, counts }) {
  const lines = [];
  for (const [reason] of EXCLUDED_LINES) {
    const hit = reason === 'test-directory' ? splitTestExclusions(excluded, counts).caveat : excluded.filter((e) => e.reason === reason);
    const line = excludedLine(hit, reason);
    if (line) lines.push(line);
  }
  const source = config.configFile || config.fromConfigFile;
  if (config.replaceDefaults) lines.push(`Config (${code(source)}): defaults replaced by ${config.globs.length} custom glob(s)${config.ignore.length ? `; ignore globs: ${config.ignore.length}` : ''}`);
  if (config.configSource === '--config') lines.push(`Config read from --config ${code(config.configFile)}${config.overrides ? `, overriding ${code(config.overrides)}` : ' (the --to commit has no .project/checks.json)'}`);
  for (const w of warnings) lines.push(`Warning: ${cell(w)}`);
  return lines;
}

/** Not a caveat: config that only adds globs, or an ignore that both ends agree on. Said once, below the caveats. */
function configNote(config) {
  if (config.replaceDefaults || (!config.globs.length && !config.ignore.length)) return null;
  const parts = [];
  if (config.globs.length) parts.push(`custom globs: ${config.globs.length} added`);
  if (config.ignore.length) parts.push(`ignore globs: ${config.ignore.length}`);
  return `Note: config (${code(config.configFile || config.fromConfigFile)}): ${parts.join('; ')}`;
}

/** The Note lines: said below the caveats, not counted, and needing no answer. */
function noteLines({ excluded, config, counts }) {
  const lines = [];
  const tests = excludedLine(splitTestExclusions(excluded, counts).note, 'test-directory');
  if (tests) lines.push(`Note: ${tests}`);
  const note = configNote(config);
  if (note) lines.push(note);
  return lines;
}

/** Compute the data steps of <from>..<to>. Throws CheckError (usage or not run); never guesses. */
function collect({ repo, from, to, configPath }) {
  for (const [flag, v] of [['--repo', repo], ['--from', from], ['--to', to]]) {
    if (typeof v !== 'string' || !v.trim()) throw new CheckError(`${flag} is required`, EXIT.USAGE);
  }
  for (const [flag, v] of [['--from', from], ['--to', to]]) {
    if (v.startsWith('-') || /[\0\r\n]/.test(v)) throw new CheckError(`${flag} "${v}" is not a ref`, EXIT.USAGE);
  }
  const cwd = repoRoot(repo);
  const fromSha = resolveCommit(from, '--from', cwd);
  const toSha = resolveCommit(to, '--to', cwd);
  const config = loadDataStepsConfig({ configPath, cwd, fromSha, toSha });
  const byDefault = matcher(DEFAULT_GLOBS);
  const byConfig = matcher(config.globs);
  const ignored = matcher(config.ignore);

  /** null: not a data-step path. Otherwise {step: true} or {excluded: <reason>}. */
  const judge = (p) => {
    const custom = byConfig(p);
    if (!custom && !byDefault(p)) return null;
    if (ignored(p)) return { excluded: 'ignore' };
    if (custom) return { step: true }; // the project named it: listed wherever it sits
    if (config.replaceDefaults) return { excluded: 'defaults-replaced' };
    if (isExcludedTestFile(p)) return { excluded: 'test-directory' };
    return { step: true };
  };

  const warnings = [];
  const ancestor = gitRaw(['merge-base', '--is-ancestor', fromSha, toSha], cwd);
  if (ancestor.status !== 0 && ancestor.status !== 1) throw new CheckError(`git merge-base --is-ancestor failed (exit ${ancestor.status}): ${ancestor.stderr}`, EXIT.NOT_RUN);
  const fromIsAncestor = ancestor.status === 0;
  if (!fromIsAncestor) warnings.push(`--from ${fromSha.slice(0, 7)} is not an ancestor of --to ${toSha.slice(0, 7)}: the list is the tree difference between the two commits, and changes only on the --from side show as reversed`);
  warnings.push(...config.warnings);

  // -z: paths arrive exactly as stored (spaces, quotes, non-ASCII). -M: renames whatever diff.renames says.
  const diffArgs = ['diff', '--name-status', '-z', '-M', `${fromSha}..${toSha}`];
  const diff = gitRaw(diffArgs, cwd);
  if (diff.status !== 0) throw new CheckError(`git ${diffArgs.join(' ')} failed (exit ${diff.status}): ${diff.stderr || 'no output'}`, EXIT.NOT_RUN);
  if (RENAME_SKIPPED.test(diff.stderr)) warnings.push('git skipped rename detection (more changed files than diff.renameLimit): a renamed file shows as one deleted and one added path, each judged on its own');
  const changed = parseNameStatus(diff.stdout);
  const known = [
    ...git(['ls-tree', '-r', '-z', '--name-only', toSha], cwd).split('\0').filter(Boolean),
    ...changed.flatMap((c) => (c.previousPath ? [c.path, c.previousPath] : [c.path])),
  ];
  for (const g of config.currentGlobs) {
    const one = matcher([g]);
    if (!known.some(one)) warnings.push(`dataSteps.globs "${g}" matches no file at --to ${toSha.slice(0, 7)} and no path changed in the range`);
  }
  const roots = revisionRoots(known);
  const appliedMigration = (p) => classify(p) === 'migration' && !isSupportFile(p, roots);

  const steps = [];
  const excluded = [];
  for (const c of changed) {
    const now = judge(c.path);
    const before = c.previousPath ? judge(c.previousPath) : null;
    const nowStep = Boolean(now && now.step);
    const beforeStep = Boolean(before && before.step); // a step renamed out of its directory is still a step
    if (!nowStep && !beforeStep) {
      if (now && now.excluded) excluded.push({ path: c.path, reason: now.excluded });
      else if (before && before.excluded) excluded.push({ path: c.previousPath, reason: before.excluded });
      continue;
    }
    const cls = classify(nowStep ? c.path : c.previousPath);
    const existed = c.status === 'M' || c.status === 'T' || c.status === 'D';
    const editedExisting = (existed && appliedMigration(c.path)) || (beforeStep && appliedMigration(c.previousPath));
    const lookup = c.previousPath ? [c.path, c.previousPath] : [c.path];
    const log = git(['--literal-pathspecs', 'log', '-1', '--format=%h%x09%s', `${fromSha}..${toSha}`, '--', ...lookup], cwd).replace(/\r?\n$/, '');
    const tab = log.indexOf('\t');
    const step = { path: c.path, class: cls, action: c.action, editedExisting, commit: log ? { sha: tab === -1 ? log : log.slice(0, tab), subject: tab === -1 ? '' : log.slice(tab + 1) } : null };
    if (c.previousPath) step.previousPath = c.previousPath;
    steps.push(step);
  }
  const byPath = (a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
  steps.sort((a, b) => CLASSES.indexOf(a.class) - CLASSES.indexOf(b.class) || byPath(a, b));
  excluded.sort(byPath);
  const orphans = steps.filter((s) => !s.commit).length;
  if (orphans && fromIsAncestor) warnings.push(`no commit in the range was found for ${orphans} listed path(s)`);

  const counts = Object.fromEntries(CLASSES.map((c) => [c, steps.filter((s) => s.class === c).length]));
  const hasDataSteps = steps.length > 0;
  const caveats = caveatLines({ excluded, config, warnings, counts });
  return {
    exitCode: EXIT.PASS,
    summary: summaryLine(fromSha, toSha, counts, hasDataSteps) + (caveats.length ? ` (caveats: ${caveats.length}; see below)` : ''),
    repo: cwd,
    from: fromSha,
    to: toSha,
    fromRef: from,
    toRef: to,
    fromIsAncestor,
    hasDataSteps,
    clean: caveats.length === 0,
    counts,
    editedExisting: steps.filter((s) => s.editedExisting).length,
    steps,
    excluded,
    caveats,
    notes: noteLines({ excluded, config, counts }),
    note: configNote(config),
    filesChanged: changed.length,
    globs: config.replaceDefaults ? config.globs : [...DEFAULT_GLOBS, ...config.globs],
    customGlobs: config.globs,
    defaultsReplaced: config.replaceDefaults,
    ignore: config.ignore,
    configSource: config.configSource,
    configFile: config.configFile,
    fromConfigFile: config.fromConfigFile,
    configChanged: config.configChanged,
    warnings,
  };
}

/** The md form: the summary line, a table of the steps, then the caveat lines the summary counts, then the Note lines. */
function toMarkdown(result) {
  if (result.exitCode !== EXIT.PASS) return `Data steps: NOT COMPUTED (${cell(result.summary)})\n`;
  const lines = [result.summary];
  if (result.hasDataSteps) {
    lines.push('', '| Class | Action | Path | Last commit |', '|---|---|---|---|');
    for (const s of result.steps) {
      const action = s.editedExisting ? `${s.action} (EDITED EXISTING)` : s.action;
      const where = s.previousPath ? `${code(s.path)} (was ${code(s.previousPath)})` : code(s.path);
      const commit = s.commit ? `${code(s.commit.sha)} ${cell(s.commit.subject)}`.trim() : '-';
      lines.push(`| ${s.class} | ${action} | ${where} | ${commit} |`);
    }
    const n = result.editedExisting;
    if (n) lines.push('', `**${n} migration ${n === 1 ? 'file that existed at' : 'files that existed at'} ${result.from.slice(0, 7)} ${n === 1 ? 'was' : 'were'} edited or deleted: an applied migration must not be edited.**`);
  }
  for (const c of result.caveats) lines.push('', c);
  for (const n of result.notes) lines.push('', n);
  return lines.join('\n') + '\n';
}

function emit(result, { md, out }) {
  if (!md) {
    process.exitCode = finish({ check: CHECK, ...result }, { out, exit: false }).exitCode;
    return;
  }
  const full = { ok: result.exitCode === EXIT.PASS, check: CHECK, status: STATUS_BY_EXIT[result.exitCode], ...result };
  if (out) {
    fs.mkdirSync(out, { recursive: true });
    fs.writeFileSync(path.join(out, `${CHECK}.json`), JSON.stringify(full, null, 2) + '\n');
  }
  process.stdout.write(toMarkdown(result));
  process.exitCode = result.exitCode;
}

function main(argv) {
  let values;
  let positionals;
  try {
    ({ values, positionals } = parseArgs({
      args: argv,
      options: {
        help: { type: 'boolean', short: 'h' },
        repo: { type: 'string' },
        from: { type: 'string' },
        to: { type: 'string' },
        format: { type: 'string', default: 'json' },
        config: { type: 'string' },
        out: { type: 'string' },
      },
      allowPositionals: true,
      strict: true,
    }));
  } catch (e) {
    process.stderr.write(`${e.message}\n\n${USAGE}\n`);
    const md = argv.some((a, i) => a === '--format=md' || (a === '--format' && argv[i + 1] === 'md'));
    emit({ exitCode: EXIT.USAGE, summary: e.message }, { md });
    return;
  }
  if (values.help) {
    process.stdout.write(USAGE.trim() + '\n');
    return;
  }
  let result;
  try {
    if (!['json', 'md'].includes(values.format)) throw new CheckError(`--format must be json or md, not "${values.format}"`, EXIT.USAGE);
    if (positionals.length) throw new CheckError(`unexpected argument "${positionals[0]}"`, EXIT.USAGE);
    result = collect({ repo: values.repo, from: values.from, to: values.to, configPath: values.config });
  } catch (e) {
    const exitCode = e instanceof CheckError ? e.exitCode : EXIT.NOT_RUN;
    process.stderr.write(`${e instanceof CheckError ? e.message : e.stack || e}\n${exitCode === EXIT.USAGE ? `\n${USAGE}\n` : ''}`);
    result = { exitCode, summary: e.message };
  }
  emit(result, { md: values.format === 'md', out: values.out });
}

if (require.main === module) main(process.argv.slice(2));

module.exports = { DEFAULT_GLOBS, classify, classOf, classesOf, splitTestExclusions, isExcludedTestFile, isSupportFile, parseNameStatus, collect, toMarkdown, summaryLine };
