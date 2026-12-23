#!/usr/bin/env node
'use strict';
/**
 * mount-manifest: proves that the folders run-in-linux.sh mounts really arrived in the container. An engine that does not share a
 * host folder mounts an EMPTY one and reports no error, and a check that finds nothing to look at passes.
 *
 * The host lists every file before the run (`write`) and leaves the list in the --out folder; the container compares its own
 * copies with that list before the check starts (`verify`). A list that is missing there means --out itself did not arrive.
 *
 * Usage: node mount-manifest.js write <out dir> <key>=<host dir> ...           prints the list's file name; exit 0, or 3 with the reason
 *        node mount-manifest.js verify <list file> <key>=<container dir> ...   prints "verified <list file name>" last when all is
 *        there, else exit 3 with what is missing. The caller must see that line: a copy of this file that is cut short may exit 0.
 * Every key of the list must be given to `verify`, "mnt/NAME" by its parent "mnt". The key "repo" is required.
 *
 * Compared: each folder and link exists, each file exists with the same size. Extra entries are fine. Sockets, pipes and devices are
 * not listed. Git's own files change while other sessions use the repository, so in a git folder (`.git`, or the key "gitcommon")
 * only the objects are compared by size, the rest must not have become empty (but a fetch empties and refills FETCH_HEAD), and lock files, temp objects and worktrees/ are
 * left out.
 * Names are kept as bytes (one latin1 character each), because a Linux file name need not be valid UTF-8.
 */
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const LIST_NAME = /^\.run-in-linux-manifest\.[0-9a-f]{16}\.json$/;
const GIT_OBJECT = /(?:^|\/)objects\/(?:[0-9a-f]{2}|pack)\//;
const MAX_SHOWN = 5;

/** The path inside the git folder ("objects/ab/cd"), or null when rel is not in one. */
function gitPart(key, rel) {
  if (key === 'gitcommon') return rel;
  const m = /(?:^|\/)\.git\/(.*)$/.exec(rel);
  return m ? m[1] : null;
}

const at = (dir, rel) => Buffer.concat([Buffer.from(`${dir}/`), Buffer.from(rel, 'latin1')]);
const shown = (rel) => JSON.stringify(Buffer.from(rel, 'latin1').toString());
/** fn(), or null when the entry was deleted while we were listing. */
const unlessGone = (fn) => { try { return fn(); } catch (e) { if (e.code === 'ENOENT') return null; throw e; } };

/** [[relative path, "d" | "l" | size | "+" (any size but 0) | "?" (any size)], ...] of everything below dir. A folder that cannot be read throws. */
function list(key, dir) {
  const entries = [];
  const visit = (relDir) => {
    let found;
    try {
      const read = () => fs.readdirSync(at(dir, relDir), { withFileTypes: true, encoding: 'buffer' });
      found = relDir ? unlessGone(read) || [] : read();
    } catch (e) { throw new Error(`cannot read the folder ${shown(relDir)} in ${dir} (${e.code}), so its files cannot be compared; make it readable or remove it`); }
    for (const e of found) {
      const name = e.name.toString('latin1');
      const rel = relDir ? `${relDir}/${name}` : name;
      const git = gitPart(key, rel);
      if (git !== null && (/\.lock$|(?:^|\/)objects\/(?:.*\/)?\.?tmp[-_]/.test(git) || git === 'worktrees')) continue;
      if (e.isSymbolicLink()) entries.push([rel, 'l']);
      else if (e.isDirectory()) { entries.push([rel, 'd']); visit(rel); }
      else if (e.isFile() && !LIST_NAME.test(name)) {
        const st = unlessGone(() => fs.lstatSync(at(dir, rel)));
        if (!st) continue;
        const exact = git === null || GIT_OBJECT.test(git);
        entries.push([rel, exact ? st.size : st.size && !/(?:^|\/)FETCH_HEAD$/.test(git) ? '+' : '?']);
      }
    }
  };
  visit('');
  return entries;
}

function write(out, pairs) {
  const roots = {};
  for (const [key, dir] of pairs) roots[key] = list(key, dir);
  const name = `.run-in-linux-manifest.${crypto.randomBytes(8).toString('hex')}.json`;
  fs.writeFileSync(path.join(out, name), JSON.stringify(roots), { flag: 'wx', mode: 0o644 });
  return name;
}

/** What is wrong with one entry in the container, or null. */
function problem(dir, [rel, want]) {
  let st;
  try { st = fs.lstatSync(at(dir, rel)); } catch { return 'missing'; }
  if (want === 'l') return null; // how a Windows link or junction shows up is the engine's choice
  if (want === 'd') return st.isDirectory() ? null : 'not a folder';
  if (!st.isFile()) return 'not a file';
  if (want === '?') return null;
  if (want === '+') return st.size ? null : 'empty';
  return st.size === want ? null : `${st.size} bytes, not ${want}`;
}

function verify(file, pairs) {
  const roots = JSON.parse(fs.readFileSync(file, 'utf8'));
  const dirs = new Map(pairs);
  const lines = [];
  for (const [key, entries] of Object.entries(roots)) {
    const [top, name = ''] = key.split('/');
    if (!dirs.has(top)) { lines.push(`${key}: listed by the host, but not compared`); continue; }
    const dir = path.join(dirs.get(top), name);
    const bad = entries.map((e) => [e[0], problem(dir, e)]).filter(([, p]) => p);
    if (!bad.length) continue;
    lines.push(`${key}: ${bad.length} of ${entries.length} entries did not arrive`);
    for (const [rel, p] of bad.slice(0, MAX_SHOWN)) lines.push(`  ${shown(rel)}: ${p}`);
    if (bad.length > MAX_SHOWN) lines.push(`  and ${bad.length - MAX_SHOWN} more`);
  }
  if (!roots.repo) lines.push('the list does not name the repo');
  return lines;
}

if (require.main === module) {
  const [mode, target, ...rest] = process.argv.slice(2);
  const pairs = rest.map((a) => [a.slice(0, a.indexOf('=')), a.slice(a.indexOf('=') + 1)]);
  try {
    if (mode === 'write') process.stdout.write(`${write(target, pairs)}\n`);
    else if (mode === 'verify') {
      const lines = verify(target, pairs);
      if (lines.length) throw new Error(lines.join('\nrun-in-linux:   '));
      process.stdout.write(`verified ${path.basename(target)}\n`);
    } else throw new Error(`mount-manifest.js: unknown mode ${mode}`);
  } catch (e) {
    process.stderr.write(`run-in-linux: ${e.message}\n`);
    process.exitCode = 3;
  }
}

module.exports = { list, write, verify };
