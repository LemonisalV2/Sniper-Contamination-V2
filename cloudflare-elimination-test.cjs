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
  if (!clients[i] || clients[i].readyState !== WebSocket.OPEN) {
    throw new Error(`Player ${i} socket is not open`);
  }
  clients[i].send(JSON.stringify(data));
}

function waitFor(fn, timeout = 10000) {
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

function roster() {
  for (const p of info) {
    const latest = [...p.messages].reverse()
      .find(m => m.type === "battle-state" && m.players);
    if (latest) {
      return latest.players.map(player => ({
        ...player,
        clientIndex: info.findIndex(p =>
          p.messages.some(m =>
            m.type === "match-found" &&
            m.playerId === player.id
          )
        )
      }));
    }
  }
  return null;
}

function latestEvent(type) {
  for (const p of info) {
    const event = [...p.messages].reverse()
      .find(m => m.type === type);
    if (event) return event;
  }
  return null;
}

async function hit(shooter, target, shotId) {
  const dx = target.x - shooter.x;
  const dy = target.y - shooter.y;
  const distance = Math.hypot(dx, dy);

  if (!distance) throw new Error("Players overlap");
  if (![shooter.x, shooter.y, target.x, target.y].every(Number.isFinite)) {
    throw new Error("Invalid player coordinates");
  }

  const beforeHP = target.hp;

  send(shooter.clientIndex, {
    type: "player-projectile",
    kind: "shot",
    shotId,
    x: shooter.x,
    y: shooter.y,
    vx: dx / distance * 0.5,
    vy: dy / distance * 0.5,
    aspectRatio: 1
  });

  await sleep(150);

  send(shooter.clientIndex, {
    type: "battle-hit",
    targetId: target.id,
    shotId,
    hitRadius: 0.05
  });

  await waitFor(() => {
    const current = roster()?.find(p => p.id === target.id);

    if (current && current.hp < beforeHP) return true;

    const eliminated = info.some(p => p.messages.some(m =>
      m.type === "battle-player-eliminated" &&
      m.playerId === target.id
    ));

    const roundOver = latestEvent("battle-round-over");
    const roundOverPlayer = roundOver?.players?.find(p =>
      p.id === target.id
    );

    return eliminated || (roundOverPlayer && roundOverPlayer.hp <= 0);
  }, 5000);

  const finalState = roster()?.find(p => p.id === target.id);
  return finalState && finalState.hp < beforeHP ? finalState.hp : 0;
}

async function eliminate(shooter, target, label) {
  console.log(`Eliminating ${label}...`);

  let currentHP = target.hp;
  let hits = 0;

  while (currentHP > 0) {
    const currentShooter = roster().find(p => p.id === shooter.id);
    const currentTarget = roster().find(p => p.id === target.id);

    if (!currentShooter || !currentTarget) {
      throw new Error("Player disappeared from battle roster");
    }

    if (currentTarget.hp <= 0) break;

    const shotId = `ELIM-${label}-${++hits}`;
    currentHP = await hit(currentShooter, currentTarget, shotId);
  }

  await waitFor(
    () => info.some(p => p.messages.some(m =>
      m.type === "battle-player-eliminated" &&
      m.playerId === target.id
    )),
    5000
  );

  console.log(`PASS: ${label} eliminated (${hits} hits)`);
}

async function main() {
  console.log("Connecting 4 players...");

  for (let i = 0; i < COUNT; i++) {
    const ws = new WebSocket(URL);
    clients.push(ws);

    ws.on("message", raw => {
      let message;
      try {
        message = JSON.parse(raw.toString());
      } catch {
        return;
      }

      info[i].messages.push(message);

      if (message.type === "match-found") {
        info[i].matched = true;
        send(i, { type: "loading-ready" });
      }

      if (message.type === "game-start") {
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
  console.log("PASS: 4 players started battle");

  await waitFor(() => roster()?.length === 4, 10000);
  await sleep(300);

  let players = roster().map(p => ({ ...p, clientIndex: -1 }));

  for (let i = 0; i < COUNT; i++) {
    const match = info[i].messages.find(m => m.type === "match-found");
    if (match) {
      const p = players.find(x => x.id === match.playerId);
      if (p) p.clientIndex = i;
    }
  }

  const shooter = players.find(p => p.teamId === 0);
  const enemies = players.filter(p => p.teamId === 1);

  if (!shooter || enemies.length !== 2 || shooter.clientIndex < 0) {
    throw new Error("Could not identify shooter and both opponents");
  }

  if (enemies.some(p => p.clientIndex < 0)) {
    throw new Error("Could not map enemy players to sockets");
  }

  console.log("Teams: 2 vs 2");
  console.log("Winner candidate: Team 0");

  await eliminate(shooter, enemies[0], "ENEMY-1");
  await eliminate(shooter, enemies[1], "ENEMY-2");

  const roundOver = await waitFor(
    () => latestEvent("battle-round-over"),
    10000
  );

  if (roundOver.winnerTeamId !== 0) {
    throw new Error(`Wrong round winner: ${roundOver.winnerTeamId}`);
  }
  console.log("PASS: Correct round winner (Team 0)");

  if (roundOver.matchEnded !== false) {
    throw new Error("Match unexpectedly ended after the first round");
  }
  console.log("PASS: Match remains active");

  const winningPlayers = roundOver.players.filter(p => p.teamId === 0);

  if (winningPlayers.length !== 2 ||
      winningPlayers.some(p => p.teamScore !== 1 || p.roundWins !== 1)) {
    throw new Error("Winning team score did not update to 1");
  }

  console.log("PASS: Team 0 round score increased to 1");
  console.log("\nELIMINATION TEST SUCCESS");
}

main()
  .catch(error => {
    console.error("\nTEST FAILED:", error.message);
    process.exitCode = 1;
  })
  .finally(async () => {
    await sleep(300);
    for (const ws of clients) {
      if (ws.readyState === WebSocket.OPEN) ws.close();
    }
  });


