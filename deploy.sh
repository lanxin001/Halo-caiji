#!/usr/bin/env bash
set -e
cd "$(dirname "$0")"
echo "Building and starting halo-publisher from: $(pwd)"
docker compose up -d --build
echo
echo "If build succeeded, open: http://localhost:3789/"
