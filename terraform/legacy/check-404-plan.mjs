// Refuses a saved plan for the not-found page change (B-REL-02) unless it does
// exactly that and nothing else. Steps: docs/runbooks/not-found-page.md.
//   terraform show -json <plan> | node check-404-plan.mjs <staging|prod> <apply|undo>
import { readFileSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import { pathToFileURL } from 'node:url';

const MODULES = { staging: 'module.staging_static_site', prod: 'module.static_site' };
const OLD = { response_code: 200, response_page_path: '/index.html', key: 'index.html' };
const NEW = { response_code: 404, response_page_path: '/404.html', key: '404.html' };

// Returns a list of problems; an empty list means the plan is the expected one.
export function checkPlan(plan, env, direction) {
  const module = Object.hasOwn(MODULES, env) ? MODULES[env] : null;
  if (!module || !['apply', 'undo'].includes(direction)) {
    return ['usage: check-404-plan.mjs <staging|prod> <apply|undo>'];
  }
  if (!Array.isArray(plan?.resource_changes)) return ['not a Terraform plan in JSON form'];
  const [from, to] = direction === 'apply' ? [OLD, NEW] : [NEW, OLD];
  const errorPage = (v) => [{
    error_caching_min_ttl: 0, error_code: 404,
    response_code: v.response_code, response_page_path: v.response_page_path,
  }];
  const expected = {
    [`${module}.aws_cloudfront_distribution.website`]: ['custom_error_response', errorPage(from), errorPage(to)],
    [`${module}.aws_s3_bucket_website_configuration.website`]: ['error_document', [{ key: from.key }], [{ key: to.key }]],
  };

  const problems = [];
  const seen = new Set();
  for (const { address, change } of plan.resource_changes) {
    const actions = change.actions.join('+');
    if (actions === 'no-op' || actions === 'read') continue;
    if (!expected[address]) { problems.push(`unexpected ${actions}: ${address}`); continue; }
    seen.add(address);
    if (actions !== 'update') { problems.push(`${address}: ${actions}, expected update`); continue; }
    const [field, before, after] = expected[address];
    if (!isDeepStrictEqual(change.before[field], before)) problems.push(`${address}: ${field} is not at the expected starting value`);
    if (!isDeepStrictEqual(change.after[field], after)) problems.push(`${address}: ${field} does not end at the expected value`);
    for (const k of new Set([...Object.keys(change.before), ...Object.keys(change.after)])) {
      if (k !== field && !isDeepStrictEqual(change.before[k], change.after[k])) problems.push(`${address}: also changes ${k}`);
    }
  }
  for (const a of Object.keys(expected)) if (!seen.has(a)) problems.push(`missing update: ${a}`);
  return problems;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  let plan = null;
  try { plan = JSON.parse(readFileSync(0, 'utf8')); } catch { /* reported by checkPlan */ }
  const problems = checkPlan(plan, process.argv[2], process.argv[3]);
  for (const p of problems) console.error(`STOP: ${p}`);
  if (problems.length) process.exit(1);
  console.log('OK: this plan changes only the not-found page setting.');
}
