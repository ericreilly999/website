#!/usr/bin/env node
'use strict';
// PreToolUse on Agent (contract C3). Blocks a fleet-agent dispatch with no `[<slug>/<TASK>]` tag at the
// start of its description or of the first non-blank line of its prompt (lib/dispatch-tag.js; owner
// decision FL-33 B, 2026-11-25), and an engineer dispatch for a task with no `red_confirmed` ledger line
// (or one for a QA row its TODO.md Depends On names) and no `no-red:<reason>` token. Records every
// tagged dispatch for the ledger hook.
// Rule text: docs/agent-conventions/hooks.md. Kill switch: FLEET_HOOKS=off. Each block carries a
// `gate` reason code; runHook logs it as a gate-event line (lib/common.js GATE_REASONS).

const fs = require('node:fs');
const path = require('node:path');
const C = require('./lib/common');
const T = require('./lib/dispatch-tag');

const RUN_ID_RE = /Run id:\**\s*`?([A-Za-z0-9][A-Za-z0-9:_.-]*)`?/;

/** The `Run id:` value in a dispatch prompt, without sentence punctuation after it ("Run id: x." -> "x"). */
function runIdFrom(prompt) {
  const m = RUN_ID_RE.exec(String(prompt || ''));
  if (!m) return null;
  return m[1].replace(/[.,;:)]+$/, '') || null;
}

// Shared with ledger-usage.js and the gate-event writer (lib/common.js).
const { dispatchFile, parentDispatch } = C;

const norm = (p) => C.realOr(C.nativePath(String(p || '').replace(/\\/g, '/'))).replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
const within = (p, root) => !!root && (p === root || p.startsWith(`${root}/`));

/**
 * Fleet context (coordinator decision on review item B1, 2026-10-20): the session cwd is fleet-state,
 * inside a registry project's checkout, or one of its worktrees; or the caller is a subagent that was
 * itself dispatched with a tag. Elsewhere fleet agent types pass untagged. A per-project session
 * ($CLAUDE_PROJECT_DIR/.claude/project.json) is always fleet context, and its slug is the only one. Coordinator decision D6:
 * a project-manager dispatch, and any dispatch made by a project-manager subagent, is always enforced.
 */
function inFleetContext(payload, env, registry, ctx = {}) {
  // Per-project session: the project dir is fleet context and the main session is its PM.
  if (C.projectContext(env)) return true;
  if (payload.agent_id) {
    if (parentDispatch(payload, env)) return true;
    const meta = C.readJson(C.subagentFile(payload.transcript_path, payload.agent_id, 'meta.json'));
    // No record (hook state lost): the tag the gate would have read, from meta.json or the subagent's prompt.
    if (T.subagentTag(meta, C.subagentFile(payload.transcript_path, payload.agent_id, 'jsonl'))) return true;
  }
  const cwd = payload.cwd ? norm(payload.cwd) : '';
  if (!cwd) return false;
  const roots = [norm(C.fleetStateDir(env))];
  for (const r of registry) {
    for (const p of [r.path, r.tracking && !/^\(same\)$/i.test(r.tracking) ? r.tracking : null]) {
      const local = p && C.localCheckout(p, env);
      if (local) roots.push(norm(local));
    }
  }
  if (roots.some((r) => within(cwd, r))) return true;
  const c = commonDir(payload, ctx); // a worktree of a registry checkout: its git common dir is <checkout>/.git
  return !!c && roots.some((r) => c === `${r}/.git`);
}

/** The session directory's git common dir, normalised, or null. */
function commonDir(payload, ctx = {}) {
  if (!payload.cwd) return null;
  let common = null;
  if (ctx.gitCommonDir) common = ctx.gitCommonDir(norm(payload.cwd));
  else {
    try { common = C.git(C.nativePath(payload.cwd), ['rev-parse', '--path-format=absolute', '--git-common-dir'], { timeout: 5000 }).trim(); } catch { common = null; }
  }
  return common ? norm(common) : null;
}

function hasRedConfirmed(ledgerFile, task) {
  let raw;
  try { raw = fs.readFileSync(ledgerFile, 'utf8'); } catch { return null; } // unreadable -> unknown
  if (!raw.includes('red_confirmed') || !raw.includes(task)) return false;
  for (const line of raw.split(/\r?\n/)) {
    if (!line.includes('red_confirmed') || !line.includes(task)) continue;
    try {
      const j = JSON.parse(line.replace(/^﻿/, ''));
      if (j.outcome === 'red_confirmed' && (j.task === task || j.backlog === task)) return true;
    } catch { /* malformed line */ }
  }
  return false;
}

/** T-ids in a Depends On cell, ignoring ~~struck~~ text. */
const depIds = (text) => text.replace(/~~[^~]*~~/g, '').match(/T-\d+[a-z]?/g) || [];

/** Rows of .project/TODO.md: id -> {owner, deps}. Reads both the list form (`- [ ] T-1 | QA | ...` with an
 *  indented `Depends On:` line) and the table form (`| Status | ID | Owner | ... | Depends on | ...`; the headers `Agent` and `Depends` also count, the
 *  canonical name winning when both are present). */
function todoRows(raw) {
  const rows = new Map();
  let cols = null; let last = null; let prev = null;
  for (const line of raw.split(/\r?\n/)) {
    const li = line.match(/^\s*- \[[^\]]?\] (T-\d+[a-z]?) \|(?: *\(done[^|]*\|)? *([^|]+)\|/);
    if (li) { last = { owner: li[2].trim(), deps: [] }; rows.set(li[1], last); prev = null; continue; }
    if (line.trim().startsWith('|')) {
      const cells = line.split(/(?<!\\)\|/).slice(1, -1).map((c) => c.trim());
      if (cells.length && cells.every((c) => /^:?-{3,}:?$/.test(c))) {
        // A separator row: the row above it is this table's header. A table with no Depends on column has none.
        const low = (prev || []).map((c) => c.toLowerCase());
        // Header aliases: `Agent` for Owner, `Depends` for Depends on (relay R-odds-analysis-20261109-2).
        const at = (...names) => names.map((n) => low.indexOf(n)).find((i) => i >= 0) ?? -1; // canonical name first
        const [idI, ownerI, depsI] = [at('id'), at('owner', 'agent'), at('depends on', 'depends')];
        cols = idI >= 0 && ownerI >= 0 && depsI >= 0 ? { n: low.length, id: idI, owner: ownerI, deps: depsI } : null;
      } else if (cols && /^T-\d+[a-z]?$/.test(cells[cols.id] || '')) {
        // A bare `|` in a cell adds cells, so the Depends on cell is read from the left and from the right. It
        // counts when both agree, or when exactly one of them is a plain dependency list (`T-1, T-2`, `—`);
        // otherwise the row keeps no dependencies and the gate stays as strict as before.
        const shift = cells.length - cols.n;
        const l = cells[cols.deps] || ''; const r = cells[cols.deps + shift] || '';
        const plain = (c) => /^(?:—|-|none|T-\d+[a-z]?(?:\s*(?:,|;|and|&)\s*T-\d+[a-z]?)*)$/i.test(c);
        const dep = l === r ? l : (plain(l) !== plain(r) ? (plain(l) ? l : r) : '');
        rows.set(cells[cols.id], { owner: cells[cols.owner] || '', deps: depIds(dep) });
      }
      prev = cells; last = null; continue;
    }
    prev = null;
    const dep = last && line.match(/^\s+Depends On:(.*)$/i);
    if (dep) last.deps.push(...depIds(dep[1]));
    else if (/^\S/.test(line)) last = null;
  }
  return rows;
}

/** The QA rows the build row `task` names in its Depends On: QA reports RED under its own row id. */
function redRowsOf(todoFile, task) {
  let raw;
  try { raw = fs.readFileSync(todoFile, 'utf8'); } catch { return []; }
  const rows = todoRows(raw);
  const row = rows.get(task);
  if (!row) return [];
  return row.deps.filter((d) => rows.has(d) && /^QA\b/i.test(rows.get(d).owner));
}

// Added to the untagged block (FL-33 B): where else the tag is read.
const IN_PROMPT = ' The tag may instead start the first non-blank line of the prompt.';

const alwaysEnforcedType = (type) => type === 'project-manager' || C.ENGINEER_TYPES.includes(type);

/** The project an untagged dispatch belongs to: its parent's, else the registry checkout the session is in or in a worktree of, else null. */
function homeSlug(payload, env, registry, ctx) {
  const parent = parentDispatch(payload, env);
  if (parent && parent.slug) return parent.slug;
  const cwd = payload.cwd ? norm(payload.cwd) : '';
  const local = (r) => { const p = C.localCheckout(r.path, env); return p ? norm(p) : null; };
  const common = commonDir(payload, ctx);
  const home = registry.find((r) => within(cwd, local(r))) || registry.find((r) => common && local(r) && common === `${local(r)}/.git`);
  return home ? home.slug : null;
}

function decide(payload, ctx = {}) {
  const env = ctx.env || process.env;
  if (!['Agent', 'Task'].includes(payload.tool_name)) return null;
  const input = payload.tool_input || {};
  const type = String(input.subagent_type || 'general-purpose').replace(/^.*:/, '');
  if (!C.FLEET_AGENT_TYPES.includes(type)) return null;
  const desc = String(input.description || '');
  // The description's leading tag, else the one that leads the prompt (the no-red: token below is read
  // from the description only, as before).
  const tag = T.dispatchTag(input);
  const registry = C.loadRegistry(env);
  const pc = C.projectContext(env);
  const alwaysEnforced = type === 'project-manager' || payload.agent_type === 'project-manager';
  if (!alwaysEnforced && !inFleetContext(payload, env, registry, ctx)) {
    // Outside the fleet nothing blocks; a tagged dispatch is still recorded for the ledger hook.
    // Only a description tag, as before FL-33: a prompt that starts with a tag out here writes no record.
    const known = tag && tag.source === 'description' && (C.KNOWN_SLUGS.includes(tag.slug) || registry.some((r) => r.slug === tag.slug));
    if (known) record(payload, input, type, tag, desc, env, ctx);
    return null;
  }
  // The tag is bookkeeping for every type but two: the test-first gate reads an engineer's task, and a project-manager's
  // tag names its project. For the rest a missing tag is filled in (owner chat 2026-12-21), not refused.
  if (!tag && !alwaysEnforcedType(type) && !/^\s*\[/.test(desc)) { // a malformed tag is still an error
    const slug = pc ? pc.slug : homeSlug(payload, env, registry, ctx);
    if (slug) record(payload, input, type, { slug, task: 'adhoc', source: 'default' }, desc, env, ctx);
    return null;
  }
  if (pc && !tag) {
    return { block: `Dispatch tag missing (${pc.slug} project session, .claude/project.json). A ${type} dispatch needs a description `
      + `that starts with [${pc.slug}/<TASK>], e.g. "[${pc.slug}/T-123] write RED tests". TASK = a task id (T-123), backlog id (B-45), `
      + `ritual, or adhoc for direct work with no task id. Re-issue the Agent call with the tag (contract C3).${IN_PROMPT}`,
    gate: { reason: 'untagged_dispatch', agent: type } };
  }
  if (pc && tag.slug !== pc.slug) {
    return { block: `Dispatch tag names "${tag.slug}", but this is the ${pc.slug} project session and only ${pc.slug} is reachable here. `
      + `Tag the dispatch [${pc.slug}/<TASK>].`, gate: { reason: 'wrong_slug', agent: type, task: tag.task } };
  }
  if (!tag) {
    return { block: `Dispatch tag missing. A ${type} dispatch needs a description that starts with [<slug>/<TASK>], `
      + `e.g. "[gencast/T-123] write RED tests". slug = lower-case registry project (${C.KNOWN_SLUGS.join(', ')}); `
      + 'TASK = a task id (T-123), backlog id (B-45), ritual, or adhoc for direct work with no task id. '
      + `Re-issue the Agent call with the tag (contract C3).${IN_PROMPT}`, gate: { reason: 'untagged_dispatch', agent: type } };
  }
  const slugs = new Set([...C.KNOWN_SLUGS, ...registry.map((r) => r.slug), ...(pc ? [pc.slug] : [])]);
  if (!slugs.has(tag.slug)) {
    return { block: `Unknown project slug "${tag.slug}" in the dispatch tag. Use one of: ${[...slugs].join(', ')}.`, gate: { reason: 'unknown_slug', agent: type, task: tag.task } };
  }
  const proj = C.resolveProject(tag.slug, env, registry);
  if (C.ENGINEER_TYPES.includes(type) && tag.task !== 'ritual' && !C.NO_RED_RE.test(desc)) {
    if (proj && proj.ledger) {
      // Per-project session: the hook's own red_confirmed line may still be pending. Pending, then a
      // flush's claimed copy, then the ledger: a line only moves in that direction, so a flush running
      // between the reads cannot hide it.
      const extra = [proj.pending, proj.flushing].filter(Boolean);
      const redFor = (task) => (extra.some((f) => hasRedConfirmed(f, task) === true) ? true : hasRedConfirmed(proj.ledger, task));
      let red = redFor(tag.task);
      // A build row whose Depends On names QA rows is covered when every one of them has a line.
      if (red === false && /^T-/.test(tag.task)) {
        const todo = path.join(path.dirname(path.dirname(proj.ledger)), '.project', 'TODO.md');
        const qa = redRowsOf(todo, tag.task);
        if (qa.length && qa.every((d) => redFor(d) === true)) red = true; // every QA row it depends on
      }
      if (red === false) {
        return { block: `TDD gate: no red_confirmed ledger line for ${tag.task} in ${proj.ledger}. `
          + 'Dispatch qa-engineer for the RED tests first (the ledger hook writes red_confirmed from its `RED confirmed: <task> · <N> tests` line; '
          + 'or a red_confirmed line for a QA row this task names in its TODO.md `Depends On`; '
          + 'append the event line by hand only if that line is missing), or, if this task has no RED step, '
          + 'add one of no-red:infra, no-red:docs, no-red:refactor-covered, no-red:config, no-red:xs to the description.',
        gate: { reason: 'tdd_no_red', agent: type, slug: tag.slug, task: tag.task } };
      }
    }
  }
  record(payload, input, type, tag, desc, env, ctx);
  return null;
}

/** Record the dispatch (the ledger hook joins it to the subagent's usage). */
function record(payload, input, type, tag, desc, env, ctx) {
  const parent = parentDispatch(payload, env);
  const runId = runIdFrom(input.prompt);
  const rec = {
    ts: C.utcNow(ctx.now), session_id: payload.session_id || null, tool_use_id: payload.tool_use_id || null,
    agent: type, slug: tag.slug, task: tag.task, description: desc.slice(0, 200),
    run_id: runId || (parent && parent.run_id) || null,
    parent_agent_id: payload.agent_id || null, background: !!input.run_in_background, model: input.model || null,
  };
  if (tag.source !== 'description') rec.tag_source = tag.source; // the tag led the prompt, or was filled in
  try { C.appendJsonl(dispatchFile(env, payload.session_id), rec); } catch { /* bookkeeping only */ }
  return null;
}

module.exports = { decide, todoRows, hasRedConfirmed, dispatchFile, parentDispatch, inFleetContext, RUN_ID_RE, runIdFrom };
if (require.main === module) C.runHook(decide, 'agent-dispatch-gate');
