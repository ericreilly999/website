#!/usr/bin/env node
'use strict';
// PreToolUse on every tool that writes page documents: the artifacts server's db_write, db_write_files and db_str_replace,
// and ArtifactData, the tool they replaced (gone from sessions by 2026-12-29). settings.fragment.json registers both names;
// writesOf() turns either shape into one list. Decision-card writing checks (docs/agent-conventions/decision-card.md)
// plus contract C2, for set/update/batch/str_replace writes into the `decisions` collection.
// FL-26 A (2026-11-06): a `kind: "release"` card carries the release-notes object, and a NEW decide card whose
// title is a version-tag or copy approval (P-11) is refused unless it carries `tier3_reason`.
// Q-76 (FL-27, FL-28, owner 2026-11-06): a NEW decide card carries `bucket` (the four Tier-3 buckets or `agent-call`); an
// owner-facing decide card cannot be `agent-call`, a release card is `production-release`; and a `set` that rewrites an
// existing document (`if_version`) is refused when it carries a release card's kind, commit or version (update only).
// 2026-12-11 (`release_id`): a release card is never a lettered revision. Its id is <PREFIX>-<number>, the form git-guard
// and the platform release gate accept as Release-Card, and it carries no `revision` above 1 and no `supersedes`.
// `update` is checked only for the fields it carries. Agents never write `answer`, except the
// coordinator recording a chat decision (`channel: "chat"`, `recorded_by: "Fleet coordinator"`).
// validateCard() is reused by fleet/scripts/fleet-open.js for the page sweep.
// Page-write checks (2026-11-25, owner: "nothing deterministic is left to an agent noticing"), run on the write itself
// and never by the sweep. Each refusal names the document, the rule code and the fix (hooks.md, Page-write checks):
//   id_mismatch  decisions: a set or update that writes an `id` different from the document id
//   doc_id_field decisions: a set or update that carries a `_docId` field (the page's in-memory name for the document id)
//   nested_data  local, queue: a top-level `data` key holding an object (the fields were sent one level too deep)
//   clock        decisions, local, queue, relays: a clock field more than 15 minutes ahead of this hook's clock, or unparseable
//   local_task   local: a `set` that creates a task with a required field missing or badly typed (local-tasks.md)
//   delete       decisions: any delete
//   thread       decisions, local, queue, relays: a `thread` that is not an array of {at, by|from, text|msg}
//   unreadable   decisions, local, queue, relays: a write whose document or target this hook cannot read, so cannot check
// The hook never reads the stored document, so it cannot tell that a `thread` got shorter or that a card already exists.
// A block carries gate reason card_format or answer_write, logged by runHook as a gate-event line.

const fs = require('node:fs');
const path = require('node:path');
const C = require('./lib/common');

const ASKS = ['decide', 'do', 'fyi'];
const LABELS = ['blocker', 'action', 'later', 'fyi'];
const CLOSED = ['resolved', 'done', 'closed', 'superseded', 'approved', 'alternative', 'deferred', 'rejected'];
// The page's open statuses (fleet-decisions.html isOpen / ANSWER_OPEN_STATUSES). A card the owner can
// answer is `pending`; anything else renders without working buttons. `open` belongs to queue, relays
// and local tasks, never to a card (2026-11-05: nine `open` cards were unanswerable on the page).
const OPEN = ['pending', 'waiting', 'reminder', 'upcoming', 'blocked', 'question'];
const OPTION_IDS = ['A', 'B', 'C', 'D'];
// Internal ids: task/backlog/decision ids (T-123, B-45, GC-12, ADR-7), PR numbers (PR #12, PR 12, #123).
const INTERNAL_ID_RES = [/\b[A-Z]{1,5}-\d+[a-z]?\b/, /\bPRs?\s*#?\d+\b/i, /(^|[\s(])#\d+\b/];
const SPEND_RE = /\$\s*[1-9]|\$\s*0\.\d*[1-9]|\bdeploy\w*\b[^.]*\bprod|\bprod\w*\b[^.]*\bdeploy|\birreversib|\bdestroy|\bdelete\b|\bpurchase|\bbuy\b/i;
const WAIT_RE = /\b(wait|do nothing|hold|defer|not now|leave it|keep (?:it|as is|the current)|no change|pause|skip)\b/i;

// FL-26 A (owner, 2026-11-06): one release card per production release, written as release notes
// (decision-card.md, Release cards). `kind: "release"` cards carry a `release` object checked here.
const RELEASE_TITLE = /^Release v(\d+\.\d+\.\d+) to production\?$/;
const SEMVER = /^\d+\.\d+\.\d+$/;
const FULL_SHA = /^[0-9a-f]{40}$/;
const RELEASE_LABELS = { A: 'Release to production.', B: 'Hold.' };
const PLAN_SUMMARY =/^(\d+ add \/ \d+ change \/ \d+ destroy|No changes)$/;
// P-11 (FL-26): version tags of internal modules and tooling, and copy/wording, are the agent's call. A NEW decide card
// whose title reads as one is refused unless it carries `tier3_reason`. Conservative on purpose (PR 80 review B2, B3):
// - a tag title needs the "release/publish/tag/cut <thing> as version|v1" shape or the words "module version tag",
//   and never mentions prod, an apply, a grant, a write, a role, IAM or a destroy (those are Tier 3 cards whatever
//   module they name); a release card ("Release v1.4.0 to production?") matches neither shape and is exempt anyway;
// - a copy title needs a copy word, "approve" and a UI noun, and never touches legal, pricing or data/infra senses.
const TAG_TITLE_RES = [
  /\b(release|publish|tag|cut)\b[^?]*\bas (version\b|v\d)/i,
  /\bmodule version tag\b/i,
];
const TAG_GUARD_RE = /\b(prod(uction)?|apply|applies|grants?|writes?|roles?|iam|destroy|replace|delete)\b/i;
const COPY_TITLE_RE = /\b(wording|copy|hint lines?|label text|ui (text|strings?)|microcopy)\b/i;
const COPY_UI_NOUN_RE = /\b(labels?|buttons?|hints?|headings?|tooltips?|placeholders?|microcopy|ui (text|strings?))\b|\bwording on the\b[^?]*\b(page|screen)\b/i;
const COPY_GUARD_RE = /\b(legal|polic(y|ies)|terms|privacy|consent|cookies?|gdpr|retention|disclaimers?|refunds?|notices?|subscriptions?|price|pricing|brand\w*|trademark\w*|backups?|replicas?|dr)\b|\$\s*\d|\bcopy to\b|\bcopy of\b|\b(per|a) month\b|\/mo\b/i;
// Q-76 (owner 2026-11-06: "probably best to group decisions by them"): the four Tier-3 buckets of autonomy-bar.md, plus
// `agent-call` for a card an agent writes for the record (fyi or resolved), never one the owner is asked to answer.
const BUCKETS = ['production-release', 'additional-spend', 'architecture', 'business-strategy', 'agent-call'];
const OWNER_ASKED = ['pending', 'question'];
const oneLine = (v) => typeof v === 'string' && v.trim() !== '' && !/[\r\n]/.test(v);

/** W1 (PR 80 review): `release.commit` and `release.version` are set when the card is created and never changed: the
 * owner's click approves that commit, and a different commit is a new release card (FL-26). The hook cannot read the
 * stored card, so it refuses any partial update that carries either key, at any depth under `release` (a whole
 * `release` object included) or as a dotted top-level key. Returns the offending path or null. */
function releaseIdentityPath(data) {
  if (!data || typeof data !== 'object') return null;
  for (const k of Object.keys(data)) {
    if (/^release\.(.+\.)?(commit|version)$/.test(k)) return k;
  }
  const walk = (v, at) => {
    if (!v || typeof v !== 'object' || Array.isArray(v)) return null;
    for (const [k, x] of Object.entries(v)) {
      if (k === 'commit' || k === 'version') return `${at}.${k}`;
      const deeper = walk(x, `${at}.${k}`); if (deeper) return deeper;
    }
    return null;
  };
  return Object.prototype.hasOwnProperty.call(data, 'release') ? walk(data.release, 'release') : null;
}
// git-guard.js CARD_ID and platform release_gate.py: the Release-Card trailer is <PREFIX>-<number>, no letter.
const RELEASE_CARD_ID = /^[A-Z][A-Z0-9]*-\d+$/;
const RELEASE_ID_MSG = 'a release card is never a revision: its id is a plain number like GC-363 (no letter), because git-guard and the release gate read it as <PREFIX>-<number>. '
  + 'A new commit, or a new ask about the same commit, is a new numbered card that lists the earlier attempts in tried; close the earlier card superseded with an outcome naming the new one (decision-card.md, Release cards)';
const RELEASE_IMMUTABLE_MSG = 'is set when the release card is created and never updated: a different commit is a new release card (FL-26). Update only notes, details, run ids, status or outcome';

/** Bucket checks (Q-76; decision-card.md `bucket`). A new decide card must carry one; any write that carries one must
 * name a known bucket; an owner-facing decide card (pending or question) is never `agent-call`; a release card is
 * `production-release`. A partial update that sends no `bucket` is not asked for one, and existing cards without one
 * (rewrites, the page sweep) are left as they are: the page infers their bucket (fleet-console Q-77). */
function bucketErrors(doc, opts, add) {
  const has = (k) => Object.prototype.hasOwnProperty.call(doc, k) && doc[k] !== undefined;
  const creating = !opts.partial && opts.creating;
  if (has('bucket')) {
    if (!BUCKETS.includes(doc.bucket)) add('bucket', `bucket must be one of ${BUCKETS.join(', ')}, got ${JSON.stringify(doc.bucket)}`);
  } else if (creating && doc.ask === 'decide') {
    add('bucket', `a new decide card needs bucket: one of the four Tier-3 buckets (production-release, additional-spend, architecture, business-strategy; autonomy-bar.md, FL-27) or agent-call for a card written for the record`);
  }
  if (doc.ask === 'decide' && doc.bucket === 'agent-call' && OWNER_ASKED.includes(String(doc.status || ''))) {
    add('bucket', 'bucket agent-call marks a decision the agent made itself (FL-27: outside the four Tier-3 buckets, decide on a stated assumption and log it); '
      + 'a decide card asking the owner (status pending or question) names its Tier-3 bucket, or is not a card at all');
  }
  if (doc.kind === 'release' && (has('bucket') || creating) && doc.bucket !== 'production-release') {
    add('bucket', 'a kind "release" card is bucket production-release (FL-26, FL-27)');
  }
}

/** Release-card checks (FL-26): shape of `release`, title form, the two options and the Hold default. */
function releaseErrors(doc, partial, add) {
  const has = (k) => Object.prototype.hasOwnProperty.call(doc, k) && doc[k] !== undefined;
  const full = !partial;
  if (has('ask') && doc.ask !== 'decide') add('release', 'a kind "release" card is a decide card (ask: "decide")');
  if (has('release') || full) {
    const r = doc.release;
    if (!r || typeof r !== 'object' || Array.isArray(r)) add('release', 'a release card needs release: {version, commit, notes: {changes}, risk_tier, soak_evidence, plan_summary, rollback}');
    else {
      // A partial update checks only the release fields it carries (commit and version never: refused below).
      const want = (k) => full || Object.prototype.hasOwnProperty.call(r, k);
      if (want('version') && !SEMVER.test(String(r.version || ''))) add('release', `release.version must be semver "major.minor.patch", got ${JSON.stringify(r.version)}`);
      if (want('commit') && !FULL_SHA.test(String(r.commit || ''))) add('release', 'release.commit must be the full 40-character commit sha');
      const ch = r.notes && r.notes.changes;
      if ((full || (r.notes && Object.prototype.hasOwnProperty.call(r.notes, 'changes'))) && (!Array.isArray(ch) || !ch.length || !ch.every(oneLine))) add('release', 'release.notes.changes must be a non-empty array of one-line strings, user-facing changes first');
      if (want('risk_tier') && ![1, 2, 3].includes(r.risk_tier)) add('release', 'release.risk_tier must be the soak tier 1, 2 or 3 (sprint-cadence.md)');
      if (want('soak_evidence') && !oneLine(r.soak_evidence)) add('release', 'release.soak_evidence must be one line: the staging run id and the suite result');
      if (want('plan_summary') && !PLAN_SUMMARY.test(String(r.plan_summary || ''))) add('release', 'release.plan_summary must be "N add / N change / N destroy" or "No changes"');
      if (want('rollback') && !oneLine(r.rollback)) add('release', 'release.rollback must be one line');
      const m = RELEASE_TITLE.exec(String(doc.title || ''));
      if (m && SEMVER.test(String(r.version || '')) && m[1] !== r.version) add('release', `title names v${m[1]} but release.version is ${r.version}`);
    }
  }
  if ((has('title') || full) && !RELEASE_TITLE.test(String(doc.title || ''))) add('release', 'a release card title is "Release vX.Y.Z to production?"');
  if (has('options') || full) {
    const o = Array.isArray(doc.options) ? doc.options : [];
    // Exact labels, as decision-card.md states them (PR 80 review B4): the label is the sentence the owner clicks.
    const ok = o.length === 2 && o[0] && o[0].id === 'A' && o[0].label === RELEASE_LABELS.A
      && o[1] && o[1].id === 'B' && o[1].label === RELEASE_LABELS.B;
    if (!ok) add('release', `a release card has exactly two options with these exact labels: A "${RELEASE_LABELS.A}" and B "${RELEASE_LABELS.B}"`);
  }
  if ((has('default') || full) && doc.default && typeof doc.default === 'object' && doc.default.option !== 'B') add('default_wait', 'a release card deploys prod, so default.option must be B (Hold)');
  // A release card is never a lettered revision (2026-12-11): its id travels as the Release-Card trailer and in
  // FLEET_PROD_RELEASE_APPROVED, which git-guard and the platform release gate accept only as <PREFIX>-<number>.
  if (has('id') && !RELEASE_CARD_ID.test(String(doc.id))) add('release_id', `${RELEASE_ID_MSG}, got ${JSON.stringify(doc.id)}`);
  if (has('supersedes') || (has('revision') && doc.revision !== 1)) add('release_id', `${RELEASE_ID_MSG}: leave out revision and supersedes`);
}

/** P-11 (FL-26): a new decide card whose title is a version-tag or copy approval needs `tier3_reason`. */
function p11Errors(doc, add) {
  if (doc.ask !== 'decide' || doc.kind === 'release') return;
  if (typeof doc.tier3_reason === 'string' && doc.tier3_reason.trim()) return;
  const title = String(doc.title || '');
  if (TAG_TITLE_RES.some((re) => re.test(title)) && !TAG_GUARD_RE.test(title)) {
    add('p11_plumbing', 'a version tag of an internal module, tool or template is the agent\'s call under P-11 (a) (FL-26 A, 2026-11-06): cut it and log `[auto P-11]`; '
      + 'an app release-candidate or release tag folds into the prod release card (kind "release"). If this really is Tier 3, set tier3_reason to say why');
  } else if (COPY_TITLE_RE.test(title) && /\bapprove\b/i.test(title) && COPY_UI_NOUN_RE.test(title) && !COPY_GUARD_RE.test(title)) {
    add('p11_plumbing', 'copy, labels, hint lines and wording are the agent\'s call under P-11 (c) / P-3 (FL-26 A, 2026-11-06): ship the recommendation and list it in the digest; '
      + 'pricing copy, brand names and legal text stay Tier 3. If this really is Tier 3, set tier3_reason to say why');
  }
}

// ---- Card format v2 (owner 2026-11-26; FL-36) ----------------------------------------------------------------------
// Owner: cards are too verbose and unstructured, and too many decisions reach him. A NEW decide card (and any stored card
// that carries `problem_key`, which only v2 cards have) is: the title as the question; the recommendation and its why;
// `summary` as the Problem (at most 4 sentences); `context` (at most 2 paragraphs, 120 words); at most 3 options, each
// with a `preflight` line, plus the page's implicit "Other"; `deadline {by, if_missed}`; `reversible`; `problem_key`;
// `tried`. Plain language: a jargon list refused in title, problem, context and labels unless explained in the same
// sentence, and at most 25 words a sentence. One card per problem: a revision is a new document that `supersedes` the
// last one and keeps its number (GC-312 -> GC-312b). Two strikes: two failed routes in `tried` means one option is hold
// or slip. FL-36: a reversible decision is not asked unless it is spend or production: act and notify.
// The hook cannot read the stored page, so "one open card per problem_key" is enforced by the open sweep
// (fleet/scripts/fleet-open.js, duplicate_problem_key), and the hook enforces what a write shows.
// FL-36 (owner page decision, 2026-11-26), details: "Applies to two-way-door decisions. Spend, production, irreversible
// data operations and owner-identity items keep their current rules." So a reversible card is still asked only in the
// spend and production buckets; a reversible architecture or business-strategy call is act-and-notify (an irreversible
// data operation is reversible: false by definition).
const REVERSIBLE_ASKED_BUCKETS = ['production-release', 'additional-spend'];
// Access words, in their engineering sense: "write access", "cross-account", "a new IAM principal" (review 6076196848);
// "early access to the menu" and "the principal amount" are plain English.
const GRANT_RE = /\b(iam|grants?|roles?|permissions?|credentials?|cross-account)\b|\b(write|read|admin|full|root)\s+access\b|\b(iam|aws|service|new)\s+principals?\b|\bprincipals? with\b/i;
// A prod read of customer data worded without grant terms ("let the tool read the prod users table"): it gets the
// reversible_grant message too, so the keep-the-card path is named (P-11 (b), relay R-platform-20261205-2). Needs all
// three: prod, a read, and customer or user data. A false match only swaps one refusal message for the other.
const CUSTOMER_DATA_RE = /\b(customers?|users?)(['’]s?)?\s+(data|records?|content|tables?|items?|uploads?|files?|logs?)\b/i;
const prodCustomerRead = (text) => /\bprod(uction)?\b/i.test(text) && /\bread(s|ing)?\b/i.test(text) && CUSTOMER_DATA_RE.test(text);
const V2 = {
  PROBLEM_MAX_SENTENCES: 4,
  OPTIONS_MAX: 3,
  CONTEXT_MAX_PARAGRAPHS: 2,
  CONTEXT_MAX_WORDS: 120,
  SENTENCE_MAX_WORDS: 25,
  TRIED_MAX_WORDS: 30,
  CODES: ['context', 'context_length', 'deadline', 'reversible', 'problem_key', 'problem_key_immutable', 'tried', 'preflight',
    'option_other', 'jargon', 'sentence_words', 'act_and_notify', 'reversible_grant', 'two_strike', 'revision'],
  // Engineering words the owner should not have to decode (research 2026-11-26: GC-312 to GC-316). Each is refused in the
  // title, problem, context and option labels unless the same sentence explains it: in parentheses after it, or with
  // "means", "meaning", "which is", "that is" or "in other words". Narrow patterns on purpose: "these rules apply",
  // "the plan for next week" and "gateway" are plain English and pass.
  JARGON: [
    { term: 'Terraform', re: /\bterraform\b/i },
    { term: 'state file', re: /\btfstate\b|\bstate files?\b|\bremote state\b/i },
    { term: 'detach', re: /\bdetach(es|ed|ing)?\b(?=[^.]*\b(resources?|state)\b)/i },
    { term: 're-adopt', re: /\bre-?adopt\w*/i },
    { term: 'import', re: /\bterraform import\b|\bimport blocks?\b|\b(re-?)?(imports?|imported|importing)\b(?=[^.]*\b(resources?|state)\b)/i },
    { term: 'gate', re: /\b(release|deploy|deployment|ci|merge|soak)\s+gates?\b|\bgate checks?\b/i },
    { term: 'SHA', re: /\bsha(-\d+)?\b/i },
    { term: 'hash', re: /\b(plan|change|commit|content|config)\s+hash(es)?\b/i },
    { term: 'apply', re: /\b(an|the|prod|production|staging|dev)\s+apply\b|\bapply (run|step|request)s?\b/i },
    { term: 'plan', re: /\bterraform plans?\b|\bplan (hash|run|output|file)s?\b|\b(prod|production|staging|dev)\s+plans?\b(?=[^.]*\b(resources?|changes?|adds?|destroys?)\b)/i },
    { term: 'IAM', re: /\biam\b/i },
    { term: 'OIDC', re: /\boidc\b/i },
    { term: 'role', re: /\b(deploy|agent|iam|aws|ci)[- ]roles?\b/i },
    { term: 'rebase', re: /\brebas(e|ed|es|ing)\b/i },
    { term: 'cherry-pick', re: /\bcherry-?pick\w*/i },
    { term: 'idempotent', re: /\bidempoten\w*/i },
  ],
};
// "Explained" means the explanation sits right after the word: a parenthesis at most two words on, or one of these
// phrases directly after it ("The state file, which means ...").
const EXPLAINED_PAREN_RE = /^(\s+[\w'-]+){0,2}\s*\(/;
const EXPLAINED_PHRASE_RE = /^\s*,?\s*(which means|meaning|means|which is|that is|in other words)\b/i;
// A hold or slip option (two-strike rule), read from the option label only: an explicit hold, never "skip" or "no change".
const HOLD_RE = /\b(hold|slip|postpone|defer|wait|do nothing)\b|\bnext release\b/i;
const PROBLEM_KEY_RE = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,99}$/;
const UTC_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?Z$/;

/** Sentences by the page's rule (sentenceCount): split after terminal punctuation followed by whitespace. */
function sentences(text) {
  return String(text || '').split(/(?<=[.!?]+["')\]]*)\s+|\s*\n\s*/).map((s) => s.trim()).filter(Boolean); // a line break ends a sentence too (bullets)
}
const words = (s) => String(s || '').split(/\s+/).filter(Boolean).length;

/** The first unexplained jargon term in `text`, or null. */
function jargonIn(text) {
  for (const s of sentences(text)) {
    for (const j of V2.JARGON) {
      const m = j.re.exec(s);
      if (!m) continue;
      const after = s.slice(m.index + m[0].length);
      if (EXPLAINED_PAREN_RE.test(after) || EXPLAINED_PHRASE_RE.test(after)) continue;
      return { term: j.term, found: m[0] };
    }
  }
  return null;
}

/** The v2 checks. `v2` = a full document in the v2 format (a new decide card, or a stored one with problem_key); on a
 * partial update only the v2 fields it sends are checked. */
function v2Errors(doc, opts, add) {
  const has = (k) => Object.prototype.hasOwnProperty.call(doc, k) && doc[k] !== undefined;
  const { partial, creating, now } = opts;
  // Only a card the owner is asked to answer: a decide card written already resolved (agent-call, for the record) is not.
  const v2 = doc.ask === 'decide' && !partial && (creating || has('problem_key')) && !CLOSED.includes(String(doc.status || ''));
  const want = (k) => has(k) || v2;
  const plain = (where, text) => {
    const j = jargonIn(text);
    if (j) add('jargon', `${where} uses "${j.found}" (${j.term}); the owner should not have to decode it: say it in plain words, or explain it in the same sentence (in parentheses after it, or with "which means")`);
  };
  const short = (where, text) => {
    const long = sentences(text).find((s) => words(s) > V2.SENTENCE_MAX_WORDS);
    if (long) add('sentence_words', `${where} has a sentence of ${words(long)} words; at most ${V2.SENTENCE_MAX_WORDS}: split it`);
  };
  const noId = (where, text) => { const id = internalId(text); if (id) add('internal_id', `${where} contains internal id "${id}"; move it to details`); };

  if (partial && has('problem_key')) add('problem_key_immutable', 'problem_key is set when the card is created and never updated: it names the underlying problem, and a revision of the card keeps it (decision-card.md, One card per problem)');
  if (want('context') && (doc.ask === 'decide' || has('context'))) {
    const c = doc.context;
    if (typeof c !== 'string' || !c.trim()) add('context', 'a decide card needs context: at most 2 short paragraphs of background the owner needs to decide (owner 2026-11-26)');
    else {
      const paras = c.split(/\n\s*\n/).filter((p) => p.trim());
      if (paras.length > V2.CONTEXT_MAX_PARAGRAPHS || words(c) > V2.CONTEXT_MAX_WORDS) add('context_length', `context has ${paras.length} paragraphs and ${words(c)} words; at most ${V2.CONTEXT_MAX_PARAGRAPHS} paragraphs and ${V2.CONTEXT_MAX_WORDS} words: move evidence to details`);
      plain('context', c); short('context', c); noId('context', c);
    }
  }
  if (want('deadline') && (doc.ask === 'decide' || has('deadline'))) {
    const d = doc.deadline;
    if (!d || typeof d !== 'object' || Array.isArray(d)) add('deadline', 'a decide card needs deadline: {by: "<UTC time>", if_missed: "<one sentence: what happens if not decided>"}; with no outside deadline, by is when the default fires');
    else {
      if (!UTC_RE.test(String(d.by || '')) || !Number.isFinite(Date.parse(d.by))) add('deadline', `deadline.by must be a UTC time like 2026-11-27T08:17:00Z, got ${JSON.stringify(d.by)}`);
      else if (creating && !partial && Date.parse(d.by) < now - 5 * 60000) add('deadline', `deadline.by ${d.by} is already past: a new card asks about something that can still be decided`);
      if (typeof d.if_missed !== 'string' || !d.if_missed.trim() || sentenceCount(d.if_missed) > 1) add('deadline', 'deadline.if_missed must be one sentence: what happens if the owner does not decide by then');
      else { short('deadline.if_missed', d.if_missed); noId('deadline.if_missed', d.if_missed); }
    }
  }
  if (want('reversible') && (doc.ask === 'decide' || has('reversible')) && typeof doc.reversible !== 'boolean') add('reversible', 'a decide card needs reversible: true (easily undone, a two-way door) or false');
  if ((v2 || (has('problem_key') && !partial)) && !(typeof doc.problem_key === 'string' && PROBLEM_KEY_RE.test(doc.problem_key))) {
    add('problem_key', `a decide card needs problem_key: a stable id of the underlying problem, letters, digits and . _ : / - only (for a release, the commit), got ${JSON.stringify(doc.problem_key)}`);
  }
  if (typeof doc.problem_key === 'string' && /^(?=[0-9a-f]*\d)[0-9a-f]{7,39}$/.test(doc.problem_key)) add('problem_key', 'a commit-based problem_key is always the full 40-character commit, so a release card and any other card about the same commit share one key');
  if (!partial && doc.kind === 'release' && has('problem_key') && doc.release && typeof doc.release === 'object' && doc.release.commit && doc.problem_key !== doc.release.commit) {
    add('problem_key', 'a release card\'s problem_key is its release.commit (one card per commit, FL-26)');
  }
  if (want('tried') && (doc.ask === 'decide' || has('tried'))) {
    const t = doc.tried;
    if (!Array.isArray(t)) add('tried', 'a decide card needs tried: the routes already attempted, one line each ("<route>: <what happened>"), [] when none');
    else {
      t.forEach((x, i) => {
        if (!oneLine(x)) add('tried', `tried[${i}] must be one non-empty line`);
        else { if (words(x) > V2.TRIED_MAX_WORDS) add('tried', `tried[${i}] is ${words(x)} words; at most ${V2.TRIED_MAX_WORDS}`); noId(`tried[${i}]`, x); }
      });
    }
  }
  if ((has('revision') || has('supersedes')) && doc.kind !== 'release') { // release cards: release_id
    const r = has('revision') ? doc.revision : 1;
    if (!Number.isInteger(r) || r < 1) add('revision', 'revision must be a whole number from 1; a card that replaces an earlier one on the same problem is revision 2 or more');
    else if (r >= 2 || has('supersedes')) {
      const base = (s) => String(s || '').replace(/[a-z]$/, '');
      if (typeof doc.supersedes !== 'string' || !/^[A-Z][A-Z0-9]{0,5}-\d+[a-z]?$/.test(doc.supersedes)) add('revision', 'a revision names the card it replaces in supersedes (its document id, for example "GC-312")');
      else if (has('id') && base(doc.id) !== base(doc.supersedes)) add('revision', `a revision keeps the first card's number with a letter (supersedes ${doc.supersedes}, so ${base(doc.supersedes)}b, ${base(doc.supersedes)}c ...), got ${doc.id}`);
      if (!partial && Array.isArray(doc.tried) && !doc.tried.length) add('revision', 'a revision exists because a route failed: say what was tried in tried');
    }
  }
  if (!v2) {
    // A partial update or a v1 card: only the shape of a preflight line it sends.
    if (Array.isArray(doc.options)) doc.options.forEach((o) => { if (o && o.preflight !== undefined && !oneLine(o.preflight)) add('preflight', `option ${o.id} preflight must be one line`); });
  } else {
    if (sentenceCount(doc.summary) > V2.PROBLEM_MAX_SENTENCES) add('summary_length', `the problem (summary) has ${sentenceCount(doc.summary)} sentences; at most ${V2.PROBLEM_MAX_SENTENCES}: the problem and why a decision is needed`);
    plain('title', doc.title); plain('summary', doc.summary); short('summary', doc.summary);
    if (doc.recommendation && typeof doc.recommendation === 'object') short('recommendation.why', doc.recommendation.why);
    const opt = Array.isArray(doc.options) ? doc.options : [];
    if (opt.length > V2.OPTIONS_MAX) add('options_count', `${opt.length} options; at most ${V2.OPTIONS_MAX} (the page adds "Other" itself)`);
    opt.forEach((o) => {
      if (!o) return;
      if (/^\s*other\b/i.test(String(o.label || ''))) add('option_other', `option ${o.id} is "Other": the page offers Other on every card (a free-text answer back to this card's agent), so list only real choices`);
      plain(`option ${o.id} label`, o.label); short(`option ${o.id} label`, o.label);
      if (!oneLine(o.preflight)) add('preflight', `option ${o.id} needs preflight: one line saying what was checked and that it can be done (never offer an option that was not checked)`);
      else noId(`option ${o.id} preflight`, o.preflight);
    });
    if (Array.isArray(doc.tried) && doc.tried.length >= 2 && !opt.some((o) => o && HOLD_RE.test(String(o.label || '')))) {
      add('two_strike', `two routes have failed on this problem (tried has ${doc.tried.length}): stop workarounds and send one consolidated card that includes a hold or slip option, with your recommendation`);
    }
  }
  // FL-36 (owner, 2026-11-26): easily reversible decisions are not asked; spend and production keep their rules
  // (REVERSIBLE_ASKED_BUCKETS, a release card). Everything else reversible: act on the recommendation and notify.
  const full = !partial;
  if (doc.ask === 'decide' && doc.reversible === true && OWNER_ASKED.includes(String(doc.status || ''))
    && (full || has('bucket') || has('kind')) && !REVERSIBLE_ASKED_BUCKETS.includes(doc.bucket) && doc.kind !== 'release'
    && !(typeof doc.tier3_reason === 'string' && doc.tier3_reason.trim())) {
    // A prod IAM write grant (outside P-11 (b)) or any cross-account write grant is reversible: false by definition, like an
    // irreversible data operation (PR 154 reviews): an access card gets both paths, never act-and-notify alone. A prod
    // read-only grant that reads customer data is Tier 3 too (P-11 (b), relay R-platform-20261205-2) and keeps its card.
    const text = [doc.title, doc.summary, doc.context, ...(Array.isArray(doc.options) ? doc.options.map((o) => o && o.label) : [])].join(' ');
    if (GRANT_RE.test(text) || prodCustomerRead(text)) {
      add('reversible_grant', 'this card is about access (IAM, a grant, a role, a permission, a credential, write access, cross-account or a principal, or a read of customer data in prod) and is marked reversible: true. '
        + 'If it is a prod IAM write grant outside P-11 (b) or a cross-account write grant, or a prod read-only grant that reads customer data, it is never reversible: set reversible: false and keep the card. '
        + 'Otherwise it is easily reversible and not asked: act on your recommendation and notify (FL-36), with an fyi card (status resolved, bucket agent-call, the outcome); or give tier3_reason if it is asked for another reason');
    } else add('act_and_notify','FL-36 (owner, 2026-11-26): an easily reversible decision is not asked unless it is spend or production (bucket additional-spend or production-release): act on your recommendation and notify (an fyi card, status resolved, bucket agent-call, with the outcome), and revert if the owner objects. An irreversible data operation is reversible: false');
  }
}

/** Sentence count, the page's rule (fleet-console README, Decision cards): each run of terminal
 * punctuation ending a word counts, plus one for an unterminated last sentence. Decimals such as
 * $1.50 do not count; abbreviations such as "e.g." do, so write them out. */
function sentenceCount(text) {
  const t = String(text || '').trim();
  if (!t) return 0;
  const ends = t.match(/[.!?]+(?=["')\]]*(\s|$))/g) || [];
  const tail = t.replace(/^[\s\S]*[.!?]+["')\]]*(?=\s|$)/, '').trim();
  return ends.length + (tail ? 1 : 0);
}

const NOT_IDS = /^(UTF-8|ISO-8601|SHA-1|SHA-256|SHA-512)$/; // allowed by the page

function internalId(text) {
  const s = String(text || '');
  for (const re of INTERNAL_ID_RES) {
    const g = new RegExp(re.source, re.flags.includes('g') ? re.flags : `${re.flags}g`);
    for (const m of s.matchAll(g)) { const v = m[0].trim(); if (!NOT_IDS.test(v)) return v; }
  }
  return null;
}

/**
 * Check a decision document (or the fields of a partial update).
 * opts: {partial, creating, now}. Returns a list of {check, message}.
 */
function validateCard(doc, opts = {}) {
  const errs = [];
  const add = (check, message) => errs.push({ check, message });
  const has = (k) => Object.prototype.hasOwnProperty.call(doc, k) && doc[k] !== undefined;
  const partial = !!opts.partial;
  const now = opts.now || Date.now();
  if (!doc || typeof doc !== 'object') return [{ check: 'shape', message: 'document must be an object' }];

  if (!partial && !has('ask')) {
    if (CLOSED.includes(String(doc.status || '').toLowerCase())) return errs; // old closed items stay as they are
    add('ask', 'missing `ask` (decide | do | fyi): write the decision card format');
    return errs;
  }
  const ask = doc.ask;
  if (has('ask') && !ASKS.includes(ask)) add('ask', `ask must be one of ${ASKS.join(', ')}`);

  if (has('id') && !/^[A-Z][A-Z0-9]{0,5}-\d+[a-z]?$/.test(String(doc.id))) add('id', `id must be the short DM-1 form like GC-160, got ${JSON.stringify(doc.id)}`);

  if (has('status') || (!partial && opts.creating)) {
    const s = String(doc.status || '');
    if (!OPEN.includes(s) && !CLOSED.includes(s)) {
      add('status', `status must be "pending" for a card the owner can answer (the page also knows ${OPEN.filter((x) => x !== 'pending').join(', ')}; closed: ${CLOSED.join(', ')}), got ${JSON.stringify(doc.status)}; "open" is for queue, relays and local tasks only`);
    }
  }

  if (has('title') || !partial) {
    const title = String(doc.title || '');
    if (!title) add('title', 'missing title');
    if (Array.from(title).length > 80) add('title_length', `title is ${Array.from(title).length} characters; at most 80`);
    if (ask === 'decide' && title && !title.trim().endsWith('?')) add('title_question', 'a decide card title is the question and ends in "?"');
    const id = internalId(title); if (id) add('internal_id', `title contains internal id "${id}"; move it to details`);
  }
  if (has('summary') || !partial) {
    const n = sentenceCount(doc.summary);
    if (!n) add('summary', 'missing summary');
    if (n > 5) add('summary_length', `summary has ${n} sentences; at most 5`);
    const id = internalId(doc.summary); if (id) add('internal_id', `summary contains internal id "${id}"; move it to details`);
  }

  if (!partial || ['body', 'alternative', 'if_undecided', 'recommendation'].some(has)) {
    const old = ['body', 'alternative', 'if_undecided'].filter((k) => typeof doc[k] === 'string' && doc[k].trim());
    if (typeof doc.recommendation === 'string') old.push('recommendation (string)');
    if (old.length) add('old_fields', `card still carries old fields: ${old.join(', ')}; set them to null and use summary/options/recommendation {option, why}`);
  }
  if ((ask === 'do' || ask === 'fyi') && Array.isArray(doc.options) && doc.options.length) add('options', `a ${ask} card has no options`);
  let optionIds = null;
  if (ask !== 'do' && ask !== 'fyi' && (has('options') || (!partial && ask === 'decide'))) {
    const opt = doc.options;
    if (!Array.isArray(opt)) add('options', 'a decide card needs 2 to 4 options [{id: "A", label, cost?, impact?}]');
    else {
      if (opt.length < 2 || opt.length > 4) add('options_count', `${opt.length} options; use 2 to 4`);
      optionIds = [];
      opt.forEach((o, i) => {
        const oid = o && o.id;
        if (!OPTION_IDS.includes(oid)) add('option_id', `option ${i + 1} id must be A-D, got ${JSON.stringify(oid)}`);
        else if (optionIds.includes(oid)) add('option_id', `duplicate option id ${oid}`);
        optionIds.push(oid);
        const label = o && o.label;
        if (!label || typeof label !== 'string') add('option_label', `option ${oid || i + 1} needs a one-sentence label`);
        else if (sentenceCount(label) > 1) add('option_label', `option ${oid} label is more than one sentence`);
        for (const k of ['label', 'cost', 'impact']) {
          const id = o && internalId(o[k]); if (id) add('internal_id', `option ${oid} ${k} contains internal id "${id}"; move it to details`);
        }
      });
    }
  }
  if (has('recommendation') || (!partial && ask === 'decide')) {
    const r = doc.recommendation;
    if (ask === 'decide' || (r && typeof r === 'object')) {
      if (!r || typeof r !== 'object' || Array.isArray(r)) add('recommendation', 'recommendation must be {option: "A", why}');
      else {
        if (!OPTION_IDS.includes(r.option)) add('recommendation', 'recommendation.option must name exactly one option id (A-D)');
        else if (optionIds && !optionIds.includes(r.option)) add('recommendation', `recommendation names option ${r.option}, which is not in options`);
        if (!r.why || sentenceCount(r.why) > 1) add('recommendation_why', 'recommendation.why must be one sentence');
        const id = internalId(r.why); if (id) add('internal_id', `recommendation.why contains internal id "${id}"; move it to details`);
      }
    }
  }
  if (has('default') || (!partial && ask === 'decide')) {
    const d = doc.default;
    if (!d || typeof d !== 'object') add('default', 'a decide card needs default: {option, after_days} (contract C2)');
    else {
      if (!OPTION_IDS.includes(d.option) || (optionIds && !optionIds.includes(d.option))) add('default', 'default.option must be one of the option ids');
      if (d.after_days !== undefined && !(Number.isInteger(d.after_days) && d.after_days > 0)) add('default', 'default.after_days must be a positive integer (7 when omitted)');
      if (Array.isArray(doc.options) && OPTION_IDS.includes(d.option)) {
        const chosen = doc.options.find((o) => o && o.id === d.option);
        const risky = doc.options.some((o) => o && SPEND_RE.test(`${o.label || ''} ${o.cost || ''} ${o.impact || ''}`));
        if (chosen && risky && ((chosen.cost ? SPEND_RE.test(String(chosen.cost)) : SPEND_RE.test(String(chosen.label || ''))) || !WAIT_RE.test(`${chosen.label || ''} ${chosen.impact || ''}`))) {
          add('default_wait', 'an option spends money, deploys prod or is irreversible, so default.option must be the do-nothing/wait option');
        }
      }
    }
  }
  if (has('policy') && !/^P-([1-9]|1[0-2])$/.test(String(doc.policy))) add('policy', 'policy must be "P-1" .. "P-12"');
  bucketErrors(doc, { partial, creating: opts.creating }, add);
  if (partial) { const at = releaseIdentityPath(doc); if (at) add('release_immutable', `${at} ${RELEASE_IMMUTABLE_MSG}`); }
  if (has('kind') && doc.kind === 'release') releaseErrors(doc, partial, add);
  else if (has('release') && !has('kind') && partial) releaseErrors(doc, true, add);
  if (has('tier3_reason') && doc.tier3_reason !== null && (typeof doc.tier3_reason !== 'string' || !doc.tier3_reason.trim())) add('tier3_reason', 'tier3_reason must be a non-empty string saying why this is Tier 3');
  if (!partial && opts.creating) p11Errors(doc, add);
  v2Errors(doc, { partial, creating: !!opts.creating, now }, add);
  if (has('label') || (!partial && opts.creating)) {
    if (!LABELS.includes(doc.label)) add('label', `label must be one of ${LABELS.join(', ')}`);
  }
  if (ask === 'do' && (has('owner_action') || !partial)) {
    const oa = doc.owner_action || {};
    const steps = Array.isArray(oa.steps) ? oa.steps : [];
    if (steps.length < 1 || steps.length > 5 || steps.some((x) => typeof x !== 'string' || !x.trim())) add('steps', `a do card needs owner_action.steps of 1 to 5 non-empty strings (has ${steps.length})`);
    if (!oa.estimate || !String(oa.estimate).trim()) add('steps', 'a do card needs owner_action.estimate (for example "10 min")');
    if (!oa.when_done || !String(oa.when_done).trim()) add('steps', 'a do card needs owner_action.when_done (one sentence)');
    for (const v of [...steps, oa.estimate, oa.when_done]) { const id = internalId(v); if (id) { add('internal_id', `owner_action contains internal id "${id}"; move it to details`); break; } }
  } else if (has('owner_action') && doc.owner_action && Array.isArray(doc.owner_action.steps) && doc.owner_action.steps.length > 5) {
    add('steps', `owner_action has ${doc.owner_action.steps.length} steps; at most 5`);
  }
  if (has('created_at') || (!partial && opts.creating)) {
    const ms = Date.parse(doc.created_at);
    if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?Z$/.test(String(doc.created_at || '')) || !Number.isFinite(ms)) {
      add('created_at', 'created_at must be real UTC from `date -u +%Y-%m-%dT%H:%M:%SZ`');
    } else if (opts.creating && Math.abs(now - ms) > 15 * 60000) {
      add('created_at', `created_at ${doc.created_at} is not within 15 minutes of now; take it from \`date -u\``);
    }
  }
  return errs;
}

// An answer write's block text starts with this; decide() reports it as gate reason answer_write.
const ANSWER_RULE = 'Agents never write `answer`';

/** Blocks an `answer` write unless it is the coordinator recording an owner chat decision. In a
 * per-project session the main session is the PM and the owner talks to it, so it records chat
 * decisions as "<slug> PM". */
function answerViolation(data, payload, env = process.env) {
  if (!data || typeof data !== 'object' || !('answer' in data)) return null;
  const a = data.answer;
  const pc = C.projectContext(env);
  const recorders = ['Fleet coordinator', ...(pc ? [`${pc.slug} PM`] : [])];
  if (a && typeof a === 'object' && a.__delete__ === undefined && a.channel === 'chat' && recorders.includes(a.recorded_by) && !payload.agent_id) return null;
  return `${ANSWER_RULE} (the owner answers on the page). The only exception is the coordinator, in the main session, `
    + `recording an owner chat decision with answer.channel "chat", recorded_by ${recorders.map((r) => `"${r}"`).join(' or ')} and the verbatim quote.`;
}

function loadData(entry) {
  let data = entry.data;
  if (!data && entry.file_path) { try { data = JSON.parse(fs.readFileSync(C.nativePath(entry.file_path), 'utf8')); } catch { return null; } }
  return data && typeof data === 'object' && !Array.isArray(data) ? data : null;
}

function collectionOf(collection) { return String(collection || '').replace(/^\/+|\/+$/g, ''); }

// ---- Page-write checks ---------------------------------------------------------------------------
const PAGE_COLLECTIONS = ['decisions', 'local', 'queue', 'relays'];
const NESTED_DATA_COLLECTIONS = ['local', 'queue'];
// The fields the conventions say come from `date -u` (autonomy-bar.md Timestamps, local-tasks.md, queue-and-relays.md),
// at the top level of a document; `answer.decided_at` and each `thread[n].at` are checked too.
const CLOCK_FIELDS = ['created_at', 'updated_at', 'claimed_at', 'done_at', 'decided_at', 'queued_at', 'logged_at'];
const CLOCK_AHEAD_MIN = 15; // 5 until 2026-12-21: most refusals were estimates 5 to 15 minutes ahead
// A real instant: date, time and a zone (`Z` as `date -u` prints it, or a numeric offset). A value with no zone is
// ambiguous by hours, so it cannot be compared with a clock and is refused like any other unparseable value.
const CLOCK_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})$/;
const CLOCK_FIX = 'timestamps come from a clock, never typed or estimated: run `date -u +%Y-%m-%dT%H:%M:%SZ` and send what it prints';
// Local tasks (local-tasks.md): the same lists and predicates as the sweep, fleet/scripts/local-tasks.js problems().
// The hook is vendored without that script, so the lists are repeated here and a test holds the two copies equal.
const LOCAL_KINDS = ['network', 'gh-dispatch', 'aws-account', 'local-tool', 'release-asset', 'other'];
const LOCAL_STATUSES = ['open', 'claimed', 'done', 'failed', 'dropped', 'closed'];
const CARD_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const QUEUE_ID_RE = /^Q-\d+$/;
const RULES = { CODES: ['id_mismatch', 'doc_id_field', 'nested_data', 'clock', 'local_task', 'delete', 'thread', 'unreadable'], PAGE_COLLECTIONS, NESTED_DATA_COLLECTIONS, CLOCK_FIELDS, CLOCK_AHEAD_MIN, LOCAL_KINDS, LOCAL_STATUSES };

const own = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
const plainObject = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
const fieldDelete = (v) => plainObject(v) && v.__delete__ !== undefined; // ArtifactData's "remove this field" value
const removalOnly = (v) => plainObject(v) && Object.keys(v).length === 1 && v.__delete__ === true; // exactly {"__delete__": true}
const filled = (v) => typeof v === 'string' && v.trim() !== '';

/** id_mismatch: the page addresses a card by its document id, so an `id` field that says something else sends every
 * later write to a document that does not exist (four weekly chores cards, 2026-11; the owner could not mark one done).
 * A write that carries no `id` is not asked for one, so an existing mismatched card is still updated. */
function idMismatch(data, docId) {
  if (!own(data, 'id') || data.id === null || data.id === undefined || fieldDelete(data.id)) return [];
  if (String(data.id) === String(docId)) return [];
  return [`id_mismatch: the write carries id ${JSON.stringify(data.id)} but the document id is "${docId}"; the page writes to the document id, so a card whose \`id\` differs cannot be answered or closed. `
    + `Write \`id\` equal to the document id, or leave \`id\` out: a weekly chores card stored under its week id (\`<slug>-chores-<week>\`) carries no \`id\` field (decision-card.md, \`id\`)`];
}

/** doc_id_field: `_docId` is the name the page gives a card's document id in memory (fleet-console B-112). Written back
 * into the document it is a second copy of the id that nothing keeps true (R-fleet-console-20261124-1), so no write may
 * carry it. The one exception removes a stored one: `{"_docId": {"__delete__": true}}` in an update (a set, create or
 * pinned rewrite, has nothing to remove, so the key is refused there whatever its value). */
function docIdField(op, data) {
  if (!own(data, '_docId') || (op === 'update' && removalOnly(data._docId))) return [];
  return ['doc_id_field: the write carries a `_docId` field. That is the page\'s in-memory name for the document id and is never stored: leave it out '
    + '(a document read from the page or from a dump may carry it, so strip it before writing back). To remove one already stored, send {"_docId": {"__delete__": true}} in an `update`'];
}

/** nested_data: `{data: {...}}` sent as the document puts every field one level too deep; the page reads only the top
 * level, so the task or queue item still shows as open (three local tasks and one queue claim). */
function nestedData(data) {
  if (!own(data, 'data') || !plainObject(data.data) || fieldDelete(data.data)) return [];
  const keys = Object.keys(data.data).sort();
  return [`nested_data: the write has a top-level key \`data\` holding an object. Fields go at the top level: the tool's \`data\` parameter is the document itself, `
    + `so send ${keys.length ? keys.join(', ') : 'each field'} directly in it, not inside another \`data\`. The page reads only top-level fields, so a nested result or claim leaves the item showing as open`];
}

/** clock: a clock field later than this hook's clock plus CLOCK_AHEAD_MIN, or not a timestamp at all. Past values
 * always pass (a chat decision is recorded after it was said; old documents are rewritten). `skip` names top-level
 * fields another check already reported. */
function clockProblems(data, now, skip = []) {
  const out = [];
  const one = (name, v) => {
    if (v === null || v === undefined || fieldDelete(v)) return;
    const ms = typeof v === 'string' && CLOCK_RE.test(v) ? Date.parse(v) : NaN;
    if (!Number.isFinite(ms)) {
      out.push(`clock: ${name} ${JSON.stringify(v)} is not a UTC timestamp like 2026-11-25T02:28:11Z; ${CLOCK_FIX} (or null when the field has no value yet)`);
    } else if (ms - now > CLOCK_AHEAD_MIN * 60000) {
      out.push(`clock: ${name} ${v} is ${Math.round((ms - now) / 60000)} minutes later than the hook's clock (${C.utcNow(now)}); ${CLOCK_FIX}`);
    }
  };
  for (const f of CLOCK_FIELDS) if (own(data, f) && !skip.includes(f)) one(f, data[f]);
  if (plainObject(data.answer) && own(data.answer, 'decided_at')) one('answer.decided_at', data.answer.decided_at);
  if (Array.isArray(data.thread)) data.thread.forEach((e, i) => { if (plainObject(e) && filled(e.at)) one(`thread[${i}].at`, e.at); });
  return out;
}

/** thread: what a PreToolUse hook can see of the append-only rule. `update` replaces an array wholesale and the hook
 * cannot read the stored document, so a shorter thread is not detected here; a thread that is not an array of whole
 * entries is. `from` names the author on entries written before `by` existed (31 entries on 2026-09 cards). */
function threadProblems(data) {
  if (!own(data, 'thread')) return [];
  const fix = '`thread` is append-only and a write replaces the whole array: `get` the document, append your entry {at: <date -u>, by: "<who>", text: "<one sentence>"} to the stored array, and send the whole array pinned with `if_version`';
  const t = data.thread;
  if (!Array.isArray(t)) return [`thread: thread must be an array of entries, got ${t === null ? 'null' : typeof t}; ${fix}`];
  const bad = [];
  t.forEach((e, i) => {
    if (!plainObject(e)) bad.push(`thread[${i}] is not an object`);
    else if (!filled(e.at)) bad.push(`thread[${i}] has no \`at\``);
    else if (!filled(e.by) && !filled(e.from)) bad.push(`thread[${i}] has no \`by\``);
    else if (!filled(e.text) && !filled(e.msg)) bad.push(`thread[${i}] has no \`text\``);
  });
  if (!bad.length) return [];
  return [`thread: ${bad.slice(0, 3).join('; ')}${bad.length > 3 ? `; and ${bad.length - 3} more` : ''}. Every entry is an object with a non-empty \`at\`, \`by\` and \`text\`; ${fix}`];
}

/** local_task: a `set` that creates a local task (no `if_version`) carries the fields local-tasks.md lists, well typed.
 * `tier` is optional there; when present it is 1, 2 or 3, as a number or as the string "1", "2" or "3" (both are on
 * the page today). Rewrites and updates are not checked, so tasks written before a field existed stay writable. */
function localTaskProblems(d, docId) {
  const out = [];
  const add = (m) => out.push(`local_task: ${m} (docs/agent-conventions/local-tasks.md, The document)`);
  if (!filled(d.id)) add(`id is missing: a new task carries id equal to its document id "${docId}"`);
  else if (d.id !== docId) add(`id ${JSON.stringify(d.id)} differs from the document id "${docId}": write the same \`L-<project>-<YYYYMMDD>-<n>\` in both`);
  for (const k of ['project', 'title', 'why_not_cloud']) if (!filled(d[k])) add(`${k} must be a non-empty string`);
  if (!LOCAL_KINDS.includes(d.kind)) add(`kind must be one of ${LOCAL_KINDS.join(', ')}, got ${JSON.stringify(d.kind)}: pick the first reason the cloud can't do it and say what the step does in title and steps`);
  if (own(d, 'tier') && d.tier !== null && ![1, 2, 3, '1', '2', '3'].includes(d.tier)) add(`tier must be 1, 2 or 3 (a number, or the string "1", "2" or "3"), got ${JSON.stringify(d.tier)}`);
  if (!Array.isArray(d.steps) || !d.steps.length || !d.steps.every(filled)) add('steps must be a non-empty array of non-empty strings: the exact commands, in order, runnable as written');
  if (!(filled(d.expected) || (Array.isArray(d.expected) && d.expected.length))) add('expected must say what success looks like, concretely enough to compare');
  if (!LOCAL_STATUSES.includes(d.status)) add(`status must be one of ${LOCAL_STATUSES.join(', ')}, got ${JSON.stringify(d.status)}; a new task is "open"`);
  if (!plainObject(d.cloud_fix) || !filled(d.cloud_fix.ref)) add('cloud_fix must be {ref, note}: ref is the relay, card, PR or backlog id that removes the need for this kind of task, or the word "inherent" (Audit for cloud support)');
  const ids = d.approval_ids;
  if (ids !== undefined && ids !== null && !Array.isArray(ids)) add(`approval_ids must be an array of \`decisions/\` document ids ([] when nothing needs approval), got ${typeof ids}`);
  else {
    for (const a of ids || []) {
      if (typeof a !== 'string' || !CARD_ID_RE.test(a) || QUEUE_ID_RE.test(a)) add(`approval_ids entry ${JSON.stringify(a)} is not a \`decisions/\` document id: write the bare id ("GC-206", "gencast-chores-2026-W44"), never prose, a PR or a queue id; prose goes in approval_basis`);
    }
    if (Number(d.tier) === 3 && !(ids || []).length) add('a tier 3 task needs at least one `decisions/` id in approval_ids: the local session runs nothing until that card has answer.decided_by_owner true');
  }
  return out;
}

const DELETE_MSG = 'delete: an agent never deletes a decision card: the card, its thread and its answer are the record of what the owner was asked and approved. '
  + 'Close it instead: `update` it, pinned, with status "superseded" (or "closed") and a one-sentence `outcome`; a card that really must go is removed by the owner';

const UNREADABLE_MSG = 'unreadable: this hook cannot read the document, so it cannot check it and the write is blocked. Send `data` as an object, or `file_path` as the absolute path of an existing file that holds one JSON object';

/** The page-write checks for one set or update (rule codes in RULES.CODES). */
function pageWriteProblems(op, coll, entry, data, now, skipClock = []) {
  const out = [];
  if (coll === 'decisions') out.push(...idMismatch(data, entry.doc_id), ...docIdField(op, data));
  if (NESTED_DATA_COLLECTIONS.includes(coll)) out.push(...nestedData(data));
  out.push(...clockProblems(data, now, skipClock));
  out.push(...threadProblems(data));
  if (coll === 'local' && op === 'set' && !entry.if_version && !out.some((p) => p.startsWith('nested_data'))) out.push(...localTaskProblems(data, entry.doc_id));
  return out;
}

function checkWrite(op, entry, payload, now, env = process.env) {
  const coll = collectionOf(entry.collection);
  if (!PAGE_COLLECTIONS.includes(coll)) return [];
  if (op === 'delete') return coll === 'decisions' ? [DELETE_MSG] : [];
  if (coll !== 'decisions') {
    if (op === 'str_replace') return []; // the hook cannot see the field's resulting text
    const d = loadData(entry);
    return d ? pageWriteProblems(op, coll, entry, d, now) : [UNREADABLE_MSG];
  }
  if (op === 'str_replace') {
    if (entry.field === 'answer') return [answerViolation({ answer: null }, payload, env)];
    // A str_replace on the whole `release` field, or on its commit or version, could re-point the approval (W1).
    if (/^release(\..*\.?(commit|version))?$/.test(String(entry.field || ''))) return [`release_immutable: ${entry.field} ${RELEASE_IMMUTABLE_MSG}`];
    if (['title', 'summary', 'context'].includes(entry.field)) {
      const id = internalId(entry.new_str);
      return id ? [`${entry.field}: new text contains internal id "${id}"; move it to details`] : [];
    }
    return [];
  }
  const data = loadData(entry);
  if (!data) return [UNREADABLE_MSG];
  const out = [];
  const av = answerViolation(data, payload, env); if (av) out.push(av);
  const creating = op === 'set' && !entry.if_version;
  // PR 80 review (W1 follow-up): a decided release card is changed by `update` only. A `set` with `if_version` replaces
  // the whole stored document, so it could re-point the approved commit or version with nothing for the hook to compare.
  if (op === 'set' && !creating) { // the same test as `creating`, so a set is either a create or a rewrite, never both
    const at = data.kind === 'release' ? 'kind "release"' : releaseIdentityPath(data);
    if (at) out.push(`release_set: a set with if_version rewrites the existing document and this one carries ${at}: change a release card with \`update\` only (notes, details, run ids, status, outcome); a different commit is a new release card (FL-26)`);
  }
  const errs = validateCard(data, { partial: op === 'update', creating, now });
  for (const e of errs) out.push(`${e.check}: ${e.message}`);
  if (creating && data.kind === 'release' && !Object.prototype.hasOwnProperty.call(data, 'id') && !RELEASE_CARD_ID.test(String(entry.doc_id))) {
    out.push(`release_id: ${RELEASE_ID_MSG}, got document id ${JSON.stringify(String(entry.doc_id))}`);
  }
  // A created_at the card check already refused is reported once.
  out.push(...pageWriteProblems(op, coll, entry, data, now, errs.some((e) => e.check === 'created_at') ? ['created_at'] : []));
  return out;
}

// Any server name, as in the registered matcher: it was the tool's rename that switched these checks off.
const DB_TOOL_RE = /^mcp__.*__(db_write|db_write_files|db_str_replace)$/;

/** One op of the db_* tools as the {op, entry} checkWrite() takes: `path` is "<collection>/<id>" and `ifVersion` is the pin.
 * `merge` creates the document when there is none, and only a write to a document that does not exist may leave
 * `ifVersion` out, so an unpinned merge is checked as the create it is (`set`) and a pinned one as an `update`. */
function dbWrite(op, w) {
  if (!plainObject(w) || typeof w.path !== 'string') return null;
  // A path the server might resolve or decode to another document than the one read here.
  if (/(^|\/)\s*\.\.?\s*(\/|$)|[%\\]/.test(w.path)) return null;
  const parts = w.path.split('/').map((x) => x.trim()).filter(Boolean);
  const doc_id = parts.length > 1 ? parts.pop() : '';
  const kind = op === 'merge' ? (w.ifVersion ? 'update' : 'set') : op;
  // db_write_files takes absolute paths only; a relative one could name another file here than in the client.
  const file_path = typeof w.file_path === 'string' && path.isAbsolute(C.nativePath(w.file_path)) ? w.file_path : undefined;
  return { op: kind, entry: { collection: parts.join('/'), doc_id, if_version: w.ifVersion, data: w.data, file_path, field: w.field, new_str: w.new_str } };
}

/** Every write in the call as [{op, entry}]; [] for a read or another tool; an entry is null when it cannot be read. */
function writesOf(payload) {
  const input = payload.tool_input || {};
  if (payload.tool_name === 'ArtifactData') {
    if (input.action === 'batch') return (input.writes || []).map((w) => ({ op: w.op, entry: w }));
    return ['set', 'update', 'str_replace', 'delete'].includes(input.action) ? [{ op: input.action, entry: input }] : [];
  }
  const m = DB_TOOL_RE.exec(payload.tool_name || '');
  if (!m) return [];
  if (m[1] === 'db_str_replace') return [dbWrite('str_replace', input)];
  const list = m[1] === 'db_write' ? input.ops : input.files;
  return Array.isArray(list) ? list.map((w) => dbWrite(w && w.op, m[1] === 'db_write_files' && plainObject(w) ? { ...w, data: undefined } : w)) : [null];
}

function decide(payload, ctx = {}) {
  const writes = writesOf(payload);
  if (!writes.length) return null;
  const now = ctx.now || Date.now();
  const env = ctx.env || process.env;
  const problems = [];
  const colls = new Set();
  const run = (op, w) => {
    for (const p of checkWrite(op, w, payload, now, env)) { colls.add(collectionOf(w.collection)); problems.push(`${collectionOf(w.collection)}/${w.doc_id}: ${p}`); }
  };
  for (const w of writes) {
    if (w) run(w.op, w.entry);
    else problems.push('unreadable: this hook cannot tell which document the call writes, so it is blocked. Send `ops` (db_write) or `files` (db_write_files) as an array of objects, each with a string `path` "<collection>/<id>" written plainly (no `.`, `..`, `%` or backslash)');
  }
  if (!problems.length) return null;
  const reason = problems.some((p) => p.includes(ANSWER_RULE)) ? 'answer_write' : 'card_format';
  const head = colls.size === 1 && colls.has('decisions')
    ? 'Decision card check failed (docs/agent-conventions/decision-card.md, contract C2)'
    : 'Page write check failed (docs/agent-conventions/hooks.md, Page-write checks; local-tasks.md; queue-and-relays.md)';
  const names = payload.tool_name === 'ArtifactData' ? '' : '\n(In this tool, `if_version` is `ifVersion`, `get` is db_get, and `set`, `update` and `delete` are ops of db_write.)';
  return { block: `${head}. Fix and re-send:\n- ${problems.join('\n- ')}${names}`, gate: { reason } };
}

module.exports = { decide, validateCard, sentenceCount, internalId, answerViolation, RULES, V2 };
if (require.main === module) C.runHook(decide, 'decision-card-validate');
