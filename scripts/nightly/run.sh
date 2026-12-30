#!/usr/bin/env bash
# Runs the whole nightly comparison locally: pnpm run nightly
# Set UPSTREAM_SHA to replay an earlier upstream commit, and SEED to replay its generated cases.
set -euo pipefail

export SEED="${SEED:-$(date +%s)}"

work=$(mktemp -d)
mkdir "$work/native" "$work/pinned" "$work/upstream" "$work/standards"
echo "Working in $work. It is kept, so that you can inspect the upstream build." >&2
baseline=success
pnpm run check:coverage || baseline=failure
node scripts/nightly/run-corpus.ts --out "$work/pinned/pinned.json" --engine pinned
node scripts/nightly/run-corpus.ts --out "$work/native/native.json" --engine native
WORK_DIR="$work" bash scripts/nightly/build-upstream.sh > "$work/upstream.env"
reference_dir=$(sed -n 's/^reference_dir=//p' "$work/upstream.env")
upstream_sha=$(sed -n 's/^upstream_sha=//p' "$work/upstream.env")
node scripts/nightly/run-corpus.ts --out "$work/upstream/upstream.json" --engine "$reference_dir"
node scripts/nightly/standards.ts --out "$work/standards/standards.json"
BASELINE_RESULT="$baseline" UPSTREAM_RESULT=success UPSTREAM_PHASE=done STANDARDS_RESULT=success UPSTREAM_SHA="$upstream_sha" NATIVE_SHA=$(git rev-parse HEAD) \
  node scripts/nightly/report.ts --results "$work" --out "$work/report.json"
