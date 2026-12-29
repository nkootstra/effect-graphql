#!/usr/bin/env bash
# Builds GraphQL.js from one exact upstream commit and prints where it is.
#
# UPSTREAM_SHA  optional full commit SHA to replay; default is the current HEAD
# WORK_DIR      directory for the checkout; default is a new temporary directory
set -euo pipefail

url=https://github.com/graphql/graphql-js.git
sha=${UPSTREAM_SHA:-}
phase=resolve
report_phase() {
  local status=$?
  printf 'phase=%s\n' "$phase" >> "${GITHUB_OUTPUT:-/dev/null}"
  [[ $status -eq 0 ]] || echo "Upstream build failed in phase: $phase (${sha:-no commit})" | tee -a "${GITHUB_STEP_SUMMARY:-/dev/null}" >&2
}
trap report_phase EXIT

if [[ -z "$sha" ]]; then
  sha=$(git ls-remote --exit-code "$url" HEAD | awk 'NR == 1 {print $1}')
fi
if [[ ! "$sha" =~ ^[0-9a-f]{40}$ ]]; then
  echo "Not a full commit SHA: $sha" >&2
  exit 2
fi
# Reported before the build, so that a failed build still names its commit.
printf 'upstream_sha=%s\n' "$sha" | tee -a "${GITHUB_OUTPUT:-/dev/null}"

phase=checkout
source_dir=$(mktemp -d "${WORK_DIR:-${TMPDIR:-/tmp}}/graphql-js.XXXXXXXX")
git -C "$source_dir" init --quiet
git -C "$source_dir" fetch --quiet --no-tags --depth=1 "$url" "$sha"
git -C "$source_dir" checkout --quiet --detach FETCH_HEAD
test "$(git -C "$source_dir" rev-parse HEAD)" = "$sha"
echo "Upstream GraphQL.js commit $sha" >&2

phase=install
(cd "$source_dir" && npm ci --ignore-scripts --no-audit --no-fund) >&2
phase=build
(cd "$source_dir" && npm run build:npm) >&2
test -s "$source_dir/npmDist/package.json"

phase=report
printf 'reference_dir=%s/npmDist\n' "$source_dir" | tee -a "${GITHUB_OUTPUT:-/dev/null}"
