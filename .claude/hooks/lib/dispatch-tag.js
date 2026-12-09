'use strict';
// The tag of a fleet-agent dispatch, `[<slug>/<TASK>]` (contract C3): one parser for the dispatch gate
// and for every hook that reads the tag afterwards (ledger-usage.js, stop-checks.js), so a dispatch the
// gate lets through is attributed to the same project and task everywhere.
// Owner decision FL-33 option B (2026-11-25): the tag starts the `description`, or, when the description
// does not start with one, the first non-blank line of the `prompt`. The pattern of the tag itself is
// unchanged (common.js TAG_RE, task ids from task-id.js).

const fs = require('node:fs');
const C = require('./common');
const { TASK_ID_SRC } = require('./task-id');

const TAG_SRC = String.raw`\[([a-z0-9][a-z0-9-]*)\/(${TASK_ID_SRC})\]`;
const TAG_HEAD_RE = new RegExp(`^${TAG_SRC}`);
// What may stand before the tag on that line: markdown decoration (quote, heading, list dash, bold,
// code), then at most one label, `Tag:`, `Task:` or `Dispatch tag:`. Anything else before the tag
// (a sentence, a checkbox, a bracket, a quote mark) means the line does not start with it.
const LEAD_RE = /^[ \t>#*_`-]*(?:(?:dispatch[ \t]+tag|tag|task)[*_`]*:[*_`]*[ \t]*)?[*_`]*/i;

/** The first non-blank line of a prompt, or '' when there is none. */
function firstLine(prompt) {
  if (typeof prompt !== 'string') return '';
  for (const line of prompt.replace(/^﻿/, '').split(/\r?\n/)) if (line.trim()) return line;
  return '';
}

/**
 * {slug, task} when the first non-blank line of `prompt` starts with one well-formed tag, else null.
 * A second, different well-formed tag anywhere on that line makes it ambiguous: null. Later lines are
 * not read (a prompt may name other tasks in its body).
 */
function promptTag(prompt) {
  const line = firstLine(prompt);
  if (!line) return null;
  const m = TAG_HEAD_RE.exec(line.slice(LEAD_RE.exec(line)[0].length));
  if (!m) return null;
  for (const o of line.matchAll(new RegExp(TAG_SRC, 'g'))) if (o[1] !== m[1] || o[2] !== m[2]) return null;
  return { slug: m[1], task: m[2] };
}

/**
 * The tag of an Agent call's input ({description, prompt}): {slug, task, source} or null.
 * The description's leading tag, exactly as common.parseTag reads it (source "description"); only when
 * it has none, the prompt's (source "prompt").
 */
function dispatchTag(input) {
  const i = input && typeof input === 'object' ? input : {};
  const d = C.parseTag(typeof i.description === 'string' ? i.description : '');
  if (d) return { ...d, source: 'description' };
  const p = promptTag(i.prompt);
  return p ? { ...p, source: 'prompt' } : null;
}

/** The dispatch prompt of a subagent: the first user message of its transcript (text only), or null. */
function subagentPrompt(transcriptFile) {
  if (!transcriptFile) return null;
  let raw;
  try { raw = fs.readFileSync(C.nativePath(transcriptFile), 'utf8'); } catch { return null; }
  for (const line of raw.split(/\r?\n/)) {
    if (!line.trim()) continue;
    let j; try { j = JSON.parse(line); } catch { return null; }
    if (!j || j.type !== 'user' || !j.message) continue;
    const c = j.message.content;
    if (typeof c === 'string') return c;
    if (Array.isArray(c)) return c.filter((x) => x && x.type === 'text' && typeof x.text === 'string').map((x) => x.text).join('\n');
    return null; // the first user message, whatever it holds: later ones are not the dispatch prompt
  }
  return null;
}

/**
 * The tag a running or finished subagent was dispatched with, for a hook that has no dispatch record:
 * dispatchTag over its meta.json description and, only when that description is known and has no tag,
 * the prompt in its transcript. Callers that have a dispatch record use the record first.
 */
function subagentTag(meta, transcriptFile) {
  // No meta.json, or none with a description: the description is unknown, and the prompt must never
  // stand in for a description tag the gate may have used. No tag, as before FL-33.
  if (!meta || typeof meta.description !== 'string') return null;
  const { description } = meta;
  return dispatchTag({ description }) || dispatchTag({ description, prompt: subagentPrompt(transcriptFile) });
}

module.exports = { dispatchTag, promptTag, subagentTag, subagentPrompt };
