#!/bin/sh
# Proves on GitHub that tests notice when one guard at a time is taken out.
#
#   sh startGuardProofs.sh <commit> <list.json> <topic>
#
# Run it in a checkout with installed packages, because the push runs the hooks. It writes the
# branch test/guard-proofs-<topic>-<commit>, which is never merged and gets no pull request. The list is
# described in guardProofs.ts. The worktree that it needs is removed at the end; if a step fails,
# it stays, and `git worktree list` names it.
set -eu
[ $# -eq 3 ] || { echo "usage: startGuardProofs.sh <commit> <list.json> <topic>" >&2; exit 2; }
commit=$(git rev-parse --verify "$1^{commit}")
list=$(cd "$(dirname "$2")" && pwd)/$(basename "$2")
branch=test/guard-proofs-$3-$(printf %.9s "$commit")
git fetch -q origin ci/guard-proofs-tool
tool=$(git rev-parse FETCH_HEAD)
tree=$(mktemp -d)/tree
git worktree add -q --detach "$tree" "$commit"
(
  cd "$tree"
  bun install --frozen-lockfile >/dev/null
  git checkout -q "$tool" -- .github/workflows/guard-proofs.yml scripts/testing/guardProofs.ts
  bun scripts/testing/guardProofs.ts prepare "$commit" "$list"
  git add .github scripts/testing/guardProofs.ts
  git commit -q -S -m "test: prove guards of $(printf %.9s "$commit")"
)
git push origin "$(git -C "$tree" rev-parse HEAD):refs/heads/$branch"
git worktree remove "$tree"
echo "Result: gh run list --workflow guard-proofs.yml --branch $branch"
