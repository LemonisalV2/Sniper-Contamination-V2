var __defProp = Object.defineProperty;
var __name = (target, value) => __defProp(target, "name", { value, configurable: true });

// cloudflare-server/src/index.js
import { DurableObject } from "cloudflare:workers";
var __defProp2 = Object.defineProperty;
var __name2 = /* @__PURE__ */ __name((target, value) => __defProp2(target, "name", { value, configurable: true }), "__name");
var MAX_PLAYERS = 10;
var BATTLE_MAX_ROUND_WINS = 5;
var BATTLE_HIT_DAMAGE = 1;
var BATTLE_HIT_COOLDOWN_MS = 50;
var GAME_UPDATE_INTERVAL_MS = 1e3;
var ROOM_CODE_CHARACTERS = "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";
var TEAM_SNIPER_TYPES = ["green", "red", "orange", "purpleTriangle", "blue", "yellowStar"];
var TEAM_PROJECTILE_TYPES = ["green", "red", "orange", "purple", "blue", "yellowStar"];
var TEAM_EMP_COOLDOWN_MS = 25e3;
function createInitialState() {
  return { queues: {}, rooms: {}, admins: {} };
}
__name(createInitialState, "createInitialState");
__name2(createInitialState, "createInitialState");
function createPlayer() {
  return {
    id: crypto.randomUUID(),
    x: 0.5,
    y: 0.5,
    angle: 0,
    sprinting: false,
    phaseShift: false,
    touchDeathActive: false,
    touchDeathTimer: 0,
    alive: true,
    score: 0,
    lastStateAt: Date.now(),
    teamId: null,
    teamSlot: null,
    teamScore: 0,
    connected: true,
    hp: 100,
    invincible: false,
    roundWins: 0,
    matchScore: 0
  };
}
__name(createPlayer, "createPlayer");
__name2(createPlayer, "createPlayer");
function playersIn(room) {
  return room.playerIds.map((id) => room.players[id]).filter(Boolean).map((player) => ({
    id: player.id,
    teamId: player.teamId,
    teamSlot: player.teamSlot,
    teamScore: player.teamId === 0 || player.teamId === 1 ? room.teamScores?.[player.teamId] || 0 : 0,
    connected: true,
    hp: Number.isFinite(player.hp) ? player.hp : 100,
    roundWins: player.roundWins || 0,
    matchScore: player.matchScore || 0,
    x: player.x,
    y: player.y,
    angle: player.angle,
    sprinting: player.sprinting,
    phaseShift: player.phaseShift,
    touchDeathActive: player.touchDeathActive,
    touchDeathTimer: player.touchDeathTimer,
    alive: player.alive && Date.now() - player.lastStateAt < 1200
  }));
}
__name(playersIn, "playersIn");
__name2(playersIn, "playersIn");
function battlePlayersIn(room) {
  return Object.values(room.battleRoster || {}).map((player) => ({
    id: player.id,
    teamId: player.teamId,
    teamSlot: player.teamSlot,
    teamScore: room.teamScores[player.teamId] || 0,
    connected: player.connected,
    hp: Number.isFinite(player.hp) ? player.hp : 100,
    roundWins: player.roundWins || 0,
    matchScore: player.matchScore || 0,
    x: player.x,
    y: player.y,
    angle: player.angle,
    sprinting: player.sprinting,
    phaseShift: player.phaseShift,
    touchDeathActive: player.touchDeathActive,
    touchDeathTimer: player.touchDeathTimer,
    alive: player.connected && player.alive && Date.now() - player.lastStateAt < 1200
  }));
}
__name(battlePlayersIn, "battlePlayersIn");
__name2(battlePlayersIn, "battlePlayersIn");
function oxygenState(room) {
  return {
    type: "oxygen-update",
    oxygen: room.oxygen,
    elapsed: room.startedAt === null ? 0 : (Date.now() - room.startedAt) / 1e3,
    startedAt: room.startedAt,
    serverTime: Date.now()
  };
}
__name(oxygenState, "oxygenState");
__name2(oxygenState, "oxygenState");
function distanceToSegmentSquared(px, py, x1, y1, x2, y2) {
  const dx = x2 - x1;
  const dy = y2 - y1;
  if (dx === 0 && dy === 0) {
    const ox2 = px - x1;
    const oy2 = py - y1;
    return ox2 * ox2 + oy2 * oy2;
  }
  const t = Math.max(0, Math.min(
    1,
    ((px - x1) * dx + (py - y1) * dy) / (dx * dx + dy * dy)
  ));
  const ox = px - (x1 + t * dx);
  const oy = py - (y1 + t * dy);
  return ox * ox + oy * oy;
}
__name(distanceToSegmentSquared, "distanceToSegmentSquared");
__name2(distanceToSegmentSquared, "distanceToSegmentSquared");
function battleShotCanHitTarget(shot, targetX, targetY, radius) {
  const aspectRatio = Number.isFinite(shot.aspectRatio) ? shot.aspectRatio : 1;
  const scaleX = Math.max(1, aspectRatio);
  const scaleY = Math.max(1, 1 / aspectRatio);
  let x = shot.x * scaleX;
  let y = shot.y * scaleY;
  let vx = shot.vx * scaleX;
  let vy = shot.vy * scaleY;
  const scaledTargetX = targetX * scaleX;
  const scaledTargetY = targetY * scaleY;
  const radiusSquared = radius * radius;
  let remaining = 2.5;
  let bounces = 0;
  while (remaining > 0) {
    const timeToVerticalWall = vx > 0 ? (scaleX - x) / vx : vx < 0 ? -x / vx : Infinity;
    const timeToHorizontalWall = vy > 0 ? (scaleY - y) / vy : vy < 0 ? -y / vy : Infinity;
    const timeToWall = Math.min(timeToVerticalWall, timeToHorizontalWall);
    const segmentTime = Math.min(remaining, timeToWall);
    const endX = x + vx * segmentTime;
    const endY = y + vy * segmentTime;
    if (distanceToSegmentSquared(
      scaledTargetX,
      scaledTargetY,
      x,
      y,
      endX,
      endY
    ) <= radiusSquared) return true;
    if (!Number.isFinite(timeToWall) || timeToWall > remaining || bounces >= 3) {
      return false;
    }
    x = endX;
    y = endY;
    if (Math.abs(timeToVerticalWall - timeToWall) < 1e-9) vx = -vx;
    if (Math.abs(timeToHorizontalWall - timeToWall) < 1e-9) vy = -vy;
    bounces++;
    remaining -= timeToWall;
  }
  return false;
}
__name(battleShotCanHitTarget, "battleShotCanHitTarget");
__name2(battleShotCanHitTarget, "battleShotCanHitTarget");
function createRoomCode(existingRooms) {
  let code;
  do {
    const bytes = crypto.getRandomValues(new Uint8Array(5));
    code = Array.from(
      bytes,
      (byte) => ROOM_CODE_CHARACTERS[byte % ROOM_CODE_CHARACTERS.length]
    ).join("");
  } while (existingRooms[code]);
  return code;
}
__name(createRoomCode, "createRoomCode");
__name2(createRoomCode, "createRoomCode");
var GameServer = class extends DurableObject {
  static {
    __name(this, "GameServer");
  }
  static {
    __name2(this, "GameServer");
  }
  constructor(ctx, env) {
    super(ctx, env);
    this.env = env;
    this.ready = ctx.blockConcurrencyWhile(async () => {
      this.data = await ctx.storage.get("gameState") ?? createInitialState();
      this.data.admins ??= {};
    });
  }
  async save() {
    await this.ctx.storage.put("gameState", this.data);
  }
  getAttachment(socket) {
    return socket.deserializeAttachment() ?? {};
  }
  updateAttachment(socket, changes) {
    socket.serializeAttachment({
      ...this.getAttachment(socket),
      ...changes
    });
  }
  getAccountRole(socket) {
    const accountId = this.getAttachment(socket).accountId;
    if (!accountId) return "player";
    if (accountId === "3") return "owner";
    const signedRole = this.getAttachment(socket).role;
    return signedRole === "admin" ? "admin" : "player";
  }
  getSocket(playerId) {
    return this.ctx.getWebSockets().find(
      (socket) => this.getAttachment(socket).playerId === playerId
    );
  }
  send(socket, message) {
    if (socket?.readyState === WebSocket.OPEN) {
      socket.send(JSON.stringify(message));
    }
  }
  sendToPlayer(playerId, message) {
    this.send(this.getSocket(playerId), message);
  }
  broadcastPlayerIds(playerIds, message) {
    for (const playerId of playerIds) {
      this.sendToPlayer(playerId, message);
    }
  }
  getRoomForSocket(socket) {
    const attachment = this.getAttachment(socket);
    const room = this.data.rooms[attachment.roomCode];
    if (!room || !room.playerIds.includes(attachment.playerId)) {
      return null;
    }
    return {
      room,
      playerId: attachment.playerId
    };
  }
  async handleAuthenticate(socket, message) {
    const attachment = this.getAttachment(socket);
    if (attachment.authAttempted) {
      this.send(socket, { type: "authenticated", success: false, reason: "duplicate_attempt" });
      return;
    }
    this.updateAttachment(socket, { authAttempted: true });
    if (attachment.queueKey || attachment.roomCode) {
      this.send(socket, {
        type: "authenticated",
        success: false,
        reason: "socket_already_in_use"
      });
      return;
    }
    const secret = this.env.MULTIPLAYER_TOKEN_SECRET;
    const token = message.token;
    if (typeof secret !== "string" || new TextEncoder().encode(secret).length < 32 || typeof token !== "string" || token.length > 2048) {
      this.send(socket, { type: "authenticated", success: false, reason: "configuration_or_token" });
      return;
    }
    try {
      const parts = token.split(".");
      if (parts.length !== 2) throw new Error("Invalid token");
      const decodeBase64Url = /* @__PURE__ */ __name((value) => {
        const normalized = value.replace(/-/g, "+").replace(/_/g, "/");
        const padded = normalized + "=".repeat((4 - normalized.length % 4) % 4);
        const binary = atob(padded);
        return Uint8Array.from(binary, (character) => character.charCodeAt(0));
      }, "decodeBase64Url");
      const payloadBytes = decodeBase64Url(parts[0]);
      const signatureBytes = decodeBase64Url(parts[1]);
      const payload = JSON.parse(new TextDecoder().decode(payloadBytes));
      const key = await crypto.subtle.importKey(
        "raw",
        new TextEncoder().encode(secret),
        { name: "HMAC", hash: "SHA-256" },
        false,
        ["verify"]
      );
      const validSignature = await crypto.subtle.verify(
        "HMAC",
        key,
        signatureBytes,
        new TextEncoder().encode(parts[0])
      );
      const now = Math.floor(Date.now() / 1e3);
      const validPayload = payload && payload.iss === "sniper-contamination" && typeof payload.sub === "string" && /^[0-9]+$/.test(payload.sub) && Number.isSafeInteger(payload.exp) && payload.exp > now && payload.exp <= now + 180 && typeof payload.username === "string" && /^[A-Za-z0-9_]{3,20}$/.test(payload.username) && ["owner", "admin", "player"].includes(payload.role) && (payload.sub === "3" ? payload.role === "owner" : payload.role !== "owner");
      if (!validSignature || !validPayload) {
        this.send(socket, { type: "authenticated", success: false, reason: "signature_or_claims" });
        return;
      }
      this.updateAttachment(socket, {
        authenticated: true,
        accountId: payload.sub,
        username: payload.username,
        role: payload.role
      });
      this.send(socket, {
        type: "authenticated",
        success: true,
        username: payload.username,
        role: this.getAccountRole(socket)
      });
    } catch {
      this.send(socket, { type: "authenticated", success: false, reason: "verification_exception" });
    }
  }
  async handleChatMessage(socket, message) {
    const result = this.getRoomForSocket(socket);
    if (!result) return;
    const { room, playerId } = result;
    const player = room.players[playerId];
    if (!player || room.startedAt === null || !["team", "battle"].includes(room.mode) || typeof message.text !== "string") {
      return;
    }
    const now = Date.now();
    if (!room.lastChatAt) room.lastChatAt = {};
    const lastChatAt = room.lastChatAt[playerId] || 0;
    if (lastChatAt && now - lastChatAt < 700) return;
    const text = message.text.replace(/[\x00-\x1F\x7F]/g, " ").trim().slice(0, 120);
    if (!text) return;
    if (text.startsWith("/")) {
      const [command] = text.split(/\s+/);
      const normalizedCommand = command.toLowerCase();
      const role = this.getAccountRole(socket);
      const reply = /* @__PURE__ */ __name((content) => {
        this.send(socket, {
          type: "chat-message",
          senderId: "server",
          senderName: "SERVER",
          text: content
        });
      }, "reply");
      if (normalizedCommand === "/adminhelp" || normalizedCommand === "/help") {
        if (role === "player") {
          reply("Admin access required.");
        } else {
          reply("ADMIN COMMANDS: /status | /players | /room | /snipers | /announce message");
        }
        return;
      }
      if (normalizedCommand === "/players" || normalizedCommand === "/room" || normalizedCommand === "/status" || normalizedCommand === "/snipers") {
        if (role === "player") {
          reply("Admin access required.");
          return;
        }
        if (normalizedCommand === "/players") {
          const names = room.playerIds.map((id) => {
            const playerSocket = this.getSocket(id);
            return playerSocket ? this.getAttachment(playerSocket).username || `Player ${id.slice(0, 4)}` : null;
          }).filter(Boolean);
          reply(`PLAYERS (${names.length}/${room.playerIds.length}): ${names.join(", ")}`);
        } else if (normalizedCommand === "/room") {
          reply(`ROOM: ${room.mode.toUpperCase()} MODE \xB7 ${room.playerIds.length} PLAYER(S)`);
        } else if (normalizedCommand === "/snipers") {
          const counts = room.teamSniperCounts || {};
          const total = TEAM_SNIPER_TYPES.reduce((sum, type) => sum + (counts[type] || 0), 0);
          const summary = TEAM_SNIPER_TYPES.filter((type) => counts[type] > 0).map((type) => `${type}: ${counts[type]}`).join(", ");
          reply(`TEAM SNIPERS: ${total}${summary ? ` \xB7 ${summary}` : ""}`);
        } else {
          const connectedCount = room.playerIds.filter((id) => this.getSocket(id)).length;
          reply(`STATUS: ${room.mode.toUpperCase()} MODE \xB7 ${connectedCount}/${room.playerIds.length} PLAYER(S) CONNECTED \xB7 YOUR ROLE: ${role.toUpperCase()}`);
        }
        return;
      }
      if (normalizedCommand === "/god") {
        if (role === "player") {
          reply("Admin access required.");
          return;
        }
        reply("Online invincibility is disabled. Use the owner controls in offline solo mode.");
        return;
      }
      if (normalizedCommand === "/announce") {
        if (role === "player") {
          reply("Admin access required.");
          return;
        }
        const announcement = text.slice(command.length).trim().slice(0, 100);
        if (!announcement) {
          reply("Usage: /announce message");
          return;
        }
        this.broadcastPlayerIds(room.playerIds, {
          type: "chat-message",
          senderId: "server",
          senderName: "ANNOUNCEMENT",
          text: announcement
        });
        return;
      }
      reply("Unknown command. Use /adminhelp to see available commands.");
      return;
    }
    room.lastChatAt[playerId] = now;
    this.broadcastPlayerIds(room.playerIds, {
      type: "chat-message",
      senderId: playerId,
      senderName: this.getAttachment(socket).username || `Player ${playerId.slice(0, 4)}`,
      text
    });
  }
  async handlePlayerState(socket, message) {
    const result = this.getRoomForSocket(socket);
    if (!result) return;
    const { room, playerId } = result;
    const player = room.players[playerId];
    if (!player || room.startedAt === null) return;
    if (room.mode === "battle" && room.battleRoundOver && room.battleRoundReset) {
      return;
    }
    if (!Number.isFinite(message.x) || !Number.isFinite(message.y)) {
      return;
    }
    player.x = Math.max(0, Math.min(1, message.x));
    player.y = Math.max(0, Math.min(1, message.y));
    if (Number.isFinite(message.angle)) {
      player.angle = message.angle;
    }
    player.sprinting = message.sprinting === true;
    player.phaseShift = message.phaseShift === true;
    player.touchDeathActive = message.touchDeathActive === true;
    if (Number.isFinite(message.touchDeathTimer)) {
      player.touchDeathTimer = Math.max(
        0,
        Math.min(3, message.touchDeathTimer)
      );
    }
    player.alive = message.alive !== false;
    player.lastStateAt = Date.now();
    this.broadcastPlayerIds(room.playerIds, {
      type: "player-states",
      players: room.mode === "battle" ? battlePlayersIn(room) : playersIn(room)
    });
  }
  async handlePlayerProjectile(socket, message) {
    const result = this.getRoomForSocket(socket);
    if (!result) return;
    const { room, playerId } = result;
    if (room.startedAt === null || !["shot", "grenade"].includes(message.kind) || room.mode === "battle" && message.kind !== "shot" || !Number.isFinite(message.x) || !Number.isFinite(message.y) || !Number.isFinite(message.vx) || !Number.isFinite(message.vy) || room.mode === "battle" && (!Number.isFinite(message.aspectRatio) || message.aspectRatio < 0.1 || message.aspectRatio > 10) || message.x < 0 || message.x > 1 || message.y < 0 || message.y > 1 || Math.abs(message.vx) > 5 || Math.abs(message.vy) > 5 || Math.hypot(message.vx, message.vy) > 5) {
      return;
    }
    if (message.kind === "grenade" && (!Number.isFinite(message.targetX) || !Number.isFinite(message.targetY) || message.targetX < 0 || message.targetX > 1 || message.targetY < 0 || message.targetY > 1)) {
      return;
    }
    const forwardedShotId = typeof message.shotId === "string" && /^[A-Z0-9-]{1,64}$/i.test(message.shotId) ? message.shotId : void 0;
    const forwarded = {
      type: "player-projectile",
      shooterId: playerId,
      shotId: forwardedShotId,
      kind: message.kind,
      x: message.x,
      y: message.y,
      vx: message.vx,
      vy: message.vy
    };
    if (room.mode === "battle" && message.kind === "shot") {
      forwarded.aspectRatio = message.aspectRatio;
      if (forwardedShotId) {
        const now = Date.now();
        for (const [id, shot] of Object.entries(room.battleShots)) {
          if (now - shot.createdAt > 5e3) {
            delete room.battleShots[id];
          }
        }
        room.battleShots[forwardedShotId] = {
          ownerPlayerId: playerId,
          x: message.x,
          y: message.y,
          vx: message.vx,
          vy: message.vy,
          aspectRatio: message.aspectRatio,
          createdAt: now
        };
        const shotEntries = Object.entries(room.battleShots);
        if (shotEntries.length > 500) {
          for (const [id, shot] of shotEntries) {
            if (now - shot.createdAt > 5e3 || Object.keys(room.battleShots).length > 500) {
              delete room.battleShots[id];
            }
          }
        }
      }
    }
    if (message.kind === "grenade") {
      forwarded.targetX = message.targetX;
      forwarded.targetY = message.targetY;
    }
    for (const id of room.playerIds) {
      if (id !== playerId) {
        this.sendToPlayer(id, forwarded);
      }
    }
    if (room.mode === "battle") {
      await this.save();
    }
  }
  async handleTeamSniperState(socket, message) {
    const result = this.getRoomForSocket(socket);
    if (!result) return;
    const { room, playerId } = result;
    if (room.mode !== "team" || room.startedAt === null || room.hostId !== playerId || !Array.isArray(message.snipers) || message.snipers.length > 512) return;
    const now = Date.now();
    if (room.lastTeamSniperStateAt && now - room.lastTeamSniperStateAt < 100) return;
    const ids = /* @__PURE__ */ new Set();
    const counts = Object.fromEntries(TEAM_SNIPER_TYPES.map((type) => [type, 0]));
    const snipers = [];
    for (const state of message.snipers) {
      if (!state || !TEAM_SNIPER_TYPES.includes(state.type) || typeof state.id !== "string" || !/^[A-Z0-9-]{1,64}$/i.test(state.id) || ids.has(state.id) || !Number.isFinite(state.x) || state.x < 0 || state.x > 1 || !Number.isFinite(state.y) || state.y < 0 || state.y > 1 || !Number.isFinite(state.radius) || state.radius <= 0 || state.radius > 0.2 || !Number.isFinite(state.hp) || state.hp < 0 || !Number.isFinite(state.maxHp) || state.maxHp < 1 || state.maxHp > 1e3 || state.hp > state.maxHp || !Number.isFinite(state.vx) || Math.abs(state.vx) > 5 || !Number.isFinite(state.vy) || Math.abs(state.vy) > 5 || !Number.isFinite(state.knockImpulseX) || Math.abs(state.knockImpulseX) > 5 || !Number.isFinite(state.knockImpulseY) || Math.abs(state.knockImpulseY) > 5 || !Number.isFinite(state.knockTime) || state.knockTime < 0 || state.knockTime > 60 || !Number.isFinite(state.stunTimer) || state.stunTimer < 0 || state.stunTimer > 60 || !Number.isFinite(state.shootTimer) || state.shootTimer < 0 || state.shootTimer > 60 || !Number.isFinite(state.spawnProgress) || state.spawnProgress < 0 || state.spawnProgress > 1 || state.targetPlayerId !== null && !room.playerIds.includes(state.targetPlayerId)) return;
      ids.add(state.id);
      counts[state.type]++;
      snipers.push({
        id: state.id,
        type: state.type,
        x: state.x,
        y: state.y,
        radius: state.radius,
        hp: state.hp,
        maxHp: state.maxHp,
        vx: state.vx,
        vy: state.vy,
        knockImpulseX: state.knockImpulseX,
        knockImpulseY: state.knockImpulseY,
        knockTime: state.knockTime,
        stunTimer: state.stunTimer,
        shootTimer: state.shootTimer,
        spawnProgress: state.spawnProgress,
        targetPlayerId: state.targetPlayerId
      });
    }
    room.lastTeamSniperStateAt = now;
    room.teamSniperCounts = counts;
    this.broadcastPlayerIds(room.playerIds.filter((id) => id !== playerId), {
      type: "team-sniper-state",
      hostId: playerId,
      snipers
    });
  }
  async handleTeamEnemyProjectiles(socket, message) {
    const result = this.getRoomForSocket(socket);
    if (!result) return;
    const { room, playerId } = result;
    if (room.mode !== "team" || room.startedAt === null || room.hostId !== playerId || !Array.isArray(message.projectiles) || message.projectiles.length < 1 || message.projectiles.length > 64) return;
    const now = Date.now();
    if (!room.teamProjectileRate || now - room.teamProjectileRate.startedAt >= 1e3) {
      room.teamProjectileRate = { startedAt: now, count: 0 };
    }
    if (room.teamProjectileRate.count + message.projectiles.length > 600) return;
    const projectiles = [];
    for (const projectile of message.projectiles) {
      if (!projectile || !TEAM_PROJECTILE_TYPES.includes(projectile.projectileType) || !Number.isFinite(projectile.x) || projectile.x < 0 || projectile.x > 1 || !Number.isFinite(projectile.y) || projectile.y < 0 || projectile.y > 1 || !Number.isFinite(projectile.vx) || Math.abs(projectile.vx) > 5 || !Number.isFinite(projectile.vy) || Math.abs(projectile.vy) > 5 || !Number.isFinite(projectile.radius) || projectile.radius <= 0 || projectile.radius > 0.1 || projectile.targetPlayerId !== null && !room.playerIds.includes(projectile.targetPlayerId)) return;
      projectiles.push({
        projectileType: projectile.projectileType,
        x: projectile.x,
        y: projectile.y,
        vx: projectile.vx,
        vy: projectile.vy,
        radius: projectile.radius,
        targetPlayerId: projectile.targetPlayerId
      });
    }
    room.teamProjectileRate.count += projectiles.length;
    this.broadcastPlayerIds(room.playerIds.filter((id) => id !== playerId), {
      type: "team-enemy-projectiles",
      hostId: playerId,
      projectiles
    });
  }
  async handleTeamEmpRequest(socket) {
    const result = this.getRoomForSocket(socket);
    if (!result) return;
    const { room, playerId } = result;
    if (room.mode !== "team" || room.startedAt === null) return;
    const now = Date.now();
    room.lastTeamEmpAt ??= {};
    if (now - (room.lastTeamEmpAt[playerId] || 0) < TEAM_EMP_COOLDOWN_MS) return;
    const player = room.players[playerId];
    if (!player || !Number.isFinite(player.x) || !Number.isFinite(player.y)) return;
    room.lastTeamEmpAt[playerId] = now;
    this.broadcastPlayerIds(room.playerIds, {
      type: "team-emp-effect",
      hostId: room.hostId,
      x: player.x,
      y: player.y
    });
    await this.save();
  }
  async handleTeamEmpEffect(socket, message) {
    const result = this.getRoomForSocket(socket);
    if (!result) return;
    const { room, playerId } = result;
    if (room.mode !== "team" || room.startedAt === null || room.hostId !== playerId || !Number.isFinite(message.x) || message.x < 0 || message.x > 1 || !Number.isFinite(message.y) || message.y < 0 || message.y > 1) return;
    const now = Date.now();
    room.lastTeamEmpAt ??= {};
    if (now - (room.lastTeamEmpAt[playerId] || 0) < TEAM_EMP_COOLDOWN_MS) return;
    room.lastTeamEmpAt[playerId] = now;
    this.broadcastPlayerIds(room.playerIds.filter((id) => id !== playerId), {
      type: "team-emp-effect",
      hostId: playerId,
      x: message.x,
      y: message.y
    });
    await this.save();
  }
  async handleBattleHit(socket, message) {
    const result = this.getRoomForSocket(socket);
    if (!result) return;
    const { room, playerId } = result;
    if (room.mode !== "battle" || room.startedAt === null || room.battleEnded || room.battleRoundOver) {
      return;
    }
    const shooter = room.players[playerId];
    const target = room.players[message.targetId];
    if (!shooter || !target || !shooter.alive || !target.alive || shooter.hp <= 0 || target.hp <= 0 || shooter.id === target.id) {
      return;
    }
    if (room.requiredPlayers > 2 && shooter.teamId === target.teamId) {
      return;
    }
    if (typeof message.shotId !== "string" || !/^[A-Z0-9-]{1,64}$/i.test(message.shotId)) {
      return;
    }
    const shot = room.battleShots[message.shotId];
    if (!shot || shot.ownerPlayerId !== playerId || room.resolvedBattleShots.includes(message.shotId)) {
      return;
    }
    const now = Date.now();
    const lastHitAt = room.lastBattleHitAt[playerId] || 0;
    if (now - lastHitAt < BATTLE_HIT_COOLDOWN_MS) {
      return;
    }
    const radius = Math.max(
      0.012,
      Math.min(0.05, Number(message.hitRadius) || 0.03)
    );
    if (!battleShotCanHitTarget(
      shot,
      target.x,
      target.y,
      radius
    )) {
      return;
    }
    room.resolvedBattleShots.push(message.shotId);
    room.lastBattleHitAt[playerId] = now;
    if (target.invincible === true) {
      this.broadcastPlayerIds(room.playerIds, {
        type: "battle-state",
        players: battlePlayersIn(room),
        round: room.battleRound
      });
      this.sendToPlayer(target.id, {
        type: "battle-hit-confirmed",
        hp: target.hp
      });
      await this.save();
      return;
    }
    target.hp = Math.max(0, target.hp - BATTLE_HIT_DAMAGE);
    if (target.hp === 0) {
      target.alive = false;
      shooter.matchScore += 1;
      const activePlayers = Object.values(room.players).filter((player) => player.hp > 0 && player.connected);
      const remainingTeams = new Set(
        activePlayers.map((player) => player.teamId)
      );
      this.broadcastPlayerIds(room.playerIds, {
        type: "battle-player-eliminated",
        playerId: target.id,
        x: target.x,
        y: target.y,
        remainingPlayers: activePlayers.length
      });
      if (remainingTeams.size <= 1) {
        const winnerTeamId = remainingTeams.size ? [...remainingTeams][0] : null;
        await this.finishBattleRound(room, winnerTeamId);
        return;
      }
    }
    this.broadcastPlayerIds(room.playerIds, {
      type: "battle-state",
      players: battlePlayersIn(room),
      round: room.battleRound
    });
    this.sendToPlayer(target.id, {
      type: "battle-hit-confirmed",
      hp: target.hp
    });
    await this.save();
  }
  async handleOxygenEvent(socket, message) {
    const result = this.getRoomForSocket(socket);
    if (!result) return;
    const { room } = result;
    if (room.startedAt === null || !Number.isFinite(message.amount) || message.amount === 0) {
      return;
    }
    const amount = Math.max(-100, Math.min(20, message.amount));
    room.oxygen = Math.max(
      0,
      Math.min(100, room.oxygen + amount)
    );
    this.broadcastPlayerIds(room.playerIds, oxygenState(room));
    await this.save();
  }
  async handleRestartGame(socket) {
    const result = this.getRoomForSocket(socket);
    if (!result) return;
    const { room, playerId } = result;
    if (room.matchmade || room.hostId !== playerId || room.startedAt === null) {
      return;
    }
    room.oxygen = 35.5;
    room.startedAt = Date.now();
    room.lastTick = room.startedAt;
    this.broadcastPlayerIds(room.playerIds, {
      type: "game-restart",
      mode: room.mode,
      oxygen: room.oxygen,
      elapsed: 0,
      startedAt: room.startedAt,
      serverTime: room.startedAt
    });
    await this.save();
  }
  startBattleRound(room) {
    if (room.mode !== "battle" || room.battleEnded || room.battleRoundOver) {
      return;
    }
    const activeTeams = new Set(
      room.playerIds.map((id) => room.players[id]).filter(
        (player) => player && player.connected && player.hp > 0
      ).map((player) => player.teamId)
    );
    if (activeTeams.size < 2) {
      room.battleEnded = true;
      const winnerTeamId = activeTeams.size === 1 ? [...activeTeams][0] : null;
      this.broadcastPlayerIds(room.playerIds, {
        type: "battle-match-ended",
        winnerTeamId,
        teamScores: room.teamScores,
        players: battlePlayersIn(room)
      });
      return;
    }
    room.battleRound++;
    room.battleRoundOver = false;
    room.battleRoundReset = false;
    room.battleShots = {};
    room.resolvedBattleShots = [];
    room.lastBattleHitAt = {};
    const entries = room.playerIds.map((id) => room.players[id]).filter(Boolean);
    entries.forEach((player, index) => {
      player.hp = 100;
      player.alive = true;
      player.x = (index + 1) / (entries.length + 1);
      player.y = 0.5;
      player.sprinting = false;
      player.phaseShift = false;
      player.touchDeathActive = false;
      player.touchDeathTimer = 0;
      player.lastStateAt = Date.now();
      player.connected = true;
    });
    this.broadcastPlayerIds(room.playerIds, {
      type: "battle-round-start",
      round: room.battleRound,
      players: battlePlayersIn(room)
    });
  }
  async finishBattleRound(room, winningTeamId, forfeit = false) {
    if (room.mode !== "battle" || room.battleRoundOver || room.battleEnded) {
      return;
    }
    room.battleRoundOver = true;
    room.battleRoundReset = false;
    room.battleRoundOverAt = null;
    room.battleRoundResetAt = null;
    if (winningTeamId === 0 || winningTeamId === 1) {
      room.teamScores[winningTeamId]++;
      for (const player of Object.values(room.battleRoster)) {
        player.roundWins = room.teamScores[player.teamId] || 0;
        if (player.teamId === winningTeamId) {
          player.matchScore++;
        }
      }
    }
    const matchEnded = forfeit || room.teamScores[0] >= BATTLE_MAX_ROUND_WINS || room.teamScores[1] >= BATTLE_MAX_ROUND_WINS;
    this.broadcastPlayerIds(room.playerIds, {
      type: "battle-round-over",
      winnerTeamId: winningTeamId,
      round: room.battleRound,
      matchEnded,
      players: battlePlayersIn(room)
    });
    if (matchEnded) {
      room.battleEnded = true;
      this.broadcastPlayerIds(room.playerIds, {
        type: "battle-match-ended",
        winnerTeamId: room.teamScores[0] >= BATTLE_MAX_ROUND_WINS ? 0 : room.teamScores[1] >= BATTLE_MAX_ROUND_WINS ? 1 : winningTeamId,
        teamScores: room.teamScores,
        players: battlePlayersIn(room)
      });
    } else {
      room.battleRoundOverAt = Date.now() + 3e3;
    }
    await this.save();
    await this.scheduleNextAlarm();
  }
  resetBattleRound(room) {
    const entries = room.playerIds.map((id) => room.players[id]).filter(Boolean);
    entries.forEach((player, index) => {
      player.hp = 100;
      player.alive = true;
      player.x = (index + 1) / (entries.length + 1);
      player.y = 0.5;
      player.sprinting = false;
      player.phaseShift = false;
      player.touchDeathActive = false;
      player.touchDeathTimer = 0;
      player.lastStateAt = Date.now();
    });
    for (const player of Object.values(room.battleRoster)) {
      if (!player.connected) {
        player.hp = 0;
        player.alive = false;
      }
    }
    room.battleRoundReset = true;
    room.battleShots = {};
    room.resolvedBattleShots = [];
    room.lastBattleHitAt = {};
    this.broadcastPlayerIds(room.playerIds, {
      type: "battle-round-reset",
      round: room.battleRound,
      players: battlePlayersIn(room)
    });
  }
  async fetch(request) {
    await this.ready;
    if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
      return new Response("WebSocket connection required", {
        status: 426
      });
    }
    const pair = new WebSocketPair();
    const client = pair[0];
    const server = pair[1];
    server.serializeAttachment({
      playerId: crypto.randomUUID(),
      queueKey: null,
      roomCode: null
    });
    this.ctx.acceptWebSocket(server);
    this.send(server, {
      type: "connected",
      message: "Sniper Contamination WebSocket connected"
    });
    return new Response(null, {
      status: 101,
      webSocket: client
    });
  }
  async webSocketMessage(socket, message) {
    await this.ready;
    let data;
    try {
      const raw = typeof message === "string" ? message : new TextDecoder().decode(message);
      data = JSON.parse(raw);
    } catch {
      this.send(socket, {
        type: "error",
        code: "invalid-message"
      });
      return;
    }
    if (!data || typeof data.type !== "string") return;
    switch (data.type) {
      case "authenticate":
        await this.handleAuthenticate(socket, data);
        break;
      case "ping":
        this.send(socket, {
          type: "pong",
          requestId: Number.isSafeInteger(data.requestId) ? data.requestId : null,
          clientTime: Number.isFinite(data.clientTime) ? data.clientTime : null,
          serverTime: Date.now()
        });
        break;
      case "queue-join":
        await this.joinMatchmakingQueue(socket, data);
        break;
      case "queue-leave":
        await this.leaveQueue(socket, true);
        break;
      case "loading-ready":
        await this.markPlayerLoaded(socket);
        break;
      case "chat-message":
        await this.handleChatMessage(socket, data);
        break;
      case "player-state":
        await this.handlePlayerState(socket, data);
        break;
      case "player-projectile":
        await this.handlePlayerProjectile(socket, data);
        break;
      case "team-sniper-state":
        await this.handleTeamSniperState(socket, data);
        break;
      case "team-enemy-projectiles":
        await this.handleTeamEnemyProjectiles(socket, data);
        break;
      case "team-emp-request":
        await this.handleTeamEmpRequest(socket);
        break;
      case "team-emp-effect":
        await this.handleTeamEmpEffect(socket, data);
        break;
      case "battle-hit":
        await this.handleBattleHit(socket, data);
        break;
      case "oxygen-event":
        await this.handleOxygenEvent(socket, data);
        break;
      case "restart-game":
        await this.handleRestartGame(socket);
        break;
      case "battle-score":
        break;
      case "leave-room":
        await this.leaveQueue(socket);
        await this.leaveRoom(socket);
        break;
    }
  }
  async joinMatchmakingQueue(socket, message) {
    const mode = message.mode;
    const requiredPlayers = message.requiredPlayers;
    const isValidSize = mode === "team" ? Number.isInteger(requiredPlayers) && requiredPlayers >= 2 && requiredPlayers <= 5 : mode === "battle" && Number.isInteger(requiredPlayers) && requiredPlayers >= 2 && requiredPlayers <= MAX_PLAYERS && requiredPlayers % 2 === 0;
    if (!isValidSize) {
      this.send(socket, {
        type: "error",
        code: "invalid-match-size"
      });
      return;
    }
    await this.leaveRoom(socket);
    await this.leaveQueue(socket);
    const playerId = this.getAttachment(socket).playerId;
    const queueKey = `${mode}:${requiredPlayers}`;
    if (!this.data.queues[queueKey]) {
      this.data.queues[queueKey] = [];
    }
    const queue = this.data.queues[queueKey];
    queue.push(playerId);
    this.updateAttachment(socket, {
      queueKey,
      roomCode: null
    });
    while (queue.length >= requiredPlayers) {
      const players = queue.splice(0, requiredPlayers);
      for (const id of players) {
        const playerSocket = this.getSocket(id);
        if (playerSocket) {
          this.updateAttachment(playerSocket, {
            queueKey: null
          });
        }
      }
      this.createMatch(players, mode, requiredPlayers);
    }
    if (queue.length === 0) {
      delete this.data.queues[queueKey];
    } else {
      this.broadcastQueueStatus(queueKey);
    }
    await this.save();
  }
  broadcastQueueStatus(queueKey) {
    const queue = this.data.queues[queueKey] ?? [];
    const [mode, requiredPlayersText] = queueKey.split(":");
    queue.forEach((playerId, index) => {
      this.sendToPlayer(playerId, {
        type: "queue-status",
        mode,
        requiredPlayers: Number(requiredPlayersText),
        position: index + 1,
        queuedPlayers: queue.length
      });
    });
  }
  async leaveQueue(socket, notify = false) {
    const attachment = this.getAttachment(socket);
    const queueKey = attachment.queueKey;
    if (!queueKey) return;
    const queue = this.data.queues[queueKey];
    this.updateAttachment(socket, { queueKey: null });
    if (queue) {
      const index = queue.indexOf(attachment.playerId);
      if (index !== -1) queue.splice(index, 1);
      if (notify) {
        this.send(socket, { type: "queue-cancelled" });
      }
      if (queue.length === 0) {
        delete this.data.queues[queueKey];
      } else {
        this.broadcastQueueStatus(queueKey);
      }
    }
    await this.save();
  }
  async markPlayerLoaded(socket) {
    const attachment = this.getAttachment(socket);
    const room = this.data.rooms[attachment.roomCode];
    if (!room || !room.matchmade || room.startedAt !== null || room.countdownEndsAt !== null || !room.playerIds.includes(attachment.playerId)) {
      return;
    }
    if (!room.loadedPlayers.includes(attachment.playerId)) {
      room.loadedPlayers.push(attachment.playerId);
    }
    this.broadcastPlayerIds(room.playerIds, {
      type: "loading-status",
      loadedPlayers: room.loadedPlayers.length,
      requiredPlayers: room.requiredPlayers
    });
    if (room.loadedPlayers.length === room.requiredPlayers) {
      room.countdownEndsAt = Date.now() + 3e3;
      this.broadcastPlayerIds(room.playerIds, {
        type: "match-countdown",
        countdownEndsAt: room.countdownEndsAt
      });
    }
    await this.save();
    await this.scheduleNextAlarm();
  }
  async scheduleNextAlarm() {
    let nextAlarm = null;
    const now = Date.now();
    for (const room of Object.values(this.data.rooms)) {
      const alarmTimes = [
        room.countdownEndsAt,
        room.battleRoundOverAt,
        room.battleRoundResetAt
      ];
      if (room.startedAt !== null && !room.battleEnded && !room.battleRoundOver) {
        alarmTimes.push(now + GAME_UPDATE_INTERVAL_MS);
      }
      for (const time of alarmTimes) {
        if (Number.isFinite(time) && (nextAlarm === null || time < nextAlarm)) {
          nextAlarm = time;
        }
      }
    }
    if (nextAlarm !== null) {
      await this.ctx.storage.setAlarm(nextAlarm);
    } else {
      await this.ctx.storage.deleteAlarm();
    }
  }
  async alarm() {
    await this.ready;
    const now = Date.now();
    let changed = false;
    for (const room of Object.values(this.data.rooms)) {
      if (room.startedAt !== null && !room.battleEnded && !room.battleRoundOver) {
        if (room.mode === "battle") {
          this.broadcastPlayerIds(room.playerIds, {
            type: "battle-state",
            players: playersIn(room),
            round: room.battleRound
          });
        } else {
          const delta = Math.max(
            0,
            Math.min(1, (now - room.lastTick) / 1e3)
          );
          room.lastTick = now;
          room.oxygen = Math.max(0, room.oxygen - delta);
          this.broadcastPlayerIds(
            room.playerIds,
            oxygenState(room)
          );
        }
        changed = true;
      }
      if (room.countdownEndsAt !== null && room.countdownEndsAt <= now) {
        room.countdownEndsAt = null;
        if (room.startedAt === null && room.playerIds.length === room.requiredPlayers && room.playerIds.length >= 2 && room.loadedPlayers.length === room.requiredPlayers) {
          room.oxygen = 35.5;
          room.startedAt = Date.now();
          room.lastTick = room.startedAt;
          this.broadcastPlayerIds(room.playerIds, {
            type: "game-start",
            mode: room.mode,
            oxygen: room.oxygen,
            elapsed: 0,
            startedAt: room.startedAt,
            serverTime: room.startedAt
          });
          if (room.mode === "battle") {
            this.startBattleRound(room);
          }
        }
        changed = true;
      }
      if (room.battleRoundOverAt !== null && room.battleRoundOverAt <= now) {
        room.battleRoundOverAt = null;
        if (!room.battleEnded && room.battleRoundOver) {
          this.resetBattleRound(room);
          room.battleRoundResetAt = Date.now() + 3e3;
        }
        changed = true;
      }
      if (room.battleRoundResetAt !== null && room.battleRoundResetAt <= now) {
        room.battleRoundResetAt = null;
        if (!room.battleEnded && room.battleRoundOver) {
          room.battleRoundOver = false;
          this.startBattleRound(room);
        }
        changed = true;
      }
    }
    if (changed) {
      await this.save();
    }
    await this.scheduleNextAlarm();
  }
  createMatch(playerIds, mode, requiredPlayers) {
    const code = createRoomCode(this.data.rooms);
    const hostId = playerIds[0];
    const room = {
      code,
      hostId,
      playerIds: [...playerIds],
      players: {},
      oxygen: 35.5,
      startedAt: null,
      lastTick: Date.now(),
      mode,
      requiredPlayers,
      matchmade: true,
      loadedPlayers: [],
      countdownEndsAt: null,
      battleRound: 0,
      battleRoundOver: false,
      battleRoundReset: false,
      battleEnded: false,
      battleRoster: {},
      teamScores: [0, 0],
      battleShots: {},
      resolvedBattleShots: [],
      lastBattleHitAt: {},
      battleRoundOverAt: null,
      battleRoundResetAt: null
    };
    const assignments = /* @__PURE__ */ new Map();
    if (mode === "battle") {
      const shuffled = [...playerIds];
      for (let i = shuffled.length - 1; i > 0; i--) {
        const j = crypto.getRandomValues(new Uint32Array(1))[0] % (i + 1);
        [shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]];
      }
      const teamSize = requiredPlayers / 2;
      shuffled.forEach((id, index) => {
        assignments.set(id, {
          teamId: Math.floor(index / teamSize),
          teamSlot: index % teamSize + 1
        });
      });
    }
    for (const playerId of playerIds) {
      const player = createPlayer();
      player.id = playerId;
      const team = assignments.get(playerId);
      if (team) {
        player.teamId = team.teamId;
        player.teamSlot = team.teamSlot;
      }
      room.players[playerId] = player;
      if (mode === "battle") {
        room.battleRoster[playerId] = player;
      }
      const playerSocket = this.getSocket(playerId);
      if (playerSocket) {
        this.updateAttachment(playerSocket, {
          queueKey: null,
          roomCode: code
        });
      }
    }
    this.data.rooms[code] = room;
    const players = Object.values(room.players);
    for (const playerId of playerIds) {
      this.sendToPlayer(playerId, {
        type: "match-found",
        code,
        mode,
        requiredPlayers,
        playerId,
        hostId,
        players
      });
    }
  }
  async leaveRoom(socket) {
    const attachment = this.getAttachment(socket);
    const roomCode = attachment.roomCode;
    if (!roomCode) return;
    const room = this.data.rooms[roomCode];
    this.updateAttachment(socket, { roomCode: null });
    if (!room) return;
    const playerId = attachment.playerId;
    if (room.matchmade && room.startedAt === null) {
      for (const id of room.playerIds) {
        const playerSocket = this.getSocket(id);
        if (playerSocket) {
          this.updateAttachment(playerSocket, {
            roomCode: null
          });
          if (id !== playerId) {
            this.send(playerSocket, {
              type: "match-cancelled"
            });
          }
        }
      }
      delete this.data.rooms[roomCode];
    } else {
      if (room.mode === "battle" && room.battleRoster[playerId]) {
        const departingPlayer = room.battleRoster[playerId];
        departingPlayer.connected = false;
        departingPlayer.alive = false;
        departingPlayer.hp = 0;
      }
      room.playerIds = room.playerIds.filter((id) => id !== playerId);
      delete room.players[playerId];
      if (room.playerIds.length === 0) {
        delete this.data.rooms[roomCode];
      } else if (room.mode === "battle") {
        this.broadcastPlayerIds(room.playerIds, {
          type: "battle-state",
          players: battlePlayersIn(room),
          round: room.battleRound
        });
        if (room.startedAt !== null && !room.battleEnded) {
          const remainingTeams = new Set(
            Object.values(room.battleRoster).filter(
              (player) => player.connected && player.alive && player.hp > 0
            ).map((player) => player.teamId)
          );
          if (remainingTeams.size <= 1) {
            const winnerTeamId = remainingTeams.size === 1 ? [...remainingTeams][0] : null;
            await this.finishBattleRound(
              room,
              winnerTeamId,
              true
            );
          }
        }
      } else {
        if (room.hostId === playerId) {
          room.hostId = room.playerIds[0];
        }
        this.broadcastPlayerIds(room.playerIds, {
          type: "room-update",
          hostId: room.hostId,
          players: playersIn(room)
        });
      }
    }
    await this.save();
    await this.scheduleNextAlarm();
  }
  async webSocketClose(socket) {
    await this.ready;
    await this.leaveQueue(socket);
    await this.leaveRoom(socket);
  }
  async webSocketError(socket) {
    await this.ready;
    await this.leaveQueue(socket);
    await this.leaveRoom(socket);
  }
};
var index_default = {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === "/health") {
      return Response.json({
        status: "online",
        project: "Sniper Contamination"
      });
    }
    if (url.pathname === "/multiplayer" || url.pathname === "/test-game-server" || url.pathname === "/multiplayer-battle") {
      const isBattle = url.pathname === "/multiplayer-battle";
      const id = env.GAME_SERVER.idFromName(
        isBattle ? "sniper-contamination-battle" : "sniper-contamination-global"
      );
      const stub = env.GAME_SERVER.get(id, {
        locationHint: "oc"
      });
      return stub.fetch(request);
    }
    return new Response("Sniper Contamination Cloudflare server");
  }
};

// ../../AppData/Local/npm-cache/_npx/32026684e21afda6/node_modules/wrangler/templates/middleware/middleware-ensure-req-body-drained.ts
var drainBody = /* @__PURE__ */ __name(async (request, env, _ctx, middlewareCtx) => {
  try {
    return await middlewareCtx.next(request, env);
  } finally {
    try {
      if (request.body !== null && !request.bodyUsed) {
        const reader = request.body.getReader();
        while (!(await reader.read()).done) {
        }
      }
    } catch (e) {
      console.error("Failed to drain the unused request body.", e);
    }
  }
}, "drainBody");
var middleware_ensure_req_body_drained_default = drainBody;

// ../../AppData/Local/npm-cache/_npx/32026684e21afda6/node_modules/wrangler/templates/middleware/middleware-miniflare3-json-error.ts
function reduceError(e) {
  return {
    name: e?.name,
    message: e?.message ?? String(e),
    stack: e?.stack,
    cause: e?.cause === void 0 ? void 0 : reduceError(e.cause)
  };
}
__name(reduceError, "reduceError");
var jsonError = /* @__PURE__ */ __name(async (request, env, _ctx, middlewareCtx) => {
  try {
    return await middlewareCtx.next(request, env);
  } catch (e) {
    const error = reduceError(e);
    const body = JSON.stringify(error);
    const headers = {
      "Content-Type": "application/json",
      "MF-Experimental-Error-Stack": "true"
    };
    const encoded = encodeURIComponent(body);
    if (encoded.length <= 8192) {
      headers["MF-Experimental-Error-Stack-Payload"] = encoded;
    }
    return new Response(body, { status: 500, headers });
  }
}, "jsonError");
var middleware_miniflare3_json_error_default = jsonError;

// .wrangler/tmp/bundle-FWtYbt/middleware-insertion-facade.js
var __INTERNAL_WRANGLER_MIDDLEWARE__ = [
  middleware_ensure_req_body_drained_default,
  middleware_miniflare3_json_error_default
];
var middleware_insertion_facade_default = index_default;

// ../../AppData/Local/npm-cache/_npx/32026684e21afda6/node_modules/wrangler/templates/middleware/common.ts
var __facade_middleware__ = [];
function __facade_register__(...args) {
  __facade_middleware__.push(...args.flat());
}
__name(__facade_register__, "__facade_register__");
function __facade_invokeChain__(request, env, ctx, dispatch, middlewareChain) {
  const [head, ...tail] = middlewareChain;
  const middlewareCtx = {
    dispatch,
    next(newRequest, newEnv) {
      return __facade_invokeChain__(newRequest, newEnv, ctx, dispatch, tail);
    }
  };
  return head(request, env, ctx, middlewareCtx);
}
__name(__facade_invokeChain__, "__facade_invokeChain__");
function __facade_invoke__(request, env, ctx, dispatch, finalMiddleware) {
  return __facade_invokeChain__(request, env, ctx, dispatch, [
    ...__facade_middleware__,
    finalMiddleware
  ]);
}
__name(__facade_invoke__, "__facade_invoke__");

// .wrangler/tmp/bundle-FWtYbt/middleware-loader.entry.ts
var __Facade_ScheduledController__ = class ___Facade_ScheduledController__ {
  constructor(scheduledTime, cron, noRetry) {
    this.scheduledTime = scheduledTime;
    this.cron = cron;
    this.#noRetry = noRetry;
  }
  scheduledTime;
  cron;
  static {
    __name(this, "__Facade_ScheduledController__");
  }
  #noRetry;
  noRetry() {
    if (!(this instanceof ___Facade_ScheduledController__)) {
      throw new TypeError("Illegal invocation");
    }
    this.#noRetry();
  }
};
function wrapExportedHandler(worker) {
  if (__INTERNAL_WRANGLER_MIDDLEWARE__ === void 0 || __INTERNAL_WRANGLER_MIDDLEWARE__.length === 0) {
    return worker;
  }
  for (const middleware of __INTERNAL_WRANGLER_MIDDLEWARE__) {
    __facade_register__(middleware);
  }
  const fetchDispatcher = /* @__PURE__ */ __name(function(request, env, ctx) {
    if (worker.fetch === void 0) {
      throw new Error("Handler does not export a fetch() function.");
    }
    return worker.fetch(request, env, ctx);
  }, "fetchDispatcher");
  return {
    ...worker,
    fetch(request, env, ctx) {
      const dispatcher = /* @__PURE__ */ __name(function(type, init) {
        if (type === "scheduled" && worker.scheduled !== void 0) {
          const controller = new __Facade_ScheduledController__(
            Date.now(),
            init.cron ?? "",
            () => {
            }
          );
          return worker.scheduled(controller, env, ctx);
        }
      }, "dispatcher");
      return __facade_invoke__(request, env, ctx, dispatcher, fetchDispatcher);
    }
  };
}
__name(wrapExportedHandler, "wrapExportedHandler");
function wrapWorkerEntrypoint(klass) {
  if (__INTERNAL_WRANGLER_MIDDLEWARE__ === void 0 || __INTERNAL_WRANGLER_MIDDLEWARE__.length === 0) {
    return klass;
  }
  for (const middleware of __INTERNAL_WRANGLER_MIDDLEWARE__) {
    __facade_register__(middleware);
  }
  return class extends klass {
    #fetchDispatcher = /* @__PURE__ */ __name((request, env, ctx) => {
      this.env = env;
      this.ctx = ctx;
      if (super.fetch === void 0) {
        throw new Error("Entrypoint class does not define a fetch() function.");
      }
      return super.fetch(request);
    }, "#fetchDispatcher");
    #dispatcher = /* @__PURE__ */ __name((type, init) => {
      if (type === "scheduled" && super.scheduled !== void 0) {
        const controller = new __Facade_ScheduledController__(
          Date.now(),
          init.cron ?? "",
          () => {
          }
        );
        return super.scheduled(controller);
      }
    }, "#dispatcher");
    fetch(request) {
      return __facade_invoke__(
        request,
        this.env,
        this.ctx,
        this.#dispatcher,
        this.#fetchDispatcher
      );
    }
  };
}
__name(wrapWorkerEntrypoint, "wrapWorkerEntrypoint");
var WRAPPED_ENTRY;
if (typeof middleware_insertion_facade_default === "object") {
  WRAPPED_ENTRY = wrapExportedHandler(middleware_insertion_facade_default);
} else if (typeof middleware_insertion_facade_default === "function") {
  WRAPPED_ENTRY = wrapWorkerEntrypoint(middleware_insertion_facade_default);
}
var middleware_loader_entry_default = WRAPPED_ENTRY;
export {
  GameServer,
  __INTERNAL_WRANGLER_MIDDLEWARE__,
  middleware_loader_entry_default as default
};
//# sourceMappingURL=index.js.map
