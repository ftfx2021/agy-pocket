#!/usr/bin/env bash
set -euo pipefail

# Start AGY Pocket locally (macOS / Linux)
# Optional: set SSH_TARGET="user@your-server-ip" to also open an SSH reverse tunnel.

DIR="$(cd "$(dirname "$0")/.." && pwd)"
cd "$DIR"

if [ ! -f config.json ]; then
  cp config.example.json config.json
  echo "Created config.json from config.example.json — please edit your password!"
fi

node server.mjs
