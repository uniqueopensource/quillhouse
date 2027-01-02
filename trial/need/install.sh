#!/bin/sh
# Installs Need on macOS and Linux, or updates it. Needs neither Node.js nor Python:
#   curl -fsSL https://raw.githubusercontent.com/uniqueopensource/need/main/install.sh | sh
# It uses uv (https://docs.astral.sh/uv/), and gets uv first if it is missing.
set -eu

main() {
  PATH="$HOME/.local/bin:$PATH"
  export PATH
  if ! command -v uv > /dev/null 2>&1; then
    echo 'Getting uv...'
    curl -LsSf https://astral.sh/uv/install.sh | sh
    command -v uv > /dev/null 2>&1 || { echo 'uv could not be installed. See https://docs.astral.sh/uv/ for other ways.' >&2; exit 1; }
  fi
  if ! command -v npm > /dev/null 2>&1; then
    echo 'Getting Node.js...'
    uv tool install --upgrade 'nodejs-wheel==24.*'
  fi
  echo 'Installing Need...'
  npm install --global --prefix "$HOME/.local" --no-fund --no-audit '@uniqueoss/needkit'
  uv tool update-shell || true
  echo
  echo 'Need is installed. The command is: need'
  echo 'If that is not found, open a new terminal window first.'
}

# Called last, so a download that stops halfway runs nothing.
main
