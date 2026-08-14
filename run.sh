#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"

if ! curl -sf http://localhost:11434/api/tags >/dev/null; then
  echo "Warning: Ollama does not appear to be running at http://localhost:11434"
fi

echo "Starting backend on :8001 ..."
cd backend
uvicorn main:app --reload --port 8001 &
BACK_PID=$!
cd ..

trap 'kill $BACK_PID 2>/dev/null || true' EXIT

echo "Starting frontend on :5173 ..."
cd frontend
npm run dev
