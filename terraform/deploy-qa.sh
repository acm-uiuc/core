#!/usr/bin/env bash
set -euo pipefail

active_region="${1:?Pass the active QA region}"
case "$active_region" in
  us-east-2|us-west-2) ;;
  *) echo "Invalid active QA region." >&2; exit 1 ;;
esac

qa_dir=terraform/envs/qa
voting_dir=terraform/envs/qa-voting

# Saved Terraform plans and state snapshots can include sensitive values.
umask 077
work_dir="$(mktemp -d)"
trap 'rm -rf -- "$work_dir"' EXIT

state_inventory() {
  jq -csS --arg scope "$1" '
    def in_voting_module:
      (.module // "") | . == "module.funding_vote"
        or startswith("module.funding_vote.") or startswith("module.funding_vote[");
    if length != 1 or .[0].version != 4 or (.[0].resources | type) != "array" then
      error("Expected one Terraform state version 4")
    else
      [
        .[0].resources[] | select($scope == "all" or in_voting_module)
      ] | sort_by(.module, .mode, .type, .name, .provider)
    end
  ' "$2"
}

initialize_voting_state() {
  # Prove the deploy role can save state before Terraform creates AWS resources.
  local empty_state="$work_dir/bootstrap"
  mkdir "$empty_state"
  printf '%s\n' 'output "initialized" { value = true }' > "$empty_state/main.tf"
  terraform -chdir="$empty_state" apply -input=false -auto-approve >/dev/null
  terraform -chdir="$voting_dir" state push -lock-timeout=5m "$empty_state/terraform.tfstate"
}

migrate_voting_state() {
  local shared="$work_dir/shared.tfstate"
  local voting="$work_dir/voting.tfstate"
  local switched="$work_dir/shared-after.tfstate"
  local migrated="$work_dir/voting-after.tfstate"
  local destination_has_resources=false

  terraform -chdir="$qa_dir" state pull > "$shared"
  if [[ -s "$shared" ]]; then
    state_inventory source "$shared" > "$work_dir/source-inventory"
  else
    printf '[]\n' > "$work_dir/source-inventory"
  fi

  terraform -chdir="$voting_dir" state pull > "$voting"
  if jq -e 'length == 0' "$work_dir/source-inventory" >/dev/null; then
    [[ -s "$voting" ]] || initialize_voting_state
    return 0
  fi
  cp "$shared" "$switched"

  if [[ -s "$voting" ]]; then
    state_inventory all "$voting" > "$work_dir/destination-inventory"
    if jq -e 'length == 0' "$work_dir/destination-inventory" >/dev/null; then
      # Preserve lineage when the destination was already initialized.
      cp "$voting" "$migrated"
    else
      destination_has_resources=true
    fi
  fi
  terraform -chdir="$work_dir" state mv \
    -state="$switched" -state-out="$migrated" \
    module.funding_vote module.funding_vote

  if ! state_inventory source "$switched" | jq -e 'length == 0' >/dev/null; then
    echo "Voting state migration stopped because Core still contains voting resources." >&2
    return 1
  fi
  # state mv may clear dependency metadata. Verify the resulting inventory.
  state_inventory all "$migrated" > "$work_dir/migrated-inventory"
  if [[ "$destination_has_resources" == true ]]; then
    if ! cmp -s "$work_dir/migrated-inventory" "$work_dir/destination-inventory"; then
      echo "Voting state migration stopped because the destination does not match the expected migration." >&2
      return 1
    fi
  else
    terraform -chdir="$voting_dir" state push -lock-timeout=5m "$migrated"
  fi

  # Confirm the destination saved the full module and Core has not changed.
  terraform -chdir="$voting_dir" state pull > "$work_dir/destination-current.tfstate"
  state_inventory all "$work_dir/destination-current.tfstate" > "$work_dir/destination-inventory"
  terraform -chdir="$qa_dir" state pull > "$work_dir/shared-current.tfstate"
  if ! cmp -s "$work_dir/migrated-inventory" "$work_dir/destination-inventory"; then
    echo "Voting state migration stopped because the saved destination does not match the expected migration." >&2
    return 1
  fi
  # Terraform can serialize the same check results in a different order on each pull.
  if ! jq -es '
    def order_checks:
      if (.check_results | type) == "array" then
        .check_results |= (
          map(if (.objects | type) == "array" then .objects |= sort_by(.object_addr) else . end)
          | sort_by(.object_kind, .config_addr)
        )
      else . end;
    length == 2 and ((.[0] | order_checks) == (.[1] | order_checks))
  ' "$shared" "$work_dir/shared-current.tfstate" >/dev/null; then
    echo "Voting state migration stopped because shared state changed during the transfer." >&2
    return 1
  fi

  terraform -chdir="$qa_dir" state push -lock-timeout=5m "$switched"
  echo "Voting resources now use separate QA state."
}

plan_and_apply() {
  local directory="$1"
  local plan="$2"
  shift 2

  terraform -chdir="$directory" plan -input=false -lock-timeout=5m -out="$plan" "$@"

  local removed_voting_resources
  removed_voting_resources="$(
    terraform -chdir="$directory" show -json "$plan" | jq -rs --arg dir "$directory" --arg voting "$voting_dir" '
      def voting_address:
        startswith("module.funding_vote.") or startswith("module.funding_vote[");

      if length != 1 then error("Expected one Terraform plan") else .[0] end
      | if (.format_version | startswith("1.")) and .errored == false
          and (.resource_changes | type) == "array"
        then .resource_changes[]
        else error("Expected a valid Terraform plan with resource changes")
        end
      | select(.mode == "managed")
      | select($dir == $voting or (.address | voting_address) or ((.previous_address // "") | voting_address))
      | select(any(.change.actions[]; . == "delete" or . == "forget"))
      | .address
    '
  )"

  if [[ -n "$removed_voting_resources" ]]; then
    printf 'QA deployment stopped before apply. The plan removes or replaces voting resources:\n%s\n' \
      "$removed_voting_resources" >&2
    return 1
  fi

  terraform -chdir="$directory" apply -input=false -lock-timeout=5m "$plan"
}

terraform -chdir="$qa_dir" init -input=false -lockfile=readonly
terraform -chdir="$voting_dir" init -input=false -lockfile=readonly
migrate_voting_state
plan_and_apply "$voting_dir" "$work_dir/voting.tfplan"

voting_config="$(terraform -chdir="$voting_dir" output -json funding_vote)"
TF_VAR_funding_vote="$voting_config" plan_and_apply "$qa_dir" "$work_dir/core.tfplan" \
  -var="current_active_region=$active_region"
