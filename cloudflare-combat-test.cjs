const WebSocket = require("ws");

const URL = "wss://sniper-contamination-server.lemonisalgd-86.workers.dev/multiplayer";
const COUNT = 4;
const clients = [];
const info = Array.from({ length: COUNT }, () => ({
  matched: false,
  started: false,
  messages: []
}));

const sleep = ms => new Promise(r => setTimeout(r, ms));

function send(i, data) {
  clients[i].send(JSON.stringify(data));
}

function waitFor(fn, timeout = 20000) {
  const start = Date.now();
  return new Promise(async (resolve, reject) => {
    while (Date.now() - start < timeout) {
      try {
        const result = fn();
        if (result) return resolve(result);
      } catch {}
      await sleep(100);
    }
    reject(new Error("Timed out waiting for server"));
  });
}

function roster() {
  for (const p of info) {
    const latest = [...p.messages].reverse()
      .find(m => m.type === "battle-state" && m.players);
    if (latest) return latest.players;
  }

  for (const p of info) {
    const start = [...p.messages].reverse()
      .find(m => m.type === "game-start" && m.players);
    if (start) return start.players;
  }

  return null;
}

function player(id) {
  const players = roster();
  return players?.find(p => p.id === id);
}

function shoot(shooter, target, shotId) {
  const dx = target.x - shooter.x;
  const dy = target.y - shooter.y;
  const distance = Math.hypot(dx, dy);

  if (!distance) throw new Error("Players overlap");

  const speed = 0.5;

  send(shooter.clientIndex, {
    type: "player-projectile",
    kind: "shot",
    shotId,
    x: shooter.x,
    y: shooter.y,
    vx: dx / distance * speed,
    vy: dy / distance * speed,
    aspectRatio: 1
  });

  setTimeout(() => {
    send(shooter.clientIndex, {
      type: "battle-hit",
      targetId: target.id,
      shotId,
      hitRadius: 0.05
    });
  }, 150);
}

async function main() {
  console.log("Connecting 4 players...");

  for (let i = 0; i < COUNT; i++) {
    const ws = new WebSocket(URL);
    clients.push(ws);

    ws.on("message", raw => {
      let m;
      try { m = JSON.parse(raw.toString()); } catch { return; }

      info[i].messages.push(m);

      if (m.type === "match-found") {
        info[i].matched = true;
        send(i, { type: "loading-ready" });
      }

      if (m.type === "game-start") info[i].started = true;
    });

    await waitFor(() => ws.readyState === WebSocket.OPEN);
    send(i, { type: "queue-join", mode: "battle", requiredPlayers: 4 });
  }

  await waitFor(() => info.every(p => p.matched));
  console.log("PASS: 4 players matched");

  await waitFor(() => info.every(p => p.started), 30000);
  console.log("PASS: 4 players started battle");

  await waitFor(() => roster()?.length === 4, 10000);
  await sleep(500);

  let players = roster().map(p => ({
    ...p,
    clientIndex: info.findIndex(c =>
      c.messages.some(m => m.playerId === p.id)
    )
  }));

  // Use match-found player IDs to map each player to its socket.
  for (let i = 0; i < COUNT; i++) {
    const match = info[i].messages.find(m => m.type === "match-found");
    if (match) {
      const p = players.find(x => x.id === match.playerId);
      if (p) p.clientIndex = i;
    }
  }

  const shooter = players.find(p => p.teamId === 0);
  const teammate = players.find(p =>
    p.teamId === shooter.teamId && p.id !== shooter.id
  );
  const enemy = players.find(p => p.teamId !== shooter.teamId);

  if (!shooter || !teammate || !enemy) {
    throw new Error("Could not identify teams");
  }

  if (![shooter, teammate, enemy].every(p =>
    Number.isFinite(p.x) && Number.isFinite(p.y)
  )) {
    throw new Error("Server roster did not include player positions");
  }

  console.log("Teams:", players.filter(p => p.teamId === 0).length,
              "vs", players.filter(p => p.teamId === 1).length);

  // Test friendly fire
  const friendlyHP = teammate.hp;
  shoot(shooter, teammate, "FRIENDLY-TEST-1");
  await sleep(1300);

  players = roster();
  const afterFriendly = players.find(p => p.id === teammate.id);

  if (afterFriendly.hp !== friendlyHP) {
    throw new Error("FAIL: Teammate damage was not blocked");
  }
  console.log("PASS: Friendly fire blocked");

  // Test enemy damage
  const enemyHP = enemy.hp;
  shoot(shooter, enemy, "ENEMY-TEST-1");

  await waitFor(() => {
    const p = roster()?.find(p => p.id === enemy.id);
    return p && p.hp < enemyHP;
  }, 5000);

  const newHP = roster().find(p => p.id === enemy.id).hp;
  console.log(`PASS: Enemy hit registered (${enemyHP} -> ${newHP} HP)`);

  console.log("\nCOMBAT TEST SUCCESS");
}

main()
  .catch(e => {
    console.error("\nTEST FAILED:", e.message);
    process.exitCode = 1;
  })
  .finally(async () => {
    await sleep(300);
    for (const ws of clients) {
      if (ws.readyState === WebSocket.OPEN) ws.close();
    }
  });

