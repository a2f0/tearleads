#!/bin/sh
# Prints `release=false` if npm already has a package's version as its latest,
# and `release=true` otherwise, also if npm cannot be asked. Most merges keep
# the version, and then nothing has to wait for CI. The publish job decides
# with `agent-tool release plan`, once CI has passed.
#
#   sh scripts/release/findNewVersion.sh <package.json> >> "$GITHUB_OUTPUT"
set -eu

manifest=${1:?Usage: findNewVersion.sh <package.json>}
name=$(jq -er .name "$manifest")
version=$(jq -er .version "$manifest")
# A registry that the user has set for the scope would take precedence.
latest=$(npm view "$name" dist-tags.latest \
  "--${name%%/*}:registry=https://registry.npmjs.org/") || latest=

echo "$name is at $version here and at ${latest:-an unknown version} on npm." >&2
if [ "$version" = "$latest" ]; then
  echo "release=false"
else
  echo "release=true"
fi
