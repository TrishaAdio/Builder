#!/usr/bin/env bash
# Boots the test server and runs a single focused probe script against it.
#   usage: bash scripts/run-probe.sh scripts/probe-chest.js
set -uo pipefail

SERVER_DIR="${SERVER_DIR:-/projects/sandbox/testserver}"
PROJECT_DIR="${PROJECT_DIR:-/projects/sandbox/mc-builder-bots}"
JAVA_HOME="${JAVA_HOME:-/root/.local/share/mise/installs/java/21}"
PORT="${PORT:-25565}"
PROBE="${1:-scripts/probe-chest.js}"

export NVM_DIR="${NVM_DIR:-/root/.nvm}"
# shellcheck disable=SC1091
[ -s "$NVM_DIR/nvm.sh" ] && . "$NVM_DIR/nvm.sh" >/dev/null 2>&1

cd "$SERVER_DIR" || exit 1
"$JAVA_HOME/bin/java" -Xms1G -Xmx2G -jar fabric-server-launch.jar nogui > server.log 2>&1 &
SERVER_PID=$!
trap 'kill $SERVER_PID 2>/dev/null; wait $SERVER_PID 2>/dev/null' EXIT

for _ in $(seq 1 90); do
  (exec 3<>/dev/tcp/127.0.0.1/"$PORT") 2>/dev/null && { exec 3<&- 2>/dev/null; break; }
  kill -0 "$SERVER_PID" 2>/dev/null || { echo "server died"; tail -20 server.log; exit 1; }
  sleep 1
done
sleep 3

cd "$PROJECT_DIR" || exit 1
timeout --signal=KILL "${PROBE_TIMEOUT:-150}" node "$PROBE" 127.0.0.1 "$PORT"
EXIT=$?
echo "--- probe exit $EXIT"
exit $EXIT
