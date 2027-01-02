// The guard that must accept a saved plan before the not-found page change is
// applied by hand (docs/runbooks/not-found-page.md). It has to fail closed.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { checkPlan } from '../../terraform/legacy/check-404-plan.mjs';

const script = fileURLToPath(new URL('../../terraform/legacy/check-404-plan.mjs', import.meta.url));
const rule = (code, path) => [{ error_caching_min_ttl: 0, error_code: 404, response_code: code, response_page_path: path }];

function plan(module = 'module.static_site') {
  return {
    resource_changes: [
      { address: 'module.certificate_zone.aws_route53_zone.primary', change: { actions: ['no-op'], before: {}, after: {} } },
      {
        address: `${module}.aws_cloudfront_distribution.website`,
        change: {
          actions: ['update'],
          before: { enabled: true, custom_error_response: rule(200, '/index.html') },
          after: { enabled: true, custom_error_response: rule(404, '/404.html') },
        },
      },
      {
        address: `${module}.aws_s3_bucket_website_configuration.website`,
        change: {
          actions: ['update'],
          before: { error_document: [{ key: 'index.html' }] },
          after: { error_document: [{ key: '404.html' }] },
        },
      },
    ],
  };
}

function undone(p) {
  for (const { change } of p.resource_changes) [change.before, change.after] = [change.after, change.before];
  return p;
}

test('accepts exactly the expected change, and its undo', () => {
  assert.deepEqual(checkPlan(plan(), 'prod', 'apply'), []);
  assert.deepEqual(checkPlan(plan('module.staging_static_site'), 'staging', 'apply'), []);
  assert.deepEqual(checkPlan(undone(plan()), 'prod', 'undo'), []);
});

test('refuses the wrong environment or direction', () => {
  assert.notDeepEqual(checkPlan(plan(), 'staging', 'apply'), []);
  assert.notDeepEqual(checkPlan(plan(), 'prod', 'undo'), []);
  assert.match(checkPlan(plan(), 'production', 'apply')[0], /usage/);
  assert.match(checkPlan(plan(), 'prod', undefined)[0], /usage/);
});

test('refuses any other resource, deletion, replacement or extra field', () => {
  for (const actions of [['delete'], ['create'], ['update'], ['delete', 'create']]) {
    const p = plan();
    p.resource_changes[0].change.actions = actions;
    assert.match(checkPlan(p, 'prod', 'apply').join(), /unexpected .*aws_route53_zone/);
  }
  const replaced = plan();
  replaced.resource_changes[1].change.actions = ['delete', 'create'];
  assert.match(checkPlan(replaced, 'prod', 'apply').join(), /expected update/);

  const extra = plan();
  extra.resource_changes[1].change.after.enabled = false;
  assert.match(checkPlan(extra, 'prod', 'apply').join(), /also changes enabled/);

  const secondRule = plan();
  secondRule.resource_changes[1].change.before.custom_error_response.push({ error_code: 403 });
  assert.match(checkPlan(secondRule, 'prod', 'apply').join(), /expected starting value/);
});

test('refuses a partial, empty or unreadable plan', () => {
  const partial = plan();
  partial.resource_changes.pop();
  assert.match(checkPlan(partial, 'prod', 'apply').join(), /missing update/);
  assert.equal(checkPlan({ resource_changes: [] }, 'prod', 'apply').length, 2);
  for (const input of ['', '{}', 'null', 'not json']) {
    assert.equal(spawnSync(process.execPath, [script, 'prod', 'apply'], { input }).status, 1, input);
  }
  const ok = spawnSync(process.execPath, [script, 'prod', 'apply'], { input: JSON.stringify(plan()) });
  assert.equal(ok.status, 0);
});
