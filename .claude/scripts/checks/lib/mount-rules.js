#!/usr/bin/env node
'use strict';
/**
 * mount-rules: the path canonicalisation and the accept/refuse decision of run-in-linux.sh, in ONE process.
 *
 * Why not bash: on Git Bash every subshell, cygpath, realpath or `pwd -P` is a fork that costs hundreds of ms, and the
 * runner needed a few dozen of them per invocation. Here the paths of --repo, every --mount and --out, the home, temp and
 * APPDATA folders and the named credential folders are resolved with fs and, on Windows, plain JS (path.win32 plus an explicit MSYS spelling conversion; no path is ever put into a command string or a cygpath argv).
 *
 * Usage: node mount-rules.js <checks-dir> <repo|""> <out|""> [<mount> ...]      (env: HOME USERPROFILE TMPDIR TEMP TMP APPDATA LOCALAPPDATA)
 * stdout (success): "RIL1", then one "key=value" line each: image, here, repo, out, gitcommon, gitsha, and one "mount=<host dir><TAB><name>" per --mount, then "END". Any control character in a value is an error (exit 3).
 * A refusal prints "run-in-linux: <why>" on stderr and exits 2 (nothing printed on stdout).
 *
 * The rules (unchanged from the bash version):
 *   - a UNC, //host/share or \\?\ spelling, the Docker socket and the Windows named pipe are refused before anything resolves;
 *   - the named credential folders (~/.aws ~/.ssh ~/.gnupg ~/.docker ~/.config ~/.kube ~/.azure ~/.terraform.d ~/.claude) are refused
 *     before any allow rule, for the path as given AND as resolved, and so is whatever a linked credential folder resolves to;
 *   - a drive or filesystem root, the home directory and its ancestors, %APPDATA% (and its ancestors), %LOCALAPPDATA% outside the temp tree;
 *   - a --mount source or --out target is accepted only inside the target repo, inside the temp tree (the plain union of TMPDIR, TEMP, TMP),
 *     or outside home; --repo under home outside the temp tree must be a git work tree (a .git entry at the path).
 * Comparison is on canonical spellings: resolved, forward slashes, lower case, no trailing slash but a root's.
 */
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');

const CRED_DIRS = ['.aws', '.ssh', '.gnupg', '.docker', '.config', '.kube', '.azure', '.terraform.d', '.claude'];
const WIN = process.platform === 'win32';

class Refuse extends Error {}
/** The rules cannot be established (no usable home): exit 3, not run. */
class Setup extends Error {}
const die = (msg) => { throw new Refuse(msg); };

/**
 * MSYS spellings of a Windows path to the Windows spelling: /c/x, /cygdrive/c/x and /proc/cygdrive/c/x become c:/x. Pure string
 * work, no process. Anything else (including a Windows spelling) is returned unchanged.
 */
function msysToWin(p) {
  // "." / ".." / repeated slashes resolve the MSYS way BEFORE the drive match (/c/../c/x is c:/x; /c/.. is the MSYS root "/").
  // A UNC spelling (//host/share) is left exactly as given: normalize would turn //c/x into /c/x.
  if (/^\/(?!\/)/.test(p)) p = path.posix.normalize(p);
  const m = /^\/(?:proc\/)?cygdrive\/([A-Za-z])(\/.*)?$/.exec(p) || /^\/([A-Za-z])(\/.*)?$/.exec(p);
  return m ? `${m[1]}:${m[2] || '/'}` : p;
}
const rootedCache = new Map();
/**
 * A POSIX-rooted MSYS path that is not a drive spelling (/tmp, /usr/...) lives under the MSYS root: only cygpath knows where. The path
 * goes to cygpath on STDIN (never argv, which the MSYS runtime re-parses: a quote character changes what it sees) and the answer must be
 * exactly one non-empty line; anything else is a refusal, never "could not resolve, so not under home".
 */
function cygRooted(p) {
  if (rootedCache.has(p)) return rootedCache.get(p);
  if (/[\x00\r\n]/.test(p)) die(`cannot canonicalise ${JSON.stringify(p)} (control character)`);
  const r = spawnSync('cygpath', ['-m', '-l', '-f', '-'], { input: `${p}\n`, encoding: 'utf8', windowsHide: true });
  const lines = r.status === 0 && !r.error ? r.stdout.split(/\r?\n/) : [];
  if (lines.length !== 2 || lines[1] !== '' || !lines[0]) die(`cannot canonicalise ${p} (cygpath gave no usable answer); refusing`);
  rootedCache.set(p, lines[0]);
  return lines[0];
}
/** Spell a path absolutely, forward slashes. Windows: pure JS (path.win32) plus the MSYS conversion above; elsewhere path.resolve. */
function spell(p) {
  if (!WIN) return path.resolve(p);
  const w = msysToWin(p);
  if (/^\/(?!\/)/.test(w)) return cygRooted(w);
  return path.win32.resolve(w).replace(/\\/g, '/');
}

/** The raw --mount DIR and NAME of "DIR[:NAME]" (a drive letter's colon is not the separator). */
function mountParts(m) {
  if (/^[A-Za-z]:[/\\]/.test(m)) {
    if (m.slice(2).includes(':')) return [m.slice(0, m.lastIndexOf(':')), m.slice(m.lastIndexOf(':') + 1)];
    return [m, ''];
  }
  if (m.includes(':')) return [m.slice(0, m.indexOf(':')), m.slice(m.indexOf(':') + 1)];
  return [m, ''];
}

/** The canonical comparison spelling of an already-spelled path. */
function canonOf(p) {
  p = p.replace(/\\/g, '/').toLowerCase();
  return /^(\/|[a-z]:\/)$/.test(p) ? p : p.replace(/\/$/, '');
}
function inside(c, p) {
  if (c === p) return true;
  return p.endsWith('/') ? c.startsWith(p) : c.startsWith(`${p}/`);
}

/** The resolved physical path of an existing DIRECTORY (symlinks, junctions, "..", 8.3 names), in forward-slash spelling, or null. */
function physical(raw) {
  const s = spell(raw);
  try {
    if (!fs.statSync(s).isDirectory()) return null;
    let r = fs.realpathSync.native(s).replace(/\\/g, '/');
    if (/^\/\/\?\/[A-Za-z]:\//.test(r)) r = r.slice(4);
    if (!WIN) r = r.replace(/\/{2,}/g, '/');
    return r;
  } catch { return null; }
}

function isSocketPath(s) {
  const l = String(s).toLowerCase();
  return /docker\.sock$/.test(l) || l.includes('docker_engine') || l.startsWith('//./pipe/') || l.startsWith('/var/run/docker') || l.startsWith('/run/docker');
}

function main(argv, env) {
  const [here0, repoArg, outArg, ...mountArgs] = argv;
  const dry = env.RUN_IN_LINUX_DRY === '1'; // --dry-run: decide, but create nothing on disk
  const checksDir = physical(here0) || die(`cannot resolve ${here0}`);

  // ---- homes, temps, APPDATA / LOCALAPPDATA, resolved credential targets
  const homes = [];
  const credTargets = [];
  for (const v of [env.HOME, env.USERPROFILE]) {
    if (!v) continue;
    const d = physical(v);
    if (!d) continue; // unset or missing adds no rule; the check after the loop refuses when none is left
    const c = canonOf(d);
    if (homes.includes(c)) continue;
    homes.push(c);
    for (const sub of CRED_DIRS) {
      try {
        const t = `${d}/${sub}`;
        if (fs.statSync(t).isDirectory()) credTargets.push(canonOf(fs.realpathSync.native(t).replace(/^\\\\\?\\/, '')));
      } catch { /* absent */ }
    }
  }
  if (!homes.length) throw new Setup('cannot establish the home directory (HOME and USERPROFILE are unset, empty or not an existing directory), so the home-based mount rules cannot be applied; fail closed, nothing was run');
  const canonEnv = (v, soft) => {
    if (!v) return '';
    try { const d = physical(v); return d ? canonOf(d) : ''; } catch (e) { if (soft && e instanceof Refuse) return ''; throw e; }
  };
  let temps = [env.TMPDIR, env.TEMP, env.TMP].map((v) => canonEnv(v, true)).filter(Boolean);
  if (!temps.length) { const t = canonEnv('/tmp', true); if (t) temps = [t]; }
  const appdata = canonEnv(env.APPDATA);
  const localappdata = canonEnv(env.LOCALAPPDATA);
  const inTemp = (c) => temps.some((t) => inside(c, t));

  const refuseUnc = (s, what) => {
    if (String(s).replace(/\\/g, '/').startsWith('//')) die(`${what} (${s}) is a UNC, //host/share or \\\\?\\ path; refusing to mount it`);
  };
  /** The path AS GIVEN (before symlinks and junctions resolve), lexically absolute, against the named folders. */
  const refuseGiven = (p, what) => {
    const c = canonOf(spell(p));
    for (const h of homes) for (const sub of CRED_DIRS) if (inside(c, `${h}/${sub}`)) die(`${what} (${p}) is a credentials or agent-config path; refusing to mount it`);
  };
  let repoC = '';
  /** p is an existing directory, already resolved. kind: repo | mount | out. */
  const refuseSensitive = (p, what, kind) => {
    const c = canonOf(p);
    if (isSocketPath(p) || isSocketPath(c)) die(`${what} (${p}) is the Docker socket; refusing to mount it`);
    if (c === '/' || /^[a-z]:\/?$/.test(c)) die(`${what} (${p}) is a drive or filesystem root; refusing to mount it`);
    if (WIN) { const mr = canonOf(physical('/') || cygRooted('/')); if (c === mr) die(`${what} (${p}) is the MSYS root (the Git install folder), a filesystem root; refusing to mount it`); }
    for (const h of homes) {
      if (c === h) die(`${what} is your home directory; refusing to mount it`);
      if (inside(h, c)) die(`${what} (${p}) contains your home directory; refusing to mount it`);
      for (const sub of CRED_DIRS) if (inside(c, `${h}/${sub}`)) die(`${what} (${p}) is a credentials or agent-config path; refusing to mount it`);
    }
    for (const t of credTargets) if (inside(c, t)) die(`${what} (${p}) is, or is inside, a credentials folder that a named credentials path resolves to; refusing to mount it`);
    if (appdata) {
      if (inside(c, appdata)) die(`${what} (${p}) is under %APPDATA% (credentials); refusing to mount it`);
      if (inside(appdata, c)) die(`${what} (${p}) contains %APPDATA% (credentials); refusing to mount it`);
    }
    if (localappdata && inside(c, localappdata) && !inTemp(c)) die(`${what} (${p}) is under %LOCALAPPDATA% outside the temp directory (browser profiles, tokens); refusing to mount it`);
    const inHome = homes.some((h) => inside(c, h));
    if (kind === 'repo') {
      if (inHome && !inTemp(c) && !fs.existsSync(`${p}/.git`)) die(`${what} (${p}) is under your home directory but is not a git work tree (no .git); refusing to mount it`);
      return;
    }
    if (repoC && inside(c, repoC)) return;
    if (inTemp(c)) return;
    if (!inHome) return;
    die(`${what} (${p}) is inside your home directory but not the target repo or the temp directory; refusing to mount it`);
  };

  // ---- --repo
  let repo = repoArg;
  if (!repo) {
    const g = spawnSync('git', ['rev-parse', '--show-toplevel'], { encoding: 'utf8', windowsHide: true });
    repo = g.status === 0 && g.stdout.trim() ? g.stdout.trim() : process.cwd();
  }
  refuseUnc(repo, '--repo');
  refuseGiven(repo, '--repo');
  repo = physical(repo) || die('repo dir not found');
  refuseSensitive(repo, '--repo', 'repo');
  repoC = canonOf(repo);

  // ---- --mount DIR[:NAME]
  const mounts = [];
  for (const m of mountArgs) {
    if (isSocketPath(m)) die(`--mount ${m} is the Docker socket; refusing to mount it`);
    refuseUnc(m, `--mount ${m}`);
    let [d, n] = mountParts(m);
    if (isSocketPath(d)) die(`--mount ${m} is the Docker socket; refusing to mount it`);
    try {
      const sp = spell(d);
      if (fs.existsSync(sp) && !fs.statSync(sp).isDirectory() && isSocketPath(fs.realpathSync.native(sp))) die(`--mount ${m} resolves to the Docker socket; refusing to mount it`);
    } catch (e) { if (e instanceof Refuse) throw e; }
    refuseGiven(d, `--mount ${m}`);
    d = physical(d) || die(`--mount dir not found: ${m}`);
    refuseSensitive(d, `--mount ${m}`, 'mount');
    if (!n) n = d.replace(/\/+$/, '').split('/').pop();
    if (n.includes('/') || n.startsWith('.') || n === '') die(`bad --mount name: ${n}`);
    mounts.push(`${d}	${n}`);
  }

  // ---- --out (default: a new temp dir). The decision comes first, on the RESOLVED target (its nearest existing ancestor plus the
  // not-yet-existing rest); the folder is created only after acceptance, so a refused --out leaves nothing on disk.
  let out = outArg;
  let madeDefault = '';
  if (!out) {
    const b = spell(env.TMPDIR || '/tmp');
    out = `${b.replace(/\/$/, '')}/run-in-linux-out.`;
    if (!dry) out = madeDefault = fs.mkdtempSync(out);
    else out += 'DRYRUN';
    process.stderr.write(`run-in-linux: output dir ${out}\n`);
  }
  try {
    if (isSocketPath(out)) die(`--out ${out} is the Docker socket; refusing to mount it`);
    refuseUnc(out, '--out');
    refuseGiven(out, '--out');
    const given = spell(out);
    let anc = given;
    while (!fs.existsSync(anc) && path.dirname(anc) !== anc) anc = path.dirname(anc);
    const ancP = physical(anc) || die(`--out dir not found: ${out}`);
    const rest = given.slice(anc.length).replace(/^[/\\]+/, '');
    refuseSensitive(rest ? `${ancP.replace(/\/$/, '')}/${rest}` : ancP, '--out', 'out');
    if (dry) {
      out = rest ? `${ancP.replace(/\/$/, '')}/${rest}` : ancP; // a dry run creates nothing: the decision above is on the resolved target
    } else {
      if (rest) { try { fs.mkdirSync(given, { recursive: true }); } catch { die(`cannot create --out ${out}`); } }
      out = physical(out) || die(`--out dir not found: ${out}`);
      refuseSensitive(out, '--out', 'out');
    }
  } catch (e) {
    if (madeDefault) { try { fs.rmSync(madeDefault, { recursive: true, force: true }); } catch { /* best effort */ } }
    throw e;
  }

  // ---- a worktree's shared .git folder
  let gitcommon = '';
  let gitsha = '';
  try {
    if (fs.statSync(`${repo}/.git`).isFile()) {
      const git = (...a) => spawnSync('git', ['-C', repo, ...a], { encoding: 'utf8', windowsHide: true });
      const c = git('rev-parse', '--path-format=absolute', '--git-common-dir');
      if (c.status !== 0 || !c.stdout.trim()) die("cannot resolve the worktree's git dir");
      const s = git('rev-parse', 'HEAD');
      gitsha = s.stdout.trim();
      gitcommon = spell(c.stdout.trim());
    }
  } catch (e) { if (e instanceof Refuse) throw e; }

  let image = '';
  try { image = crypto.createHash('sha256').update(fs.readFileSync(path.join(here0, 'linux', 'Dockerfile'))).digest('hex').slice(0, 12); } catch { /* no Dockerfile: docker reports it */ }
  return { image, here: checksDir, repo, out, gitcommon, gitsha, mounts };
}

if (require.main === module) {
  try {
    const r = main(process.argv.slice(2), process.env);
    for (const v of [r.image, r.here, r.repo, r.out, r.gitcommon, r.gitsha, ...r.mounts.flatMap((m) => m.split('	'))]) {
      if (/[ -]/.test(v)) throw new Error('a resolved value holds a control character');
    }
    const lines = ['RIL1', `image=${r.image}`, `here=${r.here}`, `repo=${r.repo}`, `out=${r.out}`, `gitcommon=${r.gitcommon}`, `gitsha=${r.gitsha}`, ...r.mounts.map((m) => `mount=${m}`), 'END'];
    process.stdout.write(`${lines.join('\n')}\n`);
  } catch (e) {
    if (e instanceof Refuse || e instanceof Setup) process.stderr.write(`run-in-linux: ${e.message}\n`);
    else process.stderr.write(`run-in-linux: internal error in mount-rules.js: ${e && e.stack || e}\n`);
    process.exit(e instanceof Refuse ? 2 : 3);
  }
}

module.exports = { main, canonOf, inside, isSocketPath, msysToWin };

