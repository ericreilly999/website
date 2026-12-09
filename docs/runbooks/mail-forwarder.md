# Runbook: interim mail forwarder for eric@ and contact@ericreilly.com

Owner-run. Authority: WS-4 (mechanism, 2026-10-10), WS-19 (release). Task T-05; findings T-04.
Root: `terraform/interim/mail-forwarder/` (modules `terraform/modules/mail_forwarder`, `terraform/modules/mail_dns`).
Account: management `290993374431`, region `us-east-1`, zone `Z09302003LDW15NJ86V5W`.

Profiles (configure them before you start; neither is on the agent workstation):

- `eric-mgmt-readonly-tf`: every read and the plan.
- `eric-mgmt-admin-tf`: the apply, the destination placement and the SES account changes.

The forwarding destination (your Gmail address) is typed only at the hidden prompt in steps 4 and 5. Never paste it into a file, a ticket, a commit or a chat. The command output in steps 1 and 5 can show addresses: keep it in your terminal.

What the apply creates (21 resources when no rule set is active; 19 when step 1 finds one):

| Address | What |
|---|---|
| `module.mail_forwarder.aws_sesv2_email_identity.domain` | `ericreilly.com` identity, Easy DKIM (RSA 2048) |
| `module.mail_forwarder.aws_ses_receipt_rule_set.this[0]` | rule set `eric-reilly-website-mail-inbound` (only when none is active) |
| `module.mail_forwarder.aws_ses_active_receipt_rule_set.this[0]` | activates that set (only when none is active) |
| `module.mail_forwarder.aws_ses_receipt_rule.forward` | rule `eric-reilly-website-mail-forward`: `eric@`, `contact@`; spam scan; TLS required; S3, then Lambda |
| `module.mail_forwarder.aws_s3_bucket.raw_mail` + `_public_access_block`, `_server_side_encryption_configuration`, `_ownership_controls`, `_lifecycle_configuration`, `_policy` (6) | private raw-mail bucket, SSE-S3, 7-day expiry, only SES may put (`aws:SourceAccount` + rule ARN) |
| `module.mail_forwarder.aws_sqs_queue.dlq` | DLQ, 7 days |
| `module.mail_forwarder.aws_cloudwatch_log_group.forwarder` | 30 days; message ids and outcomes only |
| `module.mail_forwarder.aws_iam_role.forwarder`, `aws_iam_role_policy.forwarder` | least privilege (below) |
| `module.mail_forwarder.aws_lambda_function.forwarder`, `aws_lambda_permission.ses`, `aws_lambda_function_event_invoke_config.forwarder` | Python 3.12, 1 retry then DLQ |
| `module.mail_dns.aws_route53_record.dkim[0..2]` | 3 CNAMEs `<token>._domainkey.ericreilly.com` |
| `module.mail_dns.aws_route53_record.mx[0]` | apex `MX 10 inbound-smtp.us-east-1.amazonaws.com`, written last |

Nothing else in the zone changes: no SPF, no DMARC change, no `_amazonses` TXT, and every GenCast, DrinkUp, SendGrid and odds-analysis record stays as it is. All four records are create-only (`allow_overwrite = false`).

The Lambda role may: `s3:GetObject` on `inbound/*` of the bucket; `ssm:GetParameter` on `/eric-reilly-website/prod/mail-forward-destination`; `kms:Decrypt` only through SSM for that parameter; `ses:SendRawEmail` only through the `ericreilly.com` identity and only as `forwarder@ericreilly.com`; write its own logs; send to its DLQ.

All commands run from the repo's `terraform/interim/mail-forwarder` directory unless they say otherwise.

## 1. Read-only pre-checks

Confirm both profiles reach the management account (each prints `290993374431`):

```sh
aws sts get-caller-identity --profile eric-mgmt-readonly-tf --query Account --output text
aws sts get-caller-identity --profile eric-mgmt-admin-tf --query Account --output text
```

Active receipt rule set (SES allows one per region):

```sh
aws ses describe-active-receipt-rule-set --region us-east-1 --profile eric-mgmt-readonly-tf --query 'Metadata.Name' --output text
```

- `None`: no set is active. Use the plan in step 2 as written (21 to add).
- Any name: a set is already active. Do not replace it. Look at its rules first, and stop if any rule already names `eric@ericreilly.com`, `contact@ericreilly.com` or the whole `ericreilly.com` domain:

  ```sh
  aws ses describe-receipt-rule-set --rule-set-name <active set name> --region us-east-1 --profile eric-mgmt-readonly-tf --query 'Rules[].[Name,Enabled,join(`,`,Recipients || `[]`)]' --output text
  ```

  Then use the step 2 plan variant with `-var 'existing_rule_set_name=<active set name>'` (19 to add).

SES account state (sandbox or production access):

```sh
aws sesv2 get-account --region us-east-1 --profile eric-mgmt-readonly-tf --query '{ProductionAccessEnabled:ProductionAccessEnabled,SendingEnabled:SendingEnabled,EnforcementStatus:EnforcementStatus,SendQuota:SendQuota}'
```

- `ProductionAccessEnabled: true`: nothing more for SES; step 5 is skipped.
- `false` (sandbox): choose now. Either request production access first (step 5 B; it can take a day), or plan with the sandbox grant (`-var 'sandbox_recipient_grant=true'`, step 2) and verify the destination address in step 5 A.

No `ericreilly.com` identity exists yet (expect `NotFoundException`; if it exists, stop: it would need an import, not a create):

```sh
aws sesv2 get-email-identity --email-identity ericreilly.com --region us-east-1 --profile eric-mgmt-readonly-tf
```

Record-set pre-image, saved in your home directory, not in the repo (the zone holds a DMARC record with a personal report address):

```sh
aws route53 list-resource-record-sets --hosted-zone-id Z09302003LDW15NJ86V5W --profile eric-mgmt-readonly-tf --output json > ~/ericreilly-com-preimage-$(date -u +%Y%m%dT%H%MZ).json
```

No apex MX today (both print nothing, or `[]`):

```sh
aws route53 list-resource-record-sets --hosted-zone-id Z09302003LDW15NJ86V5W --profile eric-mgmt-readonly-tf --query "ResourceRecordSets[?Name=='ericreilly.com.' && Type=='MX']" --output json
dig +short MX ericreilly.com
```

## 2. Init and plan

The backend (bucket `ericreilly-website-tfstate`, lock table `ericreilly-website-tfstate-lock`, key `interim/mail-forwarder/terraform.tfstate`, `us-east-1`) is in `versions.tf`, so no `-backend-config` is needed. The read-only profile plans with `-lock=false` because it cannot write the lock item; the plan writes nothing, and the apply in step 3 takes the lock.

```sh
AWS_PROFILE=eric-mgmt-readonly-tf terraform init -input=false
AWS_PROFILE=eric-mgmt-readonly-tf terraform plan -lock=false -input=false -out=mail-forwarder.tfplan
```

Variants (add to the plan line; combine both if both apply):

- A rule set is already active (step 1): `-var 'existing_rule_set_name=<active set name>'`
- Sandbox, verify-the-destination route (step 1): `-var 'sandbox_recipient_grant=true'`

Expected:

- No set active: `Plan: 21 to add, 0 to change, 0 to destroy.`
- A set already active: `Plan: 19 to add, 0 to change, 0 to destroy.` (no `aws_ses_receipt_rule_set` or `aws_ses_active_receipt_rule_set`).
- The sandbox grant changes no count, only the role policy's content.
- Route 53: exactly `module.mail_dns.aws_route53_record.dkim[0]`, `[1]`, `[2]` and `module.mail_dns.aws_route53_record.mx[0]`, and nothing else.
- Check block `active_receipt_rule_set`: with no set active, a warning that no active receipt rule set was found is expected. A warning that says another set is active means step 1 was skipped or the state changed: stop, and do not apply.

List the planned addresses to compare with the table above:

```sh
terraform show -no-color mail-forwarder.tfplan | grep -E '^  # '
```

## 3. Apply

```sh
AWS_PROFILE=eric-mgmt-admin-tf terraform apply -input=false mail-forwarder.tfplan
rm mail-forwarder.tfplan
AWS_PROFILE=eric-mgmt-readonly-tf terraform output
```

Then record the apply in `.project/deployment-log.md` (what, when, why, the plan count, the outputs; never the destination). This is an out-of-band change outside a pipeline, so the line is written when it is made (IAC-10).

Until step 4 runs, a message to either address is stored and the Lambda fails with `destination_unavailable`; it retries once and lands on the DLQ, and the raw mail stays in the bucket for 7 days.

## 4. Set the destination

Type the address at the hidden prompt and press Enter. It is never echoed, never in shell history and never in Terraform.

```sh
read -rs DEST; aws ssm put-parameter --profile eric-mgmt-admin-tf --region us-east-1 --name /eric-reilly-website/prod/mail-forward-destination --type SecureString --value "$DEST" --overwrite; unset DEST
```

Read-back (name, type and version only, never the value):

```sh
aws ssm get-parameter --profile eric-mgmt-readonly-tf --region us-east-1 --name /eric-reilly-website/prod/mail-forward-destination --query 'Parameter.[Name,Type,Version]' --output text
```

Expect `/eric-reilly-website/prod/mail-forward-destination	SecureString	1` (a higher version after a re-run).

## 5. SES sandbox (skip when step 1 showed production access)

In the sandbox SES sends only to verified addresses (200 a day, 1 a second). Pick one route.

**A. Verify the destination address.** Needs the plan in step 2 to have used `-var 'sandbox_recipient_grant=true'`. The management account may already have the address verified for the contact form; this lists the account's address identities (the output shows addresses, keep it in your terminal):

```sh
aws sesv2 list-email-identities --region us-east-1 --profile eric-mgmt-readonly-tf --query "EmailIdentities[?IdentityType=='EMAIL_ADDRESS'].[IdentityName,VerificationStatus]" --output text
```

If the destination is not listed as `SUCCESS`, create the identity, then click the link AWS sends to that mailbox:

```sh
read -rs DEST; aws sesv2 create-email-identity --profile eric-mgmt-admin-tf --region us-east-1 --email-identity "$DEST"; unset DEST
```

Every later plan of this root must keep `-var 'sandbox_recipient_grant=true'` until production access is granted; then re-plan without it (1 to change, the role policy) and apply.

**B. Request production access** (AWS reviews it, usually within a day):

```sh
aws sesv2 put-account-details --profile eric-mgmt-admin-tf --region us-east-1 --production-access-enabled --mail-type TRANSACTIONAL --website-url https://ericreilly.com --use-case-description "Forward mail sent to two addresses on my personal domain ericreilly.com (eric@ and contact@) to my own mailbox. Low volume, a few messages a day. No marketing or bulk mail. Bounces and complaints are monitored in the SES console."
```

Check the answer with the `aws sesv2 get-account` command from step 1.

## 6. Post-checks

MX, public and authoritative (both print `10 inbound-smtp.us-east-1.amazonaws.com.`):

```sh
dig +short MX ericreilly.com
dig +short MX ericreilly.com @ns-1643.awsdns-13.co.uk
```

DKIM and identity status (expect `true` and `SUCCESS`; usually minutes, up to 72 hours):

```sh
aws sesv2 get-email-identity --email-identity ericreilly.com --region us-east-1 --profile eric-mgmt-readonly-tf --query '{VerifiedForSending:VerifiedForSendingStatus,Dkim:DkimAttributes.Status}'
```

Active rule set and its rules (expect the set from step 1 or `eric-reilly-website-mail-inbound`, with `eric-reilly-website-mail-forward` among its rules):

```sh
aws ses describe-active-receipt-rule-set --region us-east-1 --profile eric-mgmt-readonly-tf --query '[Metadata.Name, Rules[].Name]' --output text
```

Nothing else in the zone changed (the diff shows only the 3 DKIM CNAMEs and the MX as added):

```sh
aws route53 list-resource-record-sets --hosted-zone-id Z09302003LDW15NJ86V5W --profile eric-mgmt-readonly-tf --output json > ~/ericreilly-com-postimage-$(date -u +%Y%m%dT%H%MZ).json
diff <(jq -S '.ResourceRecordSets' ~/ericreilly-com-preimage-*.json) <(jq -S '.ResourceRecordSets' ~/ericreilly-com-postimage-*.json)
```

Neighbours unchanged (apex DMARC still `"v=DMARC1; p=none;"`, the GenCast DKIM CNAME still answers):

```sh
dig +short TXT _dmarc.ericreilly.com
dig +short CNAME ot7lskbnj3h2rw7czge7a7cfsrzvxnw6._domainkey.gencast.ericreilly.com
```

Test send (T-06): from a mailbox that is NOT the destination (Gmail hides a copy of your own message), send one message to `eric@ericreilly.com` and one to `contact@ericreilly.com`, each with its own subject. Each should arrive in the destination inbox within a minute, From `"<your name> via ericreilly.com" <forwarder@ericreilly.com>`, Reply-To the sending mailbox. Pressing Reply should address the sending mailbox. A message to any other address, for example `nobody@ericreilly.com`, should bounce.

Lambda outcomes (one JSON line per message: `"outcome": "forwarded"`) and an empty DLQ (`0`):

```sh
aws logs tail /aws/lambda/eric-reilly-website-mail-forwarder --since 15m --region us-east-1 --profile eric-mgmt-readonly-tf --format short
aws sqs get-queue-attributes --queue-url "$(AWS_PROFILE=eric-mgmt-readonly-tf terraform output -raw dlq_url)" --attribute-names ApproximateNumberOfMessages --region us-east-1 --profile eric-mgmt-readonly-tf --query 'Attributes.ApproximateNumberOfMessages' --output text
```

Outcome reasons you may see: `self_sender`, `already_forwarded`, `null_return_path`, `mailer_daemon`, `spam_fail`, `virus_fail`, `verdict_missing`, `dmarc_reject` (dropped on purpose); `destination_unavailable`, `destination_invalid`, `destination_refused`, `send_failed` with an `error_code` (failed: retried once, then the DLQ). `send_failed` with `MessageRejected` while in the sandbox means the destination is not verified or the plan lacked the sandbox grant (step 5 A).

## 7. Rollback

Each lever is a plan with the read-only profile, then an apply of that plan with the admin profile, and a line in `.project/deployment-log.md`.

**Stop accepting mail at the domain (fastest, no DNS wait):** disable the forward rule. SES then has no rule for the addresses and rejects them; everything else stays.

```sh
AWS_PROFILE=eric-mgmt-readonly-tf terraform plan -lock=false -input=false -var 'receipt_rule_enabled=false' -out=rollback.tfplan
AWS_PROFILE=eric-mgmt-admin-tf terraform apply -input=false rollback.tfplan
```

Expect `Plan: 0 to add, 1 to change, 0 to destroy.` (`module.mail_forwarder.aws_ses_receipt_rule.forward`).

**Remove the MX (back to today's DNS):** removes only the apex MX; the DKIM records and the stack stay.

```sh
AWS_PROFILE=eric-mgmt-readonly-tf terraform plan -lock=false -input=false -var 'mx_record_enabled=false' -out=rollback.tfplan
AWS_PROFILE=eric-mgmt-admin-tf terraform apply -input=false rollback.tfplan
```

Expect `Plan: 0 to add, 0 to change, 1 to destroy.` (`module.mail_dns.aws_route53_record.mx[0]`). Keep passing the same `-var` on later plans, or the next apply puts the lever back.

Add any variant flags from step 2 (`existing_rule_set_name`, `sandbox_recipient_grant`) to every rollback plan too, or the plan will also show those changes.

**A rule set that was active before was switched off by mistake** (step 1 skipped): re-activate it at once, then re-plan with `-var 'existing_rule_set_name=<that set>'` and review before any apply:

```sh
aws ses set-active-receipt-rule-set --rule-set-name <previously active set> --region us-east-1 --profile eric-mgmt-admin-tf
```

**Full teardown** is not a lever here: the raw-mail bucket carries `prevent_destroy` (IAC-04). It takes a reviewed PR that removes that line, then an emptied bucket, `terraform destroy`, and `aws ssm delete-parameter` for the destination. Deleting the bucket's mail is irreversible, so it goes to the owner as its own decision first.
