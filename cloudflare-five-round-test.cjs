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
  if (!clients[i] || clients[i].readyState !== WebSocket.OPEN) {
    throw new Error(`Player ${i} socket is not open`);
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

function latestEvent(type, predicate = () => true) {
  return [...allMessages].reverse().find(m =>
    m.type === type && predicate(m)
  );
}

function roster() {
  const state = [...allMessages].reverse().find(m =>
    m.type === "battle-state" && Array.isArray(m.players)
  );

  if (!state) return null;

  return state.players.map(player => ({
    ...player,
    clientIndex: info.findIndex(p =>
      p.messages.some(m =>
        m.type === "match-found" &&
        m.playerId === player.id
      )
    )
  }));
}

async function hit(shooter, target, shotId) {
  const dx = target.x - shooter.x;
  const dy = target.y - shooter.y;
  const distance = Math.hypot(dx, dy);

  if (!distance) throw new Error("Players overlap");

  const beforeHP = target.hp;
  const messageStart = allMessages.length;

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
    const newMessages = allMessages.slice(messageStart);

    const state = [...newMessages].reverse().find(m =>
      m.type === "battle-state" && Array.isArray(m.players)
    );

    const updated = state?.players?.find(p => p.id === target.id);

    if (updated && updated.hp < beforeHP) return true;

    const eliminated = newMessages.some(m =>
      m.type === "battle-player-eliminated" &&
      m.playerId === target.id
    );

    const roundOver = [...newMessages].reverse().find(m =>
      m.type === "battle-round-over"
    );

    const finalPlayer = roundOver?.players?.find(p =>
      p.id === target.id
    );

    return eliminated || (finalPlayer && finalPlayer.hp <= 0);
  }, 5000);

  const current = roster()?.find(p => p.id === target.id);
  return current && current.hp < beforeHP ? current.hp : 0;
}

async function eliminate(shooterId, targetId, round, label) {
  console.log(`Round ${round}: eliminating ${label}...`);

  let hits = 0;
  let currentHP = roster()?.find(p => p.id === targetId)?.hp;

  if (!Number.isFinite(currentHP)) {
    throw new Error("Could not read enemy starting HP");
  }

  while (currentHP > 0) {
    const players = roster();

    const shooter = players?.find(p => p.id === shooterId);
    const target = players?.find(p => p.id === targetId);

    if (!shooter || !target) {
      throw new Error("Could not find players in battle roster");
    }

    if (target.hp <= 0) break;

    hits++;

    currentHP = await hit(
      shooter,
      target,
      `R${round}-${label}-${hits}`
    );
  }

  await waitFor(() => latestEvent(
    "battle-player-eliminated",
    m => m.playerId === targetId
  ), 5000);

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
      allMessages.push(message);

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

  const initialPlayers = roster();
  const shooter = initialPlayers.find(p => p.teamId === 0);
  const enemies = initialPlayers.filter(p => p.teamId === 1);

  if (!shooter || enemies.length !== 2 || shooter.clientIndex < 0) {
    throw new Error("Could not identify Team 0 shooter and opponents");
  }

  if (enemies.some(p => p.clientIndex < 0)) {
    throw new Error("Could not map enemy players to sockets");
  }

  const shooterId = shooter.id;
  const enemyIds = enemies.map(p => p.id);

  console.log("Teams: 2 vs 2");
  console.log("Target: Team 0 wins five consecutive rounds");

  for (let round = 1; round <= 5; round++) {
    if (round > 1) {
      const previousRound = round - 1;

      console.log(`Waiting for round ${round} to start...`);

      const startIndex = allMessages.length;

      const startEvent = await waitFor(() =>
        latestEvent("battle-round-start", m =>
          Number(m.round) >= round
        ) || allMessages.slice(startIndex).find(m =>
          m.type === "battle-round-start"
        ), 12000
      );

      const state = await waitFor(() => {
        const states = allMessages.slice(startIndex).filter(m =>
          m.type === "battle-state" && Array.isArray(m.players)
        );

        return [...states].reverse().find(m =>
          m.players.length === 4 &&
          m.players.every(p => p.hp === 100 && p.alive !== false)
        );
      }, 12000);

      if (!startEvent || !state) {
        throw new Error(`Round ${round} did not reset correctly`);
      }

      console.log(`PASS: Round ${round} started; all players reset`);
    }

    const currentPlayers = roster();

    const currentShooter = currentPlayers?.find(p =>
      p.id === shooterId
    );

    if (!currentShooter || currentShooter.hp <= 0) {
      throw new Error(`Team 0 shooter unavailable in round ${round}`);
    }

    for (let i = 0; i < enemyIds.length; i++) {
      await eliminate(
        shooterId,
        enemyIds[i],
        round,
        `ENEMY-${i + 1}`
      );
    }

    const roundOver = await waitFor(() =>
      latestEvent("battle-round-over", m =>
        Number(m.round) === round
      ), 12000
    );

    if (roundOver.winnerTeamId !== 0) {
      throw new Error(`Round ${round}: incorrect winner`);
    }

    if (roundOver.matchEnded !== (round === 5)) {
      throw new Error(`Round ${round}: unexpected matchEnded value`);
    }

    const winningPlayers = roundOver.players.filter(p =>
      p.teamId === 0
    );

    if (winningPlayers.length !== 2 ||
        winningPlayers.some(p =>
          p.teamScore !== round || p.roundWins !== round
        )) {
      throw new Error(`Round ${round}: incorrect Team 0 score`);
    }

    console.log(`PASS: Round ${round} won by Team 0 (${round}-0)`);

    if (round === 5) {
      const matchEnded = await waitFor(() =>
        latestEvent("battle-match-ended"), 10000
      );

      if (matchEnded.winnerTeamId !== 0) {
        throw new Error("Incorrect final match winner");
      }

      if (matchEnded.teamScores?.[0] !== 5 ||
          matchEnded.teamScores?.[1] !== 0) {
        throw new Error("Final match score was not 5-0");
      }

      console.log("PASS: Match ended correctly");
      console.log("PASS: Final score is 5-0");
      console.log("PASS: Team 0 declared match winner");
    }
  }

  console.log("\nFIVE-ROUND MATCH TEST SUCCESS");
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

