#!/usr/bin/env node
'use strict';
// PreToolUse on Bash (and PowerShell): blocks destructive git and prod terraform commands, and PR merges
// (`gh api -X PUT .../pulls/<n>/merge`, `gh pr merge`) that lack the FC-14 code-review verdict.
// Every `git push` is first run as `git push --dry-run --porcelain` (same cwd and arguments), so git itself resolves
// refspecs, push.default, remote.<name>.push and push URLs; an update of refs/heads/main or master is blocked unless
// the tree diff it brings is all under `.project/` or that push URL is fleet-state. A failed dry run blocks.
// The dry run sees the repo before the command runs, so a push must be the only git command in its Bash call that can
// change commits, branches, the index or refs, except a chain wholly in the fleet-state checkout and a plain call whose
// pushes can only reach a feature branch (plainCall, onlyFeaturePushes).
// A committing git command (`commit`, or `merge`/`cherry-pick`/`revert`/`rebase`/`am --continue`) is refused while the index
// holds unmerged paths or when the lines it would add hold merge-conflict markers; and after a git command that can leave
// conflicts in the same Bash call, since the check sees the repo before the call runs (coordinator P-8, 2026-12-13).
// AWS CodePipeline calls that answer an approval or get round one are refused in every account (checkPipelineApproval, standard AWS-12).
// PreToolUse on `mcp__*__merge_pull_request`: always blocks, pointing to the `gh api` merge.
// PreToolUse on `mcp__*__push_files` / `mcp__*__create_or_update_file`: blocks a write to the default branch.
// Rules and what to do instead: docs/agent-conventions/hooks.md. Kill switch: FLEET_HOOKS=off.
// Each block carries a `gate` reason code (blockReason), which runHook logs as a gate-event line.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');
const crypto = require('node:crypto');
const C = require('./lib/common');

/** The home directory the shell expands `~` and `$HOME` to (Git Bash sets HOME to `/c/Users/<me>`). */
const homeDir = () => C.nativePath(String(process.env.HOME || os.homedir()).replace(/\\/g, '/'));

let cygpathMissing = false;
/** `cygpath -w` of an MSYS path (`/tmp/x`), or null when cygpath is not on PATH or fails. */
function cygpath(p) {
  if (cygpathMissing) return null;
  const r = spawnSync('cygpath', ['-w', p], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 2000 });
  if (r.error) { cygpathMissing = r.error.code === 'ENOENT'; return null; }
  const out = r.status === 0 ? String(r.stdout || '').trim() : '';
  return out || null;
}

/** A directory word as the shell would read it -> a native absolute path: `~`, `$HOME` and `${HOME}` (PowerShell
 * `$env:HOME`/`$env:USERPROFILE`) expanded; on Windows an MSYS drive path (`/c/x`) becomes `C:/x` and another MSYS
 * path (`/tmp/x`) goes through `cygpath -w` when it is on PATH (`/mnt/c/...` stays as it is); resolved against
 * `base`; and, where it exists, with symlinks and junctions followed (`~/.claude/fleet` -> the fleet-state checkout). */
function shellPath(base, word) {
  let p = String(word == null || word === '' ? '.' : word);
  p = p.replace(/^(?:~|\$HOME|\$\{HOME\}|\$env:HOME|\$env:USERPROFILE)(?=[\\/]|$)/i, () => homeDir());
  if (process.platform === 'win32') {
    if (/^\/[a-zA-Z](?:\/|$)/.test(p)) p = `${p[1].toUpperCase()}:/${p.slice(3)}`;
    else if (/^\/(?!\/|mnt\/)/.test(p)) p = cygpath(p) || p;
  }
  const abs = path.resolve(base || '.', p);
  try { return fs.realpathSync.native(abs); } catch { return abs; }
}

const isDir = (p) => { try { return fs.statSync(p).isDirectory(); } catch { return false; } };

/** Index just past the line that closes a heredoc body opened before `from` (or s.length). */
function skipBody(s, from, done) {
  let start = from;
  while (start < s.length) {
    let nl = s.indexOf('\n', start); if (nl < 0) nl = s.length;
    if (done(s.slice(start, nl).replace(/\r$/, ''))) return nl;
    start = nl + 1;
  }
  return s.length;
}

/** Split a shell command into segments of word tokens, honouring quotes. Not a full parser.
 * Heredoc bodies (`<<EOF`, `<<-'EOF'`) and PowerShell here-strings (`@'...'@`, `@"..."@`) are data,
 * not commands, so they are skipped: a file written through a heredoc may mention `git reset --hard`.
 * Command substitutions inside double quotes (`"$(...)"`) and backtick substitutions (Bash) are
 * commands, so their text is returned in `segs.subs` for the caller to check too. With `opts.ps`
 * (PowerShell) a backtick escapes the next character instead. Redirections (`2>&1`, `> /dev/null`, `>>log`, `<in`,
 * `&>x`, `<<<word`, PowerShell `*>$null`) are not words of the command: the operator, its fd and its target are dropped. */
function segments(cmd, opts = {}) {
  const segs = []; let cur = []; let word = ''; let inWord = false; let q = null;
  const heredocs = []; const subs = []; const bodies = []; // bodies: heredoc text, by the segment whose command reads it
  const quoted = []; let curQ = new Set(); let wordQ = false; // words built with quotes or escapes, by segment and index
  let dropNext = false; // the next word is a redirection target
  let psVar = false; // inside a PowerShell `${...}` variable name
  const endWord = () => {
    if (inWord) { if (dropNext) dropNext = false; else { if (wordQ) curQ.add(cur.length); cur.push(word); } word = ''; inWord = false; }
    wordQ = false;
  };
  const endSeg = () => { endWord(); dropNext = false; if (cur.length) { segs.push(cur); quoted.push(curQ); } cur = []; curQ = new Set(); };
  const s = String(cmd || '');
  /** Text of `$( ... )` opening at i (s[i] === '$'), and the index of its closing paren. */
  const dollarParen = (i) => {
    let depth = 0; let sq = false;
    for (let j = i + 1; j < s.length; j++) {
      if (sq) { if (s[j] === "'") sq = false; continue; }
      if (s[j] === "'") sq = true;
      else if (s[j] === '(') depth += 1;
      else if (s[j] === ')' && --depth === 0) return [s.slice(i + 2, j), j];
    }
    return [s.slice(i + 2), s.length];
  };
  const backtick = (i) => { const j = s.indexOf('`', i + 1); return j < 0 ? [s.slice(i + 1), s.length] : [s.slice(i + 1, j), j]; };
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (q) {
      if (ch === q) q = null;
      else if (ch === '\\' && q === '"' && i + 1 < s.length) word += s[++i];
      else if (q === '"' && opts.ps && ch === '`' && i + 1 < s.length) word += s[++i];
      else if (q === '"' && !opts.ps && ch === '`') { const [inner, j] = backtick(i); subs.push(inner); i = j; }
      else if (q === '"' && ch === '$' && s[i + 1] === '(') { const [inner, j] = dollarParen(i); subs.push(inner); i = j; }
      else word += ch;
      continue;
    }
    if (ch === '`' && opts.ps) { if (s[i + 1] === '\n') { i++; continue; } if (i + 1 < s.length) { word += s[++i]; inWord = true; wordQ = true; } continue; }
    if (ch === '`') { const [inner, j] = backtick(i); subs.push(inner); endWord(); i = j; continue; }
    if (ch === '<' && s[i + 1] === '<' && s[i + 2] !== '<') {
      const m = /^<<(-?)[ \t]*(?:'([^'\n]*)'|"([^"\n]*)"|\\?([^\s;&|()<>'"]+))/.exec(s.slice(i));
      if (m) {
        const delim = m[2] !== undefined ? m[2] : (m[3] !== undefined ? m[3] : m[4]);
        heredocs.push({ delim, strip: m[1] === '-', seg: segs.length });
        endWord(); i += m[0].length - 1; continue;
      }
    }
    if (ch === '\n' && heredocs.length) {
      endSeg();
      let pos = i + 1;
      for (const h of heredocs.splice(0)) {
        const end = skipBody(s, pos, (line) => (h.strip ? line.replace(/^\t+/, '') : line) === h.delim);
        bodies.push({ seg: h.seg, body: s.slice(pos, end) });
        pos = end + 1;
      }
      i = pos - 1; continue;
    }
    if (ch === '@' && (s[i + 1] === "'" || s[i + 1] === '"') && /^\r?\n/.test(s.slice(i + 2, i + 4))) {
      const close = `${s[i + 1]}@`;
      endSeg();
      i = skipBody(s, s.indexOf('\n', i) + 1, (line) => line.startsWith(close)) - 1; continue;
    }
    if (ch === '"' || ch === "'") { q = ch; inWord = true; wordQ = true; continue; }
    if (ch === '\\' && i + 1 < s.length && s[i + 1] !== '\n') { word += s[++i]; inWord = true; wordQ = true; continue; }
    if (ch === '\\' && s[i + 1] === '\n') { i++; continue; }
    if (ch === '>' || ch === '<' || (ch === '&' && s[i + 1] === '>')) {
      const op = /^(?:&>>?|>>|>\||>&|>|<<<|<>|<&|<)/.exec(s.slice(i))[0];
      // `2>`, `2>>`, `2>&1`; PowerShell `*>`: the fd word belongs to the redirection.
      if (inWord && !wordQ && (/^\d+$/.test(word) || (opts.ps && word === '*'))) { word = ''; inWord = false; } else endWord();
      i += op.length - 1;
      const fd = op.endsWith('&') ? /^(?:\d+-?|-)/.exec(s.slice(i + 1)) : null;
      if (fd) i += fd[0].length; else dropNext = true; // `>&2` is complete; `> file`, `>&file` take a target word
      continue;
    }
    if (ch === ';' || ch === '\n' || ch === '&' || ch === '|' || ch === '(' || ch === ')') { endSeg(); continue; }
    // PowerShell script blocks (`ForEach-Object { git push }`, `%{...}`, switch arms): their commands are segments of their own.
    if (opts.ps && ch === '{' && inWord && /\$$/.test(word)) { word += ch; psVar = true; continue; }
    if (opts.ps && ch === '}' && psVar) { word += ch; psVar = false; continue; }
    if (opts.ps && (ch === '{' || ch === '}')) { endSeg(); continue; }
    if (/\s/.test(ch)) { endWord(); continue; }
    word += ch; inWord = true;
  }
  endSeg();
  Object.defineProperty(segs, 'subs', { value: subs, enumerable: false });
  Object.defineProperty(segs, 'quoted', { value: quoted, enumerable: false });
  Object.defineProperty(segs, 'heredocs', { value: bodies, enumerable: false });
  return segs;
}

const ENV_ASSIGN = /^[A-Za-z_][A-Za-z0-9_]*=/;

/** Prefix commands that run the rest of the line: their options that take a value, and how many
 * positional words they take before the command (`timeout 30 gh ...`). */
const WRAPPERS = {
  sudo: { arg: ['-u', '-g', '-h', '-p', '-C', '-D', '-r', '-t', '-U', '-T', '--user', '--group', '--host', '--prompt', '--chdir', '--role', '--type', '--other-user', '--command-timeout'] },
  env: { arg: ['-u', '--unset', '-C', '--chdir'] },
  command: {}, exec: { arg: ['-a'] }, time: { arg: ['-f', '--format', '-o', '--output'] }, nohup: {},
  nice: { arg: ['-n', '--adjustment'] }, ionice: { arg: ['-c', '-n', '-p'] }, stdbuf: { arg: ['-i', '-o', '-e'] },
  timeout: { arg: ['-s', '--signal', '-k', '--kill-after'], positional: 1 },
  builtin: {}, repeat: { positional: 1 }, caffeinate: { arg: ['-w', '-t'] },
  // parallel, like xargs, adds arguments the hook cannot see.
  parallel: { arg: ['-j', '--jobs', '-S', '--sshlogin', '-a', '--arg-file', '-d', '--delimiter', '-I', '--joblog', '--results', '--tmpdir', '-n', '--max-args', '-N', '--colsep', '-C'] },
  // xargs runs the rest with arguments read from stdin, which the hook cannot see (`t.xargs`).
  xargs: { arg: ['-I', '-L', '-n', '-P', '-s', '-d', '-E', '-a', '--max-args', '--max-procs', '--max-lines', '--delimiter', '--arg-file', '--replace', '--eof', '--max-chars', '--process-slot-var'] },
};

// Shell reserved words (Bash and PowerShell) that may stand before a command in a segment: `if true; then git push; fi`
// is the segments `if true` and `then git push`, and `{ git commit; }` the segment `{ git commit`. The command after
// them runs, so they are dropped like a wrapper (coordinator, 2026-12-13, after the review of PR 200).
// zsh precommand modifiers (`noglob`, `nocorrect`, `-`) stand before a command the same way.
const KEYWORDS = new Set(['!', '{', '}', 'if', 'then', 'else', 'elif', 'while', 'until', 'do', 'elseif', 'try', 'finally', 'noglob', 'nocorrect', '-']);

function stripPrefix(tokens) {
  let t = tokens.slice();
  const env = {}; let xargs = false; let xargsStdin = false;
  while (t.length) {
    const m = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(t[0]);
    if (m) { env[m[1]] = m[2]; t = t.slice(1); continue; }
    if (KEYWORDS.has(t[0])) { t = t.slice(1); continue; }
    if (t[0] === 'function') { t = t.slice(2); continue; } // `function name { ...`: the body's first command follows
    if (t[0] === 'coproc') { t = t.slice(t[2] === '{' ? 2 : 1); continue; } // `coproc cmd` or `coproc NAME { cmd; }`
    const w = WRAPPERS[t[0]];
    if (!w) break;
    const xw = t[0];
    if (xw === 'xargs' || xw === 'parallel') xargs = true;
    t = t.slice(1);
    while (t.length && t[0].startsWith('-')) {
      if (t[0] === '--') { t = t.slice(1); break; }
      // Options that leave the command's stdin on the pipe: GNU xargs -a/--arg-file (its arguments come from the file),
      // GNU parallel --pipe/--pipepart/--spreadstdin (the input goes to the job's stdin) and -a.
      if ((xw === 'xargs' || xw === 'parallel') && /^(-a|--arg-file)/.test(t[0])) xargsStdin = true;
      if (xw === 'parallel' && /^--(pipe|pipepart|spreadstdin)$/.test(t[0])) xargsStdin = true;
      // `env -S 'cmd args'` splits its value into the command's words.
      if (w === WRAPPERS.env && /^(-S|--split-string)(=|$)/.test(t[0])) {
        const v = /^(-S|--split-string)$/.test(t[0]) ? String(t[1] || '') : t[0].replace(/^(-S|--split-string=)/, '');
        t = [...v.split(/\s+/).filter(Boolean), ...t.slice(/^(-S|--split-string)$/.test(t[0]) ? 2 : 1)]; break;
      }
      if (w === WRAPPERS.env && /^-S./.test(t[0])) { t = [...t[0].slice(2).split(/\s+/).filter(Boolean), ...t.slice(1)]; break; }
      t = t.slice((w.arg || []).includes(t[0]) ? 2 : 1);
    }
    t = t.slice(w.positional || 0);
  }
  t.env = env;
  if (xargs) t.xargs = true;
  if (xargsStdin) t.xargsStdin = true;
  return t;
}

const SHELLS = ['bash', 'sh', 'zsh', 'dash', 'ksh', 'fish'];

/** True when shell words `t` (no -c) read commands from stdin: `-s`, or no script operand (`echo cmd | bash`, `bash <<< 'cmd'`). */
function readsStdin(t) {
  for (let k = 1; k < t.length; k++) {
    const x = t[k];
    if (/^--?(version|help)$/.test(x)) return false;
    if (x === '--') return k + 1 >= t.length;
    if (['-o', '+o', '-O', '+O', '--rcfile', '--init-file', '-C', '--init-command'].includes(x)) { k += 1; continue; }
    if (/^-[a-zA-Z]*s[a-zA-Z]*$/.test(x)) return true;
    if (/^[-+]/.test(x)) continue;
    return false; // a script file: not read (a known limit)
  }
  return true;
}
/** Heredoc bodies in `segs` that a shell runs (`bash <<EOF`, `sh -s <<EOF`): commands, not data. `{ seg, body }`, in order. */
function shellBodies(segs) {
  return segs.heredocs.filter((h) => { const t = segs[h.seg] ? stripPrefix(segs[h.seg]) : []; return t.length && SHELLS.includes(baseName(t[0])) && !innerCommand(baseName(t[0]), t); });
}

/** The command text a shell wrapper runs (`bash -c '...'`, `eval ...`, `pwsh -Command ...`, `iex ...`), else null. */
function innerCommand(b, t) {
  if (SHELLS.includes(b)) {
    const i = t.findIndex((x, k) => k > 0 && /^-[a-z]*c[a-z]*$/.test(x));
    return i > 0 && t[i + 1] !== undefined ? { cmd: t[i + 1], ps: false } : null;
  }
  if (b === 'eval') return { cmd: t.slice(1).join(' '), ps: false };
  if (b === 'pwsh' || b === 'powershell') {
    const i = t.findIndex((x, k) => k > 0 && /^-(c|command)$/i.test(x));
    return i > 0 ? { cmd: t.slice(i + 1).join(' '), ps: true } : null;
  }
  if (b === 'iex' || b === 'invoke-expression') return { cmd: t.slice(1).filter((x) => !/^-command$/i.test(x)).join(' '), ps: true };
  if (b === 'cmd') { const i = t.findIndex((x) => /^\/[ck]$/i.test(x)); return i > 0 ? { cmd: t.slice(i + 1).join(' '), ps: false } : null; }
  return null;
}

function baseName(tok) { return path.basename(String(tok || '')).replace(/\.exe$/i, '').toLowerCase(); }

// The one-letter options of `gh api` and `gh pr merge` that take a value, and the long ones.
const GH_VALUE = { api: ['XHfFqtp', /^--(?:method|header|raw-field|field|input|jq|template|hostname|preview|cache)$/], merge: ['bFRtA', /^--(?:body|body-file|repo|subject|author-email|match-head-commit)$/] };
/** `gh` tokens as the checks read them: the command words first, since gh also takes flags before and between them
 * (`gh -R o/r pr merge 7`), and `gh api` / `gh pr merge` options one per token (`-iXPUT` is `-i -X PUT`). */
function ghWords(tokens) {
  const words = []; const rest = []; let i = 1;
  for (; i < tokens.length && words.length < (/^(?:pr|release)$/.test(words[0]) ? 2 : 1) && tokens[i] !== '--'; i++) {
    const t = tokens[i];
    if (!t.startsWith('-')) { words.push(t); continue; }
    rest.push(t);
    // As gh finds its command: a flag with no `=` before the command takes the next word.
    if (!/=|^--(?:help|version)$|^-h$/.test(t) && (t.startsWith('--') || t.length === 2) && i + 1 < tokens.length) rest.push(tokens[++i]);
  }
  rest.push(...tokens.slice(i));
  const [short, long] = GH_VALUE[words[0] === 'pr' ? words[1] : words[0]] || [];
  const out = [tokens[0], ...words];
  for (let k = 0; k < rest.length; k++) {
    const t = rest[k];
    if (short && long.test(t)) { out.push(t); if (k + 1 < rest.length) out.push(rest[++k]); continue; }
    if (!short || !/^-[^-]/.test(t)) { out.push(t); continue; }
    for (let c = 1; c < t.length; c++) {
      out.push(`-${t[c]}`);
      if (!short.includes(t[c])) continue;
      const v = t.slice(c + 1).replace(/^=/, '');
      if (v) out.push(v); else if (k + 1 < rest.length) out.push(rest[++k]);
      break;
    }
  }
  return Object.assign(out, { env: tokens.env, xargs: tokens.xargs, xargsStdin: tokens.xargsStdin });
}

/** git global options -> {cwd, sub, args}. */
function parseGit(tokens, cwd) {
  let i = 1; let dir = cwd; const env = tokens.env || {}; const dirWords = [];
  while (i < tokens.length && tokens[i].startsWith('-')) {
    const t = tokens[i];
    if (t === '-C') { dirWords.push(String(tokens[i + 1] || '.')); dir = shellPath(dir, tokens[i + 1]); i += 2; continue; }
    if (t === '-c' || t === '--git-dir' || t === '--work-tree' || t === '--namespace') { i += 2; continue; }
    i += 1;
  }
  // runPrefix: the global options without `-C`; the hook's own git calls run in `cwd` (every -C applied) instead, as
  // Windows git cannot read an MSYS `-C /c/x` or a `-C ~/x` the shell would have expanded.
  const prefix = tokens.slice(1, i);
  const runPrefix = prefix.filter((x, k) => x !== '-C' && prefix[k - 1] !== '-C');
  return { cwd: dir, sub: tokens[i], subIdx: i, args: tokens.slice(i + 1), env, prefix, runPrefix, dirWords, shellCwd: cwd };
}

function currentBranch(cwd, ctx) {
  if (ctx.currentBranch) return ctx.currentBranch(cwd);
  try { return C.git(cwd, ['rev-parse', '--abbrev-ref', 'HEAD']).trim(); } catch { return null; }
}

function localBranch(cwd, name, ctx) {
  if (ctx.localBranch) return ctx.localBranch(cwd, name);
  try { C.git(cwd, ['show-ref', '--verify', '--quiet', `refs/heads/${name}`]); return true; } catch { return false; }
}

const PROTECTED = ['main', 'master'];

const PR_FLOW = 'Push a branch instead (`git push -u origin <branch>`), open a PR '
  + '(`gh api repos/<owner>/<repo>/pulls -f title=... -f head=<branch> -f base=main -F body=@pr-body.md`), and let the code-reviewer review and merge it (FC-14).';
// All pushes in one command share PUSH_BUDGET_MS, kept under the hook's 30 s timeout: a hook that times out does not block.
const DRY_RUN_MS = 12000;
const DIFF_MS = 5000;
const PUSH_BUDGET_MS = 24000;
const MAIN_REF = /^refs\/heads\/(main|master)$/;

/** Environment for the hook's own git calls: the session's, never the command's `VAR=x` prefixes (a GIT_* or SSH*
 * one blocks first), no system config, and never a credential prompt. */
// GIT_NO_REPLACE_OBJECTS: a `git replace` ref would otherwise make every read here (the request commit, the remote main's
// config, a tag's ancestry) see an object of the agent's choosing in place of the real one (review of claude PR 183).
const gitEnv = () => ({ ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never', GIT_NO_REPLACE_OBJECTS: '1' });

// ---- The remote's main, read from GitHub --------------------------------------------------------------------------------
// What is on the remote's main (the FL-21 tag rule, the window config, the window version tag) is read from GitHub's API
// for the repository the push goes to, never with `git ls-remote`: the repo's own config (`url.<x>.insteadOf`) can send
// ls-remote to another repository while `pushInsteadOf` keeps the push on the real one, and ls-remote also matches
// `refs/heads/main` as a suffix (review of claude PRs 183 and 184). A read that fails, or the push's time budget running
// out, fails closed. Tests inject ctx.gh (hooks/test/fake-github.js answers from a bare repository).

/** The text of one `gh api <endpoint>` read, within the push's time budget; throws when it fails or the budget is spent. */
function ghRead(ctx, endpoint) {
  const left = ctx.pushBudget ? ctx.pushBudget.until - Date.now() : DRY_RUN_MS;
  const ms = Math.min(DEFAULT_LOOKUP_MS, left);
  if (ms < 500) throw new Error('out of time for the checks');
  return String(ctx.gh ? ctx.gh(['api', endpoint]) : runGh(['api', endpoint], ctx.env || process.env, ms));
}

/** The sha of `refs/heads/main` of `slug` on GitHub (the exact ref); throws when it cannot be read. */
function githubMainSha(ctx, slug) {
  const v = JSON.parse(ghRead(ctx, `repos/${slug}/git/ref/heads/main`));
  if (!(v && v.ref === 'refs/heads/main' && v.object && v.object.type === 'commit' && /^[0-9a-f]{40}$/.test(String(v.object.sha)))) throw new Error('no main commit in the answer');
  return v.object.sha;
}

// ---- The push's repository (review of claude PR 185, coordinator decision 2026-12-13) --------------------------------
// What the checks read from GitHub is the push's repository only when the push really goes there. The dry run's `To` must
// be a github.com repository URL, and nothing may send the push elsewhere than that URL shows: `core.sshCommand`
// (or GIT_SSH / GIT_SSH_COMMAND) runs another program for an ssh URL, and `url.<x>.pushInsteadOf` and
// `remote.<name>.pushurl` rewrite where a push goes. Any of them, set anywhere git reads config (an include too), fails
// closed; so does a target that is not github.com, and a config that cannot be read. Tests name their bare repositories as
// GitHub repos with ctx.githubRemotes ({url: 'owner/repo'}).
const GITHUB_URL = /^(?:https:\/\/(?:[A-Za-z0-9._~!$&'()*+,;=:%-]+@)?github\.com\/|ssh:\/\/git@github\.com(?::22)?\/|git@github\.com:)([A-Za-z0-9](?:[A-Za-z0-9-]{0,38}))\/([A-Za-z0-9._-]+?)(?:\.git)?\/?$/i;
/** `owner/repo` of a github.com repository URL, or null for anything else. */
function githubSlugOf(url) {
  const m = GITHUB_URL.exec(String(url || ''));
  return m && !/^\.+$/.test(m[2]) ? `${m[1]}/${m[2]}` : null;
}
const PUSH_REDIRECT = /^(core\.sshcommand|url\..*\.pushinsteadof|remote\..*\.pushurl)$/;
// The keys that hold a URL the push may use: a remote's url, an insteadOf base (in the key), and the keys that pick the push's
// remote, which may hold a URL instead of a name (`remote.pushDefault`, `branch.<name>.pushRemote`/`.remote`).
const PUSH_URL_KEYS = '^(core\\.sshcommand|url\\..*\\.(push)?insteadof|remote\\..*\\.(push)?url|remote\\.pushdefault|branch\\..*\\.(push)?remote)$';
// git prints `To` with everything up to `@` dropped, while curl ends the authority at `?`, `#` or `\`: so
// `https://127.0.0.1:8443?@github.com/o/r` shows as github.com and goes to 127.0.0.1 (review of PR 188). A URL the push
// may use must have no `@`, or only an RFC 3986 userinfo before its last one.
const USERINFO = /^[A-Za-z0-9._~!$&'()*+,;=:%-]*$/;
function hidesHost(s) {
  const str = String(s || '');
  const at = str.lastIndexOf('@');
  if (at < 0) return false;
  const i = str.indexOf('://');
  if (i >= 0) return i > at || !USERINFO.test(str.slice(i + 3, at));
  // scp-like `user@host:path`; a refspec such as `HEAD@{1}:main` has a plain name before its `@`.
  return /^[^/]*:/.test(str.slice(at)) ? !USERINFO.test(str.slice(0, at)) : false;
}
/** Why the push may go elsewhere than its `To` URL shows, or null. */
function pushRedirect(g, ctx) {
  const base = ctx.env || process.env;
  const v = ['GIT_SSH', 'GIT_SSH_COMMAND'].find((k) => base[k]);
  if (v) return `\`${v}\` is set in the environment`;
  // Every argument may be the repository (an option bundle such as `-uo x <url>` moves it; round 3 of PR 188), except a
  // reflog refspec (`feature/x@{1}:y`): `@{` before any `:` and no `://`.
  const reflogSpec = (x) => !x.includes('://') && /@\{/.test(x.split(':')[0]);
  const arg = (g.args || []).map(String).filter((x) => !reflogSpec(x)).find(hidesHost);
  if (arg) return `the push URL ${arg} hides another host in its user part (git shows only what follows its \`@\` as the target)`;
  // The config the real push reads: the session's environment, the system config included (no GIT_CONFIG_NOSYSTEM unless
  // the session sets it); it runs no program.
  const env = { ...base, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never', GIT_NO_REPLACE_OBJECTS: '1' };
  // -z: NUL ends each entry and a newline ends its key, so a value with a newline stays one value.
  const r = spawnSync('git', [...g.runPrefix, 'config', '-z', '--get-regexp', PUSH_URL_KEYS], { cwd: g.cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: DIFF_MS, env });
  if (r.status === 1 && !String(r.stdout || '')) return null; // none set
  if (r.status !== 0) return `git's config could not be read (${String(r.stderr || r.error || `exit ${r.status}`).trim().split('\n')[0]})`;
  for (const entry of String(r.stdout).split('\0').filter(Boolean)) {
    const nl = entry.indexOf('\n');
    const key = nl < 0 ? entry : entry.slice(0, nl);
    const val = nl < 0 ? '' : entry.slice(nl + 1);
    if (PUSH_REDIRECT.test(key.toLowerCase())) return `\`${key}\` is set in git's config`;
    const url = /\.insteadof$/i.test(key) ? key.slice(4, -'.insteadof'.length) : val;
    if (hidesHost(url)) return `\`${key}\` (${url}) hides another host in its user part (git shows only what follows its \`@\` as the target)`;
  }
  return null;
}
const namedRemote = (url, ctx) => (ctx.githubRemotes && Object.prototype.hasOwnProperty.call(ctx.githubRemotes, url) ? ctx.githubRemotes[url] : githubSlugOf(url));
/** {slug} of the push's GitHub repository (the dry run's `To`), or {why} it cannot be trusted to be one. */
function pushTarget(g, url, ctx) {
  const named = namedRemote(url, ctx);
  if (!named) {
    // A cloud session's origin is the GitHub proxy, whose URL form is not yet recorded (coordinator decision 3, P-8): fail
    // closed and say so, so the next cloud run records it and the form can then be accepted here.
    const cloud = isCloud(ctx) ? '. In a cloud session the origin is the GitHub proxy: cloud origin URL form unknown; record it (`git remote get-url origin`) in docs/cloud-environment.md so this check can accept it' : '';
    return { why: `the push goes to ${url || 'no URL'}, which is not a github.com repository, so what it changes cannot be read from GitHub${cloud}` };
  }
  const red = pushRedirect(g, ctx);
  if (red) return { why: `${red}, which can send the push to another repository than ${url} shows` };
  return { slug: named };
}
const firstLineOf = (e) => String((e && e.message) || e).split('\n')[0];

/** The dry run's argv: the push's own words (segments() already stopped at `|`, `;`, `&&`, `||` and dropped redirections). */
function dryRunArgv(g) {
  // core.abbrev=no: full shas in the summary; --no-verify: no pre-push hook; -q/--quiet would hide the `To` blocks.
  const args = g.args.filter((x) => x !== '-q' && x !== '--quiet');
  return [...g.runPrefix, '-c', 'core.abbrev=no', 'push', '--dry-run', '--porcelain', '--no-verify', ...args];
}

/** Run the push as `git push --dry-run --porcelain` in g.cwd -> {stdout, stderr, status, timedOut, error}. Tests inject ctx.dryRunPush. */
function dryRunPush(g, ctx) {
  const argv = dryRunArgv(g);
  const key = JSON.stringify([g.cwd, argv, g.env]); // decide reads a call twice; each push runs once
  if (ctx.dryRuns && ctx.dryRuns.has(key)) return ctx.dryRuns.get(key);
  const r = runDryRun(g, ctx, argv);
  if (ctx.dryRuns) ctx.dryRuns.set(key, r);
  return r;
}

function runDryRun(g, ctx, argv) {
  if (ctx.dryRunPush) return ctx.dryRunPush(g.cwd, argv, g);
  const left = ctx.pushBudget ? ctx.pushBudget.until - Date.now() : DRY_RUN_MS;
  if (left < 2000) return { stdout: '', stderr: `no time left in the ${PUSH_BUDGET_MS / 1000} s budget for one command's pushes; run each push in its own Bash call`, status: null };
  const r = spawnSync('git', argv, { cwd: g.cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: Math.min(DRY_RUN_MS, left), env: gitEnv(g), maxBuffer: 16 * 1024 * 1024 });
  return { stdout: r.stdout || '', stderr: r.stderr || '', status: r.status, timedOut: !!(r.error && r.error.code === 'ETIMEDOUT'), error: r.error && r.error.message };
}

/** `git push --porcelain` stdout -> [{url, refs: [{flag, from, to, summary}]}], one block per `To <url>`. */
function parsePorcelain(out) {
  const blocks = []; let cur = null;
  for (const line of String(out || '').split(/\r?\n/)) {
    if (line.startsWith('To ')) { cur = { url: line.slice(3).trim(), refs: [] }; blocks.push(cur); continue; }
    if (line === 'Done') { cur = null; continue; }
    const m = /^([ +\-*!=])\t([^\t]*)\t(.*)$/.exec(line);
    if (m && cur) { const i = m[2].indexOf(':'); cur.refs.push({ flag: m[1], from: i < 0 ? '' : m[2].slice(0, i), to: i < 0 ? m[2] : m[2].slice(i + 1), summary: m[3] }); }
  }
  return blocks;
}

/** Paths that differ between two commits (tree diff, both sides of a rename), or null when git cannot say. */
function diffFiles(g, from, to, ctx) {
  if (ctx.diffFiles) return ctx.diffFiles(g, from, to);
  try {
    return execFileSync('git', [...g.runPrefix, 'diff', '--name-only', '--no-renames', from, to], { cwd: g.cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: DIFF_MS, env: gitEnv(g), maxBuffer: 64 * 1024 * 1024 })
      .split(/\r?\n/).filter(Boolean);
  } catch { return null; }
}

// The fleet-state exception holds only when the push really goes to ericreilly999/fleet-state (coordinator decision 1, P-8):
// locally the `To` must be that github.com repository; in a cloud session, whose origin is the GitHub proxy (its URL form
// not yet recorded, decision 3), an http(s) URL whose path is /ericreilly999/fleet-state(.git) after at most one segment
// (`/git/`, with no `%`; review of PR 190: a longer or percent-encoded path could name another repository first) is accepted. Either way
// nothing may send the push elsewhere (pushRedirect: GIT_SSH*, core.sshCommand, pushInsteadOf, pushurl, a hidden host).
const CLOUD_FLEET_STATE_URL = /^https?:\/\/[^/?#\\@\s]+\/(?:[^/?#\\@%\s]+\/)?ericreilly999\/fleet-state(?:\.git)?\/?$/i;
function isFleetState(g, url, ctx) {
  const named = namedRemote(url, ctx);
  if (named ? named.toLowerCase() !== FLEET_STATE_SLUG : !(isCloud(ctx) && CLOUD_FLEET_STATE_URL.test(url))) return false;
  return !pushRedirect(g, ctx);
}

// ---- Release-request branches (FL-19 B, FL-20 B, owner 2026-10-24; docs/agent-conventions/cloud-releases.md) --------
// `release/<dev|staging|prod>/<sha>` and `test/dev/<sha>` pushes start pipeline runs; they are ordinary branch pushes
// here (main is never touched). A push that writes `release/prod/*` needs the approving card's id in the command's own
// environment, `FLEET_PROD_RELEASE_APPROVED=<id> git push ...` (the FLEET_TAG_APPROVED pattern), equal to the request
// commit's `Release-Card` trailer. A prod `plan` request carries no card (its run gives the change hash the card then
// names, FJ35), so it needs no id; deleting a request branch releases nothing (`deleted-ref`), so it needs none either.
// ---- Tags (CI-13; FL-21 A, owner 2026-10-25) ---------------------------------------------------------------------
// A release-candidate or prod release tag is cut under its commit's decided prod release card (FL-26 A, 2026-11-06),
// cited as `FLEET_TAG_APPROVED=<release card id>`. Other version
// tags on merged main need none: the pipeline cuts them from a pushed `release/tag/<tag>/<sha>` request (platform
// Q-54). Until that workflow exists, `FLEET_TAG_APPROVED=FL-21` covers a module or template version tag
// (`<path>/vX.Y.Z`) whose commit is on origin/main; a plain `vX.Y.Z` is the release form and keeps its card.
const TAG_ID = /^[A-Z][A-Z0-9]{0,5}-\d+$/;
const FL21_TAG = /^[a-z0-9][a-z0-9._-]*(\/[a-z0-9][a-z0-9._-]*)*\/v\d+\.\d+\.\d+$/;
const TAG_MSG = 'Tag pushes need an owner decision when they are release-candidate or prod release tags (Tier 3): the decided prod release card (a decide card, kind release) of the tag\'s commit (FL-26, no separate tag card), so push the branch without tags, '
  + 'and once that card is approved push with its id, `FLEET_TAG_APPROVED=GC-123 git push origin <tag>`. A module or template version tag (`<path>/vX.Y.Z`) on a commit on origin/main '
  + 'needs no card (FL-21, P-11): until the pipeline cuts tags from a `release/tag/<tag>/<sha>` request, push it with `FLEET_TAG_APPROVED=FL-21 git push origin <tag>`.';

/** null when `rev` names a commit that is an ancestor of the REMOTE's main, else why not. The remote's main and the
 * ancestry are read from GitHub's API for the push's repository (above), never the local origin/main ref, which a command
 * can move (review of #60), and never ls-remote. GitHub that cannot be read fails closed. Tests may inject
 * ctx.remoteMainCheck, or ctx.gh. */
function onRemoteMain(g, url, rev, ctx) {
  if (ctx.remoteMainCheck) return ctx.remoteMainCheck(g.cwd, url, rev);
  if (!rev || /^-/.test(rev)) return 'the tag names no commit';
  const c = spawnSync('git', [...g.runPrefix, 'rev-parse', '--verify', '--quiet', `${rev}^{commit}`], { cwd: g.cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: DIFF_MS, env: gitEnv() });
  const sha = c.status === 0 ? String(c.stdout).trim() : '';
  if (!/^[0-9a-f]{40}$/.test(sha)) return `${rev} is not a commit here`;
  const t = pushTarget(g, url, ctx);
  if (t.why) return t.why;
  const slug = t.slug;
  let main;
  try { main = githubMainSha(ctx, slug); } catch (e) { return `the remote's main of ${slug} could not be read from GitHub (${firstLineOf(e)})`; }
  let st;
  try { st = JSON.parse(ghRead(ctx, `repos/${slug}/compare/${sha}...${main}`)).status; } catch (e) {
    return `${rev} is not an ancestor of the remote's main ${main.slice(0, 12)} as far as GitHub shows (the compare could not be read from GitHub: ${firstLineOf(e)}; is the commit pushed?)`;
  }
  return st === 'ahead' || st === 'identical' ? null : `${rev} is not an ancestor of the remote's main ${main.slice(0, 12)} (compare status ${st})`;
}

/** The FL-21 tag rule for one tag write, shared by `git push` and the API: `create` is true only for a new tag.
 * Returns the block message, or null. `mainCheck()` returns null when the commit is on the remote's main. */
function tagRule({ id, name, create, del, mainCheck, windowRun, windowCheck }) {
  if (!TAG_ID.test(id)) {
    // The release window's version tag (below): only through `git push`, which passes windowCheck.
    if (!windowRun || !windowCheck) return TAG_MSG;
    if (del) return `Tag pushes under FLEET_TAG_WINDOW_RUN cut a window version tag once; this deletes ${name}. A tag delete needs its own owner decision.`;
    if (!create) return `Tag pushes under FLEET_TAG_WINDOW_RUN cut a window version tag once; this moves the existing tag ${name}. A tag move needs its own owner decision.`;
    const why = windowCheck();
    return why ? `Tag pushes under FLEET_TAG_WINDOW_RUN need a window run that released this commit as this version: ${name}: ${why}. Otherwise push with the release card, ${TAG_MSG}` : null;
  }
  if (id !== 'FL-21') return null; // a card id: the reviewer and the PM's card check verify it
  if (del) return `Tag pushes under FL-21 cut new version tags; this deletes ${name}. A tag delete needs its own owner decision.`;
  if (!create) return `Tag pushes under FL-21 cut new version tags only; this moves the existing tag ${name}, which changes what everything pinned to it gets. A tag move needs its own owner decision.`;
  if (!FL21_TAG.test(name)) return `Tag pushes under FL-21 cover module and template version tags (\`<path>/vX.Y.Z\`) only; ${name} is the release-candidate or release form, which needs its own card. ${TAG_MSG}`;
  const why = mainCheck();
  if (why) return `Tag pushes under FL-21 need the tag's commit on main: ${name}: ${why}. Tag only a merged commit.`;
  return null;
}

// ---- The release window's version tag (coordinator decision, P-8, 2026-12-13; platform spec pl1 12.83.12) ------------
// A window run's `tag` job pushes `vX.Y.Z` itself; when a tag ruleset refuses it (`tag: not-pushed refused`) a session may
// push it with no card, as `FLEET_TAG_WINDOW_RUN=<run id> git push origin vX.Y.Z`, only when all of these hold, every one
// read from GitHub's API for the repo the push goes to (never `ls-remote`, which the repo's own `insteadOf` can point at
// another repo, and never a local ref or a replace ref; review of claude PR 184):
//  - the tag's commit (`<sha>`) is on main and is the `candidate` of a valid PASS window release record
//    (`.project/verification/release-<8>.md`) at main whose `version` is X.Y.Z;
//  - the run is a completed, `success`, first-attempt `workflow_dispatch` run of terraform-release.yml in this repo,
//    dispatched (as `release-window.yml` does) on `release/prod/gate-<root slug>-<sha>`, whose head commit has the one
//    parent `<sha>` and `<sha>`'s tree: so the workflow files it ran are the candidate's own, reviewed on main, not an
//    edited copy on some branch. Its head sha is that request commit, never `<sha>`, so the decision's "head sha equal to
//    the commit" is checked as this head branch and parent;
//  - its `release / result` job printed exactly one result line, and it reads `released sha=<first 8 of sha> ... run=<id>`
//    for this repo: a rolled-back run also ends `success`, and only `released` means the verdict was ok;
//  - no `vX.Y.Z` tag exists (a new ref in the dry run, and none in the API).
// Anything else keeps the card rule. A move or a delete stays refused, and the API and MCP routes still need the card.
// Every call shares the push's time budget and fails closed when it runs out (a hook that times out does not block).
const WINDOW_TAG = /^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const WINDOW_RUN_ID = /^[1-9]\d{0,19}$/;
const WINDOW_RESULT_LINE = /^(?:\d{4}-\d{2}-\d{2}T\S+Z )?release-window: (\S+) (\S+) (\d{4}-\d{2}-\d{2}) ([a-z-]+) sha=([0-9a-f]{8}) prev=(\S+) gate=(\S+) run=(\d+) detail=(\S+)$/;
const RELEASE_WORKFLOW = '.github/workflows/terraform-release.yml';
const RESULT_JOB = 'release / result'; // the caller's `release` job calls terraform-pipeline.yml, whose job is `result`
const SHA40 = /^[0-9a-f]{40}$/;

/** null when run `runId` released commit `rev` as version `name` (see above), else why not. */
function windowTagCheck(g, url, rev, name, runId, ctx) {
  if (!WINDOW_TAG.test(name)) return 'only a plain vX.Y.Z tag is a window version tag';
  if (!WINDOW_RUN_ID.test(runId)) return `FLEET_TAG_WINDOW_RUN must be the window run id (digits), not ${JSON.stringify(runId)}`;
  if (!rev || /^-/.test(rev)) return 'the tag names no commit';
  const c = spawnSync('git', [...g.runPrefix, 'rev-parse', '--verify', '--quiet', `${rev}^{commit}`], { cwd: g.cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: DIFF_MS, env: gitEnv() });
  const sha = c.status === 0 ? String(c.stdout).trim() : '';
  if (!SHA40.test(sha)) return `${rev} is not a commit here`;
  const t = pushTarget(g, url, ctx);
  if (t.why) return t.why;
  const slug = t.slug;
  const json = (endpoint) => JSON.parse(ghRead(ctx, endpoint));
  const text = (endpoint) => ghRead(ctx, endpoint);
  const step = (what, fn) => { try { return { v: fn() }; } catch (e) { return { why: `${what} could not be read (${String((e && e.message) || e).split('\n')[0]})` }; } };
  // The tag.
  let s = step(`the tags of ${slug}`, () => json(`repos/${slug}/git/matching-refs/tags/${name}`));
  if (s.why) return s.why;
  if (!Array.isArray(s.v)) return `the tags of ${slug} could not be read`;
  if (s.v.some((x) => x && x.ref === `refs/tags/${name}`)) return `${name} already exists on ${slug}`;
  // Main, and the commit on it.
  s = step(`main of ${slug}`, () => githubMainSha(ctx, slug));
  if (s.why) return s.why;
  const main = s.v;
  s = step(`the compare of ${sha.slice(0, 12)} with main`, () => json(`repos/${slug}/compare/${sha}...${main}`));
  if (s.why) return s.why;
  if (!s.v || !['ahead', 'identical'].includes(s.v.status)) return `${sha.slice(0, 12)} is not on main of ${slug} (compare status ${s.v && s.v.status})`;
  // The record at main.
  const recPath = `.project/verification/release-${sha.slice(0, 8)}.md`;
  s = step(`${recPath} at main ${main.slice(0, 12)}`, () => json(`repos/${slug}/contents/${recPath}?ref=${main}`));
  if (s.why) return `no window release record: ${s.why}`;
  if (!s.v || s.v.type !== 'file' || s.v.encoding !== 'base64') return `no window release record ${recPath} at main ${main.slice(0, 12)}`;
  let SR; try { SR = require('../scripts/checks/signoff-read.js'); } catch { return 'signoff-read.js could not be loaded to read the record'; }
  const fm = SR.parseFrontMatter(Buffer.from(String(s.v.content || ''), 'base64').toString('utf8'));
  if (!fm) return `${recPath} has no front matter`;
  const problems = SR.validate(fm, { pr: 'release', sha });
  if (problems.length) return `${recPath} is not a valid release record (${problems.join('; ')})`;
  if (fm.result !== 'PASS') return `${recPath} is not PASS`;
  if (String(fm.candidate || '').toLowerCase() !== sha) return `${recPath} is not a window record of ${sha.slice(0, 12)} (its candidate is ${fm.candidate || 'missing'})`;
  if (`v${fm.version}` !== name) return `${recPath} names version ${fm.version}, not ${name.slice(1)}`;
  // The run.
  s = step(`run ${runId} of ${slug}`, () => json(`repos/${slug}/actions/runs/${runId}`));
  if (s.why) return s.why;
  const wr = s.v || {};
  const wfPath = String(wr.path || '').split('@')[0];
  if (String(wr.id) !== runId || wfPath !== RELEASE_WORKFLOW || wr.event !== 'workflow_dispatch' || wr.status !== 'completed' || wr.conclusion !== 'success'
    || Number(wr.run_attempt) !== 1 || String((wr.repository || {}).full_name || '').toLowerCase() !== slug.toLowerCase()) {
    return `run ${runId} is not a completed, successful, first-attempt window run (workflow_dispatch of ${RELEASE_WORKFLOW}) of ${slug}`
      + ` (it is ${wfPath || '?'}, ${wr.event || '?'}, ${wr.status || '?'}/${wr.conclusion || '?'}, attempt ${wr.run_attempt || '?'}, ${(wr.repository || {}).full_name || '?'})`;
  }
  if (!new RegExp(`^release/prod/gate-[A-Za-z0-9._-]+-${sha}$`).test(String(wr.head_branch || ''))) return `run ${runId} was dispatched on ${wr.head_branch || '?'}, not on a gate request of ${sha.slice(0, 12)}`;
  if (!SHA40.test(String(wr.head_sha || ''))) return `run ${runId} has no head commit`;
  s = step(`the head commit of run ${runId}`, () => [json(`repos/${slug}/git/commits/${wr.head_sha}`), json(`repos/${slug}/git/commits/${sha}`)]);
  if (s.why) return s.why;
  const [head, cand] = s.v;
  const parents = ((head && head.parents) || []).map((p) => p && p.sha);
  if (parents.length !== 1 || parents[0] !== sha || !head.tree || !cand || !cand.tree || head.tree.sha !== cand.tree.sha) {
    return `run ${runId}'s head commit ${String(wr.head_sha).slice(0, 12)} is not a gate request of ${sha.slice(0, 12)} (one parent ${sha.slice(0, 12)} and its tree), so the workflow it ran is not the candidate's`;
  }
  s = step(`the jobs of run ${runId}`, () => json(`repos/${slug}/actions/runs/${runId}/jobs?per_page=100`));
  if (s.why) return s.why;
  const jobs = ((s.v && s.v.jobs) || []).filter((j) => j && j.name === RESULT_JOB);
  if (jobs.length !== 1 || !/^\d+$/.test(String(jobs[0].id))) return `run ${runId} has no single \`${RESULT_JOB}\` job`;
  s = step(`the ${RESULT_JOB} job log of run ${runId}`, () => text(`repos/${slug}/actions/jobs/${jobs[0].id}/logs`));
  if (s.why) return s.why;
  const lines = s.v.split(/\r?\n/).map((l) => WINDOW_RESULT_LINE.exec(l)).filter(Boolean);
  if (lines.length !== 1) return `run ${runId} printed ${lines.length} release-window result lines, not one`;
  const [, repo, , , outcome, short, , , rid] = lines[0];
  if (repo.toLowerCase() !== slug.toLowerCase() || rid !== runId) return `the result line of run ${runId} is for ${repo} run ${rid}`;
  if (outcome !== 'released') return `the result line of run ${runId} says ${outcome}, not released`;
  if (short !== sha.slice(0, 8)) return `run ${runId} released ${short}, not ${sha.slice(0, 8)}`;
  return null;
}

/** Block message for one tag ref of the dry run, else null. Only `*` (a new ref) is a create; `+` is a forced move. */
function checkTagRef(g, ref, ctx, url) {
  const name = ref.to.replace(/^refs\/tags\//, '');
  const windowRun = String((g.env || {}).FLEET_TAG_WINDOW_RUN || '');
  const rule = tagRule({ id: String((g.env || {}).FLEET_TAG_APPROVED || ''), name, create: ref.flag === '*', del: ref.flag === '-', mainCheck: () => onRemoteMain(g, url, ref.from, ctx),
    windowRun, windowCheck: () => windowTagCheck(g, url, ref.from, name, windowRun, ctx) });
  if (rule || ref.flag === '-') return rule;
  return checkTagManifest(g, ref, name, ctx);
}

// ---- A family tag carries its VENDOR-MANIFEST block (relay R-platform-20261217-5; platform T-4560, PR 849) -------------
// platform's tools/pipeline/v1.21.0 was pushed with a one-line message, so `vendor.py` refuses it (`no-manifest`), and a
// pushed tag is never moved or deleted (v1.21.1 repaired it). So in a repo whose checkout holds
// `scripts/vendor/check_tag_manifest.py` (platform), a `git push` that writes a `tools/*` or `modules/*` tag, once the tag
// rule above passes, runs `python3 -I scripts/vendor/check_tag_manifest.py --tag <tag>` at the repo's top level and blocks
// unless it exits 0 (a timeout or a failure to start fails closed). The script reads the LOCAL `refs/tags/<tag>`, so the push
// must send that same object (a `<sha>:refs/tags/<tag>` push of anything else blocks). Any other tag, a delete, a repo
// without the script and a bare repository (no work tree, so no checked-out script) are not checked; any other failure to
// find the top level (a timeout, a git that cannot start, a push run from inside .git) blocks (review of PR 218). Nor are
// `gh api` and `gh release` tag writes checked: they write the tag on GitHub, so no local tag object exists for the script
// to read (they still need a card or FL-21). The script is the checkout's own copy: a rail against a forgotten block, not
// against an edited script. Tests may inject ctx.tagManifest(g, name) -> {status, stderr} for the script run,
// ctx.tagManifestMs for its time limit, and ctx.tagManifestGit(args, run) for the hook's own git calls here.
const FAMILY_TAG_PREFIX = /^(tools|modules)\//;
const TAG_MANIFEST_SCRIPT = 'scripts/vendor/check_tag_manifest.py';
const TAG_MANIFEST_MS = 8000;

/** Block message when a family tag push in a repo with check_tag_manifest.py does not pass it, else null. */
function checkTagManifest(g, ref, name, ctx) {
  if (!FAMILY_TAG_PREFIX.test(name)) return null;
  // The hook's git calls, each bounded by what is left of the push budget.
  const gitRun = (args) => {
    const left = ctx.pushBudget ? ctx.pushBudget.until - Date.now() : DIFF_MS;
    if (left <= 0) return { status: null, stdout: '', stderr: '', error: Object.assign(new Error('the push time budget ran out'), { code: 'ETIMEDOUT' }) };
    return spawnSync('git', [...g.runPrefix, ...args], { cwd: g.cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: Math.min(DIFF_MS, left), env: gitEnv() });
  };
  const run = ctx.tagManifestGit ? (args) => ctx.tagManifestGit(args, gitRun) : gitRun;
  const top = run(['rev-parse', '--show-toplevel']);
  const root = !top.error && top.status === 0 ? String(top.stdout).trim() : '';
  if (!root) {
    // Let the push through only when the repository is bare: it has no work tree, so no checked-out script to run.
    const bare = top.error ? null : run(['rev-parse', '--is-bare-repository']);
    if (bare && !bare.error && bare.status === 0 && String(bare.stdout).trim() === 'true') return null;
    const said = String(top.stderr || '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean).pop();
    const why = top.error ? (top.error.code === 'ETIMEDOUT' ? 'timed out' : `could not run (${top.error.code || top.error.message})`)
      : top.status === 0 ? 'printed no path' : `exited ${top.status}${said ? `: ${said.slice(0, 200)}` : ''}`;
    return `Family tag pushes (\`tools/*\`, \`modules/*\`) run \`${TAG_MANIFEST_SCRIPT}\` when the repo has one, and the guard could not find the repository's top level `
      + `to look for it, so it fails closed: ${name} (\`git rev-parse --show-toplevel\` in ${g.cwd} ${why}, and the repository is not bare). `
      + `Push the tag from the repository's work tree (not from inside .git); if git was only slow, retry the push on its own.`;
  }
  if (!fs.existsSync(path.join(root, ...TAG_MANIFEST_SCRIPT.split('/')))) return null; // not a repo with the check
  const head = `Family tag pushes in a repo with \`${TAG_MANIFEST_SCRIPT}\` must pass it first (vendor.py refuses a \`tools/*\` or \`modules/*\` tag without a valid VENDOR-MANIFEST block, and a pushed tag is never moved or deleted): ${name}`;
  const fix = ` To fix: run \`python3 -I ${TAG_MANIFEST_SCRIPT} --tag ${name}\` in ${root} and read its \`check-tag-manifest: <code>\` line. If the tag is not on the remote yet, delete the local tag (\`git tag -d ${name}\`), `
    + `write its message with the block (\`make_manifest.py --family <family> --tag ${name}\` at the tagged commit), check the file with \`${TAG_MANIFEST_SCRIPT} --tag ${name} --message-file <file> --commit <sha>\`, `
    + `cut it with \`git tag -a -F <file> ${name} <sha>\` and push it by name again. If ${name} already went out without a block, cut the next patch version on the same commit instead (scripts/vendor/README.md, At tag time).`;
  const local = run(['rev-parse', '--verify', '--quiet', `refs/tags/${name}`]);
  const localSha = local.status === 0 ? String(local.stdout).trim() : '';
  const sent = ref.from && !/^-/.test(ref.from) ? run(['rev-parse', '--verify', '--quiet', ref.from]) : null;
  const sentSha = sent && sent.status === 0 ? String(sent.stdout).trim() : '';
  const failed = [local, sent].find((x) => x && x.error);
  if (failed) {
    return `${head}: the guard could not read the local tag or the object this push sends (\`git rev-parse\` ${failed.error.code === 'ETIMEDOUT' ? 'timed out' : `could not run (${failed.error.code || failed.error.message})`}), so it fails closed. Retry the push on its own.${fix}`;
  }
  if (!localSha || sentSha !== localSha) {
    return `${head}: the check reads the local tag refs/tags/${name}, and this push sends ${ref.from || 'an object it does not name'}${localSha ? ', which is not that tag' : ' while no such local tag exists'}. Push the tag by its own name (\`git push origin ${name}\`).${fix}`;
  }
  const cap = ctx.tagManifestMs || TAG_MANIFEST_MS;
  const left = ctx.pushBudget ? ctx.pushBudget.until - Date.now() : cap;
  const ms = Math.min(cap, left);
  if (ms < 500) return `${head}: the push ran out of time before \`${TAG_MANIFEST_SCRIPT} --tag ${name}\` could run, so it fails closed. Retry the push on its own.${fix}`;
  let r;
  if (ctx.tagManifest) r = ctx.tagManifest(g, name);
  else {
    const args = ['-I', path.join(root, ...TAG_MANIFEST_SCRIPT.split('/')), '--tag', name];
    const opts = { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: ms, env: gitEnv() };
    r = spawnSync('python3', args, opts);
    if (r.error && r.error.code === 'ENOENT') r = spawnSync('python', args, opts);
  }
  if (r && r.status === 0 && !r.error) return null;
  const said = String((r && r.stderr) || '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean).pop();
  const why = r && r.error && r.error.code === 'ETIMEDOUT' ? `it timed out after ${Math.round(ms / 1000)} s`
    : r && r.error ? `python3 could not run it (${r.error.code || r.error.message})`
      : `it exited ${r ? r.status : 'without a status'}${said ? `: ${said.slice(0, 200)}` : ''}`;
  return `${head}: \`python3 -I ${TAG_MANIFEST_SCRIPT} --tag ${name}\` in ${root} refused it (${why}).${fix}`;
}

/** `gh release create <tag>` (makes the tag when it does not exist), `gh release edit --tag <new>` (moves the release to
 * another tag) and `gh release delete --cleanup-tag`, under the same tag rule. The default target is the default
 * branch, taken as main; any other `--target` must be a literal commit on main. */
function checkGhRelease(tokens, cwd, ctx) {
  if (tokens[1] !== 'release' || !['create', 'edit', 'delete'].includes(tokens[2])) return null;
  const VALUE = new Set(['-n', '--notes', '-F', '--notes-file', '-t', '--title', '--target', '--discussion-category', '--notes-start-tag', '-R', '--repo', '--tag', '-a', '--assets']);
  const opt = {}; const pos = [];
  for (let i = 3; i < tokens.length; i++) {
    const t = tokens[i]; const eq = /^(--?[A-Za-z-]+)=(.*)$/.exec(t);
    if (eq) { opt[eq[1]] = eq[2]; continue; }
    if (VALUE.has(t)) { opt[t] = tokens[++i]; continue; }
    if (t.startsWith('-')) { opt[t] = true; continue; }
    pos.push(t);
  }
  const id = String((tokens.env || {}).FLEET_TAG_APPROVED || '');
  if (tokens[2] === 'delete') return opt['--cleanup-tag'] ? tagRule({ id, name: String(pos[0] || ''), del: true }) : null;
  if (tokens[2] === 'edit') return opt['--tag'] != null ? tagRule({ id, name: String(opt['--tag']), create: false }) : null;
  const name = String(pos[0] || '');
  if (!name || NON_LITERAL.test(name)) return 'Tag pushes are checked on every `gh release create`, and this one names its tag through a variable or not at all. Name the tag literally.';
  const target = opt['--target'];
  const repoFlag = opt['-R'] || opt['--repo'];
  return tagRule({ id, name, create: true, del: false, mainCheck: () => {
    if (target == null || target === 'main') return null;
    const r = (repoFlag && slugFrom(repoFlag)) || originRepo(cwd, ctx);
    if (!r) return 'the repository is not named (`--repo`) and has no origin remote';
    return onGitHubMain(r.owner, r.repo, target, ctx);
  } });
}

/** null when `sha` is on main of `owner/repo`, read through the REST compare API (main is ahead of or equal to sha). */
function onGitHubMain(owner, repo, sha, ctx) {
  if (ctx.remoteMainCheck) return ctx.remoteMainCheck(null, `${owner}/${repo}`, sha);
  if (!/^[0-9a-f]{40}$/.test(String(sha || ''))) return 'the sha is not a literal 40-character commit id';
  try {
    const out = ctx.gh ? ctx.gh(['api', `repos/${owner}/${repo}/compare/${sha}...main`]) : runGh(['api', `repos/${owner}/${repo}/compare/${sha}...main`], ctx.env || process.env, DEFAULT_LOOKUP_MS);
    const st = JSON.parse(out).status;
    return st === 'ahead' || st === 'identical' ? null : `${sha.slice(0, 12)} is not on main (compare status ${st})`;
  } catch { return `main of ${owner}/${repo} could not be read`; }
}

const PROD_REQUEST_REF = /^refs\/heads\/release\/prod\//;
const RELEASE_REQUEST_REF = /^refs\/heads\/release\/(dev|staging|prod)\//;
const RELEASE_TRAILERS = ['Release-Root', 'Release-Mode', 'Release-Card', 'Release-Change-Hash']; // the gate's ALLOWED_TRAILERS up to v1.13.0
// tools/pipeline v1.14.0 (B-158, platform PR 766; spec pl1 12.82.6 (b), (b1), 12.83.48 ruling (3)) adds a fifth key, taken in
// one form only: once, on a `release: prod apply` request pushed to `release/prod/<sha>`, as 40 lowercase hex other than
// `<sha>`, beside `Release-Card` and with no `Release-Change-Hash` (the gate's `trailers`, `bad-input`, `hash-not-allowed`).
// A refused attempt still uses the card's one rollback (`rollback-used`, S-197), so the hook also checks what the gate's
// request check reads from the commit itself (the subject `release: prod apply <root> <P>`, one parent `<P>`, the tree of
// `<P>`, no `Release-Allow` or `Release-Drill`), and refuses the key in a repo whose gate on the remote's main (the pipeline
// runs it from its trusted checkout of main) does not list it. What the gate reads from GitHub (whether the failed run is a
// prepared rollback, its scope, the store) stays the gate's.
const ROLLBACK_TRAILER = 'Release-Rollback-Of';
const PROD_SHA_REF = /^release\/prod\/([0-9a-f]{40})$/;
const GATE_PATH = 'scripts/pipeline/release_gate.py';
const CARD_ID = /^[A-Z][A-Z0-9]*-\d+$/; // the gate's card-format rule for Release-Card; release cards are never lettered (decision-card-validate.js release_id)
const PROD_PLAN_SUBJECT = /^release: prod plan \S+ [0-9a-f]{40}$/;

/** The full message of the commit `rev` names in the push's repo, or null. Tests inject ctx.commitMessage. */
function commitMessage(g, rev, ctx) {
  if (ctx.commitMessage) return ctx.commitMessage(g.cwd, rev);
  if (!rev || /^[-]/.test(rev)) return null;
  try {
    return execFileSync('git', [...g.runPrefix, 'show', '-s', '--format=%B', rev, '--'], { cwd: g.cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: DIFF_MS, env: gitEnv(g) });
  } catch { return null; }
}

/** {subject, trailers: {key: [values]}, keys: [key]} of a request commit message, the trailers read the way
 * platform's release_gate.py reads them (`git interpret-trailers --parse --no-divider`), so the hook and the gate see
 * the same keys. Null when git cannot parse it (the caller then fails closed). Tests may inject ctx.parseTrailers. */
function requestFields(msg, ctx = {}) {
  if (msg == null) return null;
  const text = String(msg).replace(/\r/g, '');
  let parsed;
  try {
    parsed = ctx.parseTrailers ? ctx.parseTrailers(text)
      : execFileSync('git', ['interpret-trailers', '--parse', '--no-divider'], { cwd: os.tmpdir(), input: text, encoding: 'utf8', stdio: ['pipe', 'pipe', 'ignore'], timeout: DIFF_MS, env: gitEnv() });
  } catch { return null; }
  const trailers = {}; const keys = [];
  for (const line of String(parsed).split('\n')) {
    if (!line.trim()) continue;
    const i = line.indexOf(':');
    const k = (i < 0 ? line : line.slice(0, i)).trim(); const v = i < 0 ? '' : line.slice(i + 1).trim();
    keys.push(k); (trailers[k] = trailers[k] || []).push(v);
  }
  return { subject: text.trim().split('\n')[0].trim(), trailers, keys };
}

/** Block message when the request commit `msg` carries a trailer key the pipeline's Release gate refuses (step 7 of
 * platform's release_gate.py: any key outside RELEASE_TRAILERS, or any key twice; keys compared as written, so case
 * matters), else null. An unreadable commit (null msg, or git cannot parse it) is null: today's behaviour holds. */
function releaseTrailerBlock({ dest, where, msg, ctx, windowConfig, trustedGate, shape }) {
  const f = requestFields(msg, ctx);
  if (!f) return null;
  // The gate also allows Release-Generator, Release-Drill and Release-Allow keys on any gate or drop request, and on every
  // request of a repo whose trusted config has release_window (release_gate.py step 7); its value rules come after.
  const windowKeys = f.keys.some((k) => WINDOW_TRAILERS.includes(k)) && ((f.trailers['Release-Mode'] || []).some((m) => m === 'gate' || m === 'drop')
    || (windowConfig && (() => { const w = windowConfig(); return !!w && typeof w === 'object' && !Array.isArray(w); })()));
  const allowed = [...RELEASE_TRAILERS, ROLLBACK_TRAILER, ...(windowKeys ? WINDOW_TRAILERS : [])]; // ROLLBACK_TRAILER: its form below
  const unknown = [...new Set(f.keys.filter((k) => !allowed.includes(k)))].sort();
  const dup = [...new Set(f.keys.filter((k, i) => f.keys.indexOf(k) !== i))].sort();
  if (!unknown.length && !dup.length) return f.keys.includes(ROLLBACK_TRAILER) ? rollbackBlock({ dest, where, f, msg, trustedGate, shape }) : null;
  const bad = [...unknown.map((k) => `\`${k}\``), ...dup.filter((k) => !unknown.includes(k)).map((k) => `\`${k}\` (twice)`)].join(', ');
  return `Release requests carry only the Release-* trailers: this ${where} writes ${dest} and the request commit has ${bad}, which the pipeline's Release gate refuses (\`release-gate: trailers\`) after a failed run. `
    + `Re-make the request commit with only ${RELEASE_TRAILERS.map((k) => `\`${k}\``).join(', ')} (a prod rollback request: \`${ROLLBACK_TRAILER}\` in place of \`Release-Change-Hash\`), each once, and no \`Co-Authored-By\` or \`Claude-Session\` line: use \`git commit --allow-empty -m "<subject>" -m "<Release-* trailers>"\` on the detached sha, `
    + 'skipping any commit-message attribution step (docs/agent-conventions/cloud-releases.md).';
}

/** Block message when a request whose trailer keys are otherwise allowed carries `Release-Rollback-Of` in a form v1.14.0's
 * Release gate refuses, or in a repo whose gate on the remote's main does not list it; else null. `shape(sha)` is
 * commitShape of the pushed commit against `sha` (null: unreadable). A missing or other card is the card rule's
 * (prodReleaseBlock), which runs first; the gate's later checks (prepared, scope, store) are the gate's. */
function rollbackBlock({ dest, where, f, msg, trustedGate, shape }) {
  const ref = PROD_SHA_REF.exec(dest);
  const value = f.trailers[ROLLBACK_TRAILER][0];
  const why = (() => {
    if (!ref || (f.trailers['Release-Mode'] || []).join('\n') !== 'apply') return 'it is not a `release: prod apply` request on `release/prod/<sha>` (the gate: `trailers`)';
    const P = ref[1];
    if (!SHA40.test(value) || value === P) return `its value \`${String(value).slice(0, 48)}\` is not 40 lowercase hex other than ${P.slice(0, 12)} (the gate: \`bad-input\`)`;
    if (f.trailers['Release-Change-Hash']) return 'it also carries `Release-Change-Hash` (the gate: `hash-not-allowed`)';
    // The gate's request_mode_rules: Release-Allow is never allowed, and Release-Drill only on a staging apply.
    const extra = ['Release-Allow', 'Release-Drill'].filter((k) => f.trailers[k]);
    if (extra.length) return `it also carries ${extra.map((k) => `\`${k}\``).join(' and ')}, which the gate never takes on a prod apply (\`trailers\`)`;
    // Steps 5, 6 and 9 of the gate's request check: one parent <P>, the tree of <P>, the exact subject.
    const subject = `release: prod apply ${(f.trailers['Release-Root'] || [''])[0]} ${P}`;
    if (String(msg).split('\n')[0] !== subject) return `its subject is not exactly \`${subject}\` (the gate: \`subject\`)`;
    const s = shape ? shape(P) : null;
    if (!s) return 'the hook cannot read the request commit\'s parents and tree';
    if (s.parents.length !== 1 || s.parents[0] !== P) return `its parent is not exactly ${P.slice(0, 12)} (the gate: \`parents\`)`;
    if (s.tree !== s.shaTree) return `its tree is not the tree of ${P.slice(0, 12)} (the gate: \`tree\`)`;
    return gateRollbackWhy(trustedGate);
  })();
  if (!why) return null;
  return `Release requests carry \`${ROLLBACK_TRAILER}\` only in the B-158 rollback form: this ${where} writes ${dest} and ${why}. `
    + `tools/pipeline v1.14.0's Release gate takes it once, on \`release: prod apply <root> <P>\` pushed to \`release/prod/<P>\`, as the failed run's commit \`<S>\` (40 lowercase hex, not \`<P>\`), `
    + 'beside `Release-Root`, `Release-Mode: apply` and `Release-Card: <the failed run\'s card>`, with no `Release-Change-Hash`; a refused attempt still uses the card\'s one rollback (`rollback-used`, S-197). '
    + 'Re-make the request commit in that form (docs/agent-conventions/cloud-releases.md, Rollback under the same card).';
}

/** Why the repo's gate on the remote's main does not take `Release-Rollback-Of` (unreadable, or not exactly one
 * `ALLOWED_TRAILERS` assignment listing it), else null. */
function gateRollbackWhy(trustedGate) {
  let text;
  try { text = trustedGate ? trustedGate() : null; } catch { text = null; }
  if (typeof text !== 'string') return `the hook cannot read \`${GATE_PATH}\` at the remote's main, so it cannot tell that the repo's Release gate takes it`;
  const lines = text.replace(/\r/g, '').split('\n').filter((l) => /^ALLOWED_TRAILERS\s*=/.test(l));
  const m = lines.length === 1 && /^ALLOWED_TRAILERS = \(([^()]*)\)$/.exec(lines[0]);
  const keys = m ? m[1].split(',').map((k) => k.trim()).filter(Boolean) : [];
  return keys.includes(`"${ROLLBACK_TRAILER}"`) ? null
    : `the repo's \`${GATE_PATH}\` on its main does not list it in \`ALLOWED_TRAILERS\` (its \`tools/pipeline\` is before v1.14.0, whose gate refuses it as \`trailers\`)`;
}

/** The text of `scripts/pipeline/release_gate.py` at the push remote's main on GitHub, or null. Tests inject ctx.trustedGate. */
function trustedGateText(g, url, ctx) {
  if (ctx.trustedGate) return ctx.trustedGate(g.cwd, url);
  const t = pushTarget(g, url, ctx);
  if (t.why) return null;
  try {
    const main = githubMainSha(ctx, t.slug);
    const f = JSON.parse(ghRead(ctx, `repos/${t.slug}/contents/${GATE_PATH}?ref=${main}`));
    if (!f || f.type !== 'file') return null;
    if (f.encoding === 'base64') return Buffer.from(String(f.content || ''), 'base64').toString('utf8');
    // Over 1 MB the contents API sends no content (`encoding: none`); the blob API sends it up to 100 MB.
    if (!SHA40.test(String(f.sha))) return null;
    const b = JSON.parse(ghRead(ctx, `repos/${t.slug}/git/blobs/${f.sha}`));
    if (!b || b.sha !== f.sha || b.encoding !== 'base64') return null;
    return Buffer.from(String(b.content || ''), 'base64').toString('utf8');
  } catch { return null; }
}

/** The block message for a write of `dest` (`release/prod/<sha>`) whose new head is the commit `msg` (null: unreadable),
 * made with approval id `id` ('' when absent), else null. `how` names the command that would pass. One rule for
 * every route: `git push`, `gh api` on `git/refs`, and (never passing) MCP writes. */
function prodReleaseBlock({ dest, where, msg, id, ctx, rev }) {
  const f = requestFields(msg, ctx);
  // A prod plan request: exactly Release-Root and Release-Mode: plan, the plan subject. The gate reads the same
  // trailers and refuses any other key or a subject that disagrees, so a commit read as a plan here never applies.
  if (f && PROD_PLAN_SUBJECT.test(f.subject) && f.keys.length === 2 && (f.trailers['Release-Root'] || []).length === 1
    && (f.trailers['Release-Mode'] || []).join() === 'plan') return null;
  const how = 'Read the card with ArtifactData and push only if `answer.decided_by_owner === true`, it is the `kind: "release"` card whose `release.commit` is this commit (for a B-158 rollback request, the card of the failed run, whose `release.commit` is the `Release-Rollback-Of` commit), and its details name this repo and root '
    + '(PM rule 2; one card per commit, retries included, FL-26; docs/agent-conventions/cloud-releases.md), then push with its id: `FLEET_PROD_RELEASE_APPROVED=<card id> git push origin HEAD:refs/heads/' + dest + '`. '
    + 'A prod plan request (`release: prod plan <root> <sha>`, `Release-Mode: plan`, no card) needs no id.';
  if (!CARD_ID.test(id)) {
    return `Prod release requests apply to prod, so each needs the owner's approval: this ${where} writes ${dest} `
      + `${id ? `and FLEET_PROD_RELEASE_APPROVED=${id.slice(0, 40)} is not a card id like PL-101` : 'without FLEET_PROD_RELEASE_APPROVED in the command'}. ${how}`;
  }
  if (!f) return `Prod release requests need a readable request commit: the hook cannot read the commit \`${rev || '(none)'}\` this ${where} writes to ${dest}. Push from the request commit itself (\`HEAD:refs/heads/${dest}\`). ${how}`;
  const card = f.trailers['Release-Card'] || [];
  if (card.length !== 1 || card[0] !== id) {
    return `Prod release requests must carry the approving card: this ${where} writes ${dest} with FLEET_PROD_RELEASE_APPROVED=${id}, but the request commit's \`Release-Card\` is `
      + `${card.length ? card.join(', ') : 'missing'}. Rebuild the request commit with \`Release-Card: ${id}\` and the latest prod plan's \`Release-Change-Hash\`, or cite the card it names. ${how}`;
  }
  return null;
}

// ---- The release window's generated requests (platform spec pl1 12.83.4, 12.83.12 item 2, 12.83.24 ruling (2); B-171) ----
// A project whose trusted config has `release_window` gets two cardless prod request kinds from `release_cli.py`: a `gate`
// request (runs the coded gate on a candidate; it applies nothing) and a `drop` request (ends a candidate). Each is pushed to
// its own ref, `release/prod/<mode>-<slug>-<sha>` (`<slug>` is the root with `/` replaced by `.`; the gate refuses a root with
// a `.`), with the subject `release: prod <mode> <root> <sha>`, exactly the trailers `Release-Root`, `Release-Mode` and, last,
// `Release-Generator: release_cli <tag> <digest16>` whose digest is the SHA-256 of the message before that line (the gate's
// `generator_ok`), one parent `<sha>` and the tree of `<sha>`. Such a push needs no card. The digest is not a signature (anyone
// can compute it): it proves the message was not edited after it was built, not who built it, and the hook checks only the
// form; platform's gate reads the trusted config and the candidate again. Everything else on `release/prod/*` keeps the card
// rule: a cardless `apply`, an edited request (or one without the generator line), a request on the other kind's ref or on a bare
// `release/prod/<sha>`, a card or change hash on it, and any repo whose config on the remote's `main` has no `release_window`
// (read from the remote's main commit, never the working tree or a local branch, which the agent can edit). The prod apply
// of a window run is a `workflow_dispatch` that only platform's "Window check" admits; no push of an apply is cardless.
const WINDOW_REQUEST_REF = /^release\/prod\/(gate|drop)-(.+)-([0-9a-f]{40})$/;
const WINDOW_SUBJECT = /^release: prod (gate|drop) (\S+) ([0-9a-f]{40})$/;
const WINDOW_TRAILERS = ['Release-Generator', 'Release-Drill', 'Release-Allow']; // the gate's WINDOW_TRAILERS
const GENERATOR_VALUE = /^release_cli ([A-Za-z0-9._/+-]{1,64}) ([0-9a-f]{16})$/; // the gate's GENERATOR_RE, matched whole

/** release_gate.py `generator_ok`: the last trailer line is `Release-Generator: release_cli <tag> <digest>`, and the digest is the
 * first 16 hex characters of the SHA-256 of the message up to and excluding that line. */
function generatorOk(message) {
  const text = String(message || '');
  const idx = text.lastIndexOf('\nRelease-Generator: ');
  if (idx < 0) return false;
  const prefix = text.slice(0, idx + 1);
  const line = text.slice(idx + 1).replace(/\n+$/, '');
  if (line.includes('\n')) return false;
  const m = GENERATOR_VALUE.exec(line.slice(line.indexOf(': ') + 2));
  return !!m && crypto.createHash('sha256').update(prefix, 'utf8').digest('hex').slice(0, 16) === m[2];
}

/** The `release_window` value of `.github/pipeline-config.json` at the remote's main commit, read from GitHub's API for the
 * push's repository (above; never ls-remote, never the local origin/main ref), or undefined when it has none, or null when
 * the config cannot be read (fail closed). Tests may inject ctx.trustedConfig(cwd, url), or ctx.gh. */
function trustedWindowConfig(g, url, ctx) {
  if (ctx.trustedConfig) return ctx.trustedConfig(g.cwd, url);
  const t = pushTarget(g, url, ctx);
  if (t.why) return null;
  const slug = t.slug;
  try {
    const main = githubMainSha(ctx, slug);
    const f = JSON.parse(ghRead(ctx, `repos/${slug}/contents/.github/pipeline-config.json?ref=${main}`));
    if (!f || f.type !== 'file' || f.encoding !== 'base64') return null;
    const cfg = JSON.parse(Buffer.from(String(f.content || ''), 'base64').toString('utf8'));
    return cfg && typeof cfg === 'object' && !Array.isArray(cfg) ? cfg.release_window : null;
  } catch { return null; }
}

/** The parents and tree of `rev`, and the tree of `sha`, read with git. Tests may inject ctx.commitShape(cwd, rev, sha). */
function commitShape(g, rev, sha, ctx) {
  if (ctx.commitShape) return ctx.commitShape(g.cwd, rev, sha);
  const run = (args) => spawnSync('git', [...g.runPrefix, ...args], { cwd: g.cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: DIFF_MS, env: gitEnv(g) });
  if (!rev || /^-/.test(rev)) return null;
  // The raw commit objects (`cat-file commit`), which neither a graft nor (with GIT_NO_REPLACE_OBJECTS) a replace ref changes.
  const raw = (r) => {
    const id = run(['rev-parse', '--verify', '--quiet', `${r}^{commit}`]);
    const c = id.status === 0 && run(['cat-file', 'commit', String(id.stdout).trim()]);
    if (!c || c.status !== 0) return null;
    const head = String(c.stdout).split('\n\n')[0].split('\n');
    return { tree: (head.find((l) => l.startsWith('tree ')) || '').slice(5), parents: head.filter((l) => l.startsWith('parent ')).map((l) => l.slice(7)) };
  };
  const a = raw(rev); const b = raw(sha);
  if (!a || !b || !a.tree || !b.tree) return null;
  return { parents: a.parents, tree: a.tree, shaTree: b.tree };
}

/** For a write of `dest` whose new head is `rev` (message `msg`): null when it is a generated gate or drop request that needs no
 * card, a reason string when it is one in form but fails a rule, and undefined when it is not a window request at all. */
function windowRequest({ g, url, dest, msg, rev, ctx }) {
  const ref = WINDOW_REQUEST_REF.exec(dest);
  const f = requestFields(msg, ctx);
  const subj = f && WINDOW_SUBJECT.exec(f.subject);
  if (!ref && !subj) return undefined;
  if (!ref) return `a ${subj[1]} request is pushed to \`release/prod/${subj[1]}-<root slug>-<sha>\`, not ${dest}`;
  if (!f) return `the request commit \`${rev || '(none)'}\` cannot be read`;
  if (!subj) return `the subject is not \`release: prod ${ref[1]} <root> <sha>\``;
  const [, mode, slug, sha] = ref;
  if (subj[1] !== mode) return `a ${subj[1]} request is on a ${mode}- ref`;
  if (subj[3] !== sha) return `the ref names ${sha.slice(0, 12)} and the request names ${subj[3].slice(0, 12)}`;
  if (subj[2].includes('.') || subj[2].replace(/\//g, '.') !== slug) return `the ref's root slug ${slug} is not the request's root ${subj[2]} with \`/\` as \`.\``;
  const keys = [...f.keys].sort().join(',');
  if (keys !== 'Release-Generator,Release-Mode,Release-Root') return `its trailers are ${f.keys.join(', ') || 'none'}, not exactly Release-Root, Release-Mode and Release-Generator (no card, change hash, drill or allow)`;
  if (f.trailers['Release-Root'][0] !== subj[2] || f.trailers['Release-Mode'][0] !== mode) return 'its Release-Root or Release-Mode disagrees with the subject';
  if (!generatorOk(String(msg).replace(/\r/g, ''))) return 'its Release-Generator line is missing, not last, or its digest does not match the message (edited after it was built; build it with release_cli.py)';
  const shape = commitShape(g, rev, sha, ctx);
  if (!shape) return `the hook cannot read the parents and tree of \`${rev || '(none)'}\``;
  if (shape.parents.length !== 1 || shape.parents[0] !== sha || shape.tree !== shape.shaTree) return `the request commit must have exactly one parent, ${sha.slice(0, 12)}, and its tree`;
  const win = trustedWindowConfig(g, url, ctx);
  if (win === null) return 'the hook cannot read `.github/pipeline-config.json` at the remote\'s main';
  if (!win || typeof win !== 'object' || Array.isArray(win)) return 'the repo\'s trusted config (`.github/pipeline-config.json` on the remote\'s main) has no `release_window`';
  return null;
}

/** Block message for a push that writes refs/heads/release/prod/* without the approving card's id, else null. */
function checkProdRelease(g, b, ref, ctx) {
  const dest = ref.to.replace(/^refs\/heads\//, '');
  const msg = commitMessage(g, ref.from, ctx);
  const win = windowRequest({ g, url: b.url, dest, msg, rev: ref.from, ctx });
  if (win === null) return null; // a generated gate or drop request on its own ref, in a repo with release_window
  const block = prodReleaseBlock({ dest, where: `push to ${b.url}`, msg, id: String((g.env || {}).FLEET_PROD_RELEASE_APPROVED || ''), ctx, rev: ref.from });
  return block && win ? `${block} It is not a cardless window request either: ${win} (platform spec pl1 12.83.4; docs/agent-conventions/cloud-releases.md, The release window).` : block;
}

// The same rule through the REST API: `gh api` POST/PATCH/PUT on `repos/O/R/git/refs[/<ref>]` (review of #58: the
// guard saw only `git push`). The ref and the sha must be literal: a `$x`, `--input` or a missing field fails closed
// when the endpoint is git/refs. GraphQL `createRef`/`updateRef(s)` naming release/prod always blocks (no literal sha).
// The second form: the repository, or all of `repos/O/R`, comes from a variable: `"$BASE/git/refs"`, `repos/$REPO/git/refs`, `"${BASE%/}/git/refs"`, PowerShell `"$env:BASE/git/refs"`.
const REFS_EP = /^(?:(?:https?:\/\/[^/]+\/)?\/?repos\/([^/\s]+)\/([^/\s]+)|(?:(?:https?:\/\/[^/]+\/)?\/?repos\/)?\$(?:(?:env:)?\w+|\{[^{}\s]+\})(?:\/?repos)?(?:\/[^/\s]+)*?)\/git\/refs(?:\/(\S*))?$/i;
const GRAPHQL_EP = /^(?:https?:\/\/[^/]+\/)?\/?graphql\/?$/i;
const PROD_REF = /^(refs\/)?(heads\/)?release\/prod\//;
const RENAME_EP = /^(?:(?:https?:\/\/[^/]+\/)?\/?repos\/([^/\s]+)\/([^/\s]+)|(?:(?:https?:\/\/[^/]+\/)?\/?repos\/)?\$(?:(?:env:)?\w+|\{[^{}\s]+\})(?:\/?repos)?(?:\/[^/\s]+)*?)\/branches\/(\S+)\/rename\/?$/i;
const REQUEST_NAME = /^(release\/|test\/dev\/)/;
/** `gh api` tokens -> {meth, ep, words, fields, input}: the method gh sends, the endpoint (the first of `words`, the plain
 * arguments; when that is a variable, which may hold options, the first one that reads as an endpoint), the fields and whether `--input` is used. */
function parseGhApi(tokens) {
  let method = null; const words = []; let input = false; const fields = {}; let anyField = false; let override = null;
  const field = (kv) => { const j = kv.indexOf('='); fields[j < 0 ? kv : kv.slice(0, j)] = j < 0 ? '' : kv.slice(j + 1); anyField = true; };
  for (let i = 2; i < tokens.length; i++) {
    const t = tokens[i]; let m;
    if (t === '-X' || t === '--method') { method = tokens[++i]; continue; }
    if ((m = /^(?:-X=?|--method=)(.+)$/.exec(t))) { method = m[1]; continue; }
    if (['-f', '--raw-field', '-F', '--field'].includes(t)) { field(String(tokens[++i] || '')); continue; }
    if ((m = /^(?:-f|-F|--raw-field=|--field=)(.+)$/s.exec(t))) { field(m[1]); continue; }
    if (t === '--input') { input = true; i++; continue; }
    if (t.startsWith('--input=')) { input = true; continue; }
    if ((m = /^(?:-H|--header)(?:=(.*))?$/s.exec(t))) { // GitHub runs a POST as the method this header names
      const h = /^x-http-method-override\s*:\s*(\S+)/i.exec(String(m[1] === undefined ? tokens[++i] : m[1]));
      if (h) override = h[1];
      continue;
    }
    if (['-q', '--jq', '-t', '--template', '--hostname', '-p', '--preview', '--cache'].includes(t)) { i++; continue; }
    if (t && !t.startsWith('-')) words.push(t); // `"$(...)"` reads as an empty word
  }
  let meth = String(method || (anyField || input ? 'POST' : 'GET')).toUpperCase();
  if (meth === 'POST' && /^PUT$|[$`]/i.test(override || '')) meth = 'PUT'; // the one that adds a check (a merge is a PUT); any other name must not drop one
  const ep = (/^\$/.test(words[0]) && words.find((w) => /^(?:https?:\/\/|\/*(?:repos|repositories|graphql)\b)/i.test(w))) || words[0] || null;
  // Behind a variable that names no path (`"${H[@]}" "$BASE/merges"`), the endpoint is the first word that does. `first` keeps the old reading for merges.
  const path_ = (w) => /^\$/.test(w) && w.replace(/\$\{[^{}]*\}/g, '').includes('/');
  return { ep: (/^\$/.test(ep || '') && !path_(ep) && words.find(path_)) || ep, first: ep, words, meth, fields, input };
}
function checkGhRefWrite(tokens, cwd, ctx) {
  if (tokens[1] !== 'api') return null;
  const { meth, ep, fields, input } = parseGhApi(tokens);
  const env = tokens.env || {};
  if (GRAPHQL_EP.test(ep || '')) {
    const all = tokens.join(' ');
    if (/\b(createRef|updateRefs?)\b/.test(all) && /release\/prod\//.test(all)) {
      return prodReleaseBlock({ dest: 'release/prod/<sha>', where: 'GraphQL ref write', msg: null, id: String(env.FLEET_PROD_RELEASE_APPROVED || ''), ctx, rev: null })
        || 'Prod release requests through GraphQL cannot be checked (no literal request commit). Push the request with `FLEET_PROD_RELEASE_APPROVED=<card id> git push origin HEAD:refs/heads/release/prod/<sha>`.';
    }
    return null;
  }
  // A branch rename (`POST repos/O/R/branches/<b>/rename -f new_name=...`, review 2 of #58) would move a commit under a
  // request name without the push the guard checks, so a rename into `release/` or `test/dev/` always blocks.
  const rename = RENAME_EP.exec(String(ep || ''));
  if (rename && meth !== 'GET') {
    const to = fields.new_name;
    const unread = to == null || input || NON_LITERAL.test(String(to)) || /[$`]/.test(ep); // `%2F` in the old name is how a slash is sent
    const target = String(to || '').replace(/^refs\/heads\//, '');
    if (!unread && !REQUEST_NAME.test(target)) return null;
    const how = 'Make the request commit and push it (`git push origin HEAD:refs/heads/<release|test branch>`), with `FLEET_PROD_RELEASE_APPROVED=<card id>` for release/prod/* (docs/agent-conventions/cloud-releases.md).';
    if (!unread && PROD_REF.test(target)) return `Prod release requests are made by a checked push, never by renaming a branch: this \`gh api\` call renames a branch to ${target}. ${how}`;
    return `Request branches are made by a checked push, never by renaming a branch: this \`gh api\` call renames a branch to ${unread ? 'a name the hook cannot read (a variable, `--input` or no `new_name`)' : target}. ${how}`;
  }
  const m = REFS_EP.exec(String(ep || ''));
  if (!m || meth === 'GET') return null;
  if (meth === 'DELETE') { // a branch delete releases nothing; a tag delete needs a card (CI-13)
    const del = m[3] ? `refs/${m[3]}` : '';
    return /^refs\/tags\//.test(del) ? tagRule({ id: String(env.FLEET_TAG_APPROVED || ''), name: del.replace(/^refs\/tags\//, ''), del: true }) : null;
  }
  const ref = m[3] ? `refs/${m[3]}` : fields.ref;
  const opaque = (v) => v == null || NON_LITERAL.test(String(v));
  if (opaque(ref) || input || NON_LITERAL.test(ep)) {
    return 'Prod release requests are checked on every ref write, and this `gh api` write to git/refs names its ref through a variable, `--input` or not at all, or its repository through a variable, '
      + 'so the hook cannot tell whether it writes release/prod/*. Name the repository, ref and sha literally (`-f ref=refs/heads/<branch> -f sha=<sha>`), or push the request with `git push`.';
  }
  // A tag through the API (review of #60): POST creates, PATCH moves; the same rule as `git push` (CI-13, FL-21).
  if (/^refs\/tags\//.test(ref)) {
    return tagRule({ id: String(env.FLEET_TAG_APPROVED || ''), name: ref.replace(/^refs\/tags\//, ''), create: meth === 'POST', del: false,
      mainCheck: () => onGitHubMain(m[1], m[2], fields.sha, ctx) });
  }
  if (!PROD_REF.test(ref.replace(/^refs\//, ''))) return null;
  const dest = ref.replace(/^refs\//, '').replace(/^heads\//, '');
  const sha = fields.sha;
  const msg = opaque(sha) ? null : commitMessage({ cwd, runPrefix: [] }, sha, ctx);
  return prodReleaseBlock({ dest, where: '`gh api` ref write', msg, id: String(env.FLEET_PROD_RELEASE_APPROVED || ''), ctx, rev: sha });
}
const ALLOWED = 'Pushes whose changes to main are all under `.project/` (the PM\'s state commits), and fast-forward pushes to fleet-state, are allowed.';

/** Block message when the push (as git resolves it) writes refs/heads/main or master, else null. Fails closed. */
function checkPushMain(g, ctx) {
  const a = g.args;
  if (a.includes('--dry-run') || a.includes('-n')) return null; // writes nothing
  // The dry run would apply these (and could run a program they name) before the command is approved, so it never runs.
  const opt = a.find((x) => /^--(receive-pack|exec|config)/.test(x))
    || g.prefix.find((x) => x === '-c' || /^--config/.test(x) || /^-c./.test(x))
    || Object.keys(g.env || {}).find((k) => /^(GIT_|SSH)/i.test(k))
    || [...g.prefix, ...a].find((x) => /(^|=)(ext|fd)::/i.test(x));
  if (opt) {
    return `Direct pushes to main/master skip review and the FC-14 merge gate, so every push is checked with a dry run first, and this push carries \`${String(opt).split('=')[0]}\`, `
      + 'which the dry run would apply (and could run a program from) before the command is approved. Push without config overrides, `GIT_*`/`SSH*` variables, '
      + '`--receive-pack`/`--exec` or `ext::`/`fd::` URLs.';
  }
  const where = g.dirWords.length ? `\`-C ${g.dirWords.join(' -C ')}\`` : 'the shell\'s working directory';
  if (!ctx.dryRunPush && !isDir(g.cwd)) {
    return `Direct pushes to main/master skip review and the FC-14 merge gate, so every push is checked with \`git push --dry-run --porcelain\` first, and that failed `
      + `in the path step: the push runs in ${where}, which the hook resolved to ${g.cwd}, and that is not a directory. `
      + 'Name the directory as an absolute path (`C:/...`, `/c/...` and `~/...` are understood) and retry; the hook does not let a push it cannot check through.';
  }
  const r = dryRunPush(g, ctx);
  const why = r.timedOut ? `it timed out after ${DRY_RUN_MS / 1000} s`
    : ((String(r.stderr || '').trim().split(/\r?\n/).filter((l) => !/^(hint|warning):/.test(l)).pop() || r.error || `exit ${r.status}`).slice(0, 200));
  const blocks = r.timedOut ? [] : parsePorcelain(r.stdout);
  if (!blocks.length) {
    if (!ctx.fleetChain && !r.timedOut && r.status === 0 && /Everything up-to-date/.test(r.stderr || '')) return null; // nothing to push (in a fleet chain the target must still be seen)
    const pathStep = /cannot change to|not a git repository|no such file or directory/i.test(String(r.stderr || ''));
    const ran = `The dry run ran \`git ${dryRunArgv(g).join(' ')}\` in ${g.cwd} (from ${where}).`;
    return `Direct pushes to main/master skip review and the FC-14 merge gate, so every push is checked with \`git push --dry-run --porcelain\` first, and that failed `
      + (pathStep ? `in the path step (git cannot use that directory): ${why}. ${ran} Fix the path and retry; `
        : `in the dry-run step, on the push arguments as parsed: ${why}. ${ran} If those are not the push's own words, report the hook; otherwise fix the remote or the arguments and retry; `)
      + 'the hook does not let a push it cannot check through.';
  }
  if (ctx.fleetChain) {
    const away = blocks.find((b) => !isFleetState(g, b.url, ctx));
    // Earlier commands in this call change the repo, so the dry run's flags (`=`, `!` rejected) say nothing about the real push.
    if (away) return `Run \`git push\` in its own Bash call. This call changes the fleet-state checkout and then pushes to ${away.url}, which is not fleet-state; only pushes to fleet-state may share a call with a commit.`;
  }
  for (const b of blocks) {
    for (const ref of b.refs) {
      if (/^refs\/tags\//.test(ref.to) && !['=', '!'].includes(ref.flag)) {
        const tag = checkTagRef(g, ref, ctx, b.url);
        if (tag) return tag;
        continue;
      }
      if (PROD_REQUEST_REF.test(ref.to) && !['=', '!', '-'].includes(ref.flag)) {
        const prod = checkProdRelease(g, b, ref, ctx);
        if (prod) return prod;
      }
      if (RELEASE_REQUEST_REF.test(ref.to) && !['=', '!', '-'].includes(ref.flag)) {
        const trailers = releaseTrailerBlock({ dest: ref.to.replace(/^refs\/heads\//, ''), where: `push to ${b.url}`, msg: commitMessage(g, ref.from, ctx), ctx, windowConfig: () => trustedWindowConfig(g, b.url, ctx), trustedGate: () => trustedGateText(g, b.url, ctx), shape: (sha) => commitShape(g, ref.from, sha, ctx) });
        if (trailers) return trailers;
      }
      if (!MAIN_REF.test(ref.to) || ref.flag === '=' || ref.flag === '!') continue; // up to date, or rejected by git anyway (no earlier command in this call changed the repo)
      const dest = ref.to.replace(/^refs\/heads\//, '');
      if (ref.flag === '-') return `Direct pushes to main/master skip review and the FC-14 merge gate: this push deletes ${dest} on ${b.url}, which is blocked on every repository, fleet-state included.`;
      if (ref.flag === '+') return `Force-pushing main/master rewrites shared history: this push force-updates ${dest} on ${b.url} (blocked on every repository, fleet-state included). Push a branch and open a PR; to undo a merged change, \`git revert\` it on a branch.`;
      if (isFleetState(g, b.url, ctx)) continue; // the coordinator's state repo: commits go straight to main (fleet SKILL)
      if (ref.flag === '*') return `Direct pushes to main/master skip review and the FC-14 merge gate: this push creates ${dest} on ${b.url}. ${PR_FLOW}`;
      const m = /^([0-9a-f]{7,64})\.\.([0-9a-f]{7,64})\b/.exec(ref.summary);
      const files = m ? diffFiles(g, m[1], m[2], ctx) : null;
      const outside = files && files.filter((f) => !f.startsWith('.project/'));
      if (files && !outside.length) continue; // only .project/ state (FC-14 lets a session merge such a PR, too)
      const what = files ? `changes ${outside.slice(0, 3).join(', ')}${outside.length > 3 ? ', ...' : ''} outside .project/`
        : `cannot be checked (no tree diff for \`${ref.summary}\`)`;
      return `Direct pushes to main/master skip review and the FC-14 merge gate: this push to ${dest} on ${b.url} ${what}. ${PR_FLOW} ${ALLOWED}`;
    }
  }
  return null;
}

// ---- A push runs alone (review of #51) ------------------------------------------------------------------------
// The hook runs before any of the command does, so a dry run cannot see what an earlier `git commit`/`merge`/`pull` in
// the same Bash call will change. A call with a `git push` may hold only read-only git commands, unless every git
// command in it targets the fleet-state checkout (the coordinator's one-call state commit, fleet SKILL).
const READ_ONLY_GIT = new Set(['status', 'log', 'diff', 'show', 'rev-parse', 'ls-files', 'ls-remote', 'ls-tree', 'cat-file', 'describe', 'blame',
  'shortlog', 'grep', 'merge-base', 'name-rev', 'for-each-ref', 'version', 'help', 'count-objects', 'rev-list', 'show-ref', 'check-ignore', 'var', 'whatchanged']);

/** True when the git command cannot change commits, branches, the index, refs or the config a push reads. */
function readOnlyGit(g) {
  const a = g.args || []; const pos = a.filter((x) => !x.startsWith('-'));
  // Config overrides, GIT_* or pager variables, and pager/external-diff flags can run a program (core.fsmonitor,
  // core.pager, GIT_EXTERNAL_DIFF, `grep -O<cmd>`), and a program can commit.
  // `--git-dir`/`--work-tree` point git at another repository's config (core.fsmonitor, core.pager there run too).
  if ((g.prefix || []).some((x) => x === '-c' || /^-c./.test(x) || /^--(config-env|exec-path|paginate|git-dir|work-tree|super-prefix)/.test(x) || x === '-p')) return false;
  if (Object.keys(g.env || {}).some((k) => /^(GIT_|PAGER$|LESS|SSH)/i.test(k))) return false;
  // Program-running options: an upload/receive pack or exec program (`--upload-pack`, `-u <exec>` of ls-remote and
  // fetch), a pager or external diff, a `-c` given after the subcommand, and `ext::`/`fd::` transports (review 3 of #58).
  if (a.some((x) => /^(-O|--open-files-in-pager|--ext-diff|--textconv|--exec|--upload-pack|--receive-pack|--config)/.test(x) || x === '-u' || /^-u./.test(x) || x === '-c' || /(^|=)(ext|fd)::/i.test(x))) return false;
  if (!g.sub || READ_ONLY_GIT.has(g.sub)) return true;
  switch (g.sub) {
    case 'remote': return !a.length || ['-v', '--verbose', 'get-url', 'show'].includes(a[0]);
    case 'fetch': return pos.length <= 1; // a refspec can move local refs
    case 'branch': return a.every((x) => ['--show-current', '-a', '-r', '-v', '-vv', '--list', '--all', '--remotes', '--verbose'].includes(x));
    case 'config': return a.some((x) => ['--get', '--get-all', '--get-regexp', '--list', '-l'].includes(x));
    case 'stash': case 'worktree': return a[0] === 'list' || (g.sub === 'stash' && a[0] === 'show');
    case 'tag': return a.every((x) => x === '-l' || x === '--list');
    default: return false;
  }
}

const isPush = (g) => g.sub === 'push' && !(g.args || []).some((x) => x === '--dry-run' || x === '-n');

/** Every git command in `cmd` (shell wrappers and substitutions included) as parsed by parseGit, plus env exports.
 * `opaque`: the subcommand word was quoted, escaped or built from an expansion (`pu''sh`, `p\ush`, `$x`), so it may be a push. */
const EXPORTED_NAME = /^(GIT_|SSH|PAGER=|LESS)/i;
function collectGit(cmd, cwd0, ps, depth, out = { gits: [], exports: [], allexport: false, unread: [] }) {
  if (depth > 4) return out;
  let cwd = cwd0;
  const segs = segments(cmd, { ps });
  // PowerShell `[Environment]::SetEnvironmentVariable('GIT_DIR', ...)`: the name is inside the call's parentheses.
  for (const m of String(cmd).matchAll(/SetEnvironmentVariable\s*\(\s*['"]?([A-Za-z_][A-Za-z0-9_]*)/gi)) {
    if (EXPORTED_NAME.test(m[1])) out.exports.push(`[Environment]::SetEnvironmentVariable ${m[1]}`);
  }
  const bodies = shellBodies(segs);
  for (let si = 0; si < segs.length; si++) {
    const raw = segs[si];
    // A shell reading a heredoc runs its body here, in order with the call's other commands.
    if (bodies.some((h) => h.seg === si)) { for (const h of bodies.filter((x) => x.seg === si)) collectGit(h.body, cwd, false, depth + 1, out); continue; }
    const t = stripPrefix(raw);
    if (!t.length) {
      // Under `set -a` (allexport) a bare assignment exports the variable.
      if (out.allexport && Object.keys(t.env).some((k) => EXPORTED_NAME.test(k))) out.exports.push(raw.join(' '));
      continue;
    }
    const b = baseName(t[0]);
    if (b === 'cd' || b === 'pushd' || b === 'set-location') { if (t[1]) cwd = shellPath(cwd, t[1]); continue; }
    const flags = t.slice(1).filter((x) => /^-/.test(x));
    const names = t.slice(1).some((x) => EXPORTED_NAME.test(x));
    // `export NAME[=v]` (with `-p` too: given a name it exports), but not `export -n` (removes the export).
    if (b === 'export' && names && !flags.some((x) => /^-[a-zA-Z]*n/.test(x))) out.exports.push(t.join(' '));
    // `declare -x` / `typeset -x` / `local -x` / zsh `readonly -x` (any flag cluster holding x), but not with `-p` (prints).
    if (['declare', 'typeset', 'local', 'readonly'].includes(b) && names && flags.some((x) => /^-[a-zA-Z]*x/.test(x)) && !flags.some((x) => /^-[a-zA-Z]*p/.test(x))) out.exports.push(t.join(' '));
    // zsh option names ignore case and underscores (`ALL_EXPORT`); a `no` prefix negates.
    const opt = (x) => String(x || '').toLowerCase().replace(/_/g, '');
    if (b === 'set') {
      for (let k = 1; k < t.length; k++) {
        if (/^-[a-zA-Z]*a/.test(t[k]) || (t[k] === '-o' && opt(t[k + 1]) === 'allexport')) out.allexport = true;
        if (/^\+[a-zA-Z]*a/.test(t[k]) || (t[k] === '+o' && opt(t[k + 1]) === 'allexport')) out.allexport = false;
      }
    }
    if (b === 'setopt' || b === 'unsetopt') {
      for (const x of t.slice(1).map(opt)) {
        if (x === 'allexport') out.allexport = b === 'setopt';
        if (x === 'noallexport') out.allexport = b === 'unsetopt';
      }
    }
    if (/^\$\{?env:(GIT_|SSH|PAGER|LESS)/i.test(t[0])) out.exports.push(t.join(' ')); // `$env:X = ...`, `${env:X} = ...`
    // PowerShell `Set-Item env:GIT_DIR ...` / `New-Item -Path Env:GIT_DIR ...`.
    if (['set-item', 'si', 'new-item', 'ni'].includes(b) && t.slice(1).some((x) => /^env:(GIT_|SSH|PAGER|LESS)/i.test(x))) out.exports.push(t.join(' '));
    if (b === 'git') {
      const g = parseGit(t, cwd);
      const at = raw.length - t.length + g.subIdx; // stripPrefix drops words from the front only
      // xargs supplies more arguments, so a push's target cannot be read: treated as opaque (refused).
      const opaque = g.sub != null && ((segs.quoted[si] && segs.quoted[si].has(at)) || /[$`%@{}*?]/.test(g.sub) || (t.xargs && g.sub === 'push'));
      out.gits.push({ g, text: t.join(' '), opaque, xargs: !!t.xargs });
      continue;
    }
    // A command word that is a bare variable (`$G push`, `"${GIT:-git}" push`) or a command substitution (`"$(command -v git)" push`
    // leaves an empty word; `$(echo git) push` and `` `echo git` push `` leave `push` first) may be git: refused as opaque.
    const bare = t[0] === '' || /^\$(\{[A-Za-z_][A-Za-z0-9_]*(:?[-=+?][^}]*)?\}|[A-Za-z_][A-Za-z0-9_]*)$/.test(t[0]);
    if ((bare && parseGit(['git', ...t.slice(1)], cwd).sub === 'push') || t[0] === 'push') {
      const g = parseGit(['git', ...(t[0] === 'push' ? t : t.slice(1))], cwd);
      out.gits.push({ g, text: t.join(' '), opaque: true });
      continue;
    }
    // A shell reading its commands from stdin (a pipe, a here-string, a redirect) runs text the hook cannot read. Under xargs or
    // parallel the script name comes from them (`xargs -n1 bash -n`), so the shell does not read stdin, unless an option hands the
    // pipe on (`xargs -a FILE`, `parallel --pipe`).
    if (SHELLS.includes(b) && !(t.xargs && !t.xargsStdin) && !innerCommand(b, t) && readsStdin(t)) { out.unread.push(t.join(' ')); continue; }
    const inner = innerCommand(b, t);
    if (inner) collectGit(inner.cmd, cwd, inner.ps, depth + 1, out);
  }
  for (const sub of segs.subs) collectGit(sub, cwd, ps, depth + 1, out);
  return out;
}

const FLEET_STATE_SLUG = 'ericreilly999/fleet-state';

// ---- What may share a call with a push, and which `$W` is read as its value (owner chat 2026-12-21; reviews of #231).
// Every exception to main's older rules goes through plainCall, which reads a call made only of words and separators it knows
// and gives up (null) on anything else. The rest of the guard still judges the whole call, so an exception never hides a command.

const WORD = /[\w./:@%+,=-]+/y;
const SQ = /'[^']*'/y;
const DQ = /"((?:[^"$`\\!]|\\["\\$`]|\$[A-Za-z_]\w*(?![\w[:])|\$\{[A-Za-z_]\w*\})*)"/y;
const VAR = /\$(?:([A-Za-z_]\w*)(?![\w[:])|\{([A-Za-z_]\w*)\})/g;
// `"$(cat <<'EOF' ... EOF\n)"`: text. Not when a body line starts with `EOF)`, which some shells read as the end.
const TEXT_SUBST = "\\$\\([ \\t]*cat[ \\t]*<<(['\"])(\\w+)\\1[ \\t]*\\n(?:(?!\\2(?:\\)|\\n)).*\\n)*\\2\\n[ \\t]*\\)";
const DQ_TEXT = new RegExp(`"${TEXT_SUBST}"`, 'y');
// macOS's bash 3.2 ends `$(` at the first unmatched `)` in that text, so a quote, backtick or $ after it could run. Only a pair
// with plain text inside, `(hooks)`, matches: a quote, backslash or comment can hide a `(` but not its `)`, and braces, `{(a,b)}`,
// can split the two. After a lone `(`, quote, backtick or $ it reads on past the message to a later `)`, so what follows could run.
const PLAIN_PAIR = /(?<!\\)\([^()'"`\\$<]*\)/g;
const dropPairs = (t) => t.replace(PLAIN_PAIR, (p) => (t.includes('{') || (p.includes('\n') && t.includes('#')) ? p : ' '));
const endsWrong = (t, rest) => {
  const left = dropPairs(t);
  return /\)[^]*["`$]/.test(left) || (/[("'`$]/.test(left) && dropPairs(rest.replace(new RegExp(TEXT_SUBST, 'g'), ' ')).includes(')'));
};
const REDIRECT = /(?:\d?>&\d(?=[\s;&|]|$)|&>>?(?!&)|\d?>>?(?!&))/y;
const DOC = /<<(['"])(\w+)\1/y;
// Names no shell gives a meaning of its own.
const OWN_NAME = /^(?:[A-Z][A-Z0-9]?|(?:WT|REPO|DIR|ROOT|BRANCH|SHA|BASE|WORK|OUT|TMP|MSG|BODY|NAME|TITLE|PR|RUN|TS|NOW|REF|SRC|DST)\d?)$/;
// Programs that set no variable, define nothing and keep the shell where it is. What a script does is unread, as it is before a lone push.
const PROGRAMS = new Set(['echo', 'printf', 'true', 'false', 'cat', 'head', 'tail', 'grep', 'egrep', 'rg', 'sed', 'awk', 'wc', 'ls', 'cut', 'sort', 'uniq', 'tr', 'tee', 'diff', 'jq',
  'date', 'sleep', 'mkdir', 'touch', 'cp', 'mv', 'rm', 'chmod', 'basename', 'dirname', 'node', 'npm', 'npx', 'pnpm', 'yarn', 'python', 'python3', 'pytest', 'ruff', 'mypy', 'make', 'terraform', 'tofu', 'gh']);
const MAX_PLAIN = 100000;

/** The call as `{ cmds: [{ words: [{ text, quoted, open }], before, after }], text }`, or null when any part is not plain. `open`: the
 * word holds a variable or a glob. `text`: the call with each `$W` the call itself opens by setting replaced by its value. */
function plainCall(cmd) {
  if (cmd.length > MAX_PLAIN || /[\0-\x08\x0b-\x1f\x7f\x85\u2028\u2029]/.test(cmd)) return null; // other line breaks and control characters
  const cmds = []; const env = new Map(); const docs = []; let leading = true; let out = ''; let i = 0;
  let cur = { words: [], before: '' }; let word = null; let target = false; let gitDir = false; let strange = false;
  const at = (re) => { re.lastIndex = i; return re.exec(cmd); };
  const add = (text, o = {}) => { word = { text: (word ? word.text : '') + text, quoted: !!(o.quoted || (word && word.quoted)), open: !!(o.open || (word && word.open)) }; };
  /** Replaces the variables the call set; the rest leave the word open. */
  const fill = (s) => { let open = false; const text = s.replace(VAR, (all, a, b) => { const v = env.get(a || b); if (v === undefined) open = true; return v === undefined ? all : v; }); return { text, open }; };
  const endWord = () => { if (!word) return; gitDir = gitDir || /(^|\/)\.git(\/|$)/i.test(word.text); if (target) { target = false; cur.redirect = true; strange = strange || word.open; } else cur.words.push(word); word = null; };
  const endCmd = (sep) => {
    endWord(); if (target) return false;
    if (!cur.words.length) { if (sep && sep !== '\n') return false; if (!cmds.length) cur.before = ''; return true; }
    cur.after = sep;
    const assign = cur.words.map((w) => /^([A-Za-z_]\w*)=(.*)$/s.exec(w.text));
    if (assign[0]) {
      if (cur.redirect || !assign.every((m) => m && OWN_NAME.test(m[1]) && !env.has(m[1])) || ![cur.before, sep].every((x) => ['', ';', '&&', '\n'].includes(x))) return false;
      cur.words.forEach((w, k) => { if (leading && !w.open && !w.quoted && assign[k][2]) env.set(assign[k][1], assign[k][2]); });
    } else { leading = false; cmds.push(cur); }
    cur = { words: [], before: sep }; return true;
  };
  while (i < cmd.length) {
    const ch = cmd[i]; let m;
    if (ch === ' ' || ch === '\t') { endWord(); out += ch; i += 1; continue; }
    if (cmd.startsWith('\\\n', i)) { if (word) return null; out += '\\\n'; i += 2; continue; } // inside a word the shell joins the lines
    if (ch === '\n' && docs.length) {
      let pos = i + 1;
      for (const d of docs.splice(0)) {
        for (let line = null; line !== d;) {
          if (pos >= cmd.length) return null;
          const nl = cmd.indexOf('\n', pos); const stop = nl < 0 ? cmd.length : nl;
          line = cmd.slice(pos, stop); pos = nl < 0 ? stop : stop + 1;
        }
      }
      out += cmd.slice(i, pos); if (!endCmd('\n')) return null; i = pos; continue;
    }
    m = /^(&&|\|\||[;|\n])/.exec(cmd.slice(i, i + 2));
    if (m) { if (cmd.startsWith('|&', i) || cmd.startsWith(';;', i) || !endCmd(m[1])) return null; out += m[1]; i += m[1].length; continue; }
    if (!word && (m = at(REDIRECT))) { if (target) return null; target = !/&\d$/.test(m[0]); cur.redirect = true; out += m[0]; i += m[0].length; continue; }
    if (!word && (m = at(DOC))) { docs.push(m[2]); out += m[0]; i += m[0].length; if (!/^[ \t]*(\n|$|[;|&>])/.test(cmd.slice(i, i + 200))) return null; continue; }
    if ((m = at(DQ_TEXT))) {
      if (endsWrong(m[0].slice(m[0].indexOf('\n') + 1, m[0].lastIndexOf('\n')), cmd.slice(i + m[0].length))) return null;
      add('', { quoted: true, open: true }); out += m[0]; i += m[0].length; continue;
    }
    if ((m = at(DQ))) { const f = fill(m[1]); add(f.text, { quoted: true, open: f.open || m[1].includes('\\') }); out += `"${f.text}"`; i += m[0].length; continue; }
    if ((m = at(SQ))) { add(m[0].slice(1, -1), { quoted: true }); out += m[0]; i += m[0].length; continue; }
    if (ch === '$') {
      VAR.lastIndex = i; m = VAR.exec(cmd); if (!m || m.index !== i) return null;
      const f = fill(m[0]); add(f.text, { open: f.open }); out += f.text; i += m[0].length; continue;
    }
    if (ch === '*' || ch === '?') { add(ch, { open: true }); out += ch; i += 1; continue; }
    if (ch === '~' && ((!word && cmd[i + 1] === '/') || (word && /\d/.test(cmd[i + 1] || '')))) { add(ch); out += ch; i += 1; continue; }
    m = at(WORD); if (!m || (!word && m[0].startsWith('='))) return null; // zsh reads `=ls` as a path
    add(m[0]); out += m[0]; i += m[0].length;
  }
  if (docs.length || !endCmd('') || gitDir || strange) return null; // a file under .git can change the branch
  const known = cmds.every((c, k) => {
    const [first, second, third] = c.words; const base = baseName(first.text);
    if (first.quoted || first.open) return false;
    if (base === 'cd') return first.text === 'cd' && k === 0 && c.words.length === 2 && !c.redirect && !second.open && !(second.quoted && second.text.startsWith('~'))
      && /^(~|\.)?\//.test(second.text) && !/(^|\/)\.\.(\/|$)/.test(second.text) && !second.text.includes('\n') && [c.before, c.after].every((x) => ['', ';', '&&', '\n'].includes(x));
    if (first.text === 'git') return true;
    if (base === 'gh') return !!third && !second.open && !third.open && (['api', 'run', 'issue'].includes(second.text) || (second.text === 'pr' && /^(create|view|list|checks|diff|comment|edit|ready)$/.test(third.text)));
    if (base === 'printf') return !(second && (second.open || second.text.startsWith('-')));
    return PROGRAMS.has(base);
  });
  return known ? { cmds, text: out } : null;
}

const PUSH_FLAGS = /^(-u|-d|--delete|--set-upstream|-q|--quiet|-v|--verbose|--porcelain|--force-with-lease)$/;
const FEATURE_NAME = /^(?!(?:release|test|refs|heads|tags|remotes|notes|pull)(?:\/|$)|head$|(?:.*\/)?(?:main|master)$)[a-z0-9][a-z0-9._/-]*$/i;
/** A name main, a release branch, a tag or a full ref cannot have (`v1.2.0` and `tools/x/v1.2.0` are tags here). */
const isFeature = (n) => FEATURE_NAME.test(String(n || '')) && !/(^|\/)v?\d+(\.|$)/i.test(n);
// git commands that stay on the branch they start on, whatever their arguments; `fetch` and `pull` only without a refspec.
const STAYS = new Set(['add', 'rm', 'mv', 'commit', 'merge', 'pull', 'fetch', 'cherry-pick', 'revert', 'restore', 'stash']);
const MAY_BE_OPEN = new Set(['add', 'commit', 'log', 'status', 'diff', 'show', 'ls-files', 'rev-parse']);

/** The branch made by exactly `checkout -b X [start]`, `switch -c X [start]` or `branch -m X` (`-q` allowed), else null. */
function madeBranch(g) {
  const a = (g.args || []).filter((x) => !['-q', '--quiet'].includes(x)); const flag = { checkout: '-b', switch: '-c', branch: '-m' }[g.sub];
  if (!flag || a[0] !== flag || a.length > (g.sub === 'branch' ? 2 : 3) || a.slice(1).some((x) => x.startsWith('-'))) return null;
  return isFeature(a[1]) ? a[1] : null;
}

/** 'current' when the command cannot leave the branch the call is on, 'named' when it cannot change what a named push writes, else null. */
function gitEffect(g) {
  const a = g.args;
  if (readOnlyGit(g) || madeBranch(g)) return 'current';
  if (a.some((w) => /^--(exec|upload-pack|receive-pack|config)/.test(w) || (g.sub !== 'commit' && /^-[a-z]*x/.test(w)))) return null;
  if (g.sub === 'stash') return !a.length || /^(push|pop|apply|list|show|drop|-u|-q|--include-untracked|--quiet)$/.test(a[0]) ? 'current' : null;
  if (['fetch', 'pull'].includes(g.sub) && a.some((w) => /[:+]/.test(w))) return null;
  if (STAYS.has(g.sub)) return 'current';
  if (g.sub === 'checkout') { // `checkout [HEAD] -- <files>`; without a file after `--` it switches branch
    const dd = a.indexOf('--');
    return dd >= 0 && a.length > dd + 1 && a.slice(0, dd).every((w) => ['-q', '--quiet', 'HEAD'].includes(w)) ? 'current' : 'named';
  }
  if (g.sub === 'branch') return a.some((w) => /^(-[dD]|--delete)$/.test(w)) && a.every((w) => /^(-[dDq]|--delete|--quiet)$/.test(w) || isFeature(w)) ? 'current' : null;
  return ['switch', 'rebase', 'worktree'].includes(g.sub) ? 'named' : null;
}

/** False when a push setting could send more than, or something other than, the branch: only these settings are known not to. */
function pushIsPlain(cwd, ctx, bare) {
  if (ctx.pushConfig) return !ctx.pushConfig(cwd, bare);
  const r = spawnSync('git', ['config', '--get-regexp', '^(push\\.|submodule\\.recurse$|remote\\..*\\.(push|mirror)$)'], { cwd, encoding: 'utf8', timeout: 5000 });
  if (r.status === 1 && !r.error) return true; // no such key
  const known = bare ? /^push\.(default (simple|current|nothing)|autosetupremote \w+)$/i : /^push\.(default (simple|current|matching|nothing)|autosetupremote \w+)$/i;
  return r.status === 0 && String(r.stdout).trim().split(/\r?\n/).every((l) => known.test(l));
}

function localTag(cwd, name, ctx) {
  if (ctx.localTag) return ctx.localTag(cwd, name);
  return spawnSync('git', ['show-ref', '--verify', '--quiet', `refs/tags/${name}`], { cwd, timeout: 5000 }).status !== 1; // an error counts as a tag
}

/** What a git command does, to tell whether both readers saw the same one. A commit's arguments are left out: its message reads differently in each. */
const gitKey = (g) => JSON.stringify([g.cwd, g.sub, g.sub === 'commit' ? null : g.args, g.runPrefix || [], g.env || {}]);

/** The git commands (gitKey) of a plain call in which every push can only reach a feature branch, else an empty set:
 *   named    the push writes the branch out, so nothing earlier in the call can change where it goes;
 *   current  `HEAD` or no ref, the call starts on a feature branch, and no git command in it can leave that branch. */
function onlyFeaturePushes(call, cwd, ctx) {
  const none = new Set();
  if (!call) return none;
  const cd = call.cmds[0] && call.cmds[0].words[0].text === 'cd' ? call.cmds[0].words[1].text : null;
  const base = cd ? shellPath(cwd, cd) : cwd;
  const gits = [];
  for (const c of call.cmds.filter((x) => x.words[0].text === 'git')) {
    const g = parseGit(c.words.map((w) => w.text), base); const sub = c.words[g.subIdx];
    // No global option but -C, and nothing the shell still expands outside the arguments of a few commands.
    if (!sub || sub.quoted || g.runPrefix.length || !isDir(g.cwd)) return none;
    // git resolves `link/..` on disk, the hook by the words. (The starting directory is already the one on disk.)
    if (g.dirWords.some((w) => /(^|\/)[^/]*[^/.][^/]*\/(.*\/)?\.\.(\/|$)/.test(w))) return none;
    if (c.words.some((w, k) => w.open && !(k > g.subIdx && MAY_BE_OPEN.has(g.sub)))) return none;
    gits.push(g);
  }
  const effects = gits.filter((g) => !isPush(g)).map(gitEffect);
  if (effects.includes(null)) return none;
  const stays = effects.every((e) => e === 'current');
  const made = gits.map(madeBranch).filter(Boolean);
  const deleted = gits.filter((g) => g.sub === 'branch').flatMap((g) => (madeBranch(g) ? [] : g.args));
  const pushes = gits.filter(isPush);
  const ok = pushes.every((g) => {
    const pos = g.args.filter((a) => !a.startsWith('-')); const refs = pos.slice(1);
    if (!g.args.every((a) => !a.startsWith('-') || PUSH_FLAGS.test(a)) || (pos.length && !/^\w[\w.-]*$/.test(pos[0]))) return false;
    if (!pushIsPlain(g.cwd, ctx, !refs.length)) return false;
    // A name with no `/` could be a tag of the remote that this clone has not fetched.
    const far = (n) => isFeature(n) && n.includes('/') && !localTag(g.cwd, n, ctx);
    if (g.args.some((a) => a === '--delete' || a === '-d')) return refs.length > 0 && refs.every(far);
    const onFeature = () => stays && isFeature(currentBranch(g.cwd, ctx)); // a `checkout -b` that fails leaves the call there
    const isBranch = (n) => isFeature(n) && !deleted.includes(n) && !localTag(g.cwd, n, ctx) && (made.includes(n) || localBranch(g.cwd, n, ctx));
    if (!refs.length) return onFeature();
    return refs.every((ref) => {
      const m = /^([^:+]+)(?::([^:+]+))?$/.exec(ref);
      if (!m) return false;
      if (!m[2]) return m[1] === 'HEAD' ? onFeature() : isBranch(m[1]);
      const full = /^refs\/heads\/(.+)$/.exec(m[2]);
      if (full) return isFeature(full[1]);
      if (m[1] !== 'HEAD' && !isBranch(m[1])) return false;
      return m[1] === m[2] || (far(m[2]) && !g.args.includes('--force-with-lease'));
    });
  });
  return ok ? new Set(gits.map(gitKey)) : none;
}

/** The call with message text and whole-line comments taken out. segments() loses its place at an apostrophe inside
 * `"$(cat <<'EOF' ... don't ... EOF)"` and drops every later command, so decide judges this reading as well as the call itself. */
function withoutText(cmd) {
  if (cmd.length > MAX_PLAIN) return cmd; // the hook must finish inside its time limit
  // With an unquoted delimiter the shell still runs `$(...)` and backticks in the body, so such a body keeps all but its quotes.
  const loose = new RegExp(TEXT_SUBST.replace("(['\"])", "(['\"]?)"), 'g');
  return cmd.replace(loose, (all, quote) => (!quote && /`|\$\(/.test(all.slice(2)) ? all.replace(/['"]/g, '') : 'TEXT')).replace(/^[ \t]*#.*$/gm, '');
}

/** Block for a call that pushes and also changes the repo (or exports a GIT_ or SSH variable), else null. */
function checkPushChain(cmd, cwd, ps, ctx) {
  const { gits, exports } = collectGit(cmd, cwd, ps, 0);
  const odd = gits.find((x) => x.opaque);
  if (odd) {
    return {
      block: `Blocked: ${odd.text.slice(0, 120)}\nDirect pushes to main/master skip review and the FC-14 merge gate, and the git subcommand \`${String(odd.g.sub).slice(0, 40)}\` `
        + 'is quoted, escaped or built from an expansion, so the hook cannot tell whether it is a push. Write the subcommand plainly (`git push ...`, `git status`).',
      gate: { reason: 'push_main' },
    };
  }
  if (!gits.some((x) => isPush(x.g))) return null;
  const others = gits.filter((x) => !isPush(x.g) && !readOnlyGit(x.g));
  if (!others.length && !exports.length) return null;
  const fleet = (dir) => { const r = originRepo(dir, ctx); return !!(r && `${r.owner}/${r.repo}`.toLowerCase() === FLEET_STATE_SLUG); };
  // Fleet-state chain: allowed only when nothing in it can change where a push goes (remote/config writes), and then
  // every push must also go to fleet-state, which checkPushMain checks per `To` block (ctx.fleetChain).
  if (!exports.length && gits.every((x) => fleet(x.g.cwd)) && !others.some((x) => ['remote', 'config'].includes(x.g.sub))) {
    return { fleetChain: true };
  }
  if (!exports.length && ctx.featurePushes && gits.every((x) => ctx.featurePushes.has(gitKey(x.g)))) return null;
  const push = gits.find((x) => isPush(x.g)).text;
  const what = exports.length ? `sets ${exports[0].slice(0, 60)}` : `also runs \`${others[0].text.slice(0, 60)}\``;
  return {
    block: `Blocked: ${push.slice(0, 120)}\nRun \`git push\` in its own Bash call. This call ${what}, and the push guard checks a push before any of the call runs, `
      + 'so it would judge the repository as it was before that command. Run the other commands first, then the push alone in a separate Bash call '
      + '(read-only git such as `status`, `log`, `diff` or `fetch` may share it). A push to a feature branch by name (`git push -u origin <branch>`) may share a plain call with the commit (no `$(...)` except a heredoc message, no loop or subshell); so may a chain in which every git command targets the fleet-state checkout.',
    gate: { reason: 'push_chained' },
  };
}

// Merge-conflict markers (coordinator P-8, 2026-12-13): a platform PM run nearly pushed commits holding them four times in
// a day, each recorded by a merge chained with a commit in one Bash call. git refuses a plain `git commit` with unmerged
// paths, but `git commit -a` (or `git add -A && git commit`) stages the conflicted files, markers and all.
const CONTINUES = new Set(['merge', 'cherry-pick', 'revert', 'rebase', 'am']);
/** The git command records a commit from the index (or work tree). */
const committing = (g) => g.sub === 'commit' || (CONTINUES.has(g.sub) && (g.args || []).includes('--continue'))
  || (g.sub === 'am' && (g.args || []).some((x) => x === '--resolved' || x === '-r'));
/** The git command can leave unmerged paths or markers in the work tree. */
function leavesConflicts(g) {
  const a = g.args || []; const has = (...f) => a.some((x) => f.includes(x));
  switch (g.sub) {
    case 'merge': return !has('--abort', '--quit', '--continue', '--ff-only');
    case 'merge-file': return true;
    case 'restore': return has('-m', '--merge');
    case 'pull': return !has('--ff-only');
    case 'rebase': case 'cherry-pick': case 'revert': case 'am': return !has('--abort', '--quit', '--resolved', '-r');
    case 'stash': return ['apply', 'pop'].includes(a[0]);
    case 'checkout': case 'switch': return has('-m', '--merge') || a.some((x) => x.startsWith('--conflict'));
    case 'apply': return has('-3', '--3way');
    case 'read-tree': return has('-m');
    default: return false;
  }
}
/** `git commit` stages work-tree changes of tracked files too: -a, -i, -o (or their long forms) or a pathspec. */
function commitTakesWorktree(args) {
  const LONG_VAL = new Set(['--message', '--file', '--reuse-message', '--reedit-message', '--template', '--author', '--date', '--cleanup', '--fixup', '--squash', '--trailer']);
  for (let i = 0; i < args.length; i++) {
    const t = args[i];
    if (t === '--') return i + 1 < args.length;
    if (['--all', '--include', '--only'].includes(t) || t.startsWith('--pathspec-from-file')) return true;
    if (t.startsWith('--')) { if (LONG_VAL.has(t)) i += 1; continue; }
    if (!t.startsWith('-') || t === '-') return true; // a pathspec
    for (let k = 1; k < t.length; k++) {
      const ch = t[k];
      if ('aio'.includes(ch)) return true;
      if ('mFCct'.includes(ch)) { if (k === t.length - 1) i += 1; break; } // the value is the rest of the word, or the next word
      if ('uS'.includes(ch)) break; // an optional value attached to the word
    }
  }
  return false;
}
const OPEN_MARK = /^<{7}(?: |$)/;
const CLOSE_MARK = /^>{7}(?: |$)/;
/** Files whose added lines (a `git diff -U0` patch) hold an opening marker line and, later, a closing one. */
function markerFiles(patch) {
  const hit = new Map(); const nul = new Set(); let file = null; let open = false; let header = false;
  for (const raw of String(patch).split('\n')) {
    if (raw.startsWith('diff --git ')) { file = null; open = false; header = true; continue; }
    if (header) {
      if (raw.startsWith('+++ ')) file = raw.slice(4).replace(/^"?b\//, '').replace(/"$/, '');
      if (raw.startsWith('@@')) header = false;
      continue;
    }
    if (!raw.startsWith('+') || !file) continue;
    if (raw.includes('\0')) { nul.add(file); continue; } // diffed with --text: a NUL byte marks a real binary file
    const line = raw.slice(1).replace(/\r$/, '');
    if (OPEN_MARK.test(line)) open = true;
    else if (open && CLOSE_MARK.test(line)) hit.set(file, true);
  }
  return [...hit.keys()].filter((f) => !nul.has(f));
}
/** The same pairing over a whole file's text (an untracked file: every line is added). */
function textHasMarkers(text) {
  let open = false;
  for (const raw of String(text).split('\n')) {
    const line = raw.replace(/\r$/, '');
    if (OPEN_MARK.test(line)) open = true;
    else if (open && CLOSE_MARK.test(line)) return true;
  }
  return false;
}
// The commit check and the push dry runs share one deadline per Bash call (the hook's own timeout is 30 s, and a hook that
// times out blocks nothing): commits get COMMIT_CHECK_MS from the call's start, pushes PUSH_BUDGET_MS.
const COMMIT_CHECK_MS = 20000;
const STAGING = new Set(['add', 'stage', 'update-index']);
const UNTRACKED_MAX = 5000;
// Prefix variables that change which repository, work tree or index the commit uses.
const REPO_ENV = ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR', 'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_CEILING_DIRECTORIES'];
const BUILTINS = new Set(('add am apply archive bisect blame branch bundle cat-file check-ignore checkout cherry cherry-pick clean clone commit commit-tree config '
  + 'count-objects describe diff diff-files diff-index diff-tree fetch for-each-ref format-patch fsck gc grep hash-object help hook init log ls-files ls-remote '
  + 'ls-tree maintenance merge merge-base merge-file mergetool mktree mv name-rev notes prune pull push range-diff read-tree rebase reflog remote repack replace '
  + 'reset restore rev-list rev-parse revert rm shortlog show show-branch show-ref sparse-checkout stage stash status submodule switch symbolic-ref tag '
  + 'update-index update-ref var verify-commit version whatchanged worktree write-tree').split(' '));

function repoRun(g, until) {
  const env = { ...gitEnv() };
  for (const k of REPO_ENV) if (g.env && Object.prototype.hasOwnProperty.call(g.env, k)) env[k] = g.env[k];
  return (args) => {
    const left = until - Date.now();
    if (left <= 0) return { error: new Error('the time budget for this call ran out'), status: null, stdout: '', stderr: '' };
    return spawnSync('git', [...g.runPrefix, '-c', 'core.quotePath=false', ...args], {
      cwd: g.cwd, encoding: 'utf8', env, stdio: ['ignore', 'pipe', 'pipe'], timeout: left, maxBuffer: 64 * 1024 * 1024,
    });
  };
}
/** What a staging git command would stage, as pathspecs relative to its directory (`:/` is the whole tree), or null:
 * `tracked` for changes to tracked files, `untracked` for new files. */
function stagingSpecs(g) {
  const a = g.args || []; const paths = []; let all = false; let update = false; let fromFile = false; let force = false; let dd = false;
  for (let i = 0; i < a.length; i++) {
    const t = a[i];
    if (dd || !t.startsWith('-') || t === '-') { paths.push(t); continue; }
    if (t === '--') dd = true;
    else if (t === '-A' || t === '--all' || t === '--no-ignore-removal') all = true;
    else if (t === '-u' || t === '--update') update = true;
    else if (t === '-f' || t === '--force') force = true;
    // The list file names the paths (it may also be given as the next word); read as the whole tree.
    else if (t === '--pathspec-from-file') { fromFile = true; i += 1; }
    else if (t.startsWith('--pathspec-from-file=')) fromFile = true;
    else if (t === '--chmod') i += 1;
    else if (/^-[a-zA-Z]+$/.test(t)) { if (t.includes('A')) all = true; if (t.includes('u')) update = true; if (t.includes('f')) force = true; }
  }
  if (fromFile) paths.length = 0;
  if (g.sub === 'update-index') return { tracked: paths.length ? paths : null, untracked: a.includes('--add') && paths.length ? paths : null, force: false };
  const whole = all || update || fromFile ? [':/'] : null;
  return { tracked: paths.length ? paths : whole, untracked: update ? null : (paths.length ? paths : (all || fromFile ? [':/'] : null)), force };
}
/** A git alias (`alias.ci = commit`) read as the command it runs; a shell alias (`!...`) or an unreadable one stays as it is. */
function resolveAlias(g, until) {
  if (!g.sub || BUILTINS.has(g.sub) || /[^A-Za-z0-9_.-]/.test(g.sub)) return g;
  const r = repoRun(g, until)(['config', '--get', `alias.${g.sub}`]);
  const v = !r.error && r.status === 0 ? String(r.stdout).trim() : '';
  if (!v || v.startsWith('!')) return g;
  const words = v.split(/\s+/);
  return { ...g, sub: words[0], args: [...words.slice(1), ...(g.args || [])] };
}

/** Block message (and reason) for a committing git command, from the repo as it is now, or null. `stagings`: the git commands
 * that stage files earlier in the same call ({x, g}); the files each would stage count too (stagingSpecs). */
function checkCommitState(g, { stagings = [], exported = null, until = Date.now() + COMMIT_CHECK_MS } = {}) {
  const staged = stagings.length ? stagings[0].x : null;
  // A directory or repository built from a variable or a substitution names a repository the guard cannot see: the
  // commit's own, or that of a staging command earlier in the call.
  const unexpanded = (gg) => {
    if (/[$`]/.test(gg.cwd)) return 'directory';
    const p = gg.runPrefix || [];
    for (let i = 0; i < p.length; i++) {
      const m = /^(--git-dir|--work-tree)(=(.*))?$/.exec(p[i]);
      if (m && /[$`]/.test(m[2] ? m[3] : String(p[i + 1] || ''))) return m[1];
    }
    return REPO_ENV.find((e) => gg.env && /[$`]/.test(String(gg.env[e] || '')));
  };
  if (exported) {
    return {
      msg: `Commits are refused when the conflict-marker check cannot run: this call runs \`${exported.slice(0, 60)}\`, and an exported repository `
        + 'variable (GIT_DIR, GIT_WORK_TREE, GIT_INDEX_FILE, ...) changes which repository or index the commit uses, which the guard cannot follow. '
        + 'Put it on the command itself (`GIT_INDEX_FILE=/abs/idx git commit ...`), with the path written literally.',
      reason: 'commit_conflict_markers',
    };
  }
  const varOf = [{ gg: g, who: 'commit' }, ...stagings.map((s) => ({ gg: s.g, who: `\`${s.x.text.slice(0, 60)}\`` }))]
    .map((o) => ({ ...o, what: unexpanded(o.gg) })).find((o) => o.what);
  if (varOf) {
    return {
      msg: `Commits are refused when the conflict-marker check cannot run: the ${varOf.who === 'commit' ? "commit's" : `${varOf.who} (a staging command before the commit)`} `
        + `${varOf.what} is built from a variable or a command substitution, which the guard cannot expand. Write the path literally `
        + '(`git -C /abs/path add ...`, `git -C /abs/path commit ...`, or `cd /abs/path` first): print it with `echo "$d"` in an earlier call if needed.',
      reason: 'commit_conflict_markers',
    };
  }
  const run = repoRun(g, until);
  const probe = run(['rev-parse', '--show-toplevel']);
  const cant = (what, r) => ({
    msg: `Commits are refused when the conflict-marker check cannot run: \`git ${what}\` failed (${firstLineOf(r.error || r.stderr || `exit ${r.status}`)}). `
      + 'Run `git status` and `git diff --cached` to check for unmerged paths and `<<<<<<<`/`>>>>>>>` lines by hand, then commit again.',
    reason: 'commit_conflict_markers',
  });
  // No work tree (git answers non-zero: a bare repository, inside .git, not a repository) or a directory that does not exist
  // yet (made later in the call): git judges, and refuses, the commit itself. A git that cannot run or times out in an
  // existing directory, or an empty answer, fails closed (review of PR 219, sibling of the tag manifest check).
  if (!probe.error && probe.status !== 0) return null;
  if (probe.error && !isDir(g.cwd)) return null;
  if (probe.error || !String(probe.stdout).trim()) return cant('rev-parse --show-toplevel', probe);
  const top = String(probe.stdout).replace(/\r?\n$/, '');
  const u = run(['ls-files', '-u', '-z']);
  if (u.error || u.status !== 0) return cant('ls-files -u', u);
  const unmerged = [...new Set(String(u.stdout).split('\0').filter(Boolean).map((l) => l.split('\t').slice(1).join('\t')))];
  if (unmerged.length) {
    const list = `${unmerged.slice(0, 5).join(', ')}${unmerged.length > 5 ? ', ...' : ''}`;
    const msg = staged
      ? `Commits are refused while the index has unmerged paths (${list}). This call runs \`${staged.text.slice(0, 60)}\` before the commit, but the commit `
        + 'guard checks before any of the call runs, so it still sees them unmerged. Run the `git add` in its own Bash call, check `git status` and '
        + '`git diff --cached` (no `<<<<<<<`/`>>>>>>>` lines), then commit in another.'
      : `Commits are refused while the index has unmerged paths (${list}): \`git commit -a\` or \`git add\` would record their conflict markers. `
        + 'Resolve each file (edit out the `<<<<<<<`, `=======` and `>>>>>>>` lines, or `git checkout --ours|--theirs <file>`), `git add` it, '
        + 'check `git diff --cached`, then commit; or `git merge --abort` (or `rebase --abort`).';
    return { msg, reason: 'commit_unmerged' };
  }
  // --text: a file marked `-diff` or `binary` in .gitattributes still gets conflict markers; a NUL byte then marks a real
  // binary file (markerFiles). --no-relative: diff.relative would hide files outside the current directory.
  const BASE = ['diff', '--text', '--no-relative', '--no-color', '--no-ext-diff', '--no-textconv', '--no-renames', '--src-prefix=a/', '--dst-prefix=b/', '--diff-filter=ACMRT'];
  const head = run(['rev-parse', '--verify', '--quiet', 'HEAD']);
  const hasHead = !head.error && head.status === 0;
  // Each side: the runner (in the directory its pathspecs are relative to), the diff side, and the pathspecs.
  const sides = [{ run, side: ['--cached', ...(hasHead ? ['HEAD'] : [])], specs: [] }];
  if (g.sub === 'commit' && commitTakesWorktree(g.args || [])) sides.push({ run, side: hasHead ? ['HEAD'] : [], specs: [] });
  const sts = stagings.map((s) => ({ ...s, specs: s.x.xargs ? { tracked: [':/'], untracked: [':/'], force: false } : stagingSpecs(s.g), run: repoRun(s.g, until) }));
  for (const s of sts) if (s.specs.tracked) sides.push({ run: s.run, side: hasHead ? ['HEAD'] : [], specs: s.specs.tracked });
  const hits = [];
  for (const { run: r0, side, specs } of sides) {
    // A cheap pass names the files with a marker-like added or removed line; only those are read in full.
    const names = r0([...BASE, ...side, '--name-only', '-z', '-G', '^[<>][<>][<>][<>][<>][<>][<>]', ...(specs.length ? ['--', ...specs] : [])]);
    if (names.error || names.status !== 0) return cant(`diff ${side.join(' ')}`.trim(), names);
    const files = String(names.stdout).split('\0').filter(Boolean);
    if (!files.length) continue;
    const spec = files.length <= 500 ? ['--', ...files.map((f) => `:(top,literal)${f}`)] : (specs.length ? ['--', ...specs] : []);
    const r = r0([...BASE, '-U0', ...side, ...spec]);
    if (r.error || r.status !== 0) return cant(`diff ${side.join(' ')}`.trim(), r);
    for (const f of markerFiles(r.stdout)) if (!hits.includes(f)) hits.push(f);
  }
  // The untracked files a staging command would add (`git add -A`, `git add .`, `git add <path>`; never `git add -u`).
  for (const s of sts) {
    if (!s.specs.untracked) continue;
    const t = s.run(['rev-parse', '--show-toplevel']);
    // As for the commit: no work tree or no directory yet passes (git refuses that `git add`); any other failure blocks.
    if (!t.error && t.status !== 0) continue;
    if (t.error && !isDir(s.g.cwd)) continue;
    if (t.error || !String(t.stdout).trim()) return cant('rev-parse --show-toplevel', t);
    const sTop = String(t.stdout).replace(/\r?\n$/, '');
    // The files `git add` would stage: the untracked ones, and with `-f` the ignored ones too (listed after them). More than
    // the scan reads is refused, never passed (review of PR 199: a big ignored node_modules filled the list).
    const list = [];
    for (const extra of [[], ...(s.specs.force ? [['--ignored']] : [])]) {
      const o = s.run(['ls-files', '--others', ...extra, '--exclude-standard', '--full-name', '-z', '--', ...s.specs.untracked]);
      if (o.error || o.status !== 0) return cant('ls-files --others', o);
      list.push(...String(o.stdout).split('\0').filter(Boolean));
    }
    if (list.length > UNTRACKED_MAX) {
      return {
        msg: `Commits are refused when the conflict-marker check cannot run: \`${s.x.text.slice(0, 60)}\` would stage ${list.length} untracked files, `
          + `more than ${UNTRACKED_MAX}, the most the guard reads. Name the files you mean to add (\`git add <path>\`), or add a .gitignore entry, then commit.`,
        reason: 'commit_conflict_markers',
      };
    }
    for (const f of list) {
      if (Date.now() > until) return cant('ls-files --others', { error: new Error('the time budget for this call ran out') });
      const full = path.join(sTop, f);
      let st; try { st = fs.lstatSync(full); } catch { continue; }
      if (!st.isFile() || st.size > 8 * 1024 * 1024) continue;
      let buf; try { buf = fs.readFileSync(full); } catch { continue; }
      if (buf.includes(0)) continue;
      const name = `${f} (untracked)`;
      if (textHasMarkers(buf.toString('utf8')) && !hits.includes(name)) hits.push(name);
    }
  }
  if (!hits.length) return null;
  return {
    msg: `Commits are refused when they add merge-conflict markers: ${hits.slice(0, 5).join(', ')}${hits.length > 5 ? ', ...' : ''} `
      + 'gain a `<<<<<<<` line and a later `>>>>>>>` line. Resolve the conflict in each file (keep the right side, delete the marker lines), '
      + '`git add` it, check `git diff --cached`, then commit. An untracked file listed here is one the `git add` in this call would stage: '
      + 'delete it if it is a leftover (such as a mergetool `.orig` file), or name only the files you mean to add.',
    reason: 'commit_conflict_markers',
  };
}

/** Block for a committing git command in `cmd`: chained after a git command that can leave conflicts (commit_chained), or one
 * the repository's state refuses (commit_unmerged, commit_conflict_markers). All of the call's commits share `until`. */
function checkCommitChain(cmd, cwd, ps, until) {
  const { gits, exports } = collectGit(cmd, cwd, ps, 0);
  const exported = exports.find((e) => new RegExp(`(^|[\\s:])(${REPO_ENV.join('|')})(=|\\s|$|\\})`, 'i').test(e)) || null;
  let risky = null; const stagings = [];
  for (const x of gits) {
    if (x.opaque) continue;
    const g = resolveAlias(x.g, until);
    if (committing(g)) {
      if (risky) {
        return {
          block: `Blocked: ${x.text.slice(0, 120)}\nRun the commit in its own Bash call. This call first runs \`${risky.text.slice(0, 60)}\`, which can leave unmerged paths `
            + 'and conflict markers, and the commit guard checks a commit before any of the call runs, so it would judge the repository as it was before that command. '
            + 'Run that command, check `git status` and `git diff --cached`, then commit in a separate Bash call.',
          gate: { reason: 'commit_chained' },
        };
      }
      const st = checkCommitState(g, { stagings, exported, until });
      if (st) return { block: `Blocked: ${x.text.slice(0, 120)}\n${st.msg}`, gate: { reason: st.reason } };
    }
    if (!risky && leavesConflicts(g)) risky = x;
    if (STAGING.has(g.sub)) stagings.push({ x, g });
  }
  return null;
}

function checkGit(g, ctx) {
  const a = g.args; const has = (...f) => a.some((x) => f.includes(x));
  switch (g.sub) {
    case 'reset':
      if (has('--hard')) return '`git reset --hard` discards work. Use `git stash push -u -m <why>` (recoverable), `git reset --keep <ref>`, or start a fresh branch/worktree from the ref you want.';
      break;
    case 'checkout': {
      const dd = a.indexOf('--');
      const paths = dd >= 0 ? a.slice(dd + 1) : a.filter((x) => !x.startsWith('-'));
      if ((dd >= 0 || a.length === 1) && paths.some((p) => ['.', ':/', '*', './'].includes(p))) {
        return '`git checkout -- .` throws away every uncommitted change. Restore named files only (`git restore <file>`), or `git stash push -u` first.';
      }
      break;
    }
    case 'restore': {
      const paths = a.filter((x) => !x.startsWith('-'));
      const stagedOnly = has('--staged', '-S') && !has('--worktree', '-W');
      if (!stagedOnly && paths.some((p) => ['.', ':/', '*', './'].includes(p))) {
        return '`git restore .` throws away every uncommitted change. Restore named files only, or `git stash push -u` first.';
      }
      break;
    }
    case 'clean':
      if (a.some((x) => x === '--force' || /^-[a-zA-Z]*f/.test(x))) {
        return '`git clean -f` deletes untracked files permanently. List them with `git clean -n`, move what must go aside, or ask the PM (agent-worktree-discipline.md rule 3).';
      }
      break;
    case 'push': {
      const force = a.some((x) => x === '--force' || x === '-f' || x.startsWith('--force-with-lease') || x.startsWith('--force-if-includes') || /^-[a-zA-Z]*f[a-zA-Z]*$/.test(x));
      const pos = a.filter((x) => !x.startsWith('-'));
      const refspecs = pos.slice(1);
      // `v1.2.0` is a tag cut unless a local branch has that name (`git push origin v2-redesign`).
      const vTag = (r) => { const src = r.replace(/^\+/, '').split(':')[0]; return /^v\d/.test(src) && !localBranch(g.cwd, src, ctx); };
      // A tag push named in the command needs an id; every tag ref the dry run shows is then judged by checkTagRef (FL-21).
      // (An approved tag push used to `break` here, which skipped the main/master check for the rest of the push.)
      if ((has('--tags', '--follow-tags') || refspecs.some((r) => /(^\+?refs\/tags\/)|(:refs\/tags\/)/.test(r) || vTag(r)) || (pos[1] === 'tag'))
        && !TAG_ID.test(String(g.env.FLEET_TAG_APPROVED || '')) && !String(g.env.FLEET_TAG_WINDOW_RUN || '')) return TAG_MSG;
      const dest = (r) => r.replace(/^\+/, '').split(':').pop().replace(/^refs\//, '').replace(/^heads\//, '');
      const plus = refspecs.some((r) => r.startsWith('+') && PROTECTED.includes(dest(r)));
      const toProtected = refspecs.some((r) => PROTECTED.includes(dest(r)))
        || (refspecs.length === 0 && PROTECTED.includes(currentBranch(g.cwd, ctx)))
        || refspecs.some((r) => r === 'HEAD' && PROTECTED.includes(currentBranch(g.cwd, ctx)))
        || has('--mirror', '--all', '--branches');
      if ((force && toProtected) || plus) {
        return 'Force-pushing main/master rewrites shared history. Push a branch and open a PR; to undo a merged change, `git revert` it on a branch.';
      }
      if (ctx.featurePushes && ctx.featurePushes.has(gitKey(g))) break; // its destination was read from the command (onlyFeaturePushes)
      const msg = checkPushMain(g, ctx);
      if (msg) return msg;
      break;
    }
    default: break;
  }
  return null;
}

/** The first `mgmt-*` or `platform-*` folder a Terraform root is in, or null. These hold the management account's and the
 * platform's shared infrastructure, so an apply there is treated like prod. Folders above the checkout are skipped, so a
 * worktree named `platform-x` does not turn its dev roots into prod; with no checkout found, every folder counts. */
function sharedInfraFolder(dir) {
  const under = [path.basename(dir)];
  for (let d = dir; path.dirname(d) !== d && !fs.existsSync(path.join(d, '.git')); d = path.dirname(d)) under.unshift(path.basename(d));
  return under.find((s) => /^(mgmt|platform)-/i.test(s)) || null;
}

function checkTerraform(tokens, cwd) {
  let chdir = null; let i = 1;
  for (; i < tokens.length && tokens[i].startsWith('-'); i++) {
    const m = /^-chdir=(.*)$/.exec(tokens[i]); if (m) chdir = m[1];
  }
  const sub = tokens[i];
  if (!['apply', 'destroy'].includes(sub)) return null;
  const where = [cwd || '', chdir || ''].join(' ').replace(/\\/g, '/').toLowerCase();
  if (/(^|[/\s_.-])prod(uction)?($|[/\s_.-])/.test(where)) {
    return `\`terraform ${sub}\` against prod runs only through the deploy pipeline (FL-6), under P-7/P-10 or after owner approval. Run \`terraform plan\` and raise the change as a decide card or pipeline dispatch.`;
  }
  const shared = sharedInfraFolder(shellPath(cwd, chdir));
  if (shared) {
    return `\`terraform ${sub}\` in \`${shared}\` is treated like prod: \`mgmt-*\` and \`platform-*\` folders hold shared infrastructure. The deploy pipeline applies the roots it covers (FL-6), under P-7/P-10 or after owner approval; the owner applies the others. Run \`terraform plan\` and raise the change as a decide card, or as a pipeline dispatch where the pipeline covers this root.`;
  }
  return null;
}

// ---- AWS pipeline approvals (standard AWS-12) ------------------------------------------------------
// The CodePipeline calls that answer an approval, retry a stage or roll one back, and those that get round an approval
// (override a condition, change, replace or delete the pipeline, open or close a stage, report a job's success), in every account and with every profile:
// the AWS CLI (also behind a wrapper such as `aws-vault exec x --`), the PowerShell cmdlets, inline code and raw requests.
const PIPELINE_OPS = ['put-approval-result', 'retry-stage-execution', 'rollback-stage', 'override-stage-condition', 'update-pipeline',
  'create-pipeline', 'delete-pipeline', 'enable-stage-transition', 'disable-stage-transition', 'put-job-success-result', 'put-third-party-job-success-result'];
const anyOp = (join) => `(?:${PIPELINE_OPS.map((op) => op.replace(/-/g, join)).join('|')})`;
const PIPELINE_CMDLET = /^(?:.*[=\\]|AWS[\w.]*)?(?:Write-CP(?:Approval|(?:ThirdParty)?JobSuccess)Result|(?:Redo|Undo)-CPStageExecution|Skip-CPStageCondition|(?:Update|New|Remove)-CPPipeline|(?:Enable|Disable)-CPStageTransition)$/i; // also `$x=Write-...` and `Module\Write-...`, whose backslash segments() drops
const PIPELINE_HINT = new RegExp(`codepipeline|${anyOp('-')}|-CP(?:ApprovalResult|(?:ThirdParty)?JobSuccessResult|Stage\\w+|Pipeline)\\b`, 'i');
const PIPELINE_CODE = new RegExp([
  `\\b${anyOp('_?')}(?:Command|Request|Input)?['"]?\\)?\\s*\\(`, // SDK call
  `CodePipeline_\\d+\\.${anyOp('')}\\b`, // X-Amz-Target of a raw request
  `codepipeline['"\\s,](?:[^;|&]{0,200}?['"\\s,])?${anyOp('-')}\\b`, // the CLI, as text or an argument list
].join('|'), 'i');
const pipelineCode = (text) => /codepipeline/i.test(text) && PIPELINE_CODE.test(text);
const AWS_CLI = /^(?:aws2?|awscli|aws-cli(?:[:@].*)?)(?:\.cmd)?$/;
const AWS_VALUE = /^--(?:profile|region|output|endpoint-url|query|color|ca-bundle|cli-(?:read-timeout|connect-timeout|binary-format|error-format))$/;
// Commands whose words are text or a search, not a call.
const TEXT_COMMANDS = new Set(['echo', 'printf', 'cat', 'tee', 'grep', 'egrep', 'fgrep', 'rg', 'ag', 'sed', 'awk', 'jq', 'head', 'tail', 'less', 'git', 'gh',
  'write-host', 'write-output', 'get-help', 'get-command', 'select-string', 'set-content', 'add-content', 'out-file']);

const unreadWord = (x) => !x || /[$`]/.test(x);
/** The words of an `aws` command that are not options or the values of its global options: service, operation, then the rest. */
function awsWords(words) {
  const out = [];
  for (let i = 0; i < words.length; i++) { if (AWS_VALUE.test(words[i])) i += 1; else if (!words[i].startsWith('--')) out.push(words[i]); }
  return out;
}

/** `isQuoted(i)`: word i was written with quotes, so a `#` that opens it starts no comment. */
function checkPipelineApproval(b, tokens, isQuoted = () => true) {
  if (TEXT_COMMANDS.has(b)) return null;
  const comment = tokens.findIndex((x, i) => x.startsWith('#') && !isQuoted(i));
  const t = comment < 0 ? tokens : tokens.slice(0, comment);
  const refuse = (what) => `Pipeline approvals: ${what}. An agent never approves, retries or rolls back an AWS pipeline stage, or gets round its approval, in any account or with any profile (standard AWS-12). `
    + 'Give the owner the pipeline name and execution id, and carry on with other work. Reading the pipeline (`get-pipeline-state`, `list-pipeline-executions`) is fine.';
  if (t.some((x) => PIPELINE_CMDLET.test(x) || pipelineCode(x))) return refuse('this command makes a CodePipeline call that answers or gets round an approval');
  const cli = t.findIndex((x) => AWS_CLI.test(baseName(x)));
  const isAws = cli >= 0 || /^(?:\$\{?\w*\}?)?$/.test(t[0]); // `$AWS codepipeline ...`, not `"$ROOT/deploy.sh" codepipeline`
  const w = awsWords(isAws ? t.slice(Math.max(cli, 0) + 1) : t);
  // The operation right after its service, whatever the program is called (a wrapper, an alias).
  const op = w.findIndex((x, i) => i > 0 && PIPELINE_OPS.includes(x) && (w[i - 1] === 'codepipeline' || (cli >= 0 && w.slice(0, i).every(unreadWord))));
  if (op > 0) return refuse(`\`aws codepipeline ${w[op]}\` is refused`);
  const service = w.findIndex((x) => !unreadWord(x));
  // Every operation is a plain lowercase name, so `$OP`, `{}` (xargs), `:::` (parallel) and `@args` are not read. With none at all,
  // only a command that starts with the CLI counts (`cp -r modules/aws codepipeline` does not).
  const next = w[service + 1];
  if (isAws && w[service] === 'codepipeline' && (next === undefined ? cli <= 0 : !/^[a-z][a-z-]*$/.test(next))) return refuse('the hook cannot read which `aws codepipeline` operation this runs, so write it out');
  return null;
}

// ---- Merge gate (owner decision FC-14, 2026-10-21) ------------------------------------------------
// A PR merges only after the code-reviewer posted a review whose first non-empty line is
// `Verdict: APPROVE` on the current head commit, or when every changed file is under `.project/`.
// Checked through `gh api` REST (GraphQL is blocked in cloud sessions). A failed lookup blocks:
// this is a gate, not a guard, so it does not fail open.

const MERGE_EP = /^(?:https?:\/\/[^/]+\/)?\/?repos\/([^/\s]+)\/([^/\s]+)\/pulls\/([^/\s]+)\/(?:merge|ccr\/auto_merge)\/?(?:\?.*)?$/i; // `ccr/auto_merge`: the cloud proxy's auto-merge switch
const MERGE_LIKE = /(?:^|\/)pulls\/+[^/]+\/+(?:merge|ccr\/+auto_merge)\/*(?:[?#].*)?$/i; // any spelling of it, `repositories/<id>/...` too
const VERDICT = 'Verdict: APPROVE';
const PER_PAGE = 100;
const MAX_PAGES = 30; // the files endpoint stops at 3000 files
// All lookups for one merge share this budget, kept under the hook's 30 s timeout in
// settings.fragment.json: a hook that times out does not block, so the gate must answer first.
const BUDGET_MS = 20000;
const CALL_MS = 8000;
const NON_LITERAL = /[$`@%]/; // a shell variable, substitution or splat: the value is unknown here

class GhError extends Error {}

/** Default gh runner: `gh` on PATH, or $FLEET_GH_BIN (a .js file runs under node) for tests. */
function runGh(args, env = process.env, timeout = CALL_MS) {
  const bin = env.FLEET_GH_BIN || 'gh';
  const [file, argv] = /\.[cm]?js$/i.test(bin) ? [process.execPath, [bin, ...args]] : [bin, args];
  return execFileSync(file, argv, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout, maxBuffer: 64 * 1024 * 1024, env });
}

function ghJson(ctx, endpoint) {
  let out;
  const left = (ctx.deadline || Infinity) - Date.now();
  if (left <= 0) throw new GhError(`lookups took over ${BUDGET_MS / 1000}s (at gh api ${endpoint})`);
  try { out = ctx.gh ? ctx.gh(['api', endpoint]) : runGh(['api', endpoint], ctx.env || process.env, Math.min(CALL_MS, left)); } catch (e) {
    const why = String((e && (e.stderr || e.message)) || e).trim().split(/\r?\n/)[0];
    throw new GhError(`gh api ${endpoint} failed: ${why.slice(0, 200)}`);
  }
  try { return JSON.parse(out); } catch { throw new GhError(`gh api ${endpoint} returned no JSON`); }
}

function ghPages(ctx, endpoint) {
  const all = [];
  for (let page = 1; page <= MAX_PAGES; page++) {
    const rows = ghJson(ctx, `${endpoint}${endpoint.includes('?') ? '&' : '?'}per_page=${PER_PAGE}&page=${page}`);
    if (!Array.isArray(rows)) throw new GhError(`gh api ${endpoint} did not return a list`);
    all.push(...rows);
    if (rows.length < PER_PAGE) break;
  }
  return all;
}

function firstLine(body) { return (String(body || '').split(/\r?\n/).find((l) => l.trim()) || '').trim(); }

/** `gh api` tokens -> {owner, repo, number} when the call is a PUT (or POST or PATCH) on pulls/<n>/merge, else null.
 * A method or endpoint given through a variable (`-X $M`, `pulls/$N/merge`, `-X PU`T` in PowerShell
 * is already unescaped) counts as a possible merge; one the hook cannot name throws (blocks). */
function parseGhApiMerge(tokens) {
  const { meth, first, words } = parseGhApi(tokens);
  // Any word may be the endpoint: a variable before it may hold options.
  const byVariable = (w) => NON_LITERAL.test(w) && (/merge|pulls/i.test(w) || /^\$\{?\w+\}?$/.test(w));
  // GitHub documents only PUT for a merge. A POST or PATCH that names the endpoint is checked the same way; one whose endpoint
  // is merely built from a variable is most likely a review or a comment (`"$PR/pulls/$N/reviews"`), so it is not.
  const post = meth === 'POST' || meth === 'PATCH';
  const ep = words.find((w) => MERGE_EP.test(w)) || words.find((w) => MERGE_LIKE.test(w) || (!post && byVariable(w))) || first;
  if (!ep || (meth !== 'PUT' && !NON_LITERAL.test(meth) && !(post && (MERGE_EP.test(ep) || MERGE_LIKE.test(ep))))) return null;
  // `pulls/../contents/x/merge` matches the repo's `pulls/*/merge` allow rule but is not a merge the gate can name.
  if (/(^|\/)\.\.?(\/|$)/.test(first) || /%2[ef]/i.test(first)) {
    throw new GhError(`\`${first}\` has a \`.\`/\`..\` or encoded path segment; name the endpoint plainly (repos/O/R/pulls/N/merge)`);
  }
  if (!MERGE_EP.test(ep)) {
    if (byVariable(ep) || /^\$(?:\{[^{}]*(?:\{[^{}]*\}[^{}]*)*\}|[@*])$/.test(ep)) throw new GhError(`the endpoint \`${ep}\` is built from a variable, so the hook cannot tell which PR it merges`);
    if (MERGE_LIKE.test(ep)) throw new GhError(`\`${ep}\` does not name the PR as repos/O/R/pulls/N/merge`);
    return null;
  }
  const m = MERGE_EP.exec(ep);
  if ([m[1], m[2], m[3]].some((x) => NON_LITERAL.test(x)) || !/^\d+$/.test(m[3])) {
    throw new GhError(`\`${ep}\` names the PR through a variable, so the hook cannot tell which PR it merges`);
  }
  const fill = (x) => x.replace(/^:(owner|repo)$/, '{$1}'); // gh's older placeholders
  return { owner: fill(m[1]), repo: fill(m[2]), number: Number(m[3]) };
}

/** `gh pr merge` tokens -> {repoFlag, selector}, else null. */
function parseGhPrMerge(tokens) {
  if (tokens[1] !== 'pr' || tokens[2] !== 'merge') return null;
  let repoFlag = null; let selector = null;
  for (let i = 3; i < tokens.length; i++) {
    const t = tokens[i];
    let m;
    if (t === '-R' || t === '--repo') { repoFlag = tokens[i + 1]; i += 1; continue; }
    if ((m = /^(?:-R=?|--repo=)(.+)$/.exec(t))) { repoFlag = m[1]; continue; }
    if (['-t', '--subject', '-b', '--body', '-F', '--body-file', '--match-head-commit', '-A', '--author-email'].includes(t)) { i += 1; continue; }
    if (['--disable-auto', '--help', '-h'].includes(t)) return null; // not a merge
    if (!t.startsWith('-') && selector === null) selector = t;
  }
  return { repoFlag, selector };
}

function slugFrom(s) {
  const m = /(?:github\.com[/:])?([^/:\s]+)\/([^/\s]+?)(?:\.git)?\/?$/.exec(String(s || ''));
  return m ? { owner: m[1], repo: m[2] } : null;
}

function originRepo(cwd, ctx) {
  if (ctx.originRepo) return ctx.originRepo(cwd);
  try { return slugFrom(C.git(cwd, ['remote', 'get-url', 'origin']).trim()); } catch { return null; }
}

/** Resolve `{owner}`/`{repo}` placeholders (gh fills them from GH_REPO or the cwd's origin). */
// In a cloud session a merge must name its repository literally: `gh` fills `{owner}/{repo}` and a bare
// `gh pr merge` from GH_REPO (also an `export` earlier in the session) or an `upstream` remote, which the
// hook cannot see, so it could check one repo's PR while gh merges another's (review of claude PR 41).
const isCloud = (ctx) => (ctx.env || process.env).CLAUDE_CODE_REMOTE === 'true';
const LITERAL_REPO = 'in a cloud session name the repository literally: `gh api -X PUT repos/<owner>/<repo>/pulls/<n>/merge -f merge_method=squash`';

function resolveRepo(target, cwd, env, ctx) {
  if (!/^\{(owner|repo)\}$/.test(target.owner) && !/^\{(owner|repo)\}$/.test(target.repo)) return target;
  if (isCloud(ctx)) throw new GhError(`\`{owner}/{repo}\` placeholders: ${LITERAL_REPO}`);
  const r = slugFrom(env.GH_REPO || (ctx.env || process.env).GH_REPO) || originRepo(cwd, ctx);
  if (!r) throw new GhError(`cannot resolve {owner}/{repo} from GH_REPO or the origin remote of ${cwd}`);
  return { ...target, owner: target.owner === '{owner}' ? r.owner : target.owner, repo: target.repo === '{repo}' ? r.repo : target.repo };
}

/** `gh pr merge` selector (number, URL, branch or none) -> {owner, repo, number}. */
function resolvePrMerge(pm, cwd, env, ctx) {
  const url = /github\.com\/([^/\s]+)\/([^/\s]+)\/pull\/(\d+)/.exec(pm.selector || '');
  if (url) return { owner: url[1], repo: url[2], number: Number(url[3]) };
  if (isCloud(ctx) && !(pm.repoFlag && slugFrom(pm.repoFlag) && !NON_LITERAL.test(pm.repoFlag))) throw new GhError(`\`gh pr merge\` without a literal --repo or PR URL: ${LITERAL_REPO}`);
  const r = (pm.repoFlag && slugFrom(pm.repoFlag)) || slugFrom(env.GH_REPO || (ctx.env || process.env).GH_REPO) || originRepo(cwd, ctx);
  if (!r) throw new GhError(`cannot tell which repository \`gh pr merge\` targets (no --repo, GH_REPO or origin remote in ${cwd})`);
  const num = /^#?(\d+)$/.exec(pm.selector || '');
  if (num) return { ...r, number: Number(num[1]) };
  const branch = pm.selector || currentBranch(cwd, ctx);
  if (!branch || branch === 'HEAD') throw new GhError('cannot tell which pull request `gh pr merge` targets (no number and no current branch)');
  const owner = branch.includes(':') ? '' : `${r.owner}:`;
  const prs = ghJson(ctx, `repos/${r.owner}/${r.repo}/pulls?state=open&head=${encodeURIComponent(owner + branch)}`);
  if (!Array.isArray(prs) || !prs.length) throw new GhError(`no open pull request for branch ${branch} in ${r.owner}/${r.repo}`);
  return { ...r, number: Number(prs[0].number) };
}

// Owner-merged changes (owner 2026-12-22: merges in the claude repo go ahead "without my intervention, aside from changes
// to hooks/allowed actions"). An approved PR that touches one of these files still waits for the owner, who merges it on
// GitHub. Whole files, not hunks: a guard that judged the diff text would miss a rewrite. Only the claude repo is checked:
// a project's vendored copy may be merged by an agent when it matches what the owner merged here, and this gate cannot
// compare the two.
const OWNER_MERGED_REPO = 'ericreilly999/claude';
const OWNER_MERGED = [
  /^hooks\//i, // the hooks, their tests and the settings fragment that registers them
  /(?:^|\/)[^/]*settings[^/]*\.json$/i, // hook entries, permission rules and FLEET_HOOKS in a settings file
  /^scripts\/(?:install-links\.js|cloud-setup\.sh|sync-project-definitions\.js)$/i, // write hook entries or permission rules
  /^scripts\/checks\/(?:signoff-read\.js|lib\/common(?:\.[^/]+)?)$/i, // loaded by this hook (the release-record check); node also takes `lib/common`
];
const ownerMerged = (file) => OWNER_MERGED.some((re) => re.test(file));
// Agent and skill files can register hooks and grant permissions in their front matter. Their other text is not
// owner-merged, so what counts is a changed line that sets one of these keys, a diff GitHub does not show, a change inside
// front matter that has one of them (an edit under an existing `hooks:`), or a move of such a file (into agents/, say).
const DEFINITION = /^(?:agents|skills)\/.+\.md$/i;
const POWER_KEY = /^[-+]\s*["']?(?:hooks|permissionMode|allowed-tools)["']?\s*:/mi;
const setsPower = (row) => [row.filename, row.previous_filename].some((f) => DEFINITION.test(String(f || '')))
  && (typeof row.patch === 'string' ? POWER_KEY.test(row.patch) : row.changes !== 0);
const FRONT_POWER = /^[ \t]*(?:\{|["']?(?:hooks|permissionMode|allowed-tools)["']?[ \t]*:)/m; // `{`: a flow map, whose keys are not read
/** The front matter of a Markdown text (all of it when it is not closed), or '' when it has none. */
function frontMatter(md) {
  const lines = md.replace(/^\uFEFF/, '').split(/\r?\n/);
  if (!/^---\s*$/.test(lines[0])) return '';
  const end = lines.findIndex((l, i) => i > 0 && /^---\s*$/.test(l));
  return lines.slice(1, end < 0 ? undefined : end).join('\n');
}
/** The text a file had before `patch` made it `text`. */
function beforePatch(text, patch) {
  const now = text.split('\n'); const was = []; let at = 0;
  for (const l of patch.split('\n')) {
    const h = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/.exec(l);
    if (h) { const start = Number(h[1]) - (h[2] === '0' ? 0 : 1); was.push(...now.slice(at, start)); at = start; continue; } // `+7,0`: after line 7
    if (/^[- ]/.test(l)) was.push(l.slice(1));
    if (/^[+ ]/.test(l)) at += 1;
  }
  return [...was, ...now.slice(at)].join('\n');
}
/** True when `row` changes, or moves, front matter that has one of the keys before or after the PR (one lookup). */
function changesPower(row, base, head, ctx) {
  if (![row.filename, row.previous_filename].some((f) => DEFINITION.test(String(f || ''))) || row.status === 'removed') return false; // a removed key is a changed line
  const file = ghJson(ctx, `${base}/contents/${String(row.filename).split('/').map(encodeURIComponent).join('/')}?ref=${head}`);
  if (!file || file.encoding !== 'base64' || typeof file.content !== 'string') throw new GhError(`${row.filename} could not be read at ${head.slice(0, 7)}`);
  const text = Buffer.from(file.content, 'base64').toString('utf8');
  const now = frontMatter(text);
  const was = typeof row.patch === 'string' ? frontMatter(beforePatch(text, row.patch)) : null;
  return [now, was || ''].some((f) => FRONT_POWER.test(f)) && (was !== now || !!row.previous_filename);
}

/** null when FC-14 is met for the PR, else the block message. */
function checkMerge(t, ctx) {
  const pr = `${t.owner}/${t.repo}#${t.number}`;
  const base = `repos/${t.owner}/${t.repo}`;
  const comply = `To comply: dispatch the code-reviewer agent on ${pr}. It reviews the current head and posts `
    + `\`gh api ${base}/pulls/${t.number}/reviews -f event=COMMENT -F body=@review.md\` whose first line is \`${VERDICT}\`, then merges. `
    + 'A PR that changes only .project/ files may be merged by the session.';
  try {
    const p = ghJson(ctx, `${base}/pulls/${t.number}`);
    const head = p && p.head && p.head.sha;
    if (!head) throw new GhError(`${base}/pulls/${t.number} has no head.sha`);
    // A rename out of src/ into .project/ removes src/ code: both sides of a rename count.
    const rows = ghPages(ctx, `${base}/pulls/${t.number}/files`);
    const files = rows.flatMap((f) => [f.filename, f.previous_filename].filter(Boolean).map(String));
    const complete = !Number.isFinite(p.changed_files) || rows.length >= p.changed_files; // >3000 files: list truncated
    if (files.length && complete && files.every((f) => f.startsWith('.project/'))) return null;
    // The latest verdict on the head decides: a later `Verdict: REQUEST_CHANGES` (or native
    // CHANGES_REQUESTED) on the same head overrides an earlier approval.
    const reviews = ghPages(ctx, `${base}/pulls/${t.number}/reviews`).filter((r) => !['DISMISSED', 'PENDING'].includes(r.state));
    const verdictOf = (body, state) => {
      const fl = firstLine(body);
      if (fl === VERDICT) return true;
      if (/^Verdict:/i.test(fl)) return false;
      return state === 'APPROVED' ? true : (state === 'CHANGES_REQUESTED' ? false : null);
    };
    const approving = reviews.filter((r) => verdictOf(r.body, r.state) === true);
    const events = reviews.filter((r) => r.commit_id === head)
      .map((r, k) => ({ at: Date.parse(r.submitted_at) || 0, k, ok: verdictOf(r.body, r.state) }));
    const comments = ghPages(ctx, `${base}/issues/${t.number}/comments`).filter((c) => verdictOf(c.body) !== null);
    let fresh = [];
    if (comments.length) {
      const commit = ghJson(ctx, `${base}/commits/${head}`);
      const at = Date.parse(commit && commit.commit && commit.commit.committer && commit.commit.committer.date);
      if (!Number.isFinite(at)) throw new GhError(`${base}/commits/${head} has no committer date`);
      fresh = comments.filter((c) => Date.parse(c.created_at) > at);
      events.push(...fresh.map((c, k) => ({ at: Date.parse(c.created_at), k: reviews.length + k, ok: verdictOf(c.body) })));
    }
    const decisive = events.filter((e) => e.ok !== null).sort((x, y) => (x.at - y.at) || (x.k - y.k));
    const last = decisive[decisive.length - 1];
    if (last && last.ok) {
      const names = [`${t.owner}/${t.repo}`, p.base && p.base.repo && p.base.repo.full_name]; // the second also sees a renamed repo
      if (!names.some((n) => String(n).toLowerCase() === OWNER_MERGED_REPO)) return null;
      let held = [...files.filter(ownerMerged), ...rows.filter(setsPower).map((f) => String(f.filename))];
      try {
        if (!held.length) held = rows.filter((f) => changesPower(f, base, head, ctx)).map((f) => String(f.filename));
      } catch (e) {
        return `Owner-merged PR: ${pr} is approved, but the hook could not read every agent and skill file it changes, so it cannot tell whether allowed actions change. (${(e && e.message) || e}) `
          + `Retry once. If it fails again, split the PR into smaller ones, or give the owner the link (https://github.com/${t.owner}/${t.repo}/pull/${t.number}) to merge on GitHub.`;
      }
      if (held.length) {
        return `Owner-merged PR: ${pr} is approved, but it changes hooks or allowed actions (${held.slice(0, 3).join(', ')}${held.length > 3 ? ', ...' : ''}), `
          + 'and only the owner merges those (owner 2026-12-22). Do not merge it another way or split the change to get past this. '
          + `Give the owner the link (https://github.com/${t.owner}/${t.repo}/pull/${t.number}) to merge on GitHub, on one \`do\` card, and carry on with other work.`;
      }
      if (!complete || !Number.isFinite(p.changed_files)) {
        return `Owner-merged PR: ${pr} is approved, but GitHub lists ${rows.length} of its ${p.changed_files} changed files, so the hook cannot tell whether hooks or allowed actions change. `
          + 'Split it into smaller PRs, or give the owner the link to merge on GitHub.';
      }
      return null;
    }
    const outside = files.filter((f) => !f.startsWith('.project/'));
    const what = !files.length ? 'lists no changed files'
      : (outside.length ? `changes ${outside.length} file(s) outside .project/ (${outside.slice(0, 3).join(', ')}${outside.length > 3 ? ', ...' : ''})`
        : `lists ${rows.length} of ${p.changed_files} changed files (truncated)`);
    if (last) return `FC-14: ${pr} ${what}, and the latest verdict on head ${head.slice(0, 7)} is not \`${VERDICT}\`: fix the findings, then re-request review.\n${comply}`;
    const old = approving.find((r) => r.commit_id);
    const stale = old ? ` An approving review exists for ${String(old.commit_id).slice(0, 7)}, but the head moved since: the new commits need a review.`
      : (comments.some((c) => verdictOf(c.body)) ? ' An approving comment exists, but it predates the head commit: the new commits need a review.' : '');
    return `FC-14: ${pr} ${what} and has no review whose first line is \`${VERDICT}\` on head ${head.slice(0, 7)}.${stale}\n${comply}`;
  } catch (e) {
    // Any failure (gh missing, proxy refusal, odd JSON) blocks: the gate never fails open.
    return `FC-14: can't verify the review for ${pr}; retry. (${(e && e.message) || e})\n${comply}`;
  }
}

function checkGh(tokens, cwd, ctx0) {
  const sub = tokens[1];
  if (sub !== 'api' && sub !== 'pr') return null;
  const ctx = { ...ctx0, deadline: ctx0.deadline || Date.now() + BUDGET_MS };
  let target = null;
  try {
    if (sub === 'api') { target = parseGhApiMerge(tokens); if (target) target = resolveRepo(target, cwd, tokens.env || {}, ctx); }
    else if (sub === 'pr') { const pm = parseGhPrMerge(tokens); if (pm) target = resolvePrMerge(pm, cwd, tokens.env || {}, ctx); }
  } catch (e) {
    return `FC-14: can't verify the review for this merge; retry. (${(e && e.message) || e})\n`
      + `Name the PR explicitly (\`gh api -X PUT repos/O/R/pulls/N/merge -f merge_method=squash\`). It needs a code-reviewer review whose first line is \`${VERDICT}\` on its head, or only .project/ changes.`;
  }
  return target ? checkMerge(target, ctx) : null;
}

// The other ways to change main through GitHub's API (review of #237): each skipped the merge gate.
// An endpoint may start with a variable that holds the host, `repos/O/R` or part of it (`"$BASE/merges"`, `"$API/repos/o/r/merges"`).
const MAIN_WRITE_EP = /^(?:https?:\/\/[^/]+\/|\$(?:(?:env:)?\w+|\{[^{}\s]+\})\/?)?\/*(?:repos\/+(?:([^/\s]+)\/+([^/\s]+)|\$(?:(?:env:)?\w+|\{[^{}\s]+\}))|(repositories)\/+[^/\s]+|\$(?:(?:env:)?\w+|\{[^{}\s]+\})(?:\/+[^/\s?#]+)*?)\/+(?:(merges)\/*|(contents)\/+([^?#]*)|git\/+refs(?:\/+([^?#]*))?)(\?.*)?$/i;
const MAIN_MUTATION = /\b(mergePullRequest|enablePullRequestAutoMerge|enqueuePullRequest|mergeBranch|createCommitOnBranch|updateRefs?)\b(?:[\s,]|#.*)*\(/;
const USE_MERGE = 'Merge with `gh api -X PUT repos/O/R/pulls/N/merge -f merge_method=squash`, which this gate checks, and change a branch with `git push`.';
const decoded = (s) => { try { return decodeURIComponent(s); } catch { return s; } };

/** `gh api` calls that write main without a pull request: `merges` into it, `contents` on it, `git/refs` of it, or GraphQL. As with
 * `git push`, a `.project/` file and fleet-state (no force, no delete) pass. */
function checkGhMainWrite(tokens, cwd, ctx) {
  if (tokens[1] !== 'api') return null;
  const { meth, ep, fields, input } = parseGhApi(tokens);
  if (!ep || meth === 'GET' || meth === 'HEAD') return null;
  if (GRAPHQL_EP.test(ep)) {
    const q = String(fields.query || '');
    const hit = MAIN_MUTATION.exec(q);
    if (hit) return `FC-14: can't verify GraphQL \`${hit[1]}\`: it can merge or write main, and this gate reads REST calls only. ${USE_MERGE}`;
    if (input || /^\s*(?:[$@]|$)/.test(q) || /\$\{?\w+\}?\s*\(/.test(q.replace(/"(?:\\.|[^"\\])*"/gs, '""'))) return `FC-14: can't verify this GraphQL call: its query comes from a file, a variable or a command, so the hook cannot tell whether it merges. Write the query out in the command. ${USE_MERGE}`;
    return null;
  }
  const path_ = decoded(ep);
  const m = MAIN_WRITE_EP.exec(path_);
  if (/(^|\/)\.\.?(\/|$)/.test(path_.replace(/\?.*$/s, ''))) return `Direct writes to main are refused, and \`${ep}\` has a \`.\` or \`..\` segment, so the hook cannot tell what it writes. Name the endpoint plainly.`;
  if (!m) return null;
  const [, owner, repo, byId, merges, contents, file, refPath, query] = m;
  if (byId) return `Direct writes to main are refused, and \`${ep}\` names the repository by id, so the hook cannot tell which one it writes. Name it as repos/O/R.`;
  if (contents && /^\.project\/./.test(file)) return null;
  const ref = !merges && !contents;
  const forced = ref && (meth === 'DELETE' || (fields.force !== undefined && fields.force !== 'false'));
  if (`${owner}/${repo}`.toLowerCase() === FLEET_STATE_SLUG && !forced) return null;
  let branch = merges ? fields.base : (contents ? fields.branch : (refPath || fields.ref));
  if (ref) { // an unreadable ref is refused by checkGhRefWrite, except a delete, and GitHub never deletes the default branch
    branch = /^(?:refs\/+)?heads\/+(.+)$/.exec(String(branch || ''));
    if (!branch) return null;
    branch = branch[1];
  } else if (input || query || NON_LITERAL.test(String(branch || ''))) {
    return `Direct writes to main are refused, and this \`gh api\` call gives its branch through a variable, \`--input\` or the URL, so the hook cannot read it. Name it literally (\`-f ${merges ? 'base' : 'branch'}=<branch>\`), or push the change with \`git push\`.`;
  }
  branch = String(branch || '').trim().replace(/^(?:refs\/)?heads\//, '');
  const lit = (v) => /^[A-Za-z0-9_.-]+$/.test(String(v || ''));
  const r = lit(owner) && lit(repo) ? { owner, repo } : originRepo(cwd, ctx);
  if (branch && !PROTECTED.includes(branch) && !(r && defaultBranch(r.owner, r.repo, ctx) === branch)) return null;
  return `Direct writes to ${branch || 'the default branch'} skip review and the FC-14 merge gate. ${PR_FLOW}`;
}

// curl and the like on the same endpoints: a write goes through `gh api`, which the checks above read. Reads pass. The second
// form is a URL that starts with a variable (`"$BASE/pulls/7/merge"`); `$BASE/contents/` may be another service, so it passes.
const HTTP_PROGRAMS = new Set(['curl', 'wget', 'http', 'https', 'xh', 'xhs', 'invoke-restmethod', 'irm', 'invoke-webrequest', 'iwr']);
const HTTP_GATED = /^(?:--url=)?(?:(?:https?:\/\/(?:[^/@\s]*@)?)?api\.github\.com(?::\d+)?(?=\/)|\$\{?\w+\}?(?!\/+graphql))\/+(?:graphql\b|(?:repos\/+[^/\s]+(?:\/+[^/\s]+)?|repositories\/+[^/\s]+)\/+(?:pulls\/+[^/\s]+\/+(?:merge|ccr\/+auto_merge)\b|merges\b|contents\/|git\/+refs\b))|^(?:--url=)?\$(?:(?:env:)?\w+|\{[^{}\s]+\})(?:\/+[^/\s?#]+)*?\/+(?:(?:pulls\/+[^/\s]+\/+(?:merge|ccr\/+auto_merge)|merges)\/*(?:\?|$)|git\/+refs(?:[\/?]|$))/i;
function checkHttpWrite(b, tokens) {
  const url = tokens.find((t) => HTTP_GATED.test(decoded(t)));
  if (!url) return null;
  let method = null; let data = false; let get = false;
  for (let i = 1; i < tokens.length; i++) {
    const t = tokens[i]; let m;
    if ((m = /^(?:-[sSkLfivgNnOZjJ0-9#]*X|--request|--method|-[Mm]ethod)(?:=?(.*))$/s.exec(t)) && !/^--(?:request|method)[^=]/.test(t)) method = m[1] || tokens[++i];
    else if (/^(?:GET|HEAD|PUT|POST|PATCH|DELETE)$/.test(t)) method = t; // httpie
    else if (/^(?:-[sSkLfivgNnOZjJ0-9#]*G|--get)$/.test(t)) get = true;
    else if (/^(?:-[sSkLfivgNnOZjJ0-9#]*[dFTK]|--(?:data|json|form|upload-file|config|post-|body-)|-[Bb]ody|-[Ii]n[Ff]ile)/.test(t) || (/^(?:https?|xhs?)$/.test(b) && /^[\w.[\]-]+:?=/.test(t))) data = true;
  }
  if (method ? /^(?:GET|HEAD)$/i.test(method) : (get || !data)) return null;
  return `FC-14: can't verify a GitHub write through \`${b}\`: it can merge or write main, and this gate reads \`gh api\` only. ${USE_MERGE}`;
}

/** The gate-event reason code (lib/common.js GATE_REASONS) for a block message of checkGit, checkTerraform or checkGh. */
const GIT_REASONS = { reset: 'git_reset_hard', checkout: 'git_discard_all', restore: 'git_discard_all', clean: 'git_clean_force' };
function blockReason(tool, sub, msg) {
  if (tool === 'terraform') return 'terraform_prod';
  if (tool === 'aws') return 'pipeline_approval';
  if (tool === 'gh') {
    if (msg.startsWith('Direct writes')) return 'push_main';
    if (msg.startsWith('Prod release requests')) return 'prod_release_unapproved';
    if (msg.startsWith('Request branches')) return 'request_branch_rename';
    if (msg.startsWith('Tag pushes')) return 'tag_push_unapproved';
    if (msg.startsWith('Owner-merged PR')) return 'merge_owner_only';
    if (msg.startsWith("FC-14: can't verify")) return 'merge_unverified';
    return /the latest verdict on head/.test(msg) ? 'merge_changes_requested' : 'merge_no_approve';
  }
  if (sub === 'push') {
    if (msg.startsWith('Tag pushes')) return 'tag_push_unapproved';
    if (msg.startsWith('Family tag pushes')) return 'tag_push_no_manifest';
    if (msg.startsWith('Prod release requests')) return 'prod_release_unapproved';
    if (msg.startsWith('Release requests carry')) return 'release_request_trailers';
    if (msg.startsWith('Run `git push` in its own')) return 'push_chained';
    return msg.startsWith('Direct pushes') ? 'push_main' : 'force_push_protected';
  }
  return GIT_REASONS[sub] || null;
}

/** First block message for `cmd`, checking shell-wrapper (`bash -c`, `eval`, `iex`) and substitution text too. */
function scan(cmd, cwd0, ps, ctx, depth) {
  if (depth > 4) return null;
  let cwd = cwd0;
  const segs = segments(cmd, { ps });
  for (const [n, raw] of segs.entries()) {
    let t = stripPrefix(raw);
    if (!t.length) continue;
    const b = baseName(t[0]);
    if (b === 'gh') t = ghWords(t);
    if (b === 'cd' || b === 'pushd' || b === 'set-location') { if (t[1]) cwd = shellPath(cwd, t[1]); continue; }
    let msg = null; let tool = null; let sub = null;
    if (b === 'git') { const g = parseGit(t, cwd); tool = 'git'; sub = g.sub; msg = checkGit(g, ctx); }
    else if (b === 'terraform' || b === 'tofu') { tool = 'terraform'; msg = checkTerraform(t, cwd); }
    else if (b === 'gh' && t.xargs && (t.some((x, k) => x === 'pr' && t[k + 1] === 'merge') || t.some((x) => /\/(?:auto_)?merge$/.test(x)))) {
      tool = 'gh'; msg = "FC-14: can't verify this merge: xargs supplies its arguments (the PR number), which the hook cannot read. Write the merge out (`gh api -X PUT repos/O/R/pulls/<n>/merge -f merge_method=squash`).";
    } else if (b === 'gh') { tool = 'gh'; msg = checkGhRefWrite(t, cwd, ctx) || checkGhRelease(t, cwd, ctx) || checkGh(t, cwd, ctx) || checkGhMainWrite(t, cwd, ctx); }
    else if (HTTP_PROGRAMS.has(b)) { tool = 'gh'; msg = checkHttpWrite(b, t); }
    else { const inner = innerCommand(b, t); if (inner) { const r = scan(inner.cmd, cwd, inner.ps, ctx, depth + 1); if (r) return r; continue; } }
    if (!msg) { msg = checkPipelineApproval(b, t, (i) => segs.quoted[n].has(i + raw.length - t.length)); if (msg) tool = 'aws'; }
    if (msg) {
      let reason = null;
      try { reason = blockReason(tool, sub, msg); } catch { /* the reason code is telemetry; the block stands */ }
      return { block: `Blocked: ${t.join(' ').slice(0, 120)}\n${msg}`, ...(reason ? { gate: { reason } } : {}) };
    }
  }
  for (const sub of segs.subs) { const r = scan(sub, cwd, ps, ctx, depth + 1); if (r) return r; }
  for (const h of segs.heredocs) { // a program given on stdin (`python3 - <<EOF`); a shell's body is read as commands below
    const b = baseName(stripPrefix(segs[h.seg] || [])[0]);
    const msg = b && !SHELLS.includes(b) ? checkPipelineApproval(b, [h.body]) : null;
    if (msg) return { block: `Blocked: ${b} <<...\n${msg}`, gate: { reason: 'pipeline_approval' } };
  }
  for (const h of shellBodies(segs)) { const r = scan(h.body, cwd, false, ctx, depth + 1); if (r) return r; }
  return null;
}

// An MCP merge tool (`mcp__github__merge_pull_request`, or the same tool on another GitHub server) merges
// without a command the FC-14 gate can read, so it is blocked outright: the one merge path is the
// `gh api ... /merge` command, which the gate above checks (standard CLOUD-04, owner rulings 2026-10-24).
const MCP_MERGE = /^mcp__.+__merge_pull_request$/;

function checkMcpMerge(payload) {
  const i = payload.tool_input || {};
  const lit = (v, d) => (v != null && /^[A-Za-z0-9_.-]+$/.test(String(v)) ? String(v) : d);
  const owner = lit(i.owner, '<owner>'); const repo = lit(i.repo, '<repo>');
  const n = lit(i.pullNumber ?? i.pull_number ?? i.number, '<n>');
  return {
    block: `Blocked: ${payload.tool_name}\nFC-14: merge with \`gh api -X PUT repos/${owner}/${repo}/pulls/${n}/merge -f merge_method=squash\` instead. `
      + 'The merge gate checks that command for a `Verdict: APPROVE` review on the head commit; an MCP merge tool skips that check, so it is never used (standard CLOUD-04). '
      + `Post the review first (\`gh api repos/${owner}/${repo}/pulls/${n}/reviews -f event=COMMENT -F body=@review.md\`, first line \`${VERDICT}\`), then run the merge in a separate Bash call.`,
    gate: { reason: 'merge_mcp' },
  };
}

// An MCP file write (`mcp__github__push_files`, `create_or_update_file(s)`, `delete_file`, or the same tool on another
// GitHub server) to the default branch commits to main with no PR, so neither review nor FC-14 sees it.
const MCP_FILE_WRITE = /^mcp__.+__(push_files|create_or_update_files?|delete_file)$/;
const DEFAULT_LOOKUP_MS = 5000;

/** The repo's default branch through `gh api` REST, or null when the lookup fails (the hook does not block on its own error). */
function defaultBranch(owner, repo, ctx) {
  try {
    const out = ctx.gh ? ctx.gh(['api', `repos/${owner}/${repo}`]) : runGh(['api', `repos/${owner}/${repo}`], ctx.env || process.env, DEFAULT_LOOKUP_MS);
    const b = JSON.parse(out).default_branch;
    return typeof b === 'string' && b ? b : null;
  } catch { return null; }
}

function checkMcpFileWrite(payload, ctx) {
  const i = payload.tool_input || {};
  const branch = String(i.branch == null ? '' : i.branch).trim().replace(/^refs\/heads\//, '');
  const lit = (v) => v != null && /^[A-Za-z0-9_.-]+$/.test(String(v));
  let hit = !branch || PROTECTED.includes(branch); // no branch: GitHub writes to the default branch
  if (!hit && lit(i.owner) && lit(i.repo)) hit = defaultBranch(String(i.owner), String(i.repo), ctx) === branch;
  if (!hit) return null;
  const slug = lit(i.owner) && lit(i.repo) ? `${i.owner}/${i.repo}` : 'the repository';
  return {
    block: `Blocked: ${payload.tool_name} to ${slug} ${branch || '(default branch)'}\n`
      + `Direct writes to the default branch skip review and the FC-14 merge gate. ${PR_FLOW}`,
    gate: { reason: 'push_main' },
  };
}

// An MCP branch or file write to `release/prod/*` (review of #58): an MCP call carries no FLEET_PROD_RELEASE_APPROVED and
// no request commit the hook can read (push_files commits files; a request commit changes none), so it always blocks.
const MCP_BRANCH = /^mcp__.+__create_branch$/;
// MCP release and tag tools (review of #60): an MCP call carries no FLEET_TAG_APPROVED, so a release or tag write
// through one always blocks; a ref tool blocks when its ref is under refs/tags/.
const MCP_TAG = /^mcp__.+__(create_release|update_release|delete_release|create_tag|delete_tag|create_ref|update_ref|delete_ref)$/;
function checkMcpTag(payload) {
  const tool = String(payload.tool_name || '');
  const i = payload.tool_input || {};
  if (/__(create|update|delete)_ref$/.test(tool) && !/^refs\/tags\//.test(String(i.ref || i.name || ''))) return null;
  return {
    block: `Blocked: ${tool}\nTag pushes need \`FLEET_TAG_APPROVED=<id>\` in the command, which an MCP call cannot carry. `
      + 'Cut the tag with `git push` (a release or release-candidate tag after its release card, FL-26; a `<path>/vX.Y.Z` version tag on main with `FLEET_TAG_APPROVED=FL-21`, CI-13), or `gh release create` with the same prefix.',
    gate: { reason: 'tag_push_unapproved' },
  };
}
function checkMcpProdRelease(payload) {
  const i = payload.tool_input || {};
  const branch = String(i.branch == null ? '' : i.branch).trim().replace(/^refs\/heads\//, '');
  if (!PROD_REF.test(branch)) return null;
  return {
    block: `Blocked: ${payload.tool_name} to ${branch}\nProd release requests need the approving card's id and a request commit the hook can read, which an MCP write cannot carry. `
      + 'Verify the card (`answer.decided_by_owner === true`, docs/agent-conventions/cloud-releases.md), make the request commit, then push it: '
      + `\`FLEET_PROD_RELEASE_APPROVED=<card id> git push origin HEAD:refs/heads/${branch}\`.`,
    gate: { reason: 'prod_release_unapproved' },
  };
}

function decide(payload, ctx = {}) {
  if (MCP_MERGE.test(String(payload.tool_name || ''))) return checkMcpMerge(payload);
  if (MCP_TAG.test(String(payload.tool_name || ''))) return checkMcpTag(payload);
  if (MCP_BRANCH.test(String(payload.tool_name || '')) || MCP_FILE_WRITE.test(String(payload.tool_name || ''))) {
    const prod = checkMcpProdRelease(payload);
    if (prod) return prod;
  }
  if (MCP_FILE_WRITE.test(String(payload.tool_name || ''))) return checkMcpFileWrite(payload, ctx);
  if (!['Bash', 'PowerShell'].includes(payload.tool_name)) return null;
  let cmd = String((payload.tool_input || {}).command || '');
  if (!cmd || (!PIPELINE_HINT.test(cmd) && !/\b(git|terraform|tofu|gh)\b|\$\S*\s[^;&|\n]*\bpush\b|`[^`]*`\s*push\b|api\.github\.com|\$\{?\w+\}?\/+repos(?:itories)?\//.test(cmd))) return null;
  const ps = payload.tool_name === 'PowerShell'; const cwd = shellPath(null, payload.cwd || process.cwd());
  const call = ps ? null : plainCall(cmd);
  if (call) cmd = call.text;
  const shared = { ...ctx, featurePushes: onlyFeaturePushes(call, cwd, ctx), dryRuns: new Map(), started: Date.now() };
  const block = judge(cmd, cwd, ps, shared);
  if (block || ps) return block;
  const bare = withoutText(cmd);
  return bare === cmd ? null : judge(bare, cwd, ps, shared);
}

/** One reading of a command: the block, or null. */
function judge(cmd, cwd, ps, ctx) {
  const { started } = ctx; // both readings share one time budget
  const unread = collectGit(cmd, cwd, ps, 0).unread;
  if (unread.length) {
    return {
      block: `Blocked: ${unread[0].slice(0, 120)}\nThis call feeds a shell its commands through a pipe, a here-string or a redirect, which git-guard cannot read, `
        + 'so it cannot check the git commands in them (pushes to main, merges, commits). Run the commands directly, or pass them with `bash -c \'...\'` or a heredoc (`bash <<\'EOF\'`).',
      gate: { reason: 'shell_input_unread' },
    };
  }
  const chained = checkPushChain(cmd, cwd, ps, ctx);
  if (chained && chained.block) return chained;
  const commitChained = checkCommitChain(cmd, cwd, ps, started + COMMIT_CHECK_MS);
  if (commitChained) return commitChained;
  return scan(cmd, cwd, ps, { ...ctx, fleetChain: !!(chained && chained.fleetChain), pushBudget: { until: started + PUSH_BUDGET_MS } }, 0);
}

module.exports = { decide, trustedGateText, windowTagCheck, githubSlugOf, pushTarget, blockReason, segments, shellPath, checkGit, checkTerraform, parseGit, parseGhApiMerge, parseGhPrMerge, checkMerge, firstLine, VERDICT };
if (require.main === module) C.runHook(decide, 'git-guard');
