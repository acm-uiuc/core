#!/usr/bin/env bash
set -euo pipefail

active_region="${1:?Pass the active QA region}"
case "$active_region" in
  us-east-2|us-west-2) ;;
  *) echo "Invalid active QA region." >&2; exit 1 ;;
esac

qa_dir=terraform/envs/qa
voting_dir=terraform/envs/qa-voting

# Saved Terraform plans can include sensitive values.
umask 077
work_dir="$(mktemp -d)"
trap 'rm -rf -- "$work_dir"' EXIT

plan_and_apply() {
  local directory="$1"
  local plan="$2"
  shift 2

  terraform -chdir="$directory" plan -input=false -lock-timeout=5m -out="$plan" "$@"

  local unsafe_voting_resources
  unsafe_voting_resources="$(
    terraform -chdir="$directory" show -json "$plan" | jq -rs --arg dir "$directory" --arg voting "$voting_dir" '
      def voting_address:
        startswith("module.funding_vote.") or startswith("module.funding_vote[");

      if length != 1 then error("Expected one Terraform plan") else .[0] end
      | if (.format_version | startswith("1.")) and .errored == false
          and (.resource_changes | type) == "array"
      then .resource_changes
        else error("Expected a valid Terraform plan with resource changes")
        end
      | (
          if $dir == $voting then
            [
              "module.funding_vote.aws_dynamodb_table.core",
              "module.funding_vote.aws_dynamodb_table.authority",
              "module.funding_vote.aws_s3_bucket.files"
            ][] as $address
            | if any(.[]; .address == $address and .mode == "managed"
                and (.change.actions == ["no-op"] or .change.actions == ["update"]))
              then empty
              else "Missing or replaced voting storage: \($address). Restore the QA voting state before deploying."
              end
          else empty end
        ), (
          .[]
          | select(.mode == "managed")
          | select($dir == $voting or (.address | voting_address) or ((.previous_address // "") | voting_address))
          | select(any(.change.actions[]; . == "delete" or . == "forget"))
          | "Plan removes or replaces voting resources: \(.address)"
        )
    '
  )"

  if [[ -n "$unsafe_voting_resources" ]]; then
    printf 'QA deployment stopped before apply.\n%s\n' "$unsafe_voting_resources" >&2
    return 1
  fi

  terraform -chdir="$directory" apply -input=false -lock-timeout=5m "$plan"
}

terraform -chdir="$qa_dir" init -input=false -lockfile=readonly
shared_resources="$(terraform -chdir="$qa_dir" state list)"
if [[ "$shared_resources" =~ (^|$'\n')module\.funding_vote(\.|\[) ]]; then
  echo 'QA deployment stopped: voting resources still appear in the shared Core state. Reconcile ownership before deploying.' >&2
  exit 1
fi

terraform -chdir="$voting_dir" init -input=false -lockfile=readonly
plan_and_apply "$voting_dir" "$work_dir/voting.tfplan"

voting_config="$(terraform -chdir="$voting_dir" output -json funding_vote)"
TF_VAR_funding_vote="$voting_config" plan_and_apply "$qa_dir" "$work_dir/core.tfplan" \
  -var="current_active_region=$active_region"
