# ACM @ UIUC Core API

## Run Locally

1. Log into AWS with `aws configure sso` so you can access AWS resources.
2. `yarn`
3. `make local`

## Build for AWS Lambda

1. `make build`

## Deploy to AWS env

1. Get AWS credentials with `aws configure sso`
2. Ensure AWS profile is set to the right account (QA or PROD).
3. Run `make deploy_qa` or `make deploy_prod`.

You will not be able to deploy manually with Admin permissions. You must make a PR and go through CI/CD pipeline.

## Configuring AWS

SSO URL: `https://acmillinois.awsapps.com/start/#`

```
aws configure sso
```

Log in with SSO. Then, export the `AWS_PROFILE` that the above command outputted.

```bash
export AWS_PROFILE=ABC-DEV
```

## Stripe payment links and Ramp spending limits

A payment link can optionally credit a Ramp fund's **spending limit** with actual Stripe net proceeds. This does not transfer cash to Ramp, change Stripe payouts, or automatically debit refunds/disputes. Untargeted links, store purchases and memberships retain their existing flows.

Implementation stays in the existing Stripe routes and SQS handler. They call `functions/ramp/client.ts` for Ramp API access, `functions/ramp/records.ts` for durable payment records, and `functions/ramp/settlement.ts` for fund-credit coordination and result emails. `functions/stripe.ts` retains the Stripe SDK and shared payment-delivery helpers; it does not import Ramp.

### Simplest local development

Use Node 24, Yarn 1.22, the Stripe CLI, and your existing **QA** AWS profile. Complete the one-time QA configuration below first; local development uses the existing QA secrets, DynamoDB, queues and email sink, not an offline emulator.

```bash
export AWS_PROFILE=YOUR_QA_PROFILE
aws sso login --profile "$AWS_PROFILE"
yarn
stripe login
stripe listen --forward-to localhost:8080/api/v1/stripe/webhook
```

Select the **same Stripe test account** configured in the QA secrets. Keep the listener running and copy its printed `whsec_...`. In a second terminal, from the repository root:

```bash
AWS_PROFILE=YOUR_QA_PROFILE RunEnvironment=dev \
  STRIPE_LINKS_ENDPOINT_SECRET=whsec_FROM_STRIPE_LISTEN make local
```

Open `http://localhost:5173/stripe` and sign in normally through Entra. `make local` starts both API (`8080`) and UI (`5173`); the UI dev script already selects `local-dev`. No extra `.env` file, generated SDK, database container or local queue is needed.

The signing-secret override applies only to non-Lambda `dev` requests. Do **not** replace the shared QA webhook secret with the CLI secret. Ordinary links need no Ramp configuration; targeted links require a matching active sandbox user and an isolated eligible sandbox fund.

Open the created payment link and complete a Stripe **test Checkout** payment. A generic `stripe trigger` event is not a payment on that link. Delayed settlement uses the existing **deployed QA SQS worker**, which must contain this implementation: local API edits do not hot-reload that worker. The Treasurer notice still gates credit for ten minutes after confirmed queue acceptance. Both local dev scripts disable audit logging; use deployed QA for transaction/audit publication checks.

See [Stripe CLI forwarding and signing secrets](https://github.com/stripe/stripe-cli/wiki/Listen-command).

### Configuration to add

| Setting                                | Staging / QA                                                       | Production                                                                    |
| -------------------------------------- | ------------------------------------------------------------------ | ----------------------------------------------------------------------------- |
| AWS account                            | `427040638965`                                                     | `298118738376`                                                                |
| `RunEnvironment`                       | `dev` (there is no separate `staging` value)                       | `prod`                                                                        |
| `RampApiBaseUrl`                       | `https://demo-api.ramp.com` (configured in `src/common/config.ts`) | `https://api.ramp.com`                                                        |
| `stripe_secret_key`                    | Stripe **test** account key                                        | Matching Stripe live account key                                              |
| `stripe_links_endpoint_secret`         | Signing secret for that test account's payment-link webhook        | Signing secret for that live account's payment-link webhook                   |
| `ramp_client_id`, `ramp_client_secret` | Ramp sandbox business integration credentials                      | Ramp production business integration credentials                              |
| `ramp_credits_enabled`                 | Optional; credentials enable sandbox processing                    | Must be JSON Boolean `true` to permit live writes; absent/false disables them |
| Treasurer planning notice and final CC | `infrasharedservices-l@acm.illinois.edu`                           | `treasurer@acm.illinois.edu`                                                  |

Merge the Ramp keys into the **existing** Secrets Manager `infra-core-api-config` JSON in the appropriate account/deployed regions. Do not replace its other keys, put credentials into the UI or commit them. The API and existing SQS worker both load this configuration. Configure `stripe_links_endpoint_secret`, not the membership/store webhook secrets, for the payment-link listener. Keep production `ramp_credits_enabled` absent/false until the real sandbox checks below succeed and live operation is approved.

Create one Ramp business client-credentials integration with **all four scopes**: `business:read users:read funds:read funds:write`. Core performs Basic-authenticated `POST /developer/v1/token`; no user OAuth replay, refresh token, Ramp SDK or provisioning is required. Token caching reuses the existing KMS-protected Dynamo cache, scoped by exact API URL and credential digest, with expiry minus 30 seconds. Because that table is shared, the token is stored AES-256-GCM encrypted under a key derived from the client secret. Business/account identity caches are also credential-scoped; permissions are never cached locally. Rotation within the original business/Stripe account is supported. Account, business or environment drift blocks credit; it does not remap old links.

For selection/creation, use normal verified Entra sign-in in tenant `c8d9148f-9a59-4db3-827d-42ea0c2b6e2e`, with Core `STRIPE_LINK_CREATOR` access and UUID object ID. API keys and custom development JWTs cannot select a personal Ramp destination, even if Core grants them that role. Create/match an active Ramp user in the integration's business using their original email/UPN or the existing ACM alias (`@illinois.edu` → `@acm.illinois.edu`); do not add aliases, groups or user remapping. Multiple distinct matches are a conflict. Existing links pin the original Ramp user ID rather than resolving a recycled email again.

Eligible funds are `ACTIVE`, `TOTAL` (non-repeating), finite nonnegative safe-integer USD limits with no temporary limit. Active `BUSINESS_ADMIN`/`BUSINESS_OWNER` users can manage eligible funds; other active users require returned `OWNER`/`COOWNER` access and unsuspended membership. Ordinary membership, `is_manager`, custom-role assumptions and Core/Azure admin roles do not grant Ramp access. Selection, POST and settlement use the same live predicate. These reads are point-in-time checks: Ramp replicas can lag, and authorization can change between reads and PATCH.

Deploy the existing Lambda module's IAM updates in every serving region before using targeted links:

- API and worker: `dynamodb:GetItem`, `PutItem`, `UpdateItem`, `ConditionCheckItem`, `TransactWriteItems` on the exact **same-account us-east-2** `infra-core-api-stripe-payments`, `infra-core-api-stripe-links`, and `infra-core-api-audit-log` table ARNs.
- Worker: `sqs:SendMessage` on the existing regional `infra-core-api-sqs` queue ARN.
- Keep existing regional cache, secret, notification, callback, main-queue/DLQ permissions and resources. No new table, index, queue, Lambda or scheduler is needed.

### API and UI

`GET /api/v1/stripe/rampFunds` requires `STRIPE_LINK_CREATOR` and a verified personal Entra token. It returns `{ status, funds: [{ id, displayName }] }`. `connected` with an empty list means no eligible funds; `not_linked` means no matching active account; absent configuration returns `unavailable`. Provider outages/malformed responses are HTTP 503, ambiguous identity is 409, and denied personal access is 403. An outage is not a fake empty list.

`POST /api/v1/stripe/paymentLinks` accepts optional UUID `rampFundId` returned by that endpoint. Omit it for ordinary links. Existing `invoiceAmountUsd` is **cents at the API**, despite the name; the UI preserves its dollars-to-cents conversion. POST freshly validates the destination and stores the link/audit and immutable routing record together in us-east-2 before returning `{ id, link, signingSecret? }`. No Ramp destination is copied into Stripe metadata. The existing HTTPS callback-origin registration is still required when supplying `callbackUrl`. Store the returned per-link signing secret securely; it is not queued.

The `/stripe` form provides search, explicit clear and refresh. A refreshed/outage-invalidated selection stays visibly invalid and blocks targeted submission until clear/reselection/retry; it never silently becomes an ordinary link. Ordinary creation remains available without Ramp configuration/access. Existing link listings display the **saved** `rampFund.displayName` (or `None`); later renames do not rewrite a link's provenance.

### Settlement and delivery

Successful Stripe payment is independent of Ramp credit. Core verifies the paid Checkout session, succeeded/captured charge and expanded balance transaction, then saves actual `{ grossCents, feeCents, netCents, chargeId, balanceTransactionId }` once. A missing balance transaction waits, not an estimated fee or zero. Inconsistent/non-USD/unsafe/negative proceeds never authorize a credit. Partial payments are supported; the original invoice amount determines full-payment deactivation.

A positive net first queues the Treasurer's planning notice through existing EmailNotifications. Only confirmed SQS acceptance allows the immutable queued window. `notBefore = max(announcedNotBefore, queuedAt + 600 seconds)`; replay cannot shorten or reset it. The ten minutes start at **queue acceptance**, not SES delivery, inbox arrival or human reading. No financial owner, old/new limit calculation or PATCH occurs during the wait. The existing delayed settlement message is only a wake-up: every entry also checks persisted timing, pause, ownership, pinned permissions and current confirmed baseline. Zero net skips the advance notice/delay and does not mutate Ramp.

The fixed pending deadline is one hour. Late/short notice windows resolve `coordination_window_expired` without shortening ten minutes or extending the deadline. Contention, pause, fees and read outages requeue (normally 60 seconds). A failed/ambiguous notice send cannot authorize a write; failed continuation acceptance throws so the current delivery retries through the existing queue/DLQ.

The webhook records the payment and queues one settlement message; it does not process the settlement inline. Only one worker processes a settlement at a time: each takes a short lease on the settlement record (`leaseId`/`leaseUntil`, lapsing when that invocation would have ended). This worker lease is separate from the fund's `activeSettlementKey`. If the lease is already held, the worker throws so SQS retries after visibility timeout (never silently acknowledging a reconciliation or recovery delivery). When deferring unfinished work, the worker records `continuationDueAt` on lease release so early duplicate deliveries arriving more than 5 seconds before `continuationDueAt` stand down; resolution and completion clear `continuationDueAt` so operator reconciliation notifications are always processed.

A due eligible payment claims the complete account/mode/intent identity, reads the fresh limit and compares any confirmed baseline, and atomically records `applying` before the original winning invocation dispatches one absolute-limit PATCH. The patch changes only `spending_restrictions.limit`. No automatic PATCH retries, lease expiry, takeover or replica financial failover exist. Canonical proceeds, write token, attempted limits and idempotency key stay immutable. Native transactions preserve delivery flags and maintenance tokens.

Timeouts, lost connections, 5xx and malformed success can mean Ramp applied the update. The terminal `unconfirmed` outcome retains the fund owner and blocks subsequent credits. Another worker's 90-second applying grace permits recovery/notification, **not proof of cancellation or non-execution**. A current GET, elapsed time or idempotency-header replay does not establish request finality.

Payment-success callback enqueue and full-payment deactivation have separate monotonic progress and do not depend on credit success. Immutable routing survives presentation-row TTL/deletion and supplies the callback URL/signing secret. Final owner mail keeps the existing subject/CTA and Treasurer CC, reporting actual fee/net, saved fund and distinct credited/missing/revoked/ineligible/unavailable/unconfirmed outcomes. Result versions prevent an old uncertainty-email acknowledgement suppressing a correction. At-least-once duplicates and old planning/uncertainty emails arriving after the final result remain possible; references/timestamps/superseding language explain this, not an exactly-once or ordering guarantee.

### Financial keys and primary-region rule

All financial reads are strong base-key reads and writes are pinned to **us-east-2**, even when the API/queue runs elsewhere. Use the exact deployed same-account table; unavailable primary means stop, not replica promotion.

| Record in `infra-core-api-stripe-payments` | `primaryKey`                                                                                  | `sortKey`              |
| ------------------------------------------ | --------------------------------------------------------------------------------------------- | ---------------------- |
| Immutable route                            | `STRIPE_LINK_ROUTE`                                                                           | Stripe link ID         |
| Settlement                                 | `STRIPE_LINK_SETTLEMENT#TEST#acct_...` or `STRIPE_LINK_SETTLEMENT#LIVE#acct_...`              | Full payment-intent ID |
| Fund control                               | `RAMP_FUND#sandbox#BUSINESS_UUID#FUND_UUID` or `RAMP_FUND#production#BUSINESS_UUID#FUND_UUID` | `CONTROL`              |

These records have **no TTL**. `activeSettlementKey` is `settlement.primaryKey + "#" + settlement.sortKey`, never a bare PI ID. The control contains only optional `activeSettlementKey`, `pauseToken`, `lastConfirmedLimitCents` in addition to its keys. Presence of `pauseToken` means maintenance pause; it does not cancel an existing owner.

### Pause, manual edits and resume

Use an authorized operator profile. First run `aws sts get-caller-identity` and `aws dynamodb describe-table --region us-east-2 --table-name infra-core-api-stripe-payments --query Table.TableArn --output text`. Verify the intended QA/production account and exact `arn:aws:dynamodb:us-east-2:ACCOUNT:table/infra-core-api-stripe-payments`. Read the immutable route to derive the namespace/business/fund; do not guess from display names. Wrong account/table/region or an unreachable primary prohibits a manual Ramp edit or reconciliation.

Use DynamoDB AttributeValue JSON key files for the exact control and settlement. All `get-item` reads below require `--consistent-read --region us-east-2`.

1. Generate and retain a unique operator UUID. `UpdateItem` the control with `SET pauseToken = :pause` and `ConditionExpression = attribute_not_exists(pauseToken)`. Preserve the active owner/baseline. On a lost response, strongly reread and continue **only** if that exact token committed. A second operator cannot replace it; it never expires.
2. Strongly verify your token and drain until `activeSettlementKey` is absent. Claimed work may finish while paused; unconfirmed owners remain. Do not delete an uncertain owner. Recheck matching token/absence immediately before editing Ramp; Dynamo cannot fence an independent Ramp UI edit.
3. Establish the exact **committed**, still-eligible USD TOTAL limit after the normal manual edit (or initial baseline seed). Do not use an uncertain/lagging GET as proof.
4. Resume with one control `UpdateItem`: `SET lastConfirmedLimitCents = :verified REMOVE pauseToken`, guarded by `pauseToken = :pause AND attribute_not_exists(activeSettlementKey)`. Use nonnegative safe integer cents. Remove only your token, never the baseline. A stale resume cannot clear a newer pause; lagging provider reads mismatch the confirmed baseline and wait instead of overwriting the edit.

For first adoption, use a quiescent fund. If freshness is uncertain, seed a verified baseline while paused before allowing automatic credits. Pause/drain/edit/resume also applies during the ten-minute unclaimed wait. There is no safe simultaneous unpaused manual writer.

### Reconcile an unconfirmed write

1. Acquire/retain your maintenance token as above; retain the exact full active owner. Establish that the original sender is quiescent and obtain **authoritative Ramp activity/support evidence for this original request's final application or non-application**. Record request/operation evidence. If proof is unavailable, remain blocked. Ninety seconds, unchanged GET, missing activity and elapsed time alone are not proof.
2. Strongly load the settlement/control. Verify resolved/unconfirmed, original `operationToken`, `outcomeVersion`, complete owner and your current `pauseToken`. Retain immutable canonical proceeds and attempted limits. Check any verified current limit against request finality; do not infer the operation from a coincidentally matching number.
3. Submit exactly one native `TransactWriteItems` with two field-level Updates (no separate ConditionCheck on an item also updated):
   - Settlement condition: `state = resolved AND outcome.status = unconfirmed AND operationToken = :originalToken AND outcomeVersion = :currentVersion`. Set `outcome`, `outcomeVersion = :nextVersion`, `outcomeRecordedAt`, and `providerEvidence`; `nextVersion = currentVersion + 1`. Applied outcome is **credited with the original canonical proceeds and original previous/new attempted limits**, not a new operation. Verified non-applied outcome is `unavailable`, `reason = provider_unavailable`, original gross and canonical proceeds. Preserve callback/deactivation/email progress, write token/timing/idempotency key and notice.
   - Control condition: `pauseToken = :yourPause AND activeSettlementKey = :fullOwner`. `SET lastConfirmedLimitCents = :verifiedBaseline REMOVE activeSettlementKey`. **Keep the maintenance token.** Preserve unrelated fields. No stale whole-item Put, new applying state or second Ramp PATCH.
4. If the transaction reply is lost, strongly reread both records: prove the expected corrected version/outcome/evidence and preserved maintenance before proceeding. Do not blindly repeat a transaction or release a changed owner. Concurrent/late worker/operator changes must fail their conditions.
5. Successfully enqueue the existing settlement message to the existing regional main queue **before resuming**:

   ```json
   {
     "function": "processStripeLinkSettlement",
     "metadata": { "reqId": "operator-reconciliation-UUID", "initiator": "operator" },
     "payload": { "stripeAccountId": "acct_FROM_SETTLEMENT", "livemode": false, "paymentIntentId": "pi_FROM_SETTLEMENT" }
   }
   ```

   Use the actual account/mode/PI from the settlement (`livemode: true` for live). `aws sqs send-message --region QUEUE_REGION --queue-url EXISTING_MAIN_QUEUE_URL --message-body file://message.json`; require confirmed acceptance. Retry an ambiguous/failed handoff with the **same key**, without repeating reconciliation. The worker sends the corrected version; an old acknowledgement cannot mark it delivered.

6. Resume only through the matching-token/no-owner guarded update above, retaining the verified baseline. No force-unlock, forgotten-token takeover, baseline deletion, replica failover or remote replay.

### Verification and enablement

Use supported Node `>=24 <25` and Yarn 1.22. Run the existing Stripe/API and selector regressions from the repository root:

```bash
RunEnvironment=dev yarn vitest run --config tests/unit/vitest.config.ts tests/unit/stripe.test.ts tests/unit/webhooks.test.ts tests/unit/sqs/handlers/stripeLinkSubscriberCallbackHandler.test.ts tests/unit/common/sqsMessage.test.ts tests/unit/sqs/subscriberCallback.test.ts
yarn workspace infra-core-ui run vitest pages/stripe/CreateLink.test.tsx pages/stripe/CurrentLinks.test.tsx
```

Local fixtures do not prove real provider permissions/fees, SSO or real SQS timing. Native conditional-transaction fault checks need an **isolated** database or disposable QA records, never a production database.

Before enabling live writes, complete sandbox proof with normal Entra sign-in, the QA account, Ramp sandbox credentials and matching active user, a verified **50,000-cent TOTAL USD** baseline plus a repeating fund, the Stripe test account and existing queue/email sink:

1. Follow the local-development steps above, visit `/stripe`, confirm eligible search/saved name and that repeating funds are excluded. Create ordinary and targeted links; ordinary must make no Ramp requests. Revalidate a stale destination at POST. Use deployed QA for deployment-equivalent audit/transaction publication checks.
2. Register the test Stripe payment-link webhook at `/api/v1/stripe/webhook`, or use the local CLI listener above. Deliver Checkout completed/async payment succeeded/async payment failed events through the correct test account. Pay via real Stripe test Checkout and inspect actual charge/balance-transaction fees; do not assume the fixture's $3.20 fee.
3. Observe the Treasurer planning notice and persisted queuedAt/notBefore. With **real SQS time**, verify no owner or Ramp change for the entire ten minutes, including immediate event/message/manual replays. After due, verify `50000 + actual net`, unchanged unrelated restrictions, callback/deactivation, saved UI and actual owner/final email.
4. Replay concurrently and pay two distinct links into one fund: no duplicate credit; both actual nets survive. Remove management access or terminate separate funds after creation and after provider reads reflect the change: payment stays successful and distinct final outcomes are delivered.
5. In disposable fault fixtures, exercise lost publication/handoff/apply/finalization responses, before/after-PATCH crashes, presentation-row/index lag, pause/two-operator/stale resume, late notice windows, old advance/final sender acknowledgements and unconfirmed correction. Deliberately delay planning-mail delivery past completion; do not assume email ordering or repeat the operation to compensate.

AWS/Stripe/Ramp credentials, authorized Entra sign-in, deployed IAM and real queue/email observations are external prerequisites. Keep production writes disabled when those checks cannot be performed. The local actual-Fastify/signed-webhook/DynamoDB/HTTP-fixture and browser smoke results must be reported separately from live sandbox proof.

Provider contracts: [Ramp OpenAPI specification](https://docs.ramp.com/openapi/developer-api.json) and [Ramp error handling](https://docs.ramp.com/developer-api/v1/error-handling). Only consumed provider fields and operations are maintained in `common/types/stripe.ts` and `functions/ramp/`; no generated SDK tree or bundled OpenAPI document.
