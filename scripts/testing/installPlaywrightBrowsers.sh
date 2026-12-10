#!/bin/sh
# Installs the Playwright browsers one Web E2E shard needs, with their system
# packages, on a GitHub-hosted Ubuntu runner.
#
# usage: installPlaywrightBrowsers.sh <shard>   (for example 2/4)
set -eu

shard="${1:?usage: installPlaywrightBrowsers.sh <shard>}"

# The runner's Azure mirror has timed out fetching WebKit dependencies.
printf '%s\n' 'https://archive.ubuntu.com/ubuntu/' |
  sudo tee /etc/apt/apt-mirrors.txt

# Runner image ubuntu-26.04 20261207 has no apt source that reads that file:
# apt then lists only the Microsoft repository and cannot locate the fonts
# Playwright installs. Where a font has no candidate, show what the image
# configured and name the archive outright. An image whose sources work is
# left as it is.
sudo apt-get update -qq
if ! apt-cache policy fonts-unifont | grep -q 'Candidate: [0-9]'; then
  grep -rHs . /etc/apt/sources.list /etc/apt/sources.list.d | head -60 || true
  codename=$(lsb_release -cs)
  printf '%s\n' \
    'Types: deb' \
    'URIs: https://archive.ubuntu.com/ubuntu/' \
    "Suites: $codename $codename-updates $codename-security" \
    'Components: main universe restricted multiverse' \
    'Signed-By: /usr/share/keyrings/ubuntu-archive-keyring.gpg' |
    sudo tee /etc/apt/sources.list.d/ubuntu-archive.sources
  sudo apt-get update -qq
fi

# Only the shard's browsers: most shards need Chromium alone.
browsers=$(bun packages/app-web/scripts/e2eShardBrowsers.ts "$shard")
# shellcheck disable=SC2086
bun run --cwd packages/app-web playwright install --with-deps $browsers
