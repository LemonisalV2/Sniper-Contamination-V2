const WebSocket = require("ws");

const URL = "wss://sniper-contamination-server.lemonisalgd-86.workers.dev/multiplayer";
const COUNT = 4;
const clients = [];
const info = Array.from({ length: COUNT }, () => ({
  matched: false,
  started: false,
  messages: []
}));

const allMessages = [];
const sleep = ms => new Promise(r => setTimeout(r, ms));

function send(i, data) {
  if (clients[i]?.readyState !== WebSocket.OPEN) {
    throw new Error(`Player ${i} socket not open`);
  }
  clients[i].send(JSON.stringify(data));
}

function waitFor(fn, timeout = 15000) {
  const start = Date.now();

  return new Promise(async (resolve, reject) => {
    while (Date.now() - start < timeout) {
      try {
        const result = fn();
        if (result) return resolve(result);
      } catch {}
      await sleep(50);
    }
    reject(new Error("Timed out waiting for server"));
  });
}

function latest(type) {
  return [...allMessages].reverse().find(m => m.type === type);
}

async function main() {
  console.log("Connecting 4 players...");

  for (let i = 0; i < COUNT; i++) {
    const ws = new WebSocket(URL);
    clients.push(ws);

    ws.on("message", raw => {
      let m;
      try {
        m = JSON.parse(raw.toString());
      } catch {
        return;
      }

      info[i].messages.push(m);
      allMessages.push(m);

      if (m.type === "match-found") {
        info[i].matched = true;
        send(i, { type: "loading-ready" });
      }

      if (m.type === "game-start") {
        info[i].started = true;
      }
    });

    await waitFor(() => ws.readyState === WebSocket.OPEN);

    send(i, {
      type: "queue-join",
      mode: "battle",
      requiredPlayers: 4
    });
  }

  await waitFor(() => info.every(p => p.matched), 30000);
  console.log("PASS: 4 players matched");

  await waitFor(() => info.every(p => p.started), 30000);
  console.log("PASS: Battle started");

  const battleStart = await waitFor(() =>
    [...allMessages].reverse().find(m =>
      (m.type === "battle-state" || m.type === "game-start") &&
      Array.isArray(m.players) &&
      m.players.length === 4 &&
      m.players.every(p => p.teamId === 0 || p.teamId === 1)
    ), 10000
  );

  const players = battleStart.players.map(p => ({
    ...p,
    clientIndex: info.findIndex(player =>
      player.messages.some(m =>
        m.type === "match-found" && m.playerId === p.id
      )
    )
  }));

  const team0 = players.filter(p => p.teamId === 0);
  const team1 = players.filter(p => p.teamId === 1);

  if (team0.length !== 2 || team1.length !== 2) {
    throw new Error(`Teams were ${team0.length}v${team1.length}, not 2v2`);
  }

  console.log("PASS: Teams balanced 2 vs 2");

  // Disconnect both players from Team 1.
  const survivingTeam = 0;

  console.log("Disconnecting both Team 1 players...");

  for (const disconnected of team1) {
    console.log(`Disconnecting player ${disconnected.clientIndex}...`);

    clients[disconnected.clientIndex].close();
    clients[disconnected.clientIndex] = null;

    await sleep(500);
  }

  const roundOver = await waitFor(() =>
    latest("battle-round-over"), 15000
  );

  console.log("PASS: Server detected disconnect and ended round");

  if (roundOver.winnerTeamId !== survivingTeam) {
    throw new Error(
      `Wrong winner: expected Team ${survivingTeam}, got ${roundOver.winnerTeamId}`
    );
  }

  console.log("PASS: Surviving Team 0 awarded the round");

  if (roundOver.matchEnded !== true) {
    throw new Error("Expected match to end on disconnect forfeit");
  }

  console.log("PASS: Match ended due to forfeit");

  const matchEnded = await waitFor(() =>
    latest("battle-match-ended"), 10000
  );

  if (matchEnded.winnerTeamId !== survivingTeam) {
    throw new Error("Incorrect match winner");
  }

  console.log("PASS: Match winner confirmed");

  if (!Array.isArray(matchEnded.teamScores) ||
      matchEnded.teamScores[survivingTeam] !== 1) {
    throw new Error("Unexpected final team scores");
  }

  console.log(
    `PASS: Final score ${matchEnded.teamScores[0]}-${matchEnded.teamScores[1]}`
  );

  console.log("\nDISCONNECT TEST SUCCESS");
}

main()
  .catch(error => {
    console.error("\nTEST FAILED:", error.message);
    process.exitCode = 1;
  })
  .finally(async () => {
    await sleep(300);
    for (const ws of clients) {
      if (ws?.readyState === WebSocket.OPEN) ws.close();
    }
  });


