const WebSocket = require("ws");

const URL = "wss://sniper-contamination-server.lemonisalgd-86.workers.dev/multiplayer";
const COUNT = 10;
const clients = [];
const info = Array.from({ length: COUNT }, () => ({ messages: [] }));

let sequence = 0;
let finished = false;

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

function send(index, data) {
  clients[index].send(JSON.stringify(data));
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

function latestPlayers(types = ["battle-state", "player-states", "battle-round-start", "battle-round-reset", "match-found"]) {
  const messages = info.flatMap(p => p.messages)
    .filter(m => types.includes(m.type) && Array.isArray(m.players))
    .sort((a, b) => b._sequence - a._sequence);

  return messages[0]?.players || null;
}

function clientIndexFor(playerId) {
  return info.findIndex(p =>
    p.messages.some(m =>
      m.type === "match-found" && m.playerId === playerId
    )
  );
}

function finish(success, message) {
  if (finished) return;
  finished = true;

  console.log("\n" + (success ? "SUCCESS: " : "FAILED: ") + message);

  for (const ws of clients) {
    if (ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ type: "leave-room" }));
      ws.close();
    }
  }

  process.exitCode = success ? 0 : 1;
  setTimeout(() => process.exit(), 500);
}

async function shoot(shooter, target, shotId, expectedHP) {
  const dx = target.x - shooter.x;
  const dy = target.y - shooter.y;
  const distance = Math.hypot(dx, dy);

  if (!distance) throw new Error("Shooter and target overlap");

  const startSequence = sequence;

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

  return waitFor(() => {
    const messages = info.flatMap(p => p.messages)
      .filter(m =>
        m._sequence > startSequence &&
        ["battle-state", "battle-round-over"].includes(m.type) &&
        Array.isArray(m.players)
      )
      .sort((a, b) => b._sequence - a._sequence);

    const update = messages.find(m =>
      m.players.some(p =>
        p.id === target.id && p.hp === expectedHP
      )
    );

    return update || null;
  }, 5000);
}

async function main() {
  console.log("Connecting 10 players...");

  for (let i = 0; i < COUNT; i++) {
    const ws = new WebSocket(URL);
    clients.push(ws);

    ws.on("message", raw => {
      try {
        const message = JSON.parse(raw.toString());
        message._sequence = ++sequence;
        info[i].messages.push(message);

        if (message.type === "match-found") {
          send(i, { type: "loading-ready" });
        }
      } catch {}
    });

    ws.on("error", error => {
      console.log(`Player ${i + 1} socket error:`, error.message);
    });
  }

  await Promise.all(clients.map(ws =>
    new Promise((resolve, reject) => {
      ws.once("open", resolve);
      ws.once("error", reject);
    })
  ));

  console.log("PASS: All 10 players connected");

  clients.forEach((ws, i) => {
    send(i, {
      type: "queue-join",
      mode: "battle",
      requiredPlayers: COUNT
    });
  });

  await waitFor(() =>
    info.every(p => p.messages.some(m => m.type === "match-found"))
  , 30000);

  console.log("PASS: All 10 players matched");

  await waitFor(() =>
    info.every(p =>
      p.messages.some(m => m.type === "game-start" && m.mode === "battle")
    )
  , 30000);

  console.log("PASS: All 10 players started battle");

  const matches = info.map(p =>
    p.messages.find(m => m.type === "match-found")
  );

  const roomCodes = [...new Set(matches.map(m => m.roomCode))];

  if (roomCodes.length !== 1) {
    throw new Error("Players were not placed in the same room");
  }

  let players = latestPlayers();

  if (!players || players.length !== COUNT) {
    throw new Error("Expected a 10-player battle roster");
  }

  players = players.map(p => ({
    ...p,
    clientIndex: clientIndexFor(p.id)
  }));

  if (players.some(p => p.clientIndex < 0)) {
    throw new Error("Could not map every player to its socket");
  }

  const team0 = players.filter(p => p.teamId === 0);
  const team1 = players.filter(p => p.teamId === 1);

  if (team0.length !== 5 || team1.length !== 5) {
    throw new Error(`Incorrect teams: ${team0.length} vs ${team1.length}`);
  }

  console.log("PASS: Teams balanced 5 vs 5");

  // Movement broadcast test
  console.log("\nTesting movement broadcasts...");

  for (let i = 0; i < COUNT; i++) {
    const p = players.find(player => player.clientIndex === i);

    for (let n = 0; n < 5; n++) {
      send(i, {
        type: "player-state",
        x: p.x,
        y: p.y,
        angle: 0,
        sprinting: false,
        phaseShift: false,
        touchDeathActive: false,
        touchDeathTimer: 0,
        alive: true
      });
    }
  }

  await waitFor(() =>
    info.every(p =>
      p.messages.some(m =>
        m.type === "player-states" &&
        Array.isArray(m.players) &&
        m.players.length === COUNT
      )
    )
  , 10000);

  console.log("PASS: Movement updates broadcast to all 10 players");

  // Refresh positions after movement
  players = latestPlayers().map(p => ({
    ...p,
    clientIndex: clientIndexFor(p.id)
  }));

  const shooter = players.find(p => p.teamId === 0);
  const teammate = players.find(p =>
    p.teamId === shooter.teamId && p.id !== shooter.id
  );

  if (!shooter || !teammate) {
    throw new Error("Could not identify shooter and teammate");
  }

  // Friendly fire test
  console.log("\nTesting friendly fire...");

  const friendlyHP = teammate.hp;

  const friendlyId = "TEN-FRIENDLY-TEST";

  send(shooter.clientIndex, {
    type: "player-projectile",
    kind: "shot",
    shotId: friendlyId,
    x: shooter.x,
    y: shooter.y,
    vx: 0.5,
    vy: 0,
    aspectRatio: 1
  });

  await sleep(150);

  send(shooter.clientIndex, {
    type: "battle-hit",
    targetId: teammate.id,
    shotId: friendlyId,
    hitRadius: 0.05
  });

  await sleep(500);

  const afterFriendly = latestPlayers().find(p => p.id === teammate.id);

  if (!afterFriendly || afterFriendly.hp !== friendlyHP) {
    throw new Error("Friendly fire was not blocked");
  }

  console.log("PASS: Friendly fire blocked");

  // Eliminate all five opponents
  console.log("\nStarting 5v5 combat and elimination test...");

  const enemies = players.filter(p => p.teamId !== shooter.teamId);

  let shotNumber = 0;

  for (const originalEnemy of enemies) {
    console.log(`\nEliminating enemy ${enemies.indexOf(originalEnemy) + 1}...`);

    for (let hp = 100; hp > 0; hp--) {
      const currentPlayers = latestPlayers();
      const currentShooter = currentPlayers.find(p => p.id === shooter.id);
      const target = currentPlayers.find(p => p.id === originalEnemy.id);

      if (!currentShooter || !target || target.hp !== hp) {
        throw new Error("Unexpected player HP or missing player");
      }

      shotNumber++;

      await shoot(
        { ...currentShooter, clientIndex: shooter.clientIndex },
        target,
        `TEN-SHOT-${shotNumber}`,
        hp - 1
      );

      if (hp === 100) {
        console.log("PASS: Enemy damage registered");
      }
    }

    console.log("PASS: Enemy eliminated (100 hits)");
  }

  // Verify round score
  console.log("\nChecking round result...");

  const roundOver = await waitFor(() =>
    info.flatMap(p => p.messages)
      .filter(m => m.type === "battle-round-over")
      .sort((a, b) => b._sequence - a._sequence)[0]
  , 10000);

  if (roundOver.winnerTeamId !== shooter.teamId) {
    throw new Error("Expected shooter team to win the round");
  }

  const winningPlayers = roundOver.players.filter(
    p => p.teamId === shooter.teamId
  );

  if (!winningPlayers.length ||
      !winningPlayers.every(p => p.teamScore === 1 && p.roundWins === 1)) {
    throw new Error("Team score or round win was not updated correctly");
  }

  console.log("PASS: All five enemies eliminated");
  console.log("PASS: Team won the round");
  console.log("PASS: Team score updated to 1-0");

  finish(true, "10-player combat stress test passed!");
}

main().catch(error => {
  finish(false, error.message);
});

setTimeout(() => {
  finish(false, "Overall test timed out.");
}, 600000);



