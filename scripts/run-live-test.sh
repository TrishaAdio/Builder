#!/usr/bin/env bash
# Boots the local Fabric test server, runs the end to end build test against it,
# then shuts the server down. Everything happens in one process tree so it works
# in sandboxes where background jobs die with their parent shell.
set -uo pipefail

SERVER_DIR="${SERVER_DIR:-/projects/sandbox/testserver}"
PROJECT_DIR="${PROJECT_DIR:-/projects/sandbox/mc-builder-bots}"
JAVA_HOME="${JAVA_HOME:-/root/.local/share/mise/installs/java/21}"
PORT="${PORT:-25565}"

export NVM_DIR="${NVM_DIR:-/root/.nvm}"
# shellcheck disable=SC1091
[ -s "$NVM_DIR/nvm.sh" ] && . "$NVM_DIR/nvm.sh" >/dev/null 2>&1

cd "$SERVER_DIR" || exit 1

# Player inventories and terrain persist in the world save, which would let one
# run contaminate the next. Start from a clean superflat world by default.
if [ "${RESET_WORLD:-1}" = "1" ]; then
  echo "--- resetting world"
  rm -rf world
fi

echo "--- starting fabric server on port $PORT"
"$JAVA_HOME/bin/java" -Xms1G -Xmx2G -jar fabric-server-launch.jar nogui > server.log 2>&1 &
SERVER_PID=$!

cleanup () {
  echo "--- stopping server (pid $SERVER_PID)"
  kill "$SERVER_PID" 2>/dev/null
  wait "$SERVER_PID" 2>/dev/null
}
trap cleanup EXIT

echo "--- waiting for the port to open"
for i in $(seq 1 90); do
  if (exec 3<>/dev/tcp/127.0.0.1/"$PORT") 2>/dev/null; then
    exec 3<&- 2>/dev/null
    echo "--- port open after ${i}s"
    break
  fi
  if ! kill -0 "$SERVER_PID" 2>/dev/null; then
    echo "!!! server died during startup"
    tail -30 server.log
    exit 1
  fi
  sleep 1
done

if ! (exec 3<>/dev/tcp/127.0.0.1/"$PORT") 2>/dev/null; then
  echo "!!! server never opened port $PORT"
  tail -30 server.log
  exit 1
fi
exec 3<&- 2>/dev/null

# Give the server a moment to finish loading spawn chunks.
sleep 3

echo "--- running live test"
cd "$PROJECT_DIR" || exit 1
# Hard wall clock guard: if the build deadlocks, kill it rather than hanging.
timeout --signal=KILL "${TEST_TIMEOUT:-360}" node scripts/live-test.js 127.0.0.1 "$PORT"
TEST_EXIT=$?
if [ "$TEST_EXIT" -eq 137 ]; then
  echo "!!! live test was killed by the ${TEST_TIMEOUT:-360}s watchdog (deadlock)"
fi

echo "--- server log tail"
tail -25 "$SERVER_DIR/server.log"

exit $TEST_EXIT
