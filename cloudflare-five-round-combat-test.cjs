const WebSocket = require("ws");

const URL = "wss://sniper-contamination-server.lemonisalgd-86.workers.dev/multiplayer";
const COUNT = 4;
const clients = [];
const info = Array.from({ length: COUNT }, () => ({
  matched: false,
  started: false,
  messages: []
}));

let messageSequence = 0;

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

function latestMessage(type, afterSequence = 0) {
  let latest = null;

  for (const player of info) {
    for (const message of player.messages) {
      if (
        message.type === type &&
        message._sequence > afterSequence &&
        (!latest || message._sequence > latest._sequence)
      ) {
        latest = message;
      }
    }
  }

  return latest;
}

function latestBattleState(afterSequence = 0) {
  return latestMessage("battle-state", afterSequence);
}

function roster(afterSequence = 0) {
  const state = latestBattleState(afterSequence);
  if (!state || !state.players) return null;

  return state.players.map(player => ({
    ...player,
    clientIndex: info.findIndex(c =>
      c.messages.some(m =>
        m.type === "match-found" &&
        m.playerId === player.id
      )
    )
  }));
}

async function hit(shooter, target, shotId, expectedRound) {
  const dx = target.x - shooter.x;
  const dy = target.y - shooter.y;
  const distance = Math.hypot(dx, dy);

  if (!distance) throw new Error("Players overlap");

  const beforeHP = target.hp;
  const startSequence = messageSequence;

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
    const state = latestBattleState(startSequence);

    if (state && state.round === expectedRound && state.players) {
      const current = state.players.find(p => p.id === target.id);

      if (current && current.hp < beforeHP) return true;
    }

    const roundOver = latestMessage(
      "battle-round-over",
      startSequence
    );

    if (roundOver && roundOver.round === expectedRound) {
      const eliminated = roundOver.players?.find(
        p => p.id === target.id && p.hp <= 0
      );
      if (eliminated) return true;
    }

    const eliminatedEvent = latestMessage(
      "battle-player-eliminated",
      startSequence
    );

    return eliminatedEvent?.playerId === target.id;
  }, 5000);

  const state = latestBattleState(startSequence);
  const finalPlayer = state?.players?.find(p => p.id === target.id);

  if (finalPlayer && finalPlayer.hp < beforeHP) {
    return finalPlayer.hp;
  }

  const roundOver = latestMessage("battle-round-over", startSequence);
  if (roundOver?.round === expectedRound) return 0;

  const eliminatedEvent = latestMessage(
    "battle-player-eliminated",
    startSequence
  );

  if (eliminatedEvent?.playerId === target.id) return 0;

  throw new Error("Hit was not confirmed by the server");
}

async function eliminate(shooterId, targetId, label, expectedRound) {
  console.log(`Eliminating ${label}...`);

  let hits = 0;
  const eliminationStart = messageSequence;

  while (true) {
    const players = roster();
    const shooter = players?.find(p => p.id === shooterId);
    const target = players?.find(p => p.id === targetId);

    if (!shooter || !target) {
      throw new Error("Player missing from battle roster");
    }

    if (target.hp <= 0) break;

    if (shooter.clientIndex < 0) {
      throw new Error("Shooter socket mapping failed");
    }

    hits++;

    const hp = await hit(
      shooter,
      target,
      `ROUND-${expectedRound}-${label}-${Date.now()}-${hits}`,
      expectedRound
    );

    if (hp <= 0) break;
  }

  await waitFor(() => {
    const eliminated = latestMessage(
      "battle-player-eliminated",
      eliminationStart
    );

    const roundOver = latestMessage(
      "battle-round-over",
      eliminationStart
    );

    return eliminated?.playerId === targetId ||
      (
        roundOver?.round === expectedRound &&
        roundOver.players?.some(p =>
          p.id === targetId && p.hp <= 0
        )
      );
  }, 5000);

  console.log(`PASS: ${label} eliminated (${hits} hits)`);
}

async function main() {
  try {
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

        message._sequence = ++messageSequence;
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

    const players = roster();
    const team0 = players.filter(p => p.teamId === 0);
    const team1 = players.filter(p => p.teamId === 1);

    if (team0.length !== 2 || team1.length !== 2) {
      throw new Error("Teams were not balanced 2v2");
    }

    const shooterId = team0[0].id;

    console.log("PASS: Teams balanced 2 vs 2");
    console.log("Winner candidate: Team 0");

    for (let round = 1; round <= 5; round++) {
      console.log(`\nROUND ${round}/5`);

      if (round > 1) {
        console.log("Waiting for next round reset...");

        await waitFor(() => {
          const state = latestBattleState();
          return state &&
            state.round === round &&
            state.players?.length === 4 &&
            state.players.every(p => p.hp === 100);
        }, 25000);

        console.log("PASS: Next round reset");
      }

      const roundStartSequence = messageSequence;
      const current = roster();

      const enemies = current.filter(p =>
        p.teamId === 1 && p.hp > 0
      );

      if (enemies.length !== 2) {
        throw new Error(`Expected 2 enemies, found ${enemies.length}`);
      }

      await eliminate(shooterId, enemies[0].id, "ENEMY-1", round);
      await eliminate(shooterId, enemies[1].id, "ENEMY-2", round);

      const roundOver = await waitFor(() => {
        const event = latestMessage(
          "battle-round-over",
          roundStartSequence
        );

        if (!event || event.round !== round || !event.players) {
          return null;
        }

        const winners = event.players.filter(p => p.teamId === 0);

        return winners.length === 2 &&
          winners.every(p =>
            p.teamScore === round &&
            p.roundWins === round
          ) ? event : null;
      }, 15000);

      if (roundOver.winnerTeamId !== 0) {
        throw new Error(`Wrong winner in round ${round}`);
      }

      console.log(`PASS: Team 0 won round ${round}`);
      console.log(`PASS: Score is ${round}-0`);

      if (round < 5 && roundOver.matchEnded !== false) {
        throw new Error("Match ended before five wins");
      }

      if (round === 5) {
        if (roundOver.matchEnded !== true) {
          throw new Error("Match did not end at five wins");
        }

        const ended = await waitFor(
          () => latestMessage(
            "battle-match-ended",
            roundStartSequence
          ),
          10000
        );

        if (ended.winnerTeamId !== 0) {
          throw new Error("Incorrect final match winner");
        }

        if (
          !ended.teamScores ||
          ended.teamScores[0] !== 5 ||
          ended.teamScores[1] !== 0
        ) {
          throw new Error("Final match score was not 5-0");
        }

        console.log("PASS: Match ended at five wins");
        console.log("PASS: Team 0 confirmed as match winner");
        console.log("\nFIVE-ROUND COMBAT TEST SUCCESS");
      }
    }
  } catch (error) {
    console.error("\nTEST FAILED:", error.message);
    process.exitCode = 1;
  } finally {
    await sleep(300);

    for (const ws of clients) {
      if (ws.readyState === WebSocket.OPEN) ws.close();
    }
  }
}

main();
