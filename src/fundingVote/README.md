# Funding vote protocol

Core hosts organization registration and election management. The separate funding vote
authority accepts sealed ballots, freezes one transcript, and publishes the files
needed for independent verification. Browser wallets and acknowledgements stay on
the device. The authority is trusted with anonymous choices and counts.

The native implementation builds from the checked-in Cargo lockfile. The browser
build reuses the Rust engine compiled for WebAssembly and uses WebCrypto for its
packet and acknowledgement formats. The protocol supports 1–64 organizations, using
the actual eligible roster size. V5 records from the original prototype can still be
checked by the CLI. Original Rust and Python core adapted from the ACM-Infra-Voting
prototype at commit 942dbc9.

## Local checks

From this directory, install the pinned Python requirements in a virtual environment.
Run `python -m unittest tests.test_protocol tests.test_authority` and
`cargo test --locked --release --lib`. For browser builds, install the Rust
`wasm32-unknown-unknown` target and run `sh build-browser.sh`.

A loopback authority runs with `VOTE_LOCAL_CONTROL_TOKEN=<local token> python service.py`.
Its private control endpoint and SQLite workspace are only for local development.
For local Core, set `FUNDING_VOTE_AUTHORITY_URL=http://127.0.0.1:8790`,
`FUNDING_VOTE_LOCAL_CONTROL_TOKEN` to that same local token,
and `FUNDING_VOTE_CORE_TABLE` to the test DynamoDB table. Run the Core UI
with the local API configuration for this setup.

`yarn workspace infra-core-ui run dev:aws` shows Funding Votes in the local UI
and loads elections from the AWS QA API. Running an election through that UI
requires the voting service to be deployed to QA and the applicable Core roles.

## QA

The QA workflow builds and packages both the browser and Linux variants from this
directory via `make build_funding_vote`. `make deploy_qa` restores the native
program's executable permission after the build artifact is downloaded. The
QA Terraform module runs the ballot entrance, SQS worker, DynamoDB tables,
and S3 buckets in a separate state. Store one current election revision in
DynamoDB; public output becomes readable only after that revision points to the
winning frozen board. The cutoff check rejects late intake independently of the
background schedule.

If a confirmed ballot's receipt did not arrive, use **Recover Vote Receipt** on
the same browser and device. The service can return the original receipt after
close, and accepts no new ballots after the cutoff. A vote that expires before
opening can be restarted by a manager using a new registration and deadline.
If preparation is still pending after cutoff, **Retry Preparation** lets the
worker record the expired vote before it can be restarted.

Assign the Funding Vote Manager role in QA and create a test vote with a title.
The QA workflow exercises the actual browser Wasm module against the native service
before deployment. Manual QA workflow runs also submit a synthetic sealed ballot to
the deployed authority, wait for publication, and independently verify the tally.
Exercise registration with eligible and ineligible leads, concurrent submission,
client retry, manual and timed close, missing organizations, and independent CLI
verification. Save the fingerprint while the election is open.

For independent CLI verification from this directory, use
`python ni_vote.py verify PUBLIC_DIR --fingerprint SAVED_FINGERPRINT`,
and optionally supply `--receipt YOUR_RECEIPT`. The four-file download can also be
reassembled by downloading each file served by the authority.

Wallets and live data are excluded from source. The public bundle is distinct from
the private authority object store and the authenticated Core registration table.

### Shared QA deployment

Both QA workflows use the same GitHub Actions concurrency group and call
`make deploy_qa`. The deployment transfers existing voting resources from the
shared Core state into `infra-core-api-voting` on its first run. Terraform keeps
the resource IDs, table contents, and bucket objects. If the run stops after
saving the new state, the next deployment checks that the copied module
matches and finishes the transfer. This uses the existing QA deploy role.
The role needs access to the new state key and its lockfile in the same bucket.

Core receives the voting configuration from the separate deployment. Older
branches can replace the shared site. Their shared state no longer owns the
voting tables or buckets after the transfer. Both voting tables also have
DynamoDB deletion protection, and the deployment still checks the plans for
voting resource removal or replacement.
