#!/usr/bin/env bash
# Start a throwaway server (port 7999, no API keys) and run every test.
#   PYTHON            interpreter with the project requirements (default .venv/bin/python)
#   PLAYWRIGHT_PYTHON interpreter with playwright installed (default: $PYTHON)
#   CHROMIUM_PATH     optional browser binary (see tests/README.md)
set -u
cd "$(dirname "$0")/.."
PYTHON="${PYTHON:-.venv/bin/python}"
PLAYWRIGHT_PYTHON="${PLAYWRIGHT_PYTHON:-$PYTHON}"
# Absolute paths: the tests run from inside tests/.
abs() { case "$1" in /*) echo "$1";; */*) echo "$PWD/$1";; *) command -v "$1";; esac; }
PYTHON="$(abs "$PYTHON")"; PLAYWRIGHT_PYTHON="$(abs "$PLAYWRIGHT_PYTHON")"
PORT=7999
NOKEYS="$(mktemp -d)"            # empty secrets folder: external models have no key
LOG="tests/output/server.log"
mkdir -p tests/output

# Unset provider keys so the "no key" checks are deterministic.
env -u GROQ_API_KEY -u OPENROUTER_API_KEY -u MISTRAL_API_KEY \
    -u GROQ_API_KEY_FILE -u OPENROUTER_API_KEY_FILE -u MISTRAL_API_KEY_FILE \
    LLM_SECRETS_DIR="$NOKEYS" "$PYTHON" -m uvicorn server:app --port "$PORT" > "$LOG" 2>&1 &
SERVER=$!
trap 'kill $SERVER 2>/dev/null; rmdir "$NOKEYS" 2>/dev/null' EXIT

for _ in $(seq 1 60); do curl -sf "http://localhost:$PORT/health" > /dev/null && break; sleep 1; done
curl -sf "http://localhost:$PORT/health" > /dev/null || { echo "server did not start; see $LOG"; exit 1; }

status=0
(cd tests && "$PYTHON" test_server.py > output/test_server.log 2>&1) && echo "server checks: OK" || { echo "server checks: FAILED (tests/output/test_server.log)"; status=1; }
for t in test_ui test_pristine test_pdf; do
  if (cd tests && "$PLAYWRIGHT_PYTHON" "$t.py" > "output/$t.log" 2>&1); then
    echo "$t: OK ($(grep -c '^PASS' "tests/output/$t.log") checks)"
  else
    echo "$t: FAILED (tests/output/$t.log)"; grep '^FAIL' "tests/output/$t.log"; status=1
  fi
done
exit $status
