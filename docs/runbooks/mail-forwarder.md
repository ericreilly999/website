# Runbook: interim mail forwarder for eric@ and contact@ericreilly.com

Owner-run. Authority: WS-4 (mechanism, 2026-10-10), WS-19 (release). Task T-05; findings T-04.
Root: `terraform/interim/mail-forwarder/` (modules `terraform/modules/mail_forwarder`, `terraform/modules/mail_dns`).
Account: management (`aws_account_id` in `terraform/interim/mail-forwarder/terraform.tfvars`), region `us-east-1`, zone `Z09302003LDW15NJ86V5W`.

Profiles (configure them before you start; neither is on the agent workstation):

- `eric-mgmt-readonly-tf`: every read and every plan.
- `eric-mgmt-admin-tf`: the applies, the destination placement, the SES account changes and the DLQ replay.

The forwarding destination (your Gmail address) is typed only at the hidden prompt in steps 4 and 5. It never goes on a command line (where `ps` could see it), into a tracked file, a ticket, a commit or a chat. The command output in steps 1, 5 and 7 can show addresses: keep it in your terminal.

**Every input a plan depends on is in `terraform.tfvars`, never in `-var`.** Each plan and apply line below is the same command; you change a value in `terraform.tfvars`, plan, apply, and then commit the change (or hand the value to the PM for a one-line PR), so a later plan from a fresh checkout cannot leave it out. The committed file starts with a placeholder for the active rule set that fails every plan until step 2 fills it in.

Two applies:

- **Apply 1** (step 3): everything except the MX. 20 resources when no rule set is active, 18 when step 1 finds one. No mail is routed to SES yet.
- **Apply 2** (step 6): the apex MX alone (1 resource), only after the destination is placed, the sandbox route is settled, DKIM shows `SUCCESS` and the coordinator has confirmed it. Mail starts arriving from here.

**Pasting into zsh.** Every `sh` block below can be pasted whole into an interactive zsh on macOS: none holds a `#` comment line or an unquoted `(`, `?`, `*` or `<`. Where a command needs a value from you, the block sets it in a variable on its own line first, and the text above the block says which line to edit. Where a block asks for the forwarding address, it prints a prompt and waits: press Enter to run the block, type the address (nothing is shown), press Enter again.

| Address | Apply | What |
|---|---|---|
| `module.mail_forwarder.aws_sesv2_email_identity.domain` | 1 | `ericreilly.com` identity, Easy DKIM (RSA 2048) |
| `module.mail_forwarder.aws_ses_receipt_rule_set.this[0]` | 1 | rule set `eric-reilly-website-mail-inbound` (only when none is active) |
| `module.mail_forwarder.aws_ses_active_receipt_rule_set.this[0]` | 1 | activates that set (only when none is active). `prevent_destroy`: see step 8 |
| `module.mail_forwarder.aws_ses_receipt_rule.forward` | 1 | rule `eric-reilly-website-mail-forward`: `eric@`, `contact@`; spam scan; TLS required; actions S3 (1), Lambda (2), then stop the rule set (3), so no rule below it in the set also processes this mail |
| `module.mail_forwarder.aws_s3_bucket.raw_mail` + `_public_access_block`, `_server_side_encryption_configuration`, `_ownership_controls`, `_lifecycle_configuration`, `_policy` (6) | 1 | private raw-mail bucket, SSE-S3, 7-day expiry, only SES may put (`aws:SourceAccount` + rule ARN) |
| `module.mail_forwarder.aws_sqs_queue.dlq` | 1 | DLQ, 7 days |
| `module.mail_forwarder.aws_cloudwatch_log_group.forwarder` | 1 | 30 days; message ids and outcomes only |
| `module.mail_forwarder.aws_iam_role.forwarder`, `aws_iam_role_policy.forwarder` | 1 | least privilege (below) |
| `module.mail_forwarder.aws_lambda_function.forwarder`, `aws_lambda_permission.ses`, `aws_lambda_function_event_invoke_config.forwarder` | 1 | Python 3.12, 1 retry then DLQ |
| `module.mail_dns.aws_route53_record.dkim[0..2]` | 1 | 3 CNAMEs `<token>._domainkey.ericreilly.com` |
| `module.mail_dns.aws_route53_record.mx[0]` | 2 | apex `MX 10 inbound-smtp.us-east-1.amazonaws.com` |

Nothing else in the zone changes: no SPF, no DMARC change, no `_amazonses` TXT, and every GenCast, DrinkUp, SendGrid and odds-analysis record stays as it is. All four records are create-only (`allow_overwrite = false`).

The Lambda role may: `s3:GetObject` on `inbound/*` of the bucket; `ssm:GetParameter` on `/eric-reilly-website/prod/mail-forward-destination`; `kms:Decrypt` only through SSM for that parameter; `ses:SendRawEmail` only through the `ericreilly.com` identity and only as `forwarder@ericreilly.com`; write its own logs; send to its DLQ.

**Personal data at rest.** Two stores hold mail content for up to 7 days: the raw-mail bucket (whole messages) and the DLQ. A failed forward puts the full SES event on the DLQ, and that event carries `commonHeaders`: the subject and the From, To and Return-Path addresses. The logs do not (message ids and outcomes only). Treat DLQ output (step 7) like the mail itself.

All commands run from the repo's `terraform/interim/mail-forwarder` directory unless they say otherwise.

## 1. Read-only pre-checks

Confirm both profiles reach the management account (each prints the `aws_account_id` value in `terraform/interim/mail-forwarder/terraform.tfvars`):

```sh
aws sts get-caller-identity --profile eric-mgmt-readonly-tf --query Account --output text
aws sts get-caller-identity --profile eric-mgmt-admin-tf --query Account --output text
```

Active receipt rule set (SES allows one per region). The block keeps the name in `ACTIVE` for the next command and prints it. **Keep the exact output; step 2 puts it in `terraform.tfvars`.**

```sh
ACTIVE=$(aws ses describe-active-receipt-rule-set --region us-east-1 --profile eric-mgmt-readonly-tf --query 'Metadata.Name' --output text)
echo "$ACTIVE"
```

- `None`: no set is active.
- Any name: a set is already active. It is not replaced: the forward rule is added to it, at the top. List its rules first (in the same terminal, so `ACTIVE` is still set). Each line is a rule: name, enabled, then its recipients, or `ALL-ADDRESSES` when the rule names none:

  ```sh
  aws ses describe-receipt-rule-set --rule-set-name "$ACTIVE" --region us-east-1 --profile eric-mgmt-readonly-tf --query 'Rules[].[Name,Enabled,join(`,`,Recipients || `["ALL-ADDRESSES"]`)]' --output text
  ```

  **Stop** (do not go on to step 2; take the output to the owner) if any rule:
  - names `eric@ericreilly.com`, `contact@ericreilly.com` or the whole `ericreilly.com` domain; or
  - is enabled (`True`) and shows `ALL-ADDRESSES`. A rule with no recipients matches every address on every verified domain in the account, and that includes `ericreilly.com` once apply 1 verifies it. The forward rule ends by stopping the rule set, so a rule below it never sees eric@ or contact@ mail, but the owner decides whether a catch-all in the same set is acceptable at all.

SES account state (sandbox or production access):

```sh
aws sesv2 get-account --region us-east-1 --profile eric-mgmt-readonly-tf --query '{ProductionAccessEnabled:ProductionAccessEnabled,SendingEnabled:SendingEnabled,EnforcementStatus:EnforcementStatus,SendQuota:SendQuota}'
```

- `ProductionAccessEnabled: true`: nothing more for SES; step 5 is skipped.
- `false` (sandbox): choose now. Either request production access (step 5 B; it can take a day), or verify the destination address (step 5 A), which needs `sandbox_recipient_grant = true` in step 2.

Lambda concurrency headroom. The function reserves 2, and the account must keep at least 10 unreserved, so the second number must be at least `12`; if it is lower, stop (apply 1 would fail on the function):

```sh
aws lambda get-account-settings --region us-east-1 --profile eric-mgmt-readonly-tf --query 'AccountLimit.[ConcurrentExecutions,UnreservedConcurrentExecutions]' --output text
```

No `ericreilly.com` identity exists yet (expect `NotFoundException`; if it exists, stop: it would need an import, not a create):

```sh
aws sesv2 get-email-identity --email-identity ericreilly.com --region us-east-1 --profile eric-mgmt-readonly-tf
```

Record-set pre-image, saved once under a fixed name in your home directory, not in the repo (the zone holds a DMARC record with a personal report address). A re-run keeps the first pre-image instead of overwriting it with a later state:

```sh
PRE=~/ericreilly-com-preimage-mail-forwarder.json
[ -e "$PRE" ] && echo "kept existing $PRE" || aws route53 list-resource-record-sets --hosted-zone-id Z09302003LDW15NJ86V5W --profile eric-mgmt-readonly-tf --output json > "$PRE"
```

No apex MX today (both print nothing, or `[]`):

```sh
aws route53 list-resource-record-sets --hosted-zone-id Z09302003LDW15NJ86V5W --profile eric-mgmt-readonly-tf --query "ResourceRecordSets[?Name=='ericreilly.com.' && Type=='MX']" --output json
dig +short MX ericreilly.com
```

## 2. Record step 1 in `terraform.tfvars`

Edit `terraform/interim/mail-forwarder/terraform.tfvars` (names only, nothing secret):

| Step 1 printed | `active_rule_set_observed` | `existing_rule_set_name` |
|---|---|---|
| `None` | `"None"` | `null` |
| a set's name, e.g. `some-set` | `"some-set"` | `"some-set"` |

and, only on the sandbox verify route (step 5 A), `sandbox_recipient_grant = true`. Leave `mx_record_enabled = false` and `receipt_rule_enabled = true`.

The plan enforces this. It fails, with a message naming the fix, when `active_rule_set_observed` is still the placeholder `UNREAD-run-runbook-step-1`, or when the two values disagree: for example a set was observed active but `existing_rule_set_name` is `null`, which would create and activate a new set and switch the observed one off. Never get past it with `-var`; fix the file.

After apply 1, commit the edited `terraform.tfvars` (a PR, or send the two values to the PM for a one-line PR). A checkout without it fails the plan at the placeholder, never silently.

## 3. Init, plan and apply 1 (everything but the MX)

The backend (bucket `ericreilly-website-tfstate`, lock table `ericreilly-website-tfstate-lock`, key `interim/mail-forwarder/terraform.tfstate`, `us-east-1`) is in `versions.tf`, so no `-backend-config` is needed. The read-only profile plans with `-lock=false` because it cannot write the lock item; the plan writes nothing, and the apply takes the lock.

```sh
AWS_PROFILE=eric-mgmt-readonly-tf terraform init -input=false
AWS_PROFILE=eric-mgmt-readonly-tf terraform plan -lock=false -input=false -out=mail-forwarder.tfplan
```

Expected:

- `None` in step 1: `Plan: 20 to add, 0 to change, 0 to destroy.`
- A set already active: `Plan: 18 to add, 0 to change, 0 to destroy.` (no `aws_ses_receipt_rule_set` or `aws_ses_active_receipt_rule_set`).
- The sandbox grant changes no count, only the role policy's content.
- Route 53: exactly `module.mail_dns.aws_route53_record.dkim[0]`, `[1]`, `[2]`, and no MX.
- Check block `active_receipt_rule_set` (a second layer behind step 2's validation): with no set active, a warning that no active receipt rule set was found is expected. A warning that says another set is active means SES changed since step 1: stop, do not apply, and go back to step 1.

List the planned addresses to compare with the table above:

```sh
AWS_PROFILE=eric-mgmt-readonly-tf terraform show -no-color mail-forwarder.tfplan | grep -E '^  # '
```

Apply:

```sh
AWS_PROFILE=eric-mgmt-admin-tf terraform apply -input=false mail-forwarder.tfplan
rm mail-forwarder.tfplan
AWS_PROFILE=eric-mgmt-readonly-tf terraform output
```

Then record the apply in `.project/deployment-log.md` (what, when, why, the plan count, the outputs; never the destination). This is an out-of-band change outside a pipeline, so the line is written when it is made (IAC-10). Commit `terraform.tfvars` (step 2).

There is no MX yet, so no mail reaches SES and nothing can land on the DLQ.

## 4. Set the destination

The address goes from a hidden prompt into a private temporary file (mode 600) that the AWS CLI reads with `--cli-input-json`, then the file is removed. `read` and `printf` are shell builtins, so the address is never in any process's arguments, never echoed, never in shell history and never in Terraform. Paste the block and press Enter; at the `Destination address (hidden):` prompt type the address (nothing is shown) and press Enter:

```sh
DEST_JSON=$(mktemp) && chmod 600 "$DEST_JSON"
printf 'Destination address (hidden): '; read -rs DEST; echo
printf '{"Name":"/eric-reilly-website/prod/mail-forward-destination","Type":"SecureString","Overwrite":true,"Value":"%s"}' "$DEST" > "$DEST_JSON"
unset DEST
aws ssm put-parameter --profile eric-mgmt-admin-tf --region us-east-1 --cli-input-json "file://$DEST_JSON" --query Version --output text
rm -f "$DEST_JSON"; unset DEST_JSON
```

Read-back (name, type and version only, never the value):

```sh
aws ssm get-parameter --profile eric-mgmt-readonly-tf --region us-east-1 --name /eric-reilly-website/prod/mail-forward-destination --query 'Parameter.[Name,Type,Version]' --output text
```

Expect `/eric-reilly-website/prod/mail-forward-destination	SecureString	1` (a higher version after a re-run).

## 5. SES sandbox (skip when step 1 showed production access)

In the sandbox SES sends only to verified addresses (200 a day, 1 a second). Pick one route.

**A. Verify the destination address.** Needs `sandbox_recipient_grant = true` in apply 1 (step 2). The management account may already have the address verified for the contact form; this lists the account's address identities (the output shows addresses, keep it in your terminal):

```sh
aws sesv2 list-email-identities --region us-east-1 --profile eric-mgmt-readonly-tf --query "EmailIdentities[?IdentityType=='EMAIL_ADDRESS'].[IdentityName,VerificationStatus]" --output text
```

If the destination is not listed as `SUCCESS`, create the identity the same way as step 4 (paste, press Enter, type the address at the `Destination address (hidden):` prompt, press Enter), then click the link AWS sends to that mailbox.

This makes the destination an SES email identity in the management account. It is listed by `list-email-identities` (the command above) for anyone who can read SES there, and the `CreateEmailIdentity` request, with the address, is recorded in CloudTrail. That comes with route A, not from this code; route B avoids it. When production access is granted later, the identity can be deleted (`aws sesv2 delete-email-identity`); a log line in `.project/deployment-log.md` records that, without the address.

```sh
ID_JSON=$(mktemp) && chmod 600 "$ID_JSON"
printf 'Destination address (hidden): '; read -rs DEST; echo
printf '{"EmailIdentity":"%s"}' "$DEST" > "$ID_JSON"
unset DEST
aws sesv2 create-email-identity --profile eric-mgmt-admin-tf --region us-east-1 --cli-input-json "file://$ID_JSON" --query IdentityType --output text
rm -f "$ID_JSON"; unset ID_JSON
```

Keep `sandbox_recipient_grant = true` in `terraform.tfvars` until production access is granted; then set it to `false`, plan (`0 to add, 1 to change, 0 to destroy`, the role policy), apply, and commit.

**B. Request production access** (AWS reviews it, usually within a day):

```sh
aws sesv2 put-account-details --profile eric-mgmt-admin-tf --region us-east-1 --production-access-enabled --mail-type TRANSACTIONAL --website-url https://ericreilly.com --use-case-description "Forward mail sent to two addresses on my personal domain ericreilly.com (eric@ and contact@) to my own mailbox. Low volume, a few messages a day. No marketing or bulk mail. Bounces and complaints are monitored in the SES console."
```

Check the answer with the `aws sesv2 get-account` command from step 1. Wait for `ProductionAccessEnabled: true` before step 6.

## 6. Apply 2: the MX

Only when all four hold:

- the coordinator (or the PM) has confirmed apply 2 in chat. The owner's placement decision makes this a condition (`.project/decisions.md`, 2026-12-10, Guards: the MX is applied last, as a separate apply, "only after the coordinator confirms"). Ask once the three checks below pass, and quote their output in the ask;
- step 4's read-back shows the parameter;
- step 5 is settled: production access is granted, or the destination identity shows `SUCCESS` and `sandbox_recipient_grant = true` was applied;
- DKIM and the domain identity are verified (expect `true` and `SUCCESS`; usually minutes, up to 72 hours):

  ```sh
  aws sesv2 get-email-identity --email-identity ericreilly.com --region us-east-1 --profile eric-mgmt-readonly-tf --query '{VerifiedForSending:VerifiedForSendingStatus,Dkim:DkimAttributes.Status}'
  ```

Set `mx_record_enabled = true` in `terraform.tfvars`, then:

```sh
AWS_PROFILE=eric-mgmt-readonly-tf terraform plan -lock=false -input=false -out=mail-forwarder.tfplan
AWS_PROFILE=eric-mgmt-readonly-tf terraform show -no-color mail-forwarder.tfplan | grep -E '^  # '
AWS_PROFILE=eric-mgmt-admin-tf terraform apply -input=false mail-forwarder.tfplan
rm mail-forwarder.tfplan
```

Expect `Plan: 1 to add, 0 to change, 0 to destroy.` (`module.mail_dns.aws_route53_record.mx[0]` only). Add a `.project/deployment-log.md` line, and commit `terraform.tfvars`.

## 7. Post-checks and the DLQ

MX, public and authoritative (both print `10 inbound-smtp.us-east-1.amazonaws.com.`):

```sh
dig +short MX ericreilly.com
dig +short MX ericreilly.com @ns-1643.awsdns-13.co.uk
```

Active rule set and its rules (expect the set from step 1 or `eric-reilly-website-mail-inbound`, with `eric-reilly-website-mail-forward` among its rules):

```sh
aws ses describe-active-receipt-rule-set --region us-east-1 --profile eric-mgmt-readonly-tf --query '[Metadata.Name, Rules[].Name]' --output text
```

Nothing else in the zone changed (the diff shows only the 3 DKIM CNAMEs and the MX as added). The file names are fixed, so the diff compares this pre-image with this post-image:

```sh
PRE=~/ericreilly-com-preimage-mail-forwarder.json
POST=~/ericreilly-com-postimage-mail-forwarder.json
aws route53 list-resource-record-sets --hosted-zone-id Z09302003LDW15NJ86V5W --profile eric-mgmt-readonly-tf --output json > "$POST"
diff <(jq -S '.ResourceRecordSets' "$PRE") <(jq -S '.ResourceRecordSets' "$POST")
```

Neighbours unchanged (apex DMARC still `"v=DMARC1; p=none;"`, the GenCast DKIM CNAME still answers):

```sh
dig +short TXT _dmarc.ericreilly.com
dig +short CNAME ot7lskbnj3h2rw7czge7a7cfsrzvxnw6._domainkey.gencast.ericreilly.com
```

Test send (T-06): from a mailbox that is NOT the destination (Gmail hides a copy of your own message), send one message to `eric@ericreilly.com` and one to `contact@ericreilly.com`, each with its own subject. Each should arrive in the destination inbox within a minute, From `"<your name> via ericreilly.com" <forwarder@ericreilly.com>`, Reply-To the sending mailbox. Pressing Reply should address the sending mailbox. A message to any other address, for example `nobody@ericreilly.com`, should bounce.

Lambda outcomes (one JSON line per message: `"outcome": "forwarded"`) and an empty DLQ (`0`):

```sh
Q=$(AWS_PROFILE=eric-mgmt-readonly-tf terraform output -raw dlq_url)
FN=$(AWS_PROFILE=eric-mgmt-readonly-tf terraform output -raw function_name)
aws logs tail "/aws/lambda/$FN" --since 15m --region us-east-1 --profile eric-mgmt-readonly-tf --format short
aws sqs get-queue-attributes --queue-url "$Q" --attribute-names ApproximateNumberOfMessages --region us-east-1 --profile eric-mgmt-readonly-tf --query 'Attributes.ApproximateNumberOfMessages' --output text
```

Outcome reasons you may see: `self_sender`, `already_forwarded`, `null_return_path`, `mailer_daemon`, `spam_fail`, `virus_fail`, `verdict_missing`, `dmarc_reject` (dropped on purpose); `destination_unavailable`, `destination_invalid`, `destination_refused`, `send_failed` with an `error_code` (failed: retried once, then the DLQ). `send_failed` with `MessageRejected` while in the sandbox means the destination is not verified or `sandbox_recipient_grant` was not applied (step 5 A).

**Inspect and replay a DLQ message.** A message on the DLQ is the SES event of one failed forward (the subject and addresses are in it, see the top of this runbook). Its raw mail stays in the bucket for 7 days from receipt, and a replay works only inside that window. Fix the cause first (the `error_code` in the log line, or the `ErrorMessage` below), then, with `Q` and `FN` set as above, run the two blocks below in the same terminal.

Take one message off the queue for 10 minutes into a private file, and print only its error and SES ids:

```sh
M=$(mktemp) && chmod 600 "$M"
aws sqs receive-message --queue-url "$Q" --max-number-of-messages 1 --visibility-timeout 600 --message-attribute-names All --region us-east-1 --profile eric-mgmt-admin-tf --output json > "$M"
jq '.Messages[0] | {ErrorCode: .MessageAttributes.ErrorCode.StringValue, ErrorMessage: .MessageAttributes.ErrorMessage.StringValue, SesMessageId: (.Body | fromjson | .Records[0].ses.mail.messageId), Received: (.Body | fromjson | .Records[0].ses.mail.timestamp)}' "$M"
```

Replay: invoke the function asynchronously with the original event. The command prints `202` when Lambda accepted it:

```sh
P=$(mktemp) && chmod 600 "$P"
jq -r '.Messages[0].Body' "$M" > "$P"
aws lambda invoke --function-name "$FN" --invocation-type Event --payload "fileb://$P" --region us-east-1 --profile eric-mgmt-admin-tf --query StatusCode --output text /dev/null
```

Wait for a log line with that `message_id` and `"outcome": "forwarded"` (the `aws logs tail` command above), then delete the message from the DLQ and the private files:

```sh
aws sqs delete-message --queue-url "$Q" --receipt-handle "$(jq -r '.Messages[0].ReceiptHandle' "$M")" --region us-east-1 --profile eric-mgmt-admin-tf
rm -f "$M" "$P"; unset M P
```

If the replay fails again, the message returns to the queue when the 10 minutes pass (and the failed replay adds its own DLQ entry); remove the files the same way. Repeat for each message.

## 8. Rollback, recovery and teardown

Each lever is a change in `terraform.tfvars`, a plan with the read-only profile, an apply of that plan with the admin profile, a line in `.project/deployment-log.md`, and a commit of `terraform.tfvars`:

```sh
AWS_PROFILE=eric-mgmt-readonly-tf terraform plan -lock=false -input=false -out=rollback.tfplan
AWS_PROFILE=eric-mgmt-admin-tf terraform apply -input=false rollback.tfplan
rm rollback.tfplan
```

**Stop accepting mail at the domain (fastest, no DNS wait):** `receipt_rule_enabled = false`. SES then has no enabled rule for the addresses and rejects them; everything else stays. Expect `Plan: 0 to add, 1 to change, 0 to destroy.` (`module.mail_forwarder.aws_ses_receipt_rule.forward`).

**Remove the MX (back to today's DNS):** `mx_record_enabled = false`. Removes only the apex MX; the DKIM records and the stack stay. Expect `Plan: 0 to add, 0 to change, 1 to destroy.` (`module.mail_dns.aws_route53_record.mx[0]`).

### The activation resource is never deleted by Terraform

With AWS provider 5.x, deleting `module.mail_forwarder.aws_ses_active_receipt_rule_set.this[0]` calls `SetActiveReceiptRuleSet` with no name, which **switches off whatever rule set is active at that moment**, ours or anyone else's. So the resource carries `prevent_destroy` (a plan that would delete it fails with `Instance cannot be destroyed`) and ignores later changes (if another set is activated, a plan does not switch SES back to ours). Every path that would delete it first drops it from state, which changes nothing in SES:

```sh
AWS_PROFILE=eric-mgmt-admin-tf terraform state rm 'module.mail_forwarder.aws_ses_active_receipt_rule_set.this[0]'
```

Never get past `Instance cannot be destroyed` by editing out `prevent_destroy` or with `-target`.

### A rule set that was active before was switched off by mistake

(SES changed between step 1 and apply 1, or step 1 was misread.) In this order:

1. Re-activate it at once. Before you paste, replace `replace-with-the-set-name` on the first line with the set's exact name (from step 1's output or the record of it). Unedited, the call fails with `RuleSetDoesNotExist` and changes nothing:

   ```sh
   PREV='replace-with-the-set-name'
   aws ses set-active-receipt-rule-set --rule-set-name "$PREV" --region us-east-1 --profile eric-mgmt-admin-tf
   ```

2. Drop the activation from state (the `terraform state rm` command above). Without this, the next plan fails on `prevent_destroy`; and an apply that did delete it would switch off the set you just restored.
3. In `terraform.tfvars`, set `active_rule_set_observed` and `existing_rule_set_name` both to that set's name (the value of `PREV`).
4. Plan and review before any apply. Expect `Plan: 2 to add, 1 to change, 3 to destroy.`: the forward rule replaced into the restored set (`aws_ses_receipt_rule.forward`), the Lambda permission replaced for the new rule ARN (`aws_lambda_permission.ses`), the bucket policy updated in place for that ARN (`aws_s3_bucket_policy.raw_mail`), and our own, now inactive, rule set destroyed (`aws_ses_receipt_rule_set.this[0]`). `aws_ses_active_receipt_rule_set` must not appear. Then apply, log it, commit `terraform.tfvars`.

### Teardown, or the move to website-prod

Not a lever: the raw-mail bucket carries `prevent_destroy` (IAC-04), and so does the activation. It takes a reviewed PR first. That PR removes the bucket's `prevent_destroy` and replaces the `aws_ses_active_receipt_rule_set` resource block with

```hcl
removed {
  from = aws_ses_active_receipt_rule_set.this
  lifecycle {
    destroy = false
  }
}
```

so the plan shows the activation as `will no longer be managed by Terraform, but will not be destroyed` (or run the `terraform state rm` above before planning, if the PR has not landed that block). Deleting the bucket's mail is irreversible, so the teardown goes to the owner as its own decision first. Then, in order:

1. MX off: `mx_record_enabled = false`, plan, apply (the move to website-prod instead repoints the MX there first).
2. Read the active set with the step 1 command. SES refuses to delete an active set, so:
   - it prints `eric-reilly-website-mail-inbound` (ours): deactivate it with the call that names no set (safe here only because the set you just read is ours): `aws ses set-active-receipt-rule-set --region us-east-1 --profile eric-mgmt-admin-tf`, and read again (`None`);
   - it prints another set's name: leave it active; Terraform deletes only our rule from it, or our inactive set.
3. Empty the bucket, `terraform destroy` (the activation is no longer in state, so nothing calls the name-less delete), and `aws ssm delete-parameter` for the destination. Log each step.
