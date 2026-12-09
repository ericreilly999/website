#!/usr/bin/env node
'use strict';
/**
 * Helper for iam-simulate.sh (kept in Node so the shell script needs no jq).
 *
 *   node lib/iam.js plan --project <dir> --env <env> [--config f] [--profile p] --work <dir>
 *       Writes <work>/<n>.input.json (simulate-principal-policy --cli-input-json) per role and prints
 *       "<n>\t<arn>\t<inputfile>" lines; the first line is "profile\t<profile>".
 *       Then, after the allow pairs, one "d<k>\t<arn>\t<inputfile>" line per expected-deny control
 *       (T-2786): every top-level checks.json key matching ^_.*Denied$ that holds a "roles" list of
 *       simulate entries, each with "expect" (entry, else block, else "implicitDeny"; "explicitDeny"
 *       allowed). <work>/d<k>.deny.json holds the control's name ("<key>[<index>]"), arn and expect.
 *   node lib/iam.js evaluate --work <dir> --env <env> [--out dir]
 *       Reads <work>/<n>.out.json / <n>.err (and the d<k> files) and prints the check result JSON;
 *       exits 0/1/3. A deny control passes only when every decision equals its expect; "allowed"
 *       (or the other kind of deny) fails the run and the summary names the control, as does a
 *       control whose simulate call did not run (it is listed in errors under its name).
 */
const fs = require('node:fs');
const path = require('node:path');
const { EXIT, CheckError, loadChecksConfig, finish } = require('./common');

const CHECK = 'iam-simulate';
const DENY_KEY = /^_.*Denied$/;
const DENY_EXPECT = ['implicitDeny', 'explicitDeny'];
const SIM_DENIED = /AccessDenied|not authorized to perform: iam:SimulatePrincipalPolicy/i;

/** Array form as-is; map form {"<arn>": ["action", ...]} or {"<arn>": {actions, resources, env}}. */
function roleList(roles) {
  if (Array.isArray(roles)) return roles;
  return Object.entries(roles || {}).map(([arn, v]) => (Array.isArray(v) ? { arn, actions: v } : { arn, ...v }));
}

/** One simulate entry for `env` with {env}/{account} filled; null when its env filter excludes `env`. */
function planEntry(r, env, accounts, label = '') {
  const fill = (s) => String(s).replaceAll('{env}', env).replaceAll('{account}', accounts[env] || '{account}');
  const envs = r.env == null ? null : [].concat(r.env);
  if (envs && !envs.includes(env)) return null;
  if (!r.arn || !Array.isArray(r.actions) || !r.actions.length) throw new CheckError(`${label}iam role entry needs "arn" and a non-empty "actions" list: ${JSON.stringify(r)}`, EXIT.USAGE);
  const arn = fill(r.arn);
  if (arn.includes('{account}')) throw new CheckError(`${label}role ${r.arn} uses {account} but iam.accounts.${env} is not set`, EXIT.USAGE);
  return {
    arn,
    actions: r.actions.map(fill),
    resources: (r.resources || []).map(fill),
    context: r.context || [],
  };
}

/** Normalise the "iam" config into [{arn, actions, resources, context}] for one env. */
function planRoles(iam, env) {
  const accounts = iam.accounts || {};
  return roleList(iam.roles).map((r) => planEntry(r, env, accounts)).filter(Boolean);
}

/**
 * The expected-deny controls for one env (T-2786): every top-level key of the whole checks.json
 * matching ^_.*Denied$ whose value holds "roles". Returns, in file order,
 * [{name: "<key>[<index in its roles>]", arn, actions, resources, context, expect}].
 */
function planDenyControls(config, env) {
  const accounts = ((config && config.iam) || {}).accounts || {};
  const out = [];
  for (const [key, block] of Object.entries(config || {})) {
    if (!DENY_KEY.test(key) || !block || typeof block !== 'object' || Array.isArray(block) || block.roles == null) continue;
    roleList(block.roles).forEach((r, i) => {
      const name = `${key}[${i}]`;
      // Validate expect before the env filter: a bad expect on an entry for another env fails this plan too.
      const expect = r.expect ?? block.expect ?? 'implicitDeny';
      if (!DENY_EXPECT.includes(expect)) {
        throw new CheckError(`${name}: expect must be one of ${DENY_EXPECT.join(', ')}, got ${JSON.stringify(expect)}`, EXIT.USAGE);
      }
      const entry = planEntry(r, env, accounts, `${name}: `);
      if (!entry) return;
      out.push({ name, ...entry, expect });
    });
  }
  return out;
}

function cliInput(role) {
  const input = { PolicySourceArn: role.arn, ActionNames: role.actions };
  if (role.resources.length) input.ResourceArns = role.resources;
  if (role.context.length) input.ContextEntries = role.context;
  return input;
}

/**
 * Turn per-role simulate output into denies. `outputs`: [{arn, json?, error?}] for the allow pairs;
 * `controls`: [{name, arn, expect, json?, error?}] for the expected-deny controls (T-2786). With no
 * controls the result is exactly the pre-T-2786 one.
 */
function evaluate(outputs, controls = []) {
  const denies = [];
  const errors = [];
  const mismatches = [];
  let notRun = null;
  let checked = 0;
  let denyChecked = 0;
  for (const o of outputs) {
    if (o.error != null) {
      if (SIM_DENIED.test(o.error)) {
        notRun = `caller may not call iam:SimulatePrincipalPolicy: ${o.error.trim().slice(0, 300)}`;
      } else errors.push({ arn: o.arn, error: o.error.trim().slice(0, 500) });
      continue;
    }
    for (const r of (o.json && o.json.EvaluationResults) || []) {
      checked++;
      if (r.EvalDecision !== 'allowed') {
        denies.push({
          arn: o.arn,
          action: r.EvalActionName,
          resource: r.EvalResourceName,
          decision: r.EvalDecision,
          missingContext: r.MissingContextValues && r.MissingContextValues.length ? r.MissingContextValues : undefined,
        });
      }
    }
  }
  const controlErrors = [];
  for (const c of controls) {
    if (c.error != null) {
      // A control that did not run is never a pass (review 5826710351 of PR 93): it goes into errors under its
      // name so the run fails and the summary names it; when nothing at all ran the result is still not_run.
      if (SIM_DENIED.test(c.error)) notRun = `caller may not call iam:SimulatePrincipalPolicy: ${c.error.trim().slice(0, 300)}`;
      const e = { arn: c.arn, control: c.name, error: c.error.trim().slice(0, 500) };
      errors.push(e);
      controlErrors.push(e);
      continue;
    }
    for (const r of (c.json && c.json.EvaluationResults) || []) {
      denyChecked++;
      if (r.EvalDecision !== c.expect) {
        mismatches.push({
          control: c.name,
          arn: c.arn,
          action: r.EvalActionName,
          resource: r.EvalResourceName,
          decision: r.EvalDecision,
          expect: c.expect,
        });
      }
    }
  }
  if (notRun && !checked && !denyChecked) return { exitCode: EXIT.NOT_RUN, summary: notRun, denies, errors, checked };
  const bad = denies.length + errors.length + mismatches.length;
  let summary = bad
    ? `${denies.length} denied action/resource pair(s), ${errors.length} role error(s) (e.g. role missing)`
    : `all ${checked} action/resource pair(s) allowed across ${outputs.length} role(s)`;
  if (controls.length && !bad) {
    summary += `; ${controls.length} deny control(s) returned their expected decision on all ${denyChecked} pair(s)`;
  } else if (controls.length) {
    summary += `, ${mismatches.length} deny control mismatch(es), ${controlErrors.length} deny control(s) not run`;
    const problems = [
      ...mismatches.map((m) => `${m.control} ${m.action} on ${m.resource} returned ${m.decision}, expected ${m.expect}`),
      ...controlErrors.map((e) => `${e.control} did not run: ${e.error.slice(0, 160)}`),
    ];
    if (problems.length) summary += `: ${problems.join('; ')}`;
  }
  const result = { exitCode: bad ? EXIT.FAIL : EXIT.PASS, summary, denies, errors, checked };
  if (controls.length) Object.assign(result, { denyControls: controls.length, denyChecked, denyMismatches: mismatches });
  return result;
}

function args(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    if (argv[i].startsWith('--')) { out[argv[i].slice(2)] = argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[++i] : true; }
  }
  return out;
}

/** One simulate call's result from the work dir: <id>.code, <id>.out.json, <id>.err. */
function readOutput(work, id) {
  const outFile = path.join(work, `${id}.out.json`);
  const errFile = path.join(work, `${id}.err`);
  const code = fs.existsSync(path.join(work, `${id}.code`)) ? fs.readFileSync(path.join(work, `${id}.code`), 'utf8').trim() : '0';
  if (code !== '0') return { error: fs.existsSync(errFile) ? fs.readFileSync(errFile, 'utf8') : `aws exit ${code}` };
  try { return { json: JSON.parse(fs.readFileSync(outFile, 'utf8')) }; } catch (e) { return { error: `unparseable aws output: ${e.message}` }; }
}

function main() {
  const [mode, ...rest] = process.argv.slice(2);
  const a = args(rest);
  try {
    if (mode === 'plan') {
      const { config } = loadChecksConfig(a.project || '.', a.config);
      const iam = config.iam;
      if (!iam) throw new CheckError('no "iam" section in .project/checks.json', EXIT.USAGE);
      const roles = planRoles(iam, a.env);
      if (!roles.length) throw new CheckError(`no iam roles configured for env "${a.env}"`, EXIT.USAGE);
      const controls = planDenyControls(config, a.env);
      const profile = a.profile || (iam.profiles || {})[a.env] || '';
      fs.mkdirSync(a.work, { recursive: true });
      const lines = [`profile\t${profile}`];
      roles.forEach((r, i) => {
        const file = path.join(a.work, `${i}.input.json`).replace(/\\/g, '/');
        fs.writeFileSync(file, JSON.stringify(cliInput(r), null, 2));
        fs.writeFileSync(path.join(a.work, `${i}.arn`), r.arn);
        lines.push(`${i}\t${r.arn}\t${file}`);
      });
      controls.forEach((c, k) => {
        const file = path.join(a.work, `d${k}.input.json`).replace(/\\/g, '/');
        fs.writeFileSync(file, JSON.stringify(cliInput(c), null, 2));
        fs.writeFileSync(path.join(a.work, `d${k}.deny.json`), JSON.stringify({ name: c.name, arn: c.arn, expect: c.expect }));
        lines.push(`d${k}\t${c.arn}\t${file}`);
      });
      process.stdout.write(lines.join('\n') + '\n');
      return;
    }
    if (mode === 'evaluate') {
      const names = fs.readdirSync(a.work);
      const ids = (re) => names.filter((f) => re.test(f)).map((f) => parseInt(f.replace(/^d/, ''), 10)).sort((x, y) => x - y);
      const outputs = ids(/^\d+\.arn$/).map((n) => ({ arn: fs.readFileSync(path.join(a.work, `${n}.arn`), 'utf8'), ...readOutput(a.work, n) }));
      const controls = ids(/^d\d+\.deny\.json$/).map((k) => ({
        ...JSON.parse(fs.readFileSync(path.join(a.work, `d${k}.deny.json`), 'utf8')),
        ...readOutput(a.work, `d${k}`),
      }));
      const result = evaluate(outputs, controls);
      finish({ check: CHECK, env: a.env, profile: a.profile || null, roles: outputs.length, ...result }, { out: a.out === true ? undefined : a.out });
      return;
    }
    throw new CheckError(`unknown mode "${mode}" (plan|evaluate)`, EXIT.USAGE);
  } catch (e) {
    const exitCode = e instanceof CheckError ? e.exitCode : EXIT.NOT_RUN;
    if (mode === 'plan') { process.stderr.write(`${e.message}\n`); process.exit(exitCode); }
    finish({ check: CHECK, exitCode, summary: e.message });
  }
}

if (require.main === module) main();

module.exports = { planRoles, planDenyControls, cliInput, evaluate };
