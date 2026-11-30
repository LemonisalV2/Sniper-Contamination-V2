const WebSocket = require("ws");

const URL = "wss://sniper-contamination-server.lemonisalgd-86.workers.dev/multiplayer";
const REQUIRED = 4;
const players = [];
const received = Array.from({ length: REQUIRED }, () => []);
let finished = false;

function finish(success, message) {
  if (finished) return;
  finished = true;
  console.log("\n" + (success ? "SUCCESS: " : "FAILED: ") + message);
  players.forEach(ws => {
    if (ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ type: "leave-room" }));
      ws.close();
    }
  });
  process.exitCode = success ? 0 : 1;
  setTimeout(() => process.exit(), 500);
}

for (let i = 0; i < REQUIRED; i++) {
  const index = i;
  const ws = new WebSocket(URL);
  players.push(ws);

  ws.on("open", () => {
    console.log(`Player ${index + 1}: connected`);
    ws.send(JSON.stringify({
      type: "queue-join",
      mode: "battle",
      requiredPlayers: REQUIRED
    }));
  });

  ws.on("message", raw => {
    const msg = JSON.parse(raw.toString());
    received[index].push(msg);
    console.log(`Player ${index + 1}:`, msg);

    if (msg.type === "match-found") {
      ws.send(JSON.stringify({ type: "loading-ready" }));
    }

    if (msg.type === "game-start" && msg.mode === "battle") {
      const started = received.filter(list =>
        list.some(item => item.type === "game-start" && item.mode === "battle")
      ).length;

      if (started === REQUIRED) {
        const matches = received.map(list =>
          list.find(item => item.type === "match-found")
        );

        const sameRoom = matches.every(item =>
          item && item.roomCode === matches[0].roomCode
        );

        const roster = matches[0]?.players || [];
        const teamIds = [...new Set(roster.map(p => p.teamId))].sort();

        const balanced =
          roster.length === REQUIRED &&
          teamIds.length === 2 &&
          teamIds.every(id => roster.filter(p => p.teamId === id).length === 2);

        if (sameRoom && balanced) {
          finish(true, "All 4 players started the same 2v2 battle with balanced teams!");
        } else {
          finish(false, "Game started, but room or team balance validation failed.");
        }
      }
    }
  });

  ws.on("error", error => {
    console.log(`Player ${index + 1} socket error:`, error.message);
    finish(false, "A WebSocket connection failed.");
  });
}

setTimeout(() => {
  finish(false, "Timed out waiting for all 4 players to start.");
}, 20000);
