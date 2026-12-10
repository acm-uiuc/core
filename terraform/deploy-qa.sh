#!/usr/bin/env bash
set -euo pipefail

active_region="${1:?Pass the active QA region}"
qa_dir=terraform/envs/qa

# Saved Terraform plans can include sensitive resource values.
umask 077
plan_dir="$(mktemp -d)"
trap 'rm -rf -- "$plan_dir"' EXIT
plan="$plan_dir/qa.tfplan"

terraform -chdir="$qa_dir" init -lockfile=readonly
terraform -chdir="$qa_dir" plan -out="$plan" -var="current_active_region=$active_region"

removed_voting_resources="$(
  terraform -chdir="$qa_dir" show -json "$plan" | jq -rs '
    def voting_address:
      startswith("module.funding_vote.") or startswith("module.funding_vote[");

    if length != 1 then error("Expected one Terraform plan") else .[0] end
    | if (.format_version | startswith("1.")) and .errored == false
        and (.resource_changes | type) == "array"
      then .resource_changes[]
      else error("Expected a valid Terraform plan with resource changes")
      end
    | select(.mode == "managed")
    | select((.address | voting_address) or ((.previous_address // "") | voting_address))
    | select(any(.change.actions[]; . == "delete" or . == "forget"))
    | .address
  '
)"

if [[ -n "$removed_voting_resources" ]]; then
  printf 'QA deployment stopped before apply. The plan removes or replaces voting resources:\n%s\n' \
    "$removed_voting_resources" >&2
  exit 1
fi

terraform -chdir="$qa_dir" apply "$plan"
