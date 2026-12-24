# Verification Checks

The catalogue the verifier (`agents/verifier.md`) runs before sign-off (contracts C5, C6). Scripts live in `.claude/scripts/checks/`;
each one is run, never read. Every check prints one JSON line on stdout
(`{"ok", "check", "status", "summary", "exitCode", ...}`), writes `<out>/<check>.json` with `--out`, and exits
**0 pass / 1 fail / 2 usage / 3 not run** (tool, credentials or input missing). Exit 3 is never a pass: the verifier
records it as `fail` with `not run: <reason>` and does not sign off on a required check that did not run; an advisory
check that did not run is recorded `not-run` ("Sign-off record" below).

## Catalogue

| Check | Catches (incident) | CLI |
|---|---|---|
| `ux-sweep.js` | CSS answered with an HTML page on nested routes (unnoticed ~3 weeks); "Sign in" in the header while signed in; mobile overflow; console errors; serious/critical a11y; unintended visual change | `node ux-sweep.js --project <dir> --env <env> [--routes a,b] [--auth a,b] [--viewports phone] [--base-url u] [--out d] [--baseline d] [--update-baseline]` |
| `env-leak-scan.js` | staging built with the dev Cognito pool and dev Stripe price IDs | `node env-leak-scan.js --project <dir> [--env staging] [--path <file\|dir\|url> ...] [--out d]` |
| `handler-import-smoke.py` | release zips missing modules (every handler failed import) | `python handler-import-smoke.py --project <dir> [--env <env>] [--artifact zip\|dir] [--handler m.f ...] [--layer z ...] [--env-var K=V] [--docker-image img] [--out d]` |
| `iam-simulate.sh` | missing IAM grants only found live | `bash iam-simulate.sh --project <dir> --env <env> [--profile p] [--out d]` |
| `sibling-sweep.js` | fixes that patched one instance and missed its siblings | `node sibling-sweep.js --repo O/R --pr N [--force]` or `--body-file f [--title t --branch b]` |
| `tests-first.js` | implementation landing before its tests | `node tests-first.js --repo O/R --pr N` or `--range base..head` |
| `signoff-read.js` | Done or prod promotion without a verifier PASS | `node signoff-read.js <project-dir> <pr> [--sha s]`, or `<project-dir> release --sha <release sha>` for a release record → the record's front matter as JSON; 0 PASS, 1 FAIL/missing/invalid |
| `mutation-diff.js` | tests that pass whatever the code does | `node mutation-diff.js --project <dir> [--base origin/main] [--max-survivors n] [--tool auto\|stryker\|mutmut] [--dry-run]` |
| `release-data-steps.js` | a release that ships a build ahead of a migration, backfill or seed nobody listed (2026-11-24 prod outage: the migrate line was typed on the release card and left out) | `node release-data-steps.js --repo <dir> --from <last released ref> --to <release ref> [--format json\|md] [--config f] [--out d]` → the `migration`, `backfill`, `seed` and `schema` files changed in the range (`hasDataSteps`, `steps`, `counts`). It lists; it does not pass or fail: **exit 0 means it ran** (steps or none), 2 usage or unusable config, 3 git failed or a ref did not resolve, and on 2 or 3 it prints `Data steps: NOT COMPUTED (...)`, which is never "none". Which paths count: the defaults plus `dataSteps.globs` in `.project/checks.json`, read from the commit range, not the working tree (`--help`). A summary line that ends ` (caveats: N; see below)` (JSON `clean: false`) is never quoted alone |
| `standards-check.js` | workflows and Terraform drifting from the fleet engineering standards (unfiltered triggers, no timeouts, static AWS keys, local state, committed tfstate) | `node standards-check.js --repo <dir> [--ref origin/main] [--allowlist f] [--format json\|summary] [--out d]` → `{repo, checked_at, results: [{id, status, evidence}]}`; 0 no fail, 1 a fail. Rule ids in `docs/standards/`; run at project-session open and weekly by fleet-standards (fleet-improve reads its page document), not by the verifier |

All take `--help`. The Node checks default `--project` to the git toplevel of the current directory. GitHub access is `gh api` REST only (GraphQL is blocked in cloud sessions, [[github-api]]).
`ux-sweep` needs Playwright; everything else is dependency-free (Node 20.12+, Python 3.9+ stdlib, bash, AWS CLI v2
for `iam-simulate`, the project's own Stryker/mutmut for `mutation-diff`).

**What the automated checks do not catch:** visual craft (a dark logo on a dark header passes axe, because axe does not
check image contrast). The verifier scores the `ux-sweep` screenshots against [[ux-rubric]]; the rubric's
hard-fails block sign-off, and its scores are advisory.

## When each check is required

| Change | Required checks | Sign-off key |
|---|---|---|
| UI change (any rendered page, CSS, copy, header/nav, auth-dependent UI) | `ux-sweep` on the staging URL serving the merge commit (or a PR preview URL where the project deploys one), all routes the change can reach, every auth state, both viewports; plus the rubric pass | `checks.ux-sweep` |
| Deployable (Lambda, infra, frontend build) promoted to an env | release smoke = `handler-import-smoke` on the exact release artifact + `iam-simulate` for that env + `env-leak-scan` for that env's build output, tfvars and served URLs + the two read-backs below (the data store is at the version the build needs; the environment serves the commit) | `checks.release-smoke` |
| Fix PR (branch `fix/`, `hotfix/`, `defect/`, `bug/`, or a title starting fix, hotfix, defect, bug) | `sibling-sweep`, run by the code reviewer before merge | part of `result` |
| TDD task | `tests-first`, run by the code reviewer before merge | `checks.tests-first` |
| Changed logic | `mutation-diff`, **advisory** for now: survivors are listed in the verification note, not blocking, until the PM promotes it per project by setting `mutation.blocking: true` | `checks.mutation-diff` (in `result` when blocking) |

Nested routes must be in `ux.routes` (e.g. `/billing/cancel`, not just `/`); the CSS incident only showed below the
root. A storageState file for a signed-in route must be real: re-record it when it expires, or use a `loginScript`
that reads credentials from env vars, never from `checks.json`.

**Release smoke read-backs (owner rule FL-31, after the 2026-11-24 prod outage: "we should never rely on an LLM to catch
something deterministic like a migration script").** Two release-smoke sub-checks have no fleet script yet. Each is
decided by a reading a machine wrote (a command's output or a pipeline run record), quoted in the record with its
command or run id. A deployment-log line or the agent's memory of the deploy decides neither. A project names its
readings in `.project/checks.json` under `readBacks`, one command per environment; DevOps adds them.

- **The environment serves the commit** (the card's `release.commit` on a prod release; the merge commit on a per-PR
  sign-off). Take the first reading that exists:
  1. `readBacks.servedCommit.<env>`: the project's version endpoint or build manifest, or the deployed image tag or
     artifact digest read from the environment.
  2. Not named yet: any of those four that you can read yourself, with the command quoted.
  3. A root that deploys no build artifact (a Terraform-only root, a static site with no manifest): the pipeline's own
     run record for that release, read from the API: the latest successful apply run of that root and environment is
     the run for `<sha>` (`gh run list --workflow <release workflow> --json databaseId,conclusion,headBranch,headSha,displayTitle,createdAt`;
     on the release-request pipeline its branch is `release/<env>/<sha>` and its title names the root, on a dispatch
     workflow `headSha` is `<sha>`). Quote the run id. The hand-written deployment log is never this reading.

  A reading that shows another commit: `fail`, `environment not at <sha>`. No reading could be taken:
  `not run: served commit not read: <reason>`, which asks for a reading to be named, not for a redeploy.
- **The data store is at the version the build needs.** First list the range's data steps:
  `node release-data-steps.js --repo <dir> --from <last released sha> --to <sha> --format json` (`<last released sha>`
  as [[cloud-releases]] check 6 defines it; for a per-PR sign-off the range is the merge commit's parent to the merge
  commit). Exit 0 with `hasDataSteps: false` and `clean: true` (the md summary line is exactly
  `Data steps in <from7>..<to7>: none`), in a project that names no `readBacks.dataStore`: `n/a`, quoting that line.
  Any other exit, or `Data steps: NOT COMPUTED`: `not run` (it is never "none").
  **The caveats rule.** The summary line may be quoted alone only when it has no caveats suffix (`clean: true`). When
  the script set something aside, or the config changed the matching, the line ends ` (caveats: N; see below)` and the
  JSON has `clean: false` (`clean` is true only with zero caveats). Such a line, `none (caveats: N; see below)` included, is never treated as "no data steps":
  quote the full output, and answer each caveat line (every line counted in N) in one line, in the place the row is
  written: the verifier's sign-off record, the generated data-steps block of a release card, or DevOps's
  deployment-log entry. Whoever reads the row then reads the answers. Who may answer depends on the caveat the script printed:
  - `N path(s) under test directories not counted`: whoever writes the row (the verifier in its record; DevOps in the
    output it hands the PM for a release card). The line quotes each excluded path and confirms it is a test file.
  - Every other caveat: the verifier only, in its own sign-off record, never the agent that wrote the release card.
    DevOps's and the PM's lines on a card are input to the verifier, not the answer; a card quotes the verifier's line
    from the record. The line says why the listing is still complete:
    - `N path(s) ignored by dataSteps.ignore not counted`: what each path is and why it is not a data step.
    - `Config (...): defaults replaced by N custom glob(s)`, and `N path(s) matching the default globs not counted
      (defaults replaced)`: why the project replaced the defaults, and that none of the paths not counted is a data step.
    - `Config read from --config ...`: why the committed config was not the one read.
    - `Warning: ...` (the config differs between the two ends of the range, a glob that matches no file, `--from` not
      an ancestor of `--to`, a rename git could not follow): what the warning is about and why it hides no step, or the
      rerun that removed it.

  A line the script prints under `Note:` is information and needs no answer; every line counted in N does. A path
  that turns out to be a data step is never answered away: the config is corrected in a commit (the path added to
  `dataSteps.globs`, or the `ignore` pattern that hides it removed) and the script is run on a range that holds that
  commit. A per-PR record, whose range is fixed, cannot be rerun that way: its row stays `not run` and the correction
  is filed (`Task to file:`, below).

  **What the row reads when the line had caveats.** A caveat left unanswered makes the row `not run`. A caveat of the
  second kind is unanswered until the verifier's record carries its line, so on a release the row is `not run` until
  the release verification ([[cloud-releases]] Prod step 2), which runs the script over the same range, has answered
  it: that record is the way forward, and nothing else is. A caveat nobody can answer stays `not run` and is reported
  to the PM as a blocker, which is what `not run` already means here (below). With every caveat answered and no step listed (the line reads
  `none (caveats: N; see below)`), in a project that names no `readBacks.dataStore`, the row reads
  `n/a (caveats answered: N)`, with each excluded path and its answer on the lines directly under it. It is never
  written as the bare `n/a` of a clean `none`, and the agent doing the release reaches it on its own answers only when
  every caveat is a test-directory exclusion. The row is body text of the record or the card, which no script parses;
  `checks.release-smoke` in the front matter still takes only `pass`, `fail` or `n/a` (`signoff-read.js`).
  With steps listed, or in a project that names a check, take the first reading that exists:
  1. `readBacks.dataStore.<env>`: the project's read-only data-store check. A migration head is one form (the head
     inside the deployed commit equals the target's applied head: Alembic `alembic heads` at `<sha>` against
     `alembic current`, or a read of `alembic_version`). A store with no version table (a DynamoDB-style backfill, a
     seed) uses the step's own applied-record: the marker item, row count or completion line the backfill or seed
     script documents. A project that names a check runs it on every release smoke, data steps in the range or not.
  2. Not named yet, or no session can reach the store (a private database): the applying run's own record. For every
     step the script lists, quote output of the applying run that names that step (its revision id or file path) and
     the target environment, with the run id: the pipeline run's log (`gh run view <id> --log`), the task's
     CloudWatch log, or a local task's `result`, which counts only from a task that is `done` and quotes the output
     of its own read step. A run that exited 0 but whose output names no listed step, or another environment, is
     `fail`. Record the row as `pass (interim: applying run <id>; no named check)`.

  A listed step with no applying run, or a reading that differs: `fail`. The step was not applied, which is the outage
  this read-back exists for, and the fix is to apply it through the release. `not run: <reason>` is only for a
  reading that could not be taken at all or is not established yet (the script did not run; a caveat was left
  unanswered; the run record or its log is unreadable). A `schema`
  row has no step of its own: the migration beside it in the range applies it, and one with no migration beside it is
  named in the record with what applies it, or is a listed step with no applying run. In the same way a `seed` row (or
  any data file) that a listed migration loads is covered by that migration's applying run: the migration, or a module
  it imports, names the file (`git grep -n <file name> <sha>` prints the referencing line; quote it). A seed file
  that no listed migration loads needs its own applying run.

**Who acts when a read-back is `not run`, or passed only on the interim reading.** The record carries a
`Task to file:` line with the owner and the row's text: `DEVOPS`, "add `readBacks.<servedCommit|dataStore>.<env>` to
`.project/checks.json`"; or the Data Engineer, "make `<script>` write its applied-record", for a backfill or seed that
documents none, "add `<path>` to `dataSteps.globs`", for an excluded path that is a data step, or "say what `<path or config change>` is and why it hides no data step", for a caveat the verifier could not answer. The PM adds the row to `.project/TODO.md` when it commits the record and dispatches the owner (PM skill, Prod
Deploy), on a PASS as well as a FAIL. So the first data-step release of a project that has named nothing goes through
on the applying run's record, with the row filed; nothing waits on a file nobody has written. A later interim pass
checks that the row is there (`grep -n readBacks .project/TODO.md`), says so in the record, and repeats the line when
it is not.

**The interim reading expires.** While a project names no `readBacks.dataStore` for an environment, the applying-run
reading passes for 30 days from the first record that used it there
(`git log --format=%cs --diff-filter=A -S'interim: applying run' -- .project/verification | tail -1`), or until the
project's pipeline has the data step, whichever comes first. After that the row is `not run: no named data-store
check`, with the same task line. A project that has named its check and cannot reach the store from a session keeps
reading 2: its applying run ends with the named command, and that output is what is quoted.

`not run` is the state the top of this page defines: never a pass, and `checks.release-smoke` stays `fail` in the
front matter. After an apply that itself succeeded, a `not run` read-back is a failed sign-off with a filed task,
reported to the PM at once; it is not by itself a reason to redeploy or roll back. A read-back that differs is. The
pipeline step that applies data steps and the gate that refuses a release whose data store is behind are platform's
(queue Q-110).

## `.project/checks.json`

One file per project, committed. Every section is optional; a check whose section is missing exits 2 or 3.

```jsonc
{
  "ux": {
    "baseUrls": { "dev": "https://dev.gencast.app", "staging": "https://staging.gencast.app", "prod": "https://gencast.app" },
    "routes": [
      "/", "/privacy.html", "/billing/cancel",
      { "path": "/?episodes=drafts", "name": "drafts", "auth": ["signed-in"], "readySelector": "main",
        "expect": { "signed-in": { "mustSee": ["text=Drafts"] } } },
      { "path": "/missing/page", "name": "not-found", "expectStatus": 404 }
    ],
    "authStates": {
      "anon": { "mustNotSee": ["header >> text=Sign out"] },
      "signed-in": { "loginScript": "e2e/support/ux-login.js",          // or "storageState": ".auth/{env}.json"
                     "mustNotSee": ["header >> text=Sign in"] }
    },
    "viewports": [{ "name": "phone", "width": 390, "height": 844 }, { "name": "desktop", "width": 1440, "height": 900 }],
    "baselineDir": ".project/ux-baseline/{env}", "pixelThreshold": 0.01,
    "ignoreConsole": ["Download the React DevTools"], "ignoreAssets": { "*": ["googletagmanager"], "staging": ["/legal-facts\\.js$"] }, "axeIgnore": [],
    // ignoreConsole and ignoreAssets: a flat list applies to every env; an object keyed by env ("*" = every env) scopes
    // a pattern to one env. A console error is ignored when its text or its location URL matches ignoreConsole, or
    // when it is Chrome's "Failed to load resource ... 404" line (the URL is only in its location) and that URL
    // matches ignoreAssets. A console.error() raised by a script matching ignoreAssets is still reported.
    "mask": ["[data-testid=clock]"], "settleMs": 500
  },
  "envLeak": {
    "envs": {
      "dev":     { "ids": ["us-east-1_ENpFrqcKJ", "2453sb9e1raq01pah84lkeg49a", "price_devCreator..."] },
      "staging": { "ids": ["us-east-1_STGxxxxxx", "price_1UMTUdLvjHqbL9tvVfI4tftj"], "allow": [] },
      "prod":    { "ids": ["us-east-1_PRDxxxxxx"] }
    },
    "paths": {
      "staging": ["web/dist-staging/", "backend/terraform/envs/staging/terraform.tfvars", "https://staging.gencast.app/"]
    },
    "shapes": [{ "name": "cognito-pool", "regex": "us-east-1_[A-Za-z0-9]{9}\\b" }, { "name": "stripe-price", "regex": "price_[A-Za-z0-9]{24}" }]
  },
  "handlers": {
    "artifact": "backend/dist/lambda.zip", "layers": ["backend/dist/deps-layer.zip"],
    "fromTerraform": ["backend/terraform/modules/**/*.tf"],
    "env": { "TABLE_NAME": "smoke" }, "dockerImage": "public.ecr.aws/lambda/python:3.12"
  },
  "iam": {
    "profiles": { "dev": "gencast-dev", "staging": "gencast-staging" },
    "accounts": { "dev": "111111111111", "staging": "222222222222" },
    "roles": [
      { "arn": "arn:aws:iam::{account}:role/gencast-{env}-submissions",
        "actions": ["dynamodb:PutItem", "states:StartExecution"],
        "resources": ["arn:aws:dynamodb:us-east-1:{account}:table/gencast-{env}-submissions"] }
    ]
  },
  "testsFirst": { "testGlobs": ["**/tests/**", "e2e/**"], "implGlobs": ["**/*.{py,js,ts,tsx}"], "ignoreGlobs": ["**/*.md"] },
  "mutation": { "maxSurvivors": 0, "countNoCoverage": true, "blocking": false, "stryker": { "command": null }, "mutmut": { "command": null, "roots": [], "usePatchFile": false, "patchMaxLines": 400 } },
  "dataSteps": { "globs": ["ops/data-fixes/**"], "ignore": ["docs/**"] },
  "readBacks": {
    "servedCommit": { "staging": "curl -fsS <staging version endpoint or manifest url>", "prod": "curl -fsS <prod version endpoint or manifest url>" },
    "dataStore":    { "staging": "<read-only command that prints the applied version or applied-record>", "prod": "<the same for prod>" }
  }
}
```

`handlers` is an object, a list of them (several artifacts), or `null` / `"none"` for a project with nothing to import; the check treats `"none"` exactly like `null`.

`dataSteps` is read by `release-data-steps.js` from `.project/checks.json` in the commit range itself (at `--to` and at `--from`), never from the working tree; `--config <file>` is an explicit override. `globs` add to the script's defaults, which already match runner-style names, so list only patterns the defaults miss (`--help` prints the defaults; a glob that matches no file at `--to` and no path changed in the range is a warning, which puts a caveat on that summary line); `replaceDefaults: true` replaces the defaults; `ignore` removes paths, and every ignored path is reported. The script's usage text (`--help`) is the reference for the defaults and the output. `readBacks` is read by the verifier and DevOps, by no script yet: one command per environment for each release-smoke read-back (When each check is required, below the table). The Data Engineer adds a project's patterns to `dataSteps.globs`, in the PR that adds the file they match; DevOps adds and maintains `readBacks`.
`ux.networkHosts` (optional, list of host names) names the extra hosts a sweep reaches besides `baseUrls`, such as a Cognito hosted-UI domain; a cloud environment must allow them (`docs/cloud-environment.md`), and ux-sweep itself ignores the key.
Notes: an id listed under two envs is shared and never flagged; `shapes` also flags an identifier-shaped value that is in
no env's list (an incomplete list cannot hide a leak). URLs in `envLeak.paths` are fetched, and an HTML page's
same-origin scripts and stylesheets are fetched too (Vite inlines env config into the JS bundle).
`handler-import-smoke` hides the host's site-packages, so a dependency installed locally but missing from the zip
fails; `runtimeProvided` (default boto3, botocore, s3transfer, jmespath, dateutil, urllib3, six) resolves from the host.
Linux-only native wheels make a local import on Windows/macOS inconclusive (exit 3): use `dockerImage` or run on Linux.
With `dockerImage` / `--docker-image` the check runs `docker info` first; if that fails (no daemon, no docker binary) the bundle is `not run (no Docker)`, exit 3. Once it succeeds, a probe that dies inside the image is a failure (exit 1), whatever it printed.
With a `handlers` list, an import failure in any bundle is exit 1 even when another bundle could not run; bundles that could not run are listed under `notRun` in the JSON, and exit 3 is given only when nothing failed.
`HANDLER_SMOKE_DOCKER` replaces the docker command (a binary path or a JSON argv array). It exists for the check's own tests: when it is set and a bundle uses Docker, the JSON carries `dockerCommand` and the summary ends `(docker command overridden by HANDLER_SMOKE_DOCKER)`. **A record that carries it is not release evidence.**
**A check that cannot complete natively (Linux-only native wheels on a Windows host, mutmut on Windows) runs through `run-in-linux.sh -- <check> [args]` (pinned Linux image, repo mounted read-only, no network unless `--network`; `--help` has the flags) and the sign-off note says so. A check that could not run is never recorded as passed.**
Run `run-in-linux.sh` in a cloud session or on a GitHub runner. On Eric's Mac it reports not run (exit 3): Docker there runs the Colima profile `runner`, which shares almost no folders, apparently on purpose, so do not widen its sharing for this script.
Exit 3 from `run-in-linux.sh` means not run, and it also covers a failed setup: docker exit 125/126/127 or a kill, a failing `--pre`, a failed copy into `/work`, a mounted folder that arrived empty or incomplete (the host lists every file first, and the container compares names and sizes before the check runs; `lib/mount-manifest.js`) (stderr says `run-in-linux: ... setup failed`). Only the check's own 0/1/2/3 pass through. Mount rule (decided in one node helper, `lib/mount-rules.js`, on canonical paths: on Windows the MSYS spellings are converted in JS after `.`, `..` and repeated slashes are resolved, so `/c/...`, `/cygdrive/c/...`, `/proc/cygdrive/c/...`, `/c/../c/...` and `C:\...` compare as one; if the home directory cannot be established the helper fails closed with exit 3 and nothing runs): a `--mount` source or `--out` target is accepted only if it is (i) the target repo or inside it, (ii) inside the OS temp directory tree (`TMPDIR`, `TEMP`, `TMP`) or (iii) outside the home directory and not a drive or filesystem root. Refused outright (exit 2): any UNC, `//host/share` or `\\?\` form, the Docker socket and named pipe, a drive or filesystem root (including the MSYS root `/`, the Git install folder), the home directory or an ancestor of it, `~/.aws ~/.ssh ~/.gnupg ~/.docker ~/.config` (and below) `~/.kube ~/.azure ~/.terraform.d ~/.claude`, `%APPDATA%`, and `%LOCALAPPDATA%` outside the temp tree. The same refusals apply to `--repo` (a real repo elsewhere under home is allowed, but a `--repo` under home and outside the temp tree must be a git work tree: a `.git` directory or file at the given path). The credential-folder refusal applies to the path as given and to what it resolves to, so a named folder that is a symlink or junction elsewhere is refused as `--mount`, `--repo` and `--out`, and so is its target reached through the link. The runner's own `scripts/checks` mount and a worktree's shared `.git` folder are exempt and read-only.
`handler-import-smoke --env <env>` is accepted like the other release-smoke checks and recorded as `env` in the JSON summary; it selects nothing (the artifact is already built for one env) and sets no import variables (use `--env-var K=V`). Abbreviated flags are rejected (exit 2).
`iam-simulate` needs `iam:SimulatePrincipalPolicy` for the caller; it fails on `implicitDeny`, `explicitDeny`, or a role
that does not exist. An expected-deny control is a top-level `checks.json` key matching `^_.*Denied$` with the same
`roles` shape plus `expect` (entry, else block, else `implicitDeny`; `explicitDeny` allowed): it runs after the `iam`
pairs and fails the run (exit 1, naming `<key>[<index>]`) when a decision differs from its `expect`.
**Cloud-host fallback (R-gencast-20261203-1).** When `iam-simulate` or `handler-import-smoke` reports `not_run` on a cloud host (no AWS profile, or Linux-only wheels it cannot import) and the project has a `run/verify-evidence/<env>/<release sha>` request-branch path (GenCast: `docs/runbooks/verify-evidence.md`), the verifier pushes that branch and cites the run's job annotations as the evidence, instead of failing on an evidence gap. The row then takes that run's own result for the check at the release sha and names the run id: `pass` only when the annotations show the check passed on that sha, `fail` when they show it failed, and `not run: <reason>` when there is no run, the run was cancelled or failed in setup, it ran on another sha, or the annotation is missing. A project with no such path keeps the existing behaviour: `not run: <reason>`, never `pass`.
`mutation-diff` uses the project's Stryker/mutmut install; mutmut does not run on native Windows.
`mutation-diff` on mutmut reports pass only when mutmut exited 0 (a clean finish), at least one mutant on a changed file was judged and none survived and none was left unjudged. Judged means a `mutmut results` entry that names a changed file with a terminal status: `killed` (or caught by the type checker), `survived` or `no tests` (a survivor unless `countNoCoverage` is false). The run's own progress count (`🎉 n`) is never evidence, with the default command or a custom one (including `{files}`), and a class-method name (`calc.xǁCalcǁsub__mutmut_1`) is read like any other. On a changed file, `not checked`, `skipped`, `timeout`, `suspicious`, `interrupted`, an unknown status or an unparsable line is not run. The judgement is per changed file, not per changed line or function. A result belongs to a changed file only on an EXACT module match: its module (3.x dotted name) or file path (2.x) equals the changed file's path relative to a source root, which is the repo root, `src/`, or a directory listed in `mutation.mutmut.roots` (repo-relative, e.g. `["backend"]`). No other prefix is stripped, there is no suffix or basename match (`services/b/app/main.py` never satisfies a change to `services/a/app/main.py`; root `calc.py` never satisfies `pkg.calc`), and results on unchanged files are ignored for pass and fail alike, with one exception: when the result's module (or 2.x path, after configured roots are stripped) names more than one file that exists on disk across those source roots (`x.py` or the package `x/__init__.py`, e.g. `app/x.py` and `backend/app/x.py`), it is attributed only if ALL of those files changed; otherwise it cannot be attributed and the result is not run, for a kill and for a survivor alike. With nothing judged on a changed file the result is not run. **A project whose package lives below the repo root and where mutmut runs in that directory (GenCast: `backend/...`, mutmut run for the backend package, module names like `app.x`) must set `"roots": ["backend"]`, otherwise its mutation check reports not run.** This paragraph describes the 3.x reading; mutmut 2.x is judged from `mutmut junitxml` (next paragraph), because 2.x `results` lists no killed mutants. Any other exit code, a null exit code, a failing `mutmut results`, timeouts / suspicious mutants, or zero judged mutants is not run (exit 3, the reason names the code), never a pass. Not run is never a pass.
**mutmut 2.x (supersedes claude PR 133; answers relay R-gencast-20261205-2).** `mutmut results` never lists killed mutants on 2.x, so the check also runs `mutmut junitxml --suspicious-policy error --untested-policy error` and judges from the two together: a bare `<testcase>` is killed, `bad_survived` is a survivor, and every other failure or error is unjudged (not_run): `untested` (mutmut 2.5.1's own message for a mutant that never ran; `countNoCoverage` does not apply on 2.x, an uncovered mutant is `bad_survived` there), `bad_timeout`, `ok_suspicious`. A mutant that `results` lists under `Untested/skipped` while junitxml shows it bare was skipped (for example by `mutmut_config.pre_mutation`): it is **not** a survivor and not judged. Rules:
- **0 mutants is not_run.** A junitxml with no testcase (a cache that is out of date or empty) is `not_run`, never "pass, 0 survivors". Every changed Python file (2.x and 3.x) needs at least one judged mutant of its own, else `not_run` names the file: mutmut cannot tell a file with nothing to mutate from one it never reached.
- **No false pass from a mis-spelled path.** Each `results` entry must match a junitxml testcase with the identical file string and id before anything is filtered to the changed files; `.//app/x.py`, a trailing space, another case or an unknown id is `not_run` naming the entry. The `results` text must be 2.x-shaped (hint lines, section headers, `---- file (n) ----`, id lists); an empty or foreign document is `not_run`. Where the two sources disagree the worse wins (junitxml killed, results Survived is a fail). A junitxml that cannot be read (a crash, which is what `--untested-policy error` does when mutants never ran; truncated; a comment or CDATA; a testcase count that differs from `tests=`) falls back to a reading that can only FAIL: `Survived` entries over `maxSurvivors` fail, anything else is `not_run`, and `Untested/skipped` entries are never counted as survivors or as judged.
- **Fresh cache.** Before a 2.x run the check removes `.mutmut-cache` in the project root, so the results are this run's. It removes a regular, untracked file that starts with the SQLite header and nothing else; a symlink, a git-tracked file or any other file with that name is `not_run` and mutmut is not run.
- **Exit 2** (survivors) is accepted from 2.x with the default or a custom command, and only when a survivor on a changed file is actually listed.
- **`--use-patch-file`.** With `"mutmut": {"usePatchFile": true}` (needs `mutmut[patch]` in the project) the default 2.x command is `mutmut run --paths-to-mutate <files> --no-progress --use-patch-file <patch>`, where the patch is `git diff -U0 -M <base>...HEAD` of the changed Python files, written to a temp directory and removed after. A pre-count of the added or changed lines caps it: over `patchMaxLines` (default 400), or with no added line, the run falls back to whole files and the result says so (`patchNote`, `wholeFile`). A custom `mutmut.command` may use `{files}`, `{base}` (the `--base` ref; a ref with characters outside `A-Za-z0-9._/@^~+-` is `not_run`) and `{patch}` (the patch file; implies the patch is built). When no patch is built (over the cap, no added line, or 3.x) a command that uses `{patch}` is `not_run` naming the reason; an empty string is never substituted.
- GenCast's `scripts/qa/mutmut_diff.py` stays until a merged PR is named on relay R-gencast-20261205-2. This check covers its patch-file and fresh-cache parts only; it has no cap on the mutant count, no per-line test selection and no restore of a source file left mutated (`.bak`) by an interrupted run.
**Stryker and Node `vm` e2e specs.** A spec that evaluates sliced application source inside a Node `vm` context needs the Stryker helpers in that context: Stryker's instrumenter rewrites the source to read a `__stryker__` global (and `__stryker2__`), which the `vm` sandbox does not have, so every mutant throws and is reported as killed or as a runtime error rather than judged on behaviour. GenCast's `strykerVmPrelude` (gencast PR 4354) installs those globals in the context before evaluating; copy that pattern, or the Stryker run measures the sandbox, not the tests.
`mutation-diff` hands Stryker only the lines the PR added or changed: it reads `git diff -U0 -M <base>...HEAD` and passes
`--mutate <file>:<start>-<end>` per merged hunk (Stryker's documented `file:startLine[:startColumn]-endLine[:endColumn]` range;
columns are optional). Hunks are read as a state machine (file headers only between hunks, body lines counted from the `@@`
header), so a changed line that looks like a diff header cannot hide later hunks. A file new in the PR goes whole; deleted-only
hunks, pure renames and mode-only changes give no range (nothing to mutate); a renamed file with edits is keyed by its new path.
Stryker mutates only nodes that lie wholly inside one range, so a statement that spans a hunk edge but is not wholly in it is not
mutated. When the joined patterns for one run would pass 6,000 characters, the files with the most ranges fall back to
whole-file mutation and are listed in `wholeFileFallback` in the result. Stryker runs as `node <project's stryker bin> run ...`
with an argument array and no shell (the `command` in the result is a display string). Names come from
`git diff -z --name-only` (unquoted); the patch read pins its header shape (`--src-prefix=a/ --dst-prefix=b/`, `diff.noprefix` and
`diff.mnemonicPrefix` off, no ext-diff/textconv/color) and consumes each hunk's declared line counts even for a file whose quoted
path it does not parse, so no file's body text can be read as a header. Names with brackets, braces, `*`, `?` or `+` are passed
glob-escaped as bracket classes (`app/[id]/page.js` -> `app/[[]id[]]/page.js:3-9`, verified against minimatch, which Stryker uses).
A changed JS/TS path with a comma, quote, backslash, control character, a leading `-` or `!`, or an extglob opener (`+(`, `@(`,
`!(`, `?(`, `*(`) cannot be a literal `--mutate` pattern, so the check ends as not run (exit 3), naming the file; git quotes
names with quotes, backslashes and control characters, so those are always refused, never dropped. Not expressible as
ranges, so unchanged: Python files (mutmut mutates whole modules, results filtered to the changed modules) and a custom
`mutation.stryker.command`, whose `{files}` stays whole files; both still run through a shell, so a changed path a shell would
interpret (`$ \` " ' ; & | < > ( ) { } [ ] * ? ! #`, whitespace, comma, leading `-`) makes them not run.
A project with no mutation tool declares it with `"mutation": { "exempt": { "reason": "<why>" } }` in `.project/checks.json`;
the check then reports `status: "exempt"`, `applicable: false`, `exempt: <reason>` in `summary` (exit 0, like sibling-sweep's not
applicable). The key is never a default; a missing or empty reason, `blocking: true`, or a configured tool is a usage error
(exit 2). A tool is configured by a `stryker`/`mutmut` `command`, a `stryker.conf.*`, `stryker.config.*` (or dotted) file, a
`stryker` key or an `@stryker-mutator/*` or `mutmut` dependency in `package.json`, or `mutmut` in `pyproject.toml`,
`setup.cfg`, `requirements*.txt` (incl. `[mutmut]` / `[tool.mutmut]`) or `mutmut_config.py`. In the sign-off record an exempt
mutation-diff is `n/a` with the reason quoted in the note, never `pass`.

## Install (ux-sweep only)

`scripts/checks/package.json` + `package-lock.json` pin Playwright, @axe-core/playwright, pixelmatch and pngjs.
No global install, no admin rights; the browser goes to the user's Playwright cache:

```bash
npm ci --prefix .claude/scripts/checks
npx --prefix .claude/scripts/checks playwright install chromium
```

If they are absent, `ux-sweep` tries the project's own `playwright` / `@playwright/test`; failing both, it exits 3.
Tests: `cd .claude/scripts/checks && node --test "test/*.test.js" && python -m unittest discover -s test -p "test_*.py"`
(the browser smoke test skips when Chromium is not installed).

## Sign-off record

The canonical record is `.project/verification/<PR>.md`, written by the verifier and committed by the PM with the
`signed_off`/`blocked` ledger event it writes from the result (contract C4). It starts with this front matter:

```yaml
---
verify: signoff
result: PASS            # or FAIL
pr: 123
sha: <merge commit sha verified>
env: https://staging.example.com
checks: {ux-sweep: pass, release-smoke: n/a, tests-first: pass, mutation-diff: n/a}   # pass | fail | n/a | not-run
verified_at: 2026-10-21T12:00:00Z   # date -u +%Y-%m-%dT%H:%M:%SZ
comment: <PR comment url | refused: <reason>>
---
```

- **Check values.** `pass`; `fail`; `n/a` (the check does not apply to this change, or the project is exempt from it);
  `not-run` (an advisory check that applied but did not finish: over its mutant or size cap, a red baseline, out of
  its time box). `not-run` is only for an advisory check; `signoff-read.js` refuses it on a required one. Never write
  `n/a` for a check that applied and did not run (GenCast B-614, 2026-12-13: an advisory mutation-diff over its cap
  was recorded `n/a`, which reads as "does not apply").
- `result: PASS` only when every required check passed and no rubric hard-fail fired. A required check that did not run is `fail`.
  `mutation-diff` is required only when `.project/checks.json` sets `mutation.blocking: true`; while advisory, its
  `fail` (survivors) or `not-run` stays in `checks` and the table but does not decide `result`, and `signoff-read.js`
  accepts PASS beside it (older records wrote an advisory not run as `fail`; both stay valid) (gencast week of 2026-12-02: four PRs sat at FAIL with every AC passing, and verifiers spent
  about 200 minutes over 14 runs trying to finish an advisory check on a shared 4-core host).
- Readers (PM Done, devops prod promotion, code reviewer) use `signoff-read.js <project> <pr> [--sha s]` (or `<project> release --sha <sha>`), never a commit status. A record with `result: PASS` beside a `fail` check is invalid, except an advisory `mutation-diff` (above).
- **Release record (2026-11-12, relay R-gencast-20261110-2).** For a prod release the PM may dispatch the verifier once on
  the release commit ([[cloud-releases]] Prod step 2; `agents/verifier.md` Release verification) to cover in-scope PRs
  that have no PASS record of their own. The verifier derives the in-scope list itself from the commit range, confirms
  staging serves `<sha>`, and writes `.project/verification/release-<first 8 of sha>.md` with the same front matter plus
  `covers`: `pr: release`, `sha: <sha>`, `covers: [<PR>, <PR>, ...]`. Read it with
  `signoff-read.js <project> release --sha <sha>`. Rules:
  - It covers a PR only when `covers` lists it (`signoff-read.js <project> release --sha <sha> --covers <PR>` exits 0
    only then). A covered PR with no AC the verifier can observe makes the record FAIL; an empty AC table never covers. A PR whose body has the line `AC: none` (code-reviewer gate 6) is tied by the Given/When/Then check under it, which the verifier observes on staging as that PR's one AC row.
    An in-scope commit that belongs to no PR is verified the same way and named in the record body. A PR with its own PASS record at an ancestor commit needs no cover.
  - For every covered PR the verifier observes that PR's ACs on staging at `<sha>`, exactly as a per-PR verification
    does, and the record carries one AC table per covered PR. A covered PR whose own record is FAIL also names the fix
    PR or the observation that clears it.
  - **The window path (platform spec `pl1-fleet-agent-access` 12.83.12 item 3; B-171).** On a project that has switched to the
    release window ([production-releases](../standards/production-releases.md) REL-01), the record of the candidate also carries `candidate: <sha>` (the
    release sha, REL-02), `soak_tier: 1|2|3` (the highest [[sprint-cadence]] Soak tier of the range; the gate's criterion
    d waits that long after the staging release) and `version: X.Y.Z` (the version the window's `tag` job pushes as
    `v<X.Y.Z>`). `signoff-read.js` refuses a record that has `candidate` without a valid `soak_tier` and `version`, or a
    `candidate` other than its `sha`, and returns the four window fields (`candidate`, `soak_tier`, `version`,
    `expected_destroys`; null when absent). `expected_destroys` is written by the gate, never by the verifier. A card-path
    release record carries none of them.
  - `ux-sweep` and `release-smoke` are always run and must be `pass` (`signoff-read.js` refuses the record otherwise).
    `tests-first`, `sibling-sweep` and `mutation-diff` run per covered PR where they apply; the record carries the worst
    result.
  - `result: PASS` only when every check passed and every AC of every covered PR passed by observation. A FAIL blocks
    the release. It never replaces the per-PR record that gates a story's Done.
- Best effort, also post a PR comment (`gh api repos/O/R/issues/$PR/comments -f body=...`) whose first line is
  `<!-- verify/signoff result=PASS sha=<sha> -->` plus a one-line summary. If refused, set `comment: refused: <reason>` and continue.
- **Commit statuses are local-only.** Cloud sessions' GitHub proxy rejects `statuses/<sha>` (403) and cannot read
  `commits/<sha>/status`. Locally (`CLAUDE_CODE_REMOTE` unset) the verifier may also post `verify/signoff`,
  `verify/ux-sweep`, `verify/release-smoke` on the merge commit (`gh api repos/O/R/statuses/$SHA -f state=... -f context=...`);
  they are informational, never a merge check, and never the record.
