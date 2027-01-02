# Runbook: unknown addresses return the not-found page (B-REL-02 a)

Nothing here runs without the owner's go-ahead, and production needs its own yes.

**Today:** CloudFront answers any address it cannot find with `/index.html` and status 200, so a mistyped address looks like the home page.
**After:** it answers with `/404.html` and status 404. The page is already on staging and production, and the code has been on `main` since PR 94. Only this apply is missing.

## What changes

Root: `terraform/legacy` (management account). No pipeline applies it, so this is run by hand.

| Environment | Terraform address | Setting | From | To |
|---|---|---|---|---|
| staging | `module.staging_static_site.aws_cloudfront_distribution.website` | `custom_error_response` for 404 | 200, `/index.html` | 404, `/404.html` |
| staging | `module.staging_static_site.aws_s3_bucket_website_configuration.website` | `error_document` | `index.html` | `404.html` |
| production | `module.static_site.aws_cloudfront_distribution.website` | `custom_error_response` for 404 | 200, `/index.html` | 404, `/404.html` |
| production | `module.static_site.aws_s3_bucket_website_configuration.website` | `error_document` | `index.html` | `404.html` |

Each environment is `0 to add, 2 to change, 0 to destroy`. Both are edits in place: no outage, no DNS, certificate, bucket content or page change. CloudFront takes a few minutes to roll it out, and no invalidation is needed (error caching is 0).

## What visitors will notice

These addresses show the home page today and will show the not-found page:

- mistyped addresses
- retired pages: `/services`, `/case-study-fleet`
- real pages with a slash on the end, such as `/about/`; the site links to none of these
- `/favicon.ico`, which no page uses

## Safety rules

- Always use both `-target` flags. An untargeted plan covers staging, production and other projects' DNS records in one go.
- **Never run a destroy plan here.** This state also holds the GitHub sign-in provider that other projects share. See `terraform/legacy/README.md`.
- Apply only the saved plan that `check-404-plan.mjs` accepted. If it prints `STOP`, apply nothing and report what it printed.
- Do not run this while another change to the management account is in progress.

## Steps

Use a clean worktree of current `main` and run everything from `terraform/legacy`. The two profiles are the ones `mail-forwarder.md` describes: read-only for plans (it cannot write the lock, hence `-lock=false`) and admin for the applies. Plan files are not committed.

### 1. Staging

```sh
AWS_PROFILE=eric-mgmt-readonly-tf terraform init -input=false
AWS_PROFILE=eric-mgmt-readonly-tf terraform plan -lock=false -input=false -out=staging.tfplan \
  -target=module.staging_static_site.aws_cloudfront_distribution.website \
  -target=module.staging_static_site.aws_s3_bucket_website_configuration.website
AWS_PROFILE=eric-mgmt-readonly-tf terraform show -json staging.tfplan | node check-404-plan.mjs staging apply
```

Only after it prints `OK`:

```sh
AWS_PROFILE=eric-mgmt-admin-tf terraform apply -input=false staging.tfplan
```

Check, from the repository root:

```sh
curl -s -o /dev/null -w '%{http_code}\n' https://staging.ericreilly.com/no-such-page
curl -s -o /dev/null -w '%{http_code}\n' https://staging.ericreilly.com/about
EXPECT_REAL_404=1 PLAYWRIGHT_BASE_URL=https://staging.ericreilly.com npx playwright test e2e/site-review.spec.js
```

Expect 404, then 200, then a passing run. Then set the variable `EXPECT_REAL_404` to `1` on the `staging` GitHub environment, so that every later staging run checks it.

### 2. Production

Only after staging passes and the owner has said yes to production.

```sh
AWS_PROFILE=eric-mgmt-readonly-tf terraform plan -lock=false -input=false -out=prod.tfplan \
  -target=module.static_site.aws_cloudfront_distribution.website \
  -target=module.static_site.aws_s3_bucket_website_configuration.website
AWS_PROFILE=eric-mgmt-readonly-tf terraform show -json prod.tfplan | node check-404-plan.mjs prod apply
```

Only after it prints `OK`:

```sh
AWS_PROFILE=eric-mgmt-admin-tf terraform apply -input=false prod.tfplan
```

Check `https://ericreilly.com` and `https://www.ericreilly.com` the same way: 404 for `/no-such-page`, and 200 for `/`, `/about`, `/projects`, `/contact`, `/links`, `/privacy` and the case studies. Record both applies in `.project/deployment-log.md` and close B-REL-02 (a).

## Undo

Put back the module as it was before PR 94, in the worktree only, and apply the same two targets. For production:

```sh
git show 58e8ea4^:terraform/modules/static_site/main.tf > ../modules/static_site/main.tf
AWS_PROFILE=eric-mgmt-readonly-tf terraform plan -lock=false -input=false -out=undo.tfplan \
  -target=module.static_site.aws_cloudfront_distribution.website \
  -target=module.static_site.aws_s3_bucket_website_configuration.website
AWS_PROFILE=eric-mgmt-readonly-tf terraform show -json undo.tfplan | node check-404-plan.mjs prod undo
```

Only after it prints `OK`:

```sh
AWS_PROFILE=eric-mgmt-admin-tf terraform apply -input=false undo.tfplan
git checkout -- ../modules/static_site/main.tf
```

For staging, use the staging targets and `staging undo`, and remove `EXPECT_REAL_404` from the `staging` GitHub environment. If the undo is meant to last, revert the module on `main` too, or the next apply brings the change back.

## What was checked, and what was not

- 2027-01-02, read-only: the production and staging S3 origins answer an unknown address with 404 (not 403), so the one 404 rule is enough. Production's `/404.html` is the same file as in the repository.
- 2027-01-02, rehearsed on the whole `terraform/legacy` root against a local AWS emulator (moto, AWS provider 5.100.0 from the lock file): staging apply, production apply, production undo and staging undo each planned exactly the two updates and applied cleanly. In the first run the check also stopped a plan that held an unrelated certificate difference, caused by the emulator.
- Not checked: the live AWS settings and Terraform state. Drift there would show as a `STOP`.
