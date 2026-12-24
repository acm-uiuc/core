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

## Vending payments

In QA, vending workers call `/api/v1/vending` with an `X-Api-Key` that
has the `manage:vending` role. The vending service owns inventory, transaction
records, and processing dispense results from the machine.

| Method and path | Request | Result |
| --- | --- | --- |
| `POST /create-checkout-session` | `{ vendId, slotId, stripePriceId }` | `{ vendId, checkoutSession: { id, url } }` for a Stripe Checkout Session with manual capture |
| `POST /capture` | `{ checkoutSessionId }` | HTTP 200 once Stripe has captured the payment |
| `POST /cancel` | `{ checkoutSessionId }` | HTTP 200 once Stripe has expired the session or released the hold |

Generate and persist the vend UUID before creating checkout. Reuse the same
UUID, slot, and Price ID on retries. Persist the returned Checkout Session ID
with the vend and show the Checkout URL to the customer. The Stripe Price must
be a positive, one-time USD price.

The Stripe-signed `checkout.session.completed` webhook calls
`POST /api/v1/vending/checkout-completed`. Core verifies a positive hold for
the full Checkout Session total with Stripe before queueing a dispense in SQS.
The SQS Lambda publishes `{ vendId, slotId }`
over MQTT to `vending/vending_machine_qa/commands/vend`. The machine deduplicates
dispense commands by vend ID.

Call capture after confirmed dispense or cancel after failure or checkout
abandonment. Repeated capture or cancel requests return HTTP 200 when Stripe
already shows the requested terminal state.

For QA, set `/infra-core-api/vending_stripe_endpoint_secret` in SSM to the
Stripe webhook signing secret. Set the Terraform variable
`VendingIotPublishRoleArn` to the vending stack's
`core_vending_publisher_role_arn` output.

Cut over the vending workers together with these API changes. Capture and
cancellation now use the Checkout Session ID. Before switching traffic,
resolve in-flight vends against Stripe and preserve their vend-to-session
mappings for any records the vending service carries forward.
