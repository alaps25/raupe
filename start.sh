#!/usr/bin/env bash
# Serve the RAUPE site on http://localhost:8765 (python3 standard library only)
cd "$(dirname "$0")"
PORT="${1:-8765}"
echo "RAUPE -> http://localhost:$PORT   (Ctrl+C to stop)"
( sleep 1; command -v open >/dev/null && open "http://localhost:$PORT" ) &
exec python3 pipeline/serve.py "$PORT"
