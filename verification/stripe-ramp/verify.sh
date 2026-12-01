#!/usr/bin/env bash
set -euo pipefail

DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
TLA_VERSION="1.7.4"
TLA_SHA256="936a262061c914694dfd669a543be24573c45d5aa0ff20a8b96b23d01e050e88"
TLA_URL="https://github.com/tlaplus/tlaplus/releases/download/v${TLA_VERSION}/tla2tools.jar"
CACHE_JAR="${XDG_CACHE_HOME:-$HOME/.cache}/tla2tools/tla2tools-${TLA_VERSION}.jar"
JAVA_BIN="${JAVA:-java}"

if [[ -n "${TLA2TOOLS:-}" ]]; then
  JAR="$TLA2TOOLS"
elif [[ -f "$CACHE_JAR" ]]; then
  JAR="$CACHE_JAR"
else
  echo "Downloading pinned tla2tools.jar v${TLA_VERSION} to ${CACHE_JAR}..." >&2
  mkdir -p "$(dirname "$CACHE_JAR")"
  curl -fSL -o "${CACHE_JAR}.tmp" "$TLA_URL"
  echo "${TLA_SHA256}  ${CACHE_JAR}.tmp" | sha256sum -c - >&2
  mv "${CACHE_JAR}.tmp" "$CACHE_JAR"
  JAR="$CACHE_JAR"
fi

if ! command -v "$JAVA_BIN" >/dev/null 2>&1; then
  echo "Java 11+ is required to run TLC (set JAVA=/path/to/java)." >&2
  exit 2
fi

run_tlc() {
  local label="$1"
  local workers="$2"
  local cfg="$3"
  local tla="$4"
  echo "=== [${label}] ==="
  set +e
  "$JAVA_BIN" -XX:+UseParallelGC -cp "$JAR" tlc2.TLC \
    -workers "$workers" -cleanup -config "$DIR/$cfg" "$DIR/$tla"
  local rc=$?
  set -e
  if [[ $rc -eq 0 ]]; then
    echo "PASS: ${label}"
  else
    echo "FAIL (exit ${rc}): ${label}"
    FAILURES=$((FAILURES + 1))
  fi
}

FAILURES=0

# Optional single-target selector: financial | delivery | errors | all (default)
TARGET="${1:-all}"

case "$TARGET" in
  financial)
    run_tlc "StripeRampFinancial (2 positive-net payments)" auto StripeRampFinancial.cfg StripeRampFinancial.tla
    run_tlc "StripeRampFinancial (positive + zero-net)" auto StripeRampFinancialZeroNet.cfg StripeRampFinancial.tla
    ;;
  delivery)
    run_tlc "StripeRampDeliveryChain (1 worker: stale continuationDueAt)" 1 StripeRampDeliveryChainSingleWorker.cfg StripeRampDeliveryChain.tla
    run_tlc "StripeRampDeliveryChain (2 workers: lease contention race)" 1 StripeRampDeliveryChain.cfg StripeRampDeliveryChain.tla
    ;;
  errors)
    run_tlc "StripeRampErrorTermination (persistent error vs SQS DLQ)" 1 StripeRampErrorTermination.cfg StripeRampErrorTermination.tla
    ;;
  all)
    run_tlc "StripeRampFinancial (2 positive-net payments)" auto StripeRampFinancial.cfg StripeRampFinancial.tla
    run_tlc "StripeRampFinancial (positive + zero-net)" auto StripeRampFinancialZeroNet.cfg StripeRampFinancial.tla
    run_tlc "StripeRampDeliveryChain (1 worker: stale continuationDueAt)" 1 StripeRampDeliveryChainSingleWorker.cfg StripeRampDeliveryChain.tla
    run_tlc "StripeRampDeliveryChain (2 workers: lease contention race)" 1 StripeRampDeliveryChain.cfg StripeRampDeliveryChain.tla
    run_tlc "StripeRampErrorTermination (persistent error vs SQS DLQ)" 1 StripeRampErrorTermination.cfg StripeRampErrorTermination.tla
    ;;
  *)
    echo "Usage: $0 [all|financial|delivery|errors]" >&2
    exit 2
    ;;
esac

if [[ $FAILURES -gt 0 ]]; then
  echo "Verification finished with ${FAILURES} failing model check(s)." >&2
  exit 1
fi
echo "All formal model checks passed."
