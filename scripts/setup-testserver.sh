#!/usr/bin/env bash
# Creates the local Fabric test server that run-live-test.sh builds against.
#
#   bash scripts/setup-testserver.sh [minecraft-version]
#
# Produces a superflat, offline-mode server with Builder1-8 pre-opped, which is
# the ideal "clear field" for testing builds. Requires Java 21+.
set -euo pipefail

MC_VERSION="${1:-1.21.4}"
LOADER="${LOADER:-0.19.3}"
INSTALLER="${INSTALLER:-1.1.2}"
SERVER_DIR="${SERVER_DIR:-$(cd "$(dirname "$0")/.." && pwd)/../testserver}"
BOTS="${BOTS:-8}"

mkdir -p "$SERVER_DIR"
cd "$SERVER_DIR"

echo "--- downloading Fabric server launcher for $MC_VERSION"
curl -sSL -o fabric-server-launch.jar \
  "https://meta.fabricmc.net/v2/versions/loader/$MC_VERSION/$LOADER/$INSTALLER/server/jar"

echo "--- writing eula.txt"
printf 'eula=true\n' > eula.txt

echo "--- writing server.properties (superflat, offline mode)"
cat > server.properties <<'PROPS'
online-mode=false
level-type=minecraft\:flat
generator-settings={"layers":[{"block":"minecraft:bedrock","height":1},{"block":"minecraft:dirt","height":3},{"block":"minecraft:grass_block","height":1}],"biome":"minecraft:plains"}
level-name=world
gamemode=survival
difficulty=peaceful
spawn-monsters=false
spawn-animals=false
spawn-npcs=false
generate-structures=false
allow-flight=true
spawn-protection=0
op-permission-level=4
function-permission-level=4
max-players=20
view-distance=12
simulation-distance=10
server-port=25565
enable-command-block=true
enforce-secure-profile=false
max-tick-time=-1
motd=mc-builder-bots test server
PROPS

echo "--- pre-opping Builder1..Builder$BOTS"
# Offline-mode UUIDs are UUIDv3 of "OfflinePlayer:<name>", so ops.json can be
# written before the bots have ever connected.
node -e '
const crypto = require("crypto")
const fs = require("fs")
const count = Number(process.argv[1] || 8)
const ops = Array.from({ length: count }, (_, i) => `Builder${i + 1}`).map((name) => {
  const h = crypto.createHash("md5").update("OfflinePlayer:" + name).digest()
  h[6] = (h[6] & 0x0f) | 0x30
  h[8] = (h[8] & 0x3f) | 0x80
  const x = h.toString("hex")
  const uuid = [x.slice(0,8), x.slice(8,12), x.slice(12,16), x.slice(16,20), x.slice(20,32)].join("-")
  return { uuid, name, level: 4, bypassesPlayerLimit: true }
})
fs.writeFileSync("ops.json", JSON.stringify(ops, null, 2))
console.log(`    wrote ops.json for ${count} bots`)
' "$BOTS"

echo
echo "Test server ready at $SERVER_DIR"
echo "Now run:  bash scripts/run-live-test.sh"
