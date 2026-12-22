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
var BOT_UPDATE_INTERVAL_MS = 60;
var BOT_SHOT_INTERVAL_MS = 60;
var ROOM_CODE_CHARACTERS = "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";
var TEAM_SNIPER_TYPES = ["green", "red", "orange", "purpleTriangle", "blue", "yellowStar"];
var TEAM_PROJECTILE_TYPES = ["green", "red", "orange", "purple", "blue", "yellowStar"];
var TEAM_EMP_COOLDOWN_MS = 25e3;
var DEEPL_SUPPORTED_LANGUAGES = [
  "AR",
  "BG",
  "CS",
  "DA",
  "DE",
  "EL",
  "EN-US",
  "EN-GB",
  "ES",
  "ET",
  "FI",
  "FR",
  "HU",
  "ID",
  "IT",
  "JA",
  "KO",
  "LT",
  "LV",
  "NB",
  "NL",
  "PL",
  "PT-BR",
  "PT-PT",
  "RO",
  "RU",
  "SK",
  "SL",
  "SV",
  "TR",
  "UK",
  "ZH"
];
var REGIONAL_LATENCY_KEYS = [
  "australia",
  "singapore",
  "europe",
  "north-america"
];
function sanitizeRegionalPings(pings) {
  if (!pings || typeof pings !== "object" || Array.isArray(pings)) {
    return {};
  }
  const sanitized = {};
  for (const region of REGIONAL_LATENCY_KEYS) {
    const latency = pings[region];
    if (typeof latency === "number" && Number.isFinite(latency) && latency >= 1 && latency <= 5e3) {
      sanitized[region] = Math.round(latency);
    }
  }
  return sanitized;
}
__name(sanitizeRegionalPings, "sanitizeRegionalPings");
function encodeHandoffBase64Url(bytes) {
  let binary = "";
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}
__name(encodeHandoffBase64Url, "encodeHandoffBase64Url");
function decodeHandoffBase64Url(value) {
  if (typeof value !== "string" || !/^[A-Za-z0-9_-]+$/.test(value)) {
    throw new Error("Invalid base64url value");
  }
  const normalized = value.replace(/-/g, "+").replace(/_/g, "/");
  const padded = normalized + "=".repeat((4 - normalized.length % 4) % 4);
  const binary = atob(padded);
  return Uint8Array.from(binary, (character) => character.charCodeAt(0));
}
__name(decodeHandoffBase64Url, "decodeHandoffBase64Url");
async function signHandoffPayload(payload, secret) {
  if (!payload || typeof payload !== "object" || Array.isArray(payload) || typeof secret !== "string" || new TextEncoder().encode(secret).length < 32) {
    throw new Error("Invalid handoff signing input");
  }
  const payloadBytes = new TextEncoder().encode(JSON.stringify(payload));
  const encodedPayload = encodeHandoffBase64Url(payloadBytes);
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const signature = await crypto.subtle.sign(
    "HMAC",
    key,
    new TextEncoder().encode(encodedPayload)
  );
  return `${encodedPayload}.${encodeHandoffBase64Url(new Uint8Array(signature))}`;
}
__name(signHandoffPayload, "signHandoffPayload");
async function verifyHandoffPayload(token, secret) {
  try {
    if (typeof token !== "string" || token.length > 35e4 || typeof secret !== "string" || new TextEncoder().encode(secret).length < 32) {
      return null;
    }
    const parts = token.split(".");
    if (parts.length !== 2 || !parts[0] || !parts[1] || parts[0].length > 26e4 || parts[1].length > 256) {
      return null;
    }
    const payloadBytes = decodeHandoffBase64Url(parts[0]);
    const signatureBytes = decodeHandoffBase64Url(parts[1]);
    const payload = JSON.parse(new TextDecoder().decode(payloadBytes));
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
      return null;
    }
    const key = await crypto.subtle.importKey(
      "raw",
      new TextEncoder().encode(secret),
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["verify"]
    );
    const valid = await crypto.subtle.verify(
      "HMAC",
      key,
      signatureBytes,
      new TextEncoder().encode(parts[0])
    );
    return valid ? payload : null;
  } catch {
    return null;
  }
}
__name(verifyHandoffPayload, "verifyHandoffPayload");
var REGIONAL_LOCATION_HINTS = {
  australia: "oc",
  singapore: "apac-se",
  europe: "weur",
  "north-america": "enam"
};
function chooseBestMatchRegion(playerPings) {
  if (!Array.isArray(playerPings) || playerPings.length === 0) {
    return "australia";
  }
  let bestRegion = null;
  let bestScore = null;
  for (const region of REGIONAL_LATENCY_KEYS) {
    const latencies = playerPings.map((pings) => pings?.[region]);
    if (!latencies.every(
      (ping) => typeof ping === "number" && Number.isFinite(ping) && ping >= 1 && ping <= 5e3
    )) {
      continue;
    }
    const highest = Math.max(...latencies);
    const lowest = Math.min(...latencies);
    const average = latencies.reduce((sum, ping) => sum + ping, 0) / latencies.length;
    const score = [highest, highest - lowest, average];
    if (!bestScore || score[0] < bestScore[0] || score[0] === bestScore[0] && score[1] < bestScore[1] || score[0] === bestScore[0] && score[1] === bestScore[1] && score[2] < bestScore[2]) {
      bestRegion = region;
      bestScore = score;
    }
  }
  return bestRegion || "australia";
}
__name(chooseBestMatchRegion, "chooseBestMatchRegion");
function normalizeDeepLLanguage(language) {
  if (typeof language !== "string") return null;
  const code = language.trim().replace(/_/g, "-").toUpperCase();
  const aliases = {
    EN: "EN-US",
    PT: "PT-BR",
    "ZH-CN": "ZH",
    "ZH-TW": "ZH"
  };
  const normalized = aliases[code] || code;
  return DEEPL_SUPPORTED_LANGUAGES.includes(normalized) ? normalized : null;
}
__name(normalizeDeepLLanguage, "normalizeDeepLLanguage");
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
  return [...room.playerIds, ...room.botIds || []].map((id) => room.players[id]).filter(Boolean).map((player) => ({
    id: player.id,
    isBot: player.isBot === true,
    botName: typeof player.botName === "string" ? player.botName : null,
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
    alive: player.alive
  }));
}
__name(playersIn, "playersIn");
__name2(playersIn, "playersIn");
function battlePlayersIn(room) {
  return Object.values(room.battleRoster || {}).map((player) => ({
    id: player.id,
    isBot: player.isBot === true,
    botName: typeof player.botName === "string" ? player.botName : null,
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
    alive: player.connected && player.alive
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
function battleShotCanHitTargetWithinElapsed(shot, targetX, targetY, radius, now = Date.now()) {
  const elapsed = (now - shot.createdAt) / 1e3;
  if (!Number.isFinite(elapsed) || elapsed < 0.02 || elapsed > 2.5) return false;
  const aspectRatio = Number.isFinite(shot.aspectRatio) ? shot.aspectRatio : 1;
  const scaleX = Math.max(1, aspectRatio);
  const scaleY = Math.max(1, 1 / aspectRatio);
  const x = shot.x * scaleX;
  const y = shot.y * scaleY;
  const vx = shot.vx * scaleX;
  const vy = shot.vy * scaleY;
  const scaledTargetX = targetX * scaleX;
  const scaledTargetY = targetY * scaleY;
  const radiusSquared = radius * radius;
  const endX = x + vx * elapsed;
  const endY = y + vy * elapsed;
  return distanceToSegmentSquared(
    scaledTargetX,
    scaledTargetY,
    x,
    y,
    endX,
    endY
  ) <= radiusSquared;
}
__name(battleShotCanHitTargetWithinElapsed, "battleShotCanHitTargetWithinElapsed");
__name2(battleShotCanHitTargetWithinElapsed, "battleShotCanHitTargetWithinElapsed");
function battleShotNearAimAssistTarget(shot, targetX, targetY) {
  const aspectRatio = Number.isFinite(shot.aspectRatio) ? shot.aspectRatio : 1;
  const scaleX = Math.max(1, aspectRatio);
  const scaleY = Math.max(1, 1 / aspectRatio);
  const offsetX = (targetX - shot.x) * scaleX;
  const offsetY = (targetY - shot.y) * scaleY;
  const velocityX = shot.vx * scaleX;
  const velocityY = shot.vy * scaleY;
  const speed = Math.hypot(velocityX, velocityY);
  if (!speed) return false;
  const alongShot = (offsetX * velocityX + offsetY * velocityY) / speed;
  const distanceFromShot = Math.abs(offsetX * velocityY - offsetY * velocityX) / speed;
  return alongShot >= 0 && alongShot <= speed * 2.5 && distanceFromShot <= 0.105;
}
__name(battleShotNearAimAssistTarget, "battleShotNearAimAssistTarget");
__name2(battleShotNearAimAssistTarget, "battleShotNearAimAssistTarget");
function battleShotCanHitGuidedTarget(shot, targetX, targetY, radius, now = Date.now()) {
  const elapsed = (now - shot.createdAt) / 1e3;
  if (!Number.isFinite(elapsed) || elapsed < 0.02 || elapsed > 2.5) return false;
  const aspectRatio = Number.isFinite(shot.aspectRatio) ? shot.aspectRatio : 1;
  const scaleX = Math.max(1, aspectRatio);
  const scaleY = Math.max(1, 1 / aspectRatio);
  const distance = Math.hypot(
    (targetX - shot.x) * scaleX,
    (targetY - shot.y) * scaleY
  );
  const speed = Math.hypot(shot.vx * scaleX, shot.vy * scaleY);
  return speed > 0 && distance <= speed * elapsed + radius;
}
__name(battleShotCanHitGuidedTarget, "battleShotCanHitGuidedTarget");
__name2(battleShotCanHitGuidedTarget, "battleShotCanHitGuidedTarget");
function predictBotIntercept(shooter, target, velocity, projectileSpeed) {
  const offsetX = target.x - shooter.x;
  const offsetY = target.y - shooter.y;
  const velocityX = velocity.x;
  const velocityY = velocity.y;
  const a = velocityX * velocityX + velocityY * velocityY - projectileSpeed * projectileSpeed;
  const b = 2 * (offsetX * velocityX + offsetY * velocityY);
  const c = offsetX * offsetX + offsetY * offsetY;
  const discriminant = b * b - 4 * a * c;
  let interceptTime = Math.sqrt(c) / projectileSpeed;
  if (Math.abs(a) > 1e-6 && discriminant >= 0) {
    const root = Math.sqrt(discriminant);
    const times = [(-b - root) / (2 * a), (-b + root) / (2 * a)].filter((time) => Number.isFinite(time) && time > 0);
    if (times.length) interceptTime = Math.min(...times);
  } else if (Math.abs(a) <= 1e-6 && Math.abs(b) > 1e-6) {
    const time = -c / b;
    if (Number.isFinite(time) && time > 0) interceptTime = time;
  }
  interceptTime = Math.max(0, Math.min(1.25, interceptTime));
  return {
    x: Math.max(0.02, Math.min(0.98, target.x + velocityX * interceptTime)),
    y: Math.max(0.02, Math.min(0.98, target.y + velocityY * interceptTime))
  };
}
__name(predictBotIntercept, "predictBotIntercept");
__name2(predictBotIntercept, "predictBotIntercept");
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
    this.translationCache = /* @__PURE__ */ new Map();
    this.pendingAccountMatchmaking = /* @__PURE__ */ new Set();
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
  async handleAuthenticateHandoff(socket, message) {
    const attachment = this.getAttachment(socket);
    if (attachment.authAttempted) {
      this.send(socket, {
        type: "authenticated",
        success: false,
        reason: "duplicate_attempt"
      });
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
    try {
      const secret = this.env.MULTIPLAYER_TOKEN_SECRET;
      const token = message.ticket;
      if (typeof secret !== "string" || new TextEncoder().encode(secret).length < 32 || typeof token !== "string" || token.length > 4096) {
        throw new Error("Invalid handoff configuration or ticket.");
      }
      const payload = await verifyHandoffPayload(token, secret);
      const now = Date.now();
      if (!payload || payload.purpose !== "room-handoff" || payload.iss !== "sniper-contamination" || typeof payload.nonce !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(payload.nonce) || typeof payload.playerId !== "string" || payload.playerId.length < 1 || payload.playerId.length > 128 || payload.playerId.startsWith("bot-") || typeof payload.code !== "string" || !/^[A-Z0-9]{5}$/.test(payload.code) || !["team", "battle"].includes(payload.mode) || !["australia", "singapore", "europe", "north-america"].includes(payload.region) || payload.targetName !== `match-${payload.mode}-${payload.code}` || !Number.isSafeInteger(payload.issuedAt) || !Number.isSafeInteger(payload.expiresAt) || payload.issuedAt > now + 1e4 || payload.expiresAt <= now || payload.expiresAt > payload.issuedAt + 6e4 || !(payload.accountId === null || typeof payload.accountId === "string" && /^[0-9]+$/.test(payload.accountId)) || !["owner", "admin", "player"].includes(payload.role) || payload.accountId === null && payload.role !== "player" || payload.accountId === "3" && payload.role !== "owner" || payload.accountId !== null && payload.accountId !== "3" && payload.role === "owner" || !(payload.username === null || typeof payload.username === "string" && /^[A-Za-z0-9_]{3,20}$/.test(payload.username))) {
        throw new Error("Invalid or expired handoff claims.");
      }
      if (payload.accountId !== null && payload.username === null) {
        throw new Error("Missing account identity.");
      }
      if (this.ctx.getWebSockets().some(
        (candidate) => candidate !== socket && this.getAttachment(candidate).playerId === payload.playerId && this.getAttachment(candidate).roomCode === payload.code
      )) {
        throw new Error("Player already connected to destination.");
      }
      let committedState = null;
      const result = await this.ctx.storage.transaction(async () => {
        const used = await this.ctx.storage.get("usedHandoffTickets") || {};
        const state = await this.ctx.storage.get("gameState") || createInitialState();
        for (const [nonce, expiresAt] of Object.entries(used)) {
          if (!Number.isSafeInteger(expiresAt) || expiresAt <= now) {
            delete used[nonce];
          }
        }
        if (Object.prototype.hasOwnProperty.call(used, payload.nonce)) {
          return "ticket-replayed";
        }
        const room = state.rooms?.[payload.code];
        if (!room || room.matchmade !== true || room.code !== payload.code || room.mode !== payload.mode || room.region !== payload.region || room.startedAt !== null || !Array.isArray(room.playerIds) || !room.playerIds.includes(payload.playerId) || !room.players || !room.players[payload.playerId]) {
          return "room-not-found";
        }
        const destinationPlayer = room.players[payload.playerId];
        if (destinationPlayer.connected !== false || room.mode === "battle" && room.battleRoster?.[payload.playerId]?.connected !== false) {
          return "player-already-connected";
        }
        if (Object.keys(used).length >= 2e3) {
          return "ticket-capacity";
        }
        destinationPlayer.connected = true;
        if (room.battleRoster?.[payload.playerId]) {
          room.battleRoster[payload.playerId].connected = true;
        }
        used[payload.nonce] = payload.expiresAt;
        await this.ctx.storage.put("gameState", state);
        await this.ctx.storage.put("usedHandoffTickets", used);
        committedState = state;
        return "ok";
      });
      if (result !== "ok" || !committedState) {
        throw new Error(result);
      }
      this.data = committedState;
      const language = normalizeDeepLLanguage(payload.preferredLanguage);
      this.updateAttachment(socket, {
        playerId: payload.playerId,
        queueKey: null,
        queueStartedAt: null,
        roomCode: payload.code,
        authenticated: payload.accountId !== null,
        accountId: payload.accountId,
        username: payload.username,
        role: payload.role,
        preferredLanguage: language || null,
        handoffAuthenticated: true
      });
      this.send(socket, {
        type: "authenticated",
        success: true,
        username: payload.username,
        role: payload.role,
        handoff: true,
        roomCode: payload.code,
        playerId: payload.playerId
      });
    } catch (error) {
      console.warn(
        "Multiplayer handoff authentication rejected.",
        error instanceof Error ? error.message : "UnknownError"
      );
      this.send(socket, {
        type: "authenticated",
        success: false,
        reason: "handoff_rejected"
      });
    }
  }
  async handleAuthenticate(socket, message) {
    try {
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
    } catch (error) {
      console.error(
        "Multiplayer authentication handler failed.",
        error instanceof Error ? error.name : "UnknownError"
      );
      this.send(socket, { type: "authenticated", success: false, reason: "verification_exception" });
    }
  }
  async translateChatText(text, targetLanguage) {
    const apiKey = this.env.DEEPL_API_KEY;
    if (!apiKey) return null;
    const cacheKey = `${targetLanguage}:${text}`;
    const cached = this.translationCache.get(cacheKey);
    if (cached && cached.expiresAt > Date.now()) {
      return cached.text;
    }
    try {
      const endpoint = apiKey.endsWith(":fx") ? "https://api-free.deepl.com/v2/translate" : "https://api.deepl.com/v2/translate";
      const response = await fetch(endpoint, {
        method: "POST",
        headers: {
          "Authorization": `DeepL-Auth-Key ${apiKey}`,
          "Content-Type": "application/json"
        },
        body: JSON.stringify({
          text: [text],
          target_lang: targetLanguage
        })
      });
      if (!response.ok) {
        console.error("DeepL translation failed:", response.status);
        return null;
      }
      const data = await response.json();
      const translated = data.translations?.[0]?.text;
      if (typeof translated !== "string") return null;
      if (this.translationCache.size >= 1e3) {
        this.translationCache.clear();
      }
      this.translationCache.set(cacheKey, {
        text: translated,
        expiresAt: Date.now() + 10 * 60 * 1e3
      });
      return translated;
    } catch (error) {
      console.error("DeepL request failed:", error.name);
      return null;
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
          reply("ADMIN: /status | /players | /room | /snipers | /announce message. TEAM/BATTLE: /god on|off | /freeze on|off | /speed 0.5\xE2\u20AC\u201C2 | /aimassist on|off | /refill | /clear | /reset | /kill. BATTLE: /heal [player] | /resetround | /endmatch | /spectate [player|off] | /setscore <teamA|teamB> <0\xE2\u20AC\u201C5>");
        }
        return;
      }
      if (["/god", "/freeze", "/speed", "/aimassist", "/refill", "/clear", "/reset", "/kill", "/heal", "/resetround", "/endmatch", "/spectate", "/setscore"].includes(normalizedCommand)) {
        if (role === "player") {
          reply("Admin access required.");
          return;
        }
        const battleOnlyCommands = ["/heal", "/resetround", "/endmatch", "/spectate", "/setscore"];
        if (room.mode !== "battle" && room.mode !== "team") {
          reply("These commands are only available during an online match.");
          return;
        }
        if (room.mode === "team" && battleOnlyCommands.includes(normalizedCommand)) {
          reply(`${normalizedCommand} is only available in battle mode.`);
          return;
        }
        if (room.mode === "battle" && room.battleEnded && normalizedCommand !== "/endmatch") {
          reply("The match has already ended.");
          return;
        }
        const args = text.trim().split(/\s+/).slice(1);
        const setting = args[0]?.toLowerCase();
        const requester = room.players[playerId];
        const sendSetting = /* @__PURE__ */ __name((name, value) => this.send(socket, {
          type: "battle-admin-setting",
          setting: name,
          value
        }), "sendSetting");
        const broadcastBattleState = /* @__PURE__ */ __name(() => this.broadcastPlayerIds(room.playerIds, {
          type: "battle-state",
          players: battlePlayersIn(room),
          round: room.battleRound
        }), "broadcastBattleState");
        if (normalizedCommand === "/god") {
          if (args.length !== 1 || !["on", "off"].includes(setting)) {
            reply("Usage: /god on|off");
          } else {
            requester.invincible = setting === "on";
            sendSetting("god", requester.invincible);
            if (room.mode === "battle") {
              broadcastBattleState();
              await this.save();
            }
            reply(`Invulnerability ${setting}.`);
          }
          return;
        }
        if (normalizedCommand === "/freeze") {
          if (args.length !== 1 || !["on", "off"].includes(setting)) {
            reply("Usage: /freeze on|off");
          } else {
            sendSetting("freeze", setting === "on");
            reply(`Movement freeze ${setting}.`);
          }
          return;
        }
        if (normalizedCommand === "/speed") {
          const speed = Number(args[0]);
          if (args.length !== 1 || !Number.isFinite(speed) || speed < 0.5 || speed > 2) {
            reply("Usage: /speed 0.5\xE2\u20AC\u201C2");
          } else {
            const value = Math.round(speed * 10) / 10;
            sendSetting("speed", value);
            reply(`Movement speed set to ${value.toFixed(1)}\xC3\u2014.`);
          }
          return;
        }
        if (normalizedCommand === "/aimassist") {
          if (args.length !== 1 || !["on", "off"].includes(setting)) {
            reply("Usage: /aimassist on|off");
          } else {
            requester.aimAssist = setting === "on";
            sendSetting("aimassist", requester.aimAssist);
            if (room.mode === "battle") await this.save();
            reply(`Sniper aim assist ${setting}.`);
          }
          return;
        }
        if (normalizedCommand === "/refill" || normalizedCommand === "/heal") {
          if (room.mode === "team") {
            if (args.length !== 0) {
              reply("Usage: /refill");
              return;
            }
            room.oxygen = 100;
            room.lastTick = Date.now();
            this.broadcastPlayerIds(room.playerIds, oxygenState(room));
            reply("Team oxygen refilled.");
            return;
          }
          let targetId = playerId;
          if (normalizedCommand === "/refill" && args.length !== 0) {
            reply("Usage: /refill");
            return;
          }
          if (args.length) {
            const targetName = args.join(" ").toLowerCase();
            targetId = room.playerIds.find((id) => {
              const targetSocket = this.getSocket(id);
              if (!targetSocket) return false;
              const attachment = this.getAttachment(targetSocket);
              return (attachment.username || `Player ${id.slice(0, 4)}`).toLowerCase() === targetName;
            });
            if (!targetId) {
              reply("Player not found. Use /heal [player].");
              return;
            }
          }
          const targetPlayer = room.players[targetId];
          if (!targetPlayer) {
            reply("Player is no longer in the battle.");
            return;
          }
          targetPlayer.hp = 100;
          targetPlayer.alive = true;
          targetPlayer.connected = true;
          targetPlayer.lastStateAt = Date.now();
          this.broadcastPlayerIds(room.playerIds, {
            type: "battle-player-healed",
            playerId: targetId,
            hp: targetPlayer.hp
          });
          broadcastBattleState();
          await this.save();
          reply(normalizedCommand === "/refill" ? "Your battle health was restored." : `Battle health restored for ${this.getAttachment(this.getSocket(targetId))?.username || "player"}.`);
          return;
        }
        if (normalizedCommand === "/clear") {
          if (args.length) {
            reply("Usage: /clear");
            return;
          }
          if (room.mode === "team") {
            this.broadcastPlayerIds(room.playerIds, { type: "team-admin-clear" });
            reply("Team snipers and projectiles cleared.");
            return;
          }
          room.battleShots = {};
          room.resolvedBattleShots = [];
          this.broadcastPlayerIds(room.playerIds, { type: "battle-clear-projectiles" });
          await this.save();
          reply("Battle projectiles cleared.");
          return;
        }
        if (normalizedCommand === "/reset") {
          if (args.length) {
            reply("Usage: /reset");
            return;
          }
          requester.invincible = false;
          requester.aimAssist = false;
          sendSetting("reset", true);
          if (room.mode === "battle") {
            broadcastBattleState();
            await this.save();
          }
          reply("Admin controls reset.");
          return;
        }
        if (normalizedCommand === "/kill") {
          if (args.length) {
            reply("Usage: /kill");
            return;
          }
          if (room.mode === "team") {
            if (room.hostId === playerId) {
              const nextHostId = room.playerIds.find((id) => id !== playerId);
              if (nextHostId) {
                room.hostId = nextHostId;
                this.broadcastPlayerIds(room.playerIds, {
                  type: "room-update",
                  code: room.code,
                  hostId: nextHostId,
                  players: playersIn(room),
                  started: true,
                  startedAt: room.startedAt
                });
              }
            }
            this.send(socket, { type: "team-admin-kill" });
            reply("You were eliminated.");
            return;
          }
          if (requester.hp > 0) {
            requester.hp = 0;
            requester.alive = false;
            const remainingPlayers = Object.values(room.players).filter((member) => member.hp > 0 && member.connected);
            this.broadcastPlayerIds(room.playerIds, {
              type: "battle-player-eliminated",
              playerId: requester.id,
              x: requester.x,
              y: requester.y,
              remainingPlayers: remainingPlayers.length
            });
            const remainingTeams = new Set(remainingPlayers.map((member) => member.teamId));
            if (remainingTeams.size <= 1) {
              await this.finishBattleRound(room, remainingTeams.size ? [...remainingTeams][0] : null);
            } else {
              broadcastBattleState();
              await this.save();
            }
          }
          reply("You were eliminated from the battle round.");
          return;
        }
        if (normalizedCommand === "/resetround") {
          if (args.length) {
            reply("Usage: /resetround");
            return;
          }
          if (room.battleEnded) {
            reply("The match has already ended.");
            return;
          }
          room.battleRoundOverAt = null;
          room.battleRoundResetAt = null;
          room.battleRoundOver = false;
          room.battleRoundReset = false;
          for (const player2 of Object.values(room.battleRoster)) {
            if (!player2.connected) continue;
            player2.hp = 100;
            player2.alive = true;
          }
          this.startBattleRound(room);
          await this.save();
          await this.scheduleNextAlarm();
          reply("Battle round restarted.");
          return;
        }
        if (normalizedCommand === "/endmatch") {
          if (args.length) {
            reply("Usage: /endmatch");
            return;
          }
          const winnerTeamId = room.teamScores[0] === room.teamScores[1] ? null : room.teamScores[0] > room.teamScores[1] ? 0 : 1;
          await this.endBattleMatch(room, winnerTeamId);
          reply("Battle match ended.");
          return;
        }
        if (normalizedCommand === "/spectate") {
          if (!args.length || args.length === 1 && setting === "off") {
            this.send(socket, { type: "battle-spectate", playerId: null });
            reply("Battle spectating is off.");
            return;
          }
          const targetName = args.join(" ").toLowerCase();
          const targetId = room.playerIds.find((id) => {
            const targetSocket2 = this.getSocket(id);
            if (!targetSocket2) return false;
            const attachment = this.getAttachment(targetSocket2);
            return (attachment.username || `Player ${id.slice(0, 4)}`).toLowerCase() === targetName;
          });
          if (!targetId) {
            reply("Player not found. Use /spectate <player|off>.");
            return;
          }
          const targetSocket = this.getSocket(targetId);
          this.send(socket, {
            type: "battle-spectate",
            playerId: targetId,
            playerName: this.getAttachment(targetSocket).username || `Player ${targetId.slice(0, 4)}`
          });
          reply(`Now spectating ${this.getAttachment(targetSocket).username || `Player ${targetId.slice(0, 4)}`}.`);
          return;
        }
        if (normalizedCommand === "/setscore") {
          const teamToken = setting;
          const score = Number(args[1]);
          const teamId = teamToken === "teama" ? 0 : teamToken === "teamb" ? 1 : -1;
          if (args.length !== 2 || teamId < 0 || !Number.isInteger(score) || score < 0 || score > BATTLE_MAX_ROUND_WINS) {
            reply("Usage: /setscore <teamA|teamB> <0\xE2\u20AC\u201C5>");
            return;
          }
          room.teamScores[teamId] = score;
          for (const battlePlayer of Object.values(room.battleRoster)) {
            if (battlePlayer.teamId === teamId) battlePlayer.roundWins = score;
          }
          if (score === BATTLE_MAX_ROUND_WINS) {
            await this.endBattleMatch(room, teamId);
          } else {
            broadcastBattleState();
            await this.save();
          }
          reply(`Team ${teamId === 0 ? "A" : "B"} score set to ${score}.`);
          return;
        }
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
          reply(`ROOM: ${room.mode.toUpperCase()} MODE \xC2\xB7 ${room.playerIds.length} PLAYER(S)`);
        } else if (normalizedCommand === "/snipers") {
          const counts = room.teamSniperCounts || {};
          const total = TEAM_SNIPER_TYPES.reduce((sum, type) => sum + (counts[type] || 0), 0);
          const summary = TEAM_SNIPER_TYPES.filter((type) => counts[type] > 0).map((type) => `${type}: ${counts[type]}`).join(", ");
          reply(`TEAM SNIPERS: ${total}${summary ? ` \xC2\xB7 ${summary}` : ""}`);
        } else {
          const connectedCount = room.playerIds.filter((id) => this.getSocket(id)).length;
          reply(`STATUS: ${room.mode.toUpperCase()} MODE \xC2\xB7 ${connectedCount}/${room.playerIds.length} PLAYER(S) CONNECTED \xC2\xB7 YOUR ROLE: ${role.toUpperCase()}`);
        }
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
    const senderName = this.getAttachment(socket).username || `Player ${playerId.slice(0, 4)}`;
    const recipientsByLanguage = /* @__PURE__ */ new Map();
    const originalRecipients = [];
    for (const recipientId of room.playerIds) {
      const recipientSocket = this.getSocket(recipientId);
      if (!recipientSocket) continue;
      const language = normalizeDeepLLanguage(
        this.getAttachment(recipientSocket).preferredLanguage
      );
      if (!language) {
        originalRecipients.push(recipientId);
        continue;
      }
      if (!recipientsByLanguage.has(language)) {
        recipientsByLanguage.set(language, []);
      }
      recipientsByLanguage.get(language).push(recipientId);
    }
    const sendMessage = /* @__PURE__ */ __name((recipientIds, displayedText, translatedLanguage) => {
      this.broadcastPlayerIds(recipientIds, {
        type: "chat-message",
        senderId: playerId,
        senderName,
        text: displayedText,
        originalText: text,
        translated: translatedLanguage !== null,
        language: translatedLanguage
      });
    }, "sendMessage");
    sendMessage(originalRecipients, text, null);
    await Promise.all(
      [...recipientsByLanguage.entries()].map(
        async ([language, recipientIds]) => {
          const translated = await this.translateChatText(text, language);
          sendMessage(
            recipientIds,
            translated || text,
            translated ? language : null
          );
        }
      )
    );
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
    if (Number.isFinite(message.viewportAspectRatio) && message.viewportAspectRatio >= 0.5 && message.viewportAspectRatio <= 3) {
      room.viewportAspectRatio = message.viewportAspectRatio;
    }
    if (Number.isFinite(message.viewportMinDimension) && message.viewportMinDimension >= 240 && message.viewportMinDimension <= 4320) {
      room.viewportMinDimension = message.viewportMinDimension;
    }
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
    const shooter = room.players[playerId];
    const mobileAimAssist = message.aimAssistMode === "mobile-controller";
    const requestedTarget = message.kind === "shot" && (shooter?.aimAssist === true || mobileAimAssist) && typeof message.aimAssistTargetId === "string" ? room.players[message.aimAssistTargetId] : null;
    const aimAssistTargetId = room.mode === "battle" && requestedTarget && requestedTarget.id !== playerId && requestedTarget.connected && requestedTarget.alive && requestedTarget.hp > 0 && (room.requiredPlayers === 2 || requestedTarget.teamId !== shooter.teamId) && (shooter?.aimAssist === true || battleShotNearAimAssistTarget({
      x: message.x,
      y: message.y,
      vx: message.vx,
      vy: message.vy,
      aspectRatio: message.aspectRatio
    }, requestedTarget.x, requestedTarget.y)) ? requestedTarget.id : room.mode === "team" && (shooter?.aimAssist === true || mobileAimAssist) && typeof message.aimAssistTargetId === "string" && /^[A-Z0-9-]{1,64}$/i.test(message.aimAssistTargetId) ? message.aimAssistTargetId : "";
    const polarity = message.polarity === "positive" || message.polarity === "negative" ? message.polarity : "neutral";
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
    if (message.kind === "shot") forwarded.polarity = polarity;
    if (room.mode === "team" && aimAssistTargetId) {
      forwarded.aimAssistTargetId = aimAssistTargetId;
    }
    if (room.mode === "battle" && message.kind === "shot") {
      forwarded.aspectRatio = message.aspectRatio;
      if (aimAssistTargetId) forwarded.aimAssistTargetId = aimAssistTargetId;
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
          aimAssistTargetId,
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
    const directHit = battleShotCanHitTarget(
      shot,
      target.x,
      target.y,
      radius
    );
    const guidedHit = shot.aimAssistTargetId === target.id && battleShotCanHitGuidedTarget(shot, target.x, target.y, radius);
    if (!directHit && !guidedHit) {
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
      Object.values(room.battleRoster || {}).filter(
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
    const entries = Object.values(room.battleRoster || {}).filter((player) => player && player.connected);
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
  async endBattleMatch(room, winnerTeamId = null) {
    if (room.battleEnded) return;
    room.battleRoundOverAt = null;
    room.battleRoundResetAt = null;
    room.battleEnded = true;
    room.battleRoundOver = true;
    this.broadcastPlayerIds(room.playerIds, {
      type: "battle-match-ended",
      winnerTeamId,
      teamScores: room.teamScores,
      players: battlePlayersIn(room)
    });
    await this.save();
    await this.scheduleNextAlarm();
  }
  resetBattleRound(room) {
    const entries = Object.values(room.battleRoster || {}).filter((player) => player && player.connected);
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
  async handleRoomTransfer(request) {
    const fail = /* @__PURE__ */ __name((status, error) => Response.json({ success: false, error }, { status }), "fail");
    if (request.method !== "POST") {
      return fail(405, "method-not-allowed");
    }
    const region = request.headers.get("x-sc-transfer-region");
    const mode = request.headers.get("x-sc-transfer-mode");
    const code = request.headers.get("x-sc-transfer-code");
    const targetName = request.headers.get("x-sc-target-name");
    const allowedRegions = [
      "australia",
      "singapore",
      "europe",
      "north-america"
    ];
    if (!allowedRegions.includes(region) || !["team", "battle"].includes(mode) || !/^[A-Z0-9]{5}$/.test(code || "") || targetName !== `match-${mode}-${code}`) {
      return fail(400, "invalid-transfer-route");
    }
    const contentLength = Number(request.headers.get("content-length") || 0);
    if (contentLength > 35e4) {
      return fail(413, "transfer-too-large");
    }
    let body;
    try {
      const raw = await request.text();
      if (raw.length > 35e4) {
        return fail(413, "transfer-too-large");
      }
      body = JSON.parse(raw);
    } catch {
      return fail(400, "invalid-transfer-body");
    }
    if (!body || typeof body.token !== "string") {
      return fail(400, "missing-transfer-token");
    }
    const payload = await verifyHandoffPayload(
      body.token,
      this.env.MULTIPLAYER_TOKEN_SECRET
    );
    if (!payload || payload.purpose !== "room-transfer") {
      return fail(401, "invalid-transfer-signature");
    }
    const now = Date.now();
    if (typeof payload.transferId !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(payload.transferId) || !Number.isSafeInteger(payload.issuedAt) || !Number.isSafeInteger(payload.expiresAt) || payload.issuedAt > now + 1e4 || payload.expiresAt <= now || payload.expiresAt > payload.issuedAt + 6e4) {
      return fail(401, "expired-or-invalid-transfer");
    }
    if (payload.region !== region || payload.mode !== mode || payload.code !== code || payload.targetName !== targetName) {
      return fail(400, "transfer-destination-mismatch");
    }
    const room = payload.room;
    if (!room || typeof room !== "object" || Array.isArray(room) || room.code !== code || room.mode !== mode || room.region !== region || room.matchmade !== true || room.startedAt !== null || room.countdownEndsAt !== null || !Number.isInteger(room.requiredPlayers) || !Array.isArray(room.playerIds) || !Array.isArray(room.botIds) || !Array.isArray(room.loadedPlayers) || !room.players || typeof room.players !== "object" || Array.isArray(room.players)) {
      return fail(400, "invalid-room-state");
    }
    const validSize = mode === "team" ? room.requiredPlayers >= 2 && room.requiredPlayers <= 5 : room.requiredPlayers >= 2 && room.requiredPlayers <= MAX_PLAYERS && room.requiredPlayers % 2 === 0;
    const allIds = [...room.playerIds, ...room.botIds];
    const playerKeys = Object.keys(room.players);
    if (!validSize || room.playerIds.length < 1 || allIds.length !== room.requiredPlayers || new Set(allIds).size !== allIds.length || !room.playerIds.every((id) => typeof id === "string" && id.length > 0) || !room.botIds.every((id) => typeof id === "string" && id.startsWith("bot-")) || !room.playerIds.includes(room.hostId) || playerKeys.length !== allIds.length || !allIds.every((id) => Object.hasOwn(room.players, id)) || !room.botIds.every((id) => room.loadedPlayers.includes(id))) {
      return fail(400, "invalid-room-members");
    }
    if (mode === "battle") {
      if (!room.battleRoster || typeof room.battleRoster !== "object" || !allIds.every((id) => Object.hasOwn(room.battleRoster, id))) {
        return fail(400, "invalid-battle-roster");
      }
    }
    let committedState = null;
    try {
      const result = await this.ctx.storage.transaction(async () => {
        const used = await this.ctx.storage.get("usedRoomTransfers") || {};
        const state = await this.ctx.storage.get("gameState") || createInitialState();
        for (const [id, expiry] of Object.entries(used)) {
          if (typeof expiry !== "number" || expiry <= now) {
            delete used[id];
          }
        }
        if (Object.hasOwn(used, payload.transferId)) {
          return "replayed";
        }
        if (state.rooms?.[code]) {
          return "room-exists";
        }
        if (Object.keys(used).length >= 500) {
          return "transfer-capacity";
        }
        state.rooms ??= {};
        state.queues ??= {};
        state.admins ??= {};
        for (const playerId of room.playerIds) {
          room.players[playerId].connected = false;
          if (room.battleRoster?.[playerId]) {
            room.battleRoster[playerId].connected = false;
          }
        }
        state.rooms[code] = room;
        used[payload.transferId] = payload.expiresAt;
        await this.ctx.storage.put("gameState", state);
        await this.ctx.storage.put("usedRoomTransfers", used);
        committedState = state;
        return "stored";
      });
      if (result === "replayed") {
        return fail(409, "transfer-already-used");
      }
      if (result === "room-exists") {
        return fail(409, "room-already-exists");
      }
      if (result === "transfer-capacity") {
        return fail(503, "transfer-capacity-reached");
      }
      this.data = committedState;
      try {
        await this.scheduleNextAlarm();
      } catch (error) {
        console.warn(
          "Room transfer alarm scheduling failed.",
          error instanceof Error ? error.message : "UnknownError"
        );
      }
      return Response.json({
        success: true,
        code,
        region
      });
    } catch {
      return fail(500, "transfer-storage-failed");
    }
  }
  async fetch(request) {
    await this.ready;
    const url = new URL(request.url);
    if (url.pathname === "/__region_probe" && request.method === "GET") {
      const region = url.searchParams.get("region");
      const allowedRegions = [
        "australia",
        "singapore",
        "europe",
        "north-america"
      ];
      if (!allowedRegions.includes(region)) {
        return new Response("Invalid region", { status: 400 });
      }
      return Response.json({
        status: "ok",
        region,
        serverTime: Date.now()
      }, {
        headers: {
          "Cache-Control": "no-store",
          "Access-Control-Allow-Origin": "*"
        }
      });
    }
    if (url.pathname === "/__internal/room-transfer") {
      return this.handleRoomTransfer(request);
    }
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
      case "authenticate-handoff":
        await this.handleAuthenticateHandoff(socket, data);
        break;
      case "authenticate":
        await this.handleAuthenticate(socket, data);
        break;
      case "ping":
        this.send(socket, {
          type: "pong",
          requestId: Number.isSafeInteger(data.requestId) ? data.requestId : null,
          clientTime: Number.isFinite(data.clientTime) ? data.clientTime : null,
          serverTime: Date.now(),
          serverLocation: "Oceania"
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
      case "set-language": {
        const language = normalizeDeepLLanguage(data.language);
        if (language) {
          this.updateAttachment(socket, {
            preferredLanguage: language
          });
        }
        break;
      }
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
    const attachment = this.getAttachment(socket);
    const accountId = attachment.accountId;
    const accountAlreadyActive = accountId && (this.pendingAccountMatchmaking.has(accountId) || this.ctx.getWebSockets().some((candidate) => {
      if (candidate === socket) return false;
      const candidateAttachment = this.getAttachment(candidate);
      return candidateAttachment.accountId === accountId && (candidateAttachment.queueKey || candidateAttachment.roomCode);
    }));
    if (accountAlreadyActive) {
      const language = this.getAttachment(socket).preferredLanguage;
      const englishMessage = "This account is already queued or in a match. Use a different account to play alongside it.";
      const localizedMessage = language ? await this.translateChatText(englishMessage, language) : null;
      this.send(socket, {
        type: "error",
        code: "duplicate-account-match",
        message: localizedMessage
      });
      return;
    }
    if (accountId) this.pendingAccountMatchmaking.add(accountId);
    try {
      await this.leaveRoom(socket);
      await this.leaveQueue(socket);
      const playerId = this.getAttachment(socket).playerId;
      const queueKey = `${mode}:${requiredPlayers}`;
      if (!this.data.queues[queueKey]) {
        this.data.queues[queueKey] = [];
      }
      const queue = this.data.queues[queueKey];
      const regionalPings = sanitizeRegionalPings(message.regionalPings);
      queue.push(playerId);
      this.updateAttachment(socket, {
        queueKey,
        roomCode: null,
        queueStartedAt: Date.now(),
        regionalPings
      });
      while (queue.length >= requiredPlayers) {
        const players = queue.splice(0, requiredPlayers);
        for (const id of players) {
          const playerSocket = this.getSocket(id);
          if (playerSocket) {
            this.updateAttachment(playerSocket, {
              queueKey: null,
              queueStartedAt: null
            });
          }
        }
        await this.createMatch(players, mode, requiredPlayers);
      }
      if (queue.length === 0) {
        delete this.data.queues[queueKey];
      } else {
        this.broadcastQueueStatus(queueKey);
      }
      await this.save();
      await this.scheduleNextAlarm();
    } finally {
      if (accountId) this.pendingAccountMatchmaking.delete(accountId);
    }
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
    this.updateAttachment(socket, { queueKey: null, queueStartedAt: null });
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
  async resolveBotBattleShots(room, now) {
    for (const [shotId, shot] of Object.entries(room.battleShots || {})) {
      if (!shot || shot.isBotShot !== true) continue;
      const elapsed = (now - shot.createdAt) / 1e3;
      if (!Number.isFinite(elapsed) || elapsed > 2.5 || elapsed < 0) {
        delete room.battleShots[shotId];
        continue;
      }
      const shooter = room.players[shot.ownerPlayerId];
      if (!shooter || !shooter.isBot || !shooter.connected || !shooter.alive || shooter.hp <= 0) {
        delete room.battleShots[shotId];
        continue;
      }
      const lastHitAt = room.lastBattleHitAt[shooter.id] || 0;
      if (now - lastHitAt < BATTLE_HIT_COOLDOWN_MS) continue;
      const targets = Object.values(room.battleRoster || {}).filter(
        (player) => player && player.id !== shooter.id && player.connected && player.alive && player.hp > 0 && player.teamId !== shooter.teamId
      );
      const hitRadius = Math.max(
        0.012,
        Math.min(
          0.05,
          29.3 / (Number.isFinite(room.viewportMinDimension) ? room.viewportMinDimension : 900)
        )
      );
      let hitTarget = null;
      for (const target of targets) {
        if (battleShotCanHitTargetWithinElapsed(
          shot,
          target.x,
          target.y,
          hitRadius,
          now
        )) {
          hitTarget = target;
          break;
        }
      }
      if (!hitTarget) continue;
      delete room.battleShots[shotId];
      room.resolvedBattleShots.push(shotId);
      room.lastBattleHitAt[shooter.id] = now;
      if (hitTarget.invincible !== true) {
        hitTarget.hp = Math.max(0, hitTarget.hp - BATTLE_HIT_DAMAGE);
      }
      if (hitTarget.hp === 0) {
        hitTarget.alive = false;
        shooter.matchScore += 1;
        const activePlayers = Object.values(room.battleRoster || {}).filter(
          (player) => player && player.hp > 0 && player.connected
        );
        const remainingTeams = new Set(
          activePlayers.map((player) => player.teamId)
        );
        this.broadcastPlayerIds(room.playerIds, {
          type: "battle-player-eliminated",
          playerId: hitTarget.id,
          x: hitTarget.x,
          y: hitTarget.y,
          remainingPlayers: activePlayers.length
        });
        if (remainingTeams.size <= 1) {
          const winnerTeamId = remainingTeams.size ? [...remainingTeams][0] : null;
          await this.finishBattleRound(room, winnerTeamId);
          return true;
        }
      }
      this.sendToPlayer(hitTarget.id, {
        type: "battle-hit-confirmed",
        hp: hitTarget.hp
      });
    }
    return false;
  }
  async updateBotMovement(room, now) {
    if (!Array.isArray(room.botIds) || room.botIds.length === 0 || room.startedAt === null) return;
    const previousTick = Number.isFinite(room.lastBotTickAt) ? room.lastBotTickAt : now;
    const delta = Math.max(0, Math.min(0.5, (now - previousTick) / 1e3));
    room.lastBotTickAt = now;
    if (delta <= 0) return;
    room.botTargetMotion ??= {};
    room.botAi ??= {};
    const possibleTargets = room.mode === "battle" ? Object.values(room.battleRoster || {}).filter(
      (player) => player && !player.isBot && player.connected && player.alive && player.hp > 0
    ) : room.playerIds.map((id) => room.players[id]).filter(
      (player) => player && player.connected && player.alive
    );
    const targetVelocities = /* @__PURE__ */ new Map();
    for (const target of possibleTargets) {
      const previous = room.botTargetMotion[target.id];
      let vx = 0;
      let vy = 0;
      if (previous) {
        const sampleDelta = (now - previous.at) / 1e3;
        if (sampleDelta >= 0.08 && sampleDelta <= 1.5) {
          vx = (target.x - previous.x) / sampleDelta;
          vy = (target.y - previous.y) / sampleDelta;
          const speed = Math.hypot(vx, vy);
          if (speed > 1.2) {
            vx *= 1.2 / speed;
            vy *= 1.2 / speed;
          }
          vx = previous.vx * 0.4 + vx * 0.6;
          vy = previous.vy * 0.4 + vy * 0.6;
        }
      }
      room.botTargetMotion[target.id] = {
        x: target.x,
        y: target.y,
        at: now,
        vx,
        vy
      };
      targetVelocities.set(target.id, { x: vx, y: vy });
    }
    for (let index = 0; index < room.botIds.length; index++) {
      const bot = room.players[room.botIds[index]];
      if (!bot || !bot.connected || !bot.alive || bot.hp <= 0) continue;
      const botAi = room.botAi[bot.id] ??= {
        goalX: bot.x,
        goalY: bot.y,
        goalAt: 0,
        sprintStamina: 25,
        sprinting: false,
        sprintEndsAt: 0,
        nextSprintAt: now + 1500 + Math.random() * 6500,
        nextShotAt: now + index * 20
      };
      let targets = [];
      if (room.mode === "battle") {
        targets = Object.values(room.battleRoster || {}).filter(
          (player) => player && player.id !== bot.id && player.connected && player.alive && player.hp > 0 && player.teamId !== bot.teamId
        );
      } else {
        targets = room.playerIds.map((id) => room.players[id]).filter(
          (player) => player && player.connected && player.alive
        );
      }
      if (targets.length === 0) continue;
      let target = targets[0];
      let nearestDistance = Infinity;
      for (const candidate of targets) {
        const distance2 = Math.hypot(candidate.x - bot.x, candidate.y - bot.y);
        if (distance2 < nearestDistance) {
          nearestDistance = distance2;
          target = candidate;
        }
      }
      if (botAi.sprinting && (now >= botAi.sprintEndsAt || botAi.sprintStamina <= 0)) {
        botAi.sprinting = false;
        botAi.nextSprintAt = now + 3e3 + Math.random() * 7e3;
      }
      if (!botAi.sprinting && now >= botAi.nextSprintAt && botAi.sprintStamina > 1) {
        botAi.sprinting = true;
        botAi.sprintEndsAt = now + 3e3 + Math.random() * 7e3;
      }
      if (botAi.sprinting) {
        botAi.sprintStamina = Math.max(0, botAi.sprintStamina - delta);
      } else {
        botAi.sprintStamina = Math.min(25, botAi.sprintStamina + delta * 1.25);
      }
      bot.sprinting = botAi.sprinting;
      let distance = Math.hypot(botAi.goalX - bot.x, botAi.goalY - bot.y);
      if (now >= botAi.goalAt || distance < 0.035) {
        const pursueTarget = Math.random() < 0.35;
        const radius = pursueTarget ? 0.16 + Math.random() * 0.22 : 0.12 + Math.random() * 0.56;
        const angle = Math.random() * Math.PI * 2;
        const anchorX = pursueTarget ? target.x : Math.random();
        const anchorY = pursueTarget ? target.y : Math.random();
        let goalX = Math.max(0.04, Math.min(0.96, anchorX + Math.cos(angle) * radius));
        let goalY = Math.max(0.04, Math.min(0.96, anchorY + Math.sin(angle) * radius));
        let goalDistance = Math.hypot(goalX - bot.x, goalY - bot.y);
        if (goalDistance < 0.12) {
          const fallbackAngle = Math.random() * Math.PI * 2;
          const fallbackX = bot.x + Math.cos(fallbackAngle) * 0.18;
          const fallbackY = bot.y + Math.sin(fallbackAngle) * 0.18;
          goalX = Math.max(0.04, Math.min(0.96, fallbackX));
          goalY = Math.max(0.04, Math.min(0.96, fallbackY));
          goalDistance = Math.hypot(goalX - bot.x, goalY - bot.y);
          if (goalDistance < 0.12) {
            goalX = bot.x < 0.5 ? 0.78 : 0.22;
            goalY = bot.y < 0.5 ? 0.78 : 0.22;
          }
        }
        botAi.goalX = goalX;
        botAi.goalY = goalY;
        botAi.goalAt = now + 1200 + Math.random() * 1800;
      }
      const dx = botAi.goalX - bot.x;
      const dy = botAi.goalY - bot.y;
      distance = Math.hypot(dx, dy);
      if (distance > 1e-3) {
        const minDimension = Number.isFinite(room.viewportMinDimension) ? room.viewportMinDimension : 900;
        const moveSpeed = botAi.sprinting ? 385 / minDimension : room.mode === "battle" ? 220 / minDimension : 190 / minDimension;
        const moveDistance = Math.min(distance, moveSpeed * delta, 0.025);
        bot.x = Math.max(0.02, Math.min(0.98, bot.x + dx / distance * moveDistance));
        bot.y = Math.max(0.02, Math.min(0.98, bot.y + dy / distance * moveDistance));
        bot.angle = Math.atan2(dy, dx);
      }
      bot.lastStateAt = now;
      if (room.mode === "battle") {
        if (now >= botAi.nextShotAt) {
          bot.lastBotShotAt = now;
          botAi.nextShotAt = now + BOT_SHOT_INTERVAL_MS;
          const shotSpeed = 1;
          const velocity = targetVelocities.get(target.id) || { x: 0, y: 0 };
          const aimTarget = predictBotIntercept(bot, target, velocity, shotSpeed);
          const aimAngle = Math.atan2(aimTarget.y - bot.y, aimTarget.x - bot.x) + (Math.random() - 0.5) * 0.025;
          const shotId = `BOT-${crypto.randomUUID()}`;
          const directionX = Math.cos(aimAngle);
          const directionY = Math.sin(aimAngle);
          const vx = directionX * shotSpeed;
          const vy = directionY * shotSpeed;
          room.battleShots[shotId] = {
            ownerPlayerId: bot.id,
            x: bot.x,
            y: bot.y,
            vx,
            vy,
            aspectRatio: Number.isFinite(room.viewportAspectRatio) ? room.viewportAspectRatio : 1,
            createdAt: now,
            isBotShot: true
          };
          this.broadcastPlayerIds(room.playerIds, {
            type: "player-projectile",
            shooterId: bot.id,
            shotId,
            isBotShot: true,
            kind: "shot",
            x: bot.x,
            y: bot.y,
            vx: directionX,
            vy: directionY,
            pixelSpeed: 1e3,
            aspectRatio: 1,
            polarity: "neutral"
          });
        }
      }
    }
    if (room.mode === "battle") {
      await this.resolveBotBattleShots(room, now);
    }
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
        alarmTimes.push(now + ((room.botIds || []).length ? BOT_UPDATE_INTERVAL_MS : GAME_UPDATE_INTERVAL_MS));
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
        if ((room.botIds || []).length) await this.updateBotMovement(room, now);
        if (room.mode === "battle") {
          this.broadcastPlayerIds(room.playerIds, {
            type: "battle-state",
            players: battlePlayersIn(room),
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
          if ((room.botIds || []).length) {
            this.broadcastPlayerIds(room.playerIds, {
              type: "player-states",
              players: playersIn(room)
            });
          }
        }
        changed = true;
      }
      if (room.countdownEndsAt !== null && room.countdownEndsAt <= now) {
        room.countdownEndsAt = null;
        if (room.startedAt === null && room.playerIds.length + (room.botIds || []).length === room.requiredPlayers && room.playerIds.length >= 1 && room.loadedPlayers.length === room.requiredPlayers) {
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
  async createMatch(playerIds, mode, requiredPlayers, botCount = 0) {
    const code = createRoomCode(this.data.rooms);
    const hostId = playerIds[0];
    const playerPings = playerIds.map((playerId) => {
      const playerSocket = this.getSocket(playerId);
      return playerSocket ? this.getAttachment(playerSocket).regionalPings : null;
    });
    const selectedRegion = chooseBestMatchRegion(playerPings);
    const botIds = Array.from(
      { length: Math.max(0, Math.min(botCount, requiredPlayers - playerIds.length, MAX_PLAYERS)) },
      () => `bot-${crypto.randomUUID()}`
    );
    const allPlayerIds = [...playerIds, ...botIds];
    const room = {
      code,
      hostId,
      playerIds: [...playerIds],
      botIds: [...botIds],
      players: {},
      oxygen: 35.5,
      startedAt: null,
      lastTick: Date.now(),
      mode,
      requiredPlayers,
      region: selectedRegion,
      matchmade: true,
      loadedPlayers: [...botIds],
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
      const shuffled = [...allPlayerIds];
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
    for (const playerId of allPlayerIds) {
      const player = createPlayer();
      player.id = playerId;
      const botIndex = botIds.indexOf(playerId);
      if (botIndex !== -1) {
        player.isBot = true;
        player.botName = `AI ${botIndex + 1}`;
      }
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
          queueStartedAt: null,
          roomCode: code
        });
      }
    }
    this.data.rooms[code] = room;
    const transferNow = Date.now();
    const transferExpiresAt = transferNow + 6e4;
    const targetName = `match-${mode}-${code}`;
    let destinationConfirmed = false;
    try {
      const handoffMessages = [];
      for (const playerId of playerIds) {
        const playerSocket = this.getSocket(playerId);
        if (!playerSocket || playerSocket.readyState !== WebSocket.OPEN) {
          throw new Error(`Player ${playerId} has no open source connection.`);
        }
        const attachment = this.getAttachment(playerSocket);
        const accountId = attachment.authenticated ? String(attachment.accountId) : null;
        const username = accountId !== null ? attachment.username : null;
        const role = accountId !== null ? attachment.role : "player";
        const ticketNow = Date.now();
        const handoffTicket = await signHandoffPayload({
          purpose: "room-handoff",
          iss: "sniper-contamination",
          nonce: crypto.randomUUID(),
          issuedAt: ticketNow,
          expiresAt: ticketNow + 6e4,
          playerId,
          code,
          mode,
          region: selectedRegion,
          targetName,
          accountId,
          username,
          role,
          preferredLanguage: attachment.preferredLanguage || null
        }, this.env.MULTIPLAYER_TOKEN_SECRET);
        handoffMessages.push({
          playerId,
          playerSocket,
          handoffTicket
        });
      }
      const transferToken = await signHandoffPayload({
        purpose: "room-transfer",
        transferId: crypto.randomUUID(),
        issuedAt: transferNow,
        expiresAt: transferExpiresAt,
        region: selectedRegion,
        mode,
        code,
        targetName,
        room
      }, this.env.MULTIPLAYER_TOKEN_SECRET);
      const transferResponse = await fetch(
        `https://sniper-contamination-server.lemonisalgd-86.workers.dev/__internal/room-transfer/${selectedRegion}/${mode}/${code}`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ token: transferToken })
        }
      );
      if (!transferResponse.ok) {
        throw new Error(`Room transfer failed: HTTP ${transferResponse.status}`);
      }
      const transferResult = await transferResponse.json();
      if (transferResult.success !== true || transferResult.code !== code || transferResult.region !== selectedRegion) {
        throw new Error("Destination did not confirm the room transfer.");
      }
      destinationConfirmed = true;
      for (const entry of handoffMessages) {
        this.updateAttachment(entry.playerSocket, {
          handoffPending: true
        });
      }
      for (const entry of handoffMessages) {
        try {
          this.send(entry.playerSocket, {
            type: "match-found",
            code,
            mode,
            requiredPlayers,
            region: selectedRegion,
            playerId: entry.playerId,
            hostId,
            players: Object.values(room.players),
            botCount: botIds.length,
            handoffRequired: true,
            handoffTicket: entry.handoffTicket,
            serverPath: `/multiplayer-match/${selectedRegion}/${mode}/${code}`
          });
        } catch (notificationError) {
          console.warn(
            `Could not notify player ${entry.playerId} about the confirmed match.`,
            notificationError instanceof Error ? notificationError.message : "UnknownError"
          );
        }
      }
      delete this.data.rooms[code];
      await this.save();
    } catch (error) {
      console.warn(
        "Regional room transfer failed.",
        error instanceof Error ? error.message : "UnknownError"
      );
      if (destinationConfirmed) {
        for (const playerId of playerIds) {
          const playerSocket = this.getSocket(playerId);
          if (playerSocket) {
            this.updateAttachment(playerSocket, {
              handoffPending: true
            });
          }
        }
        delete this.data.rooms[code];
        try {
          await this.save();
        } catch (saveError) {
          console.warn(
            "Could not save coordinator cleanup after confirmed handoff.",
            saveError instanceof Error ? saveError.message : "UnknownError"
          );
        }
        return;
      }
      for (const playerId of playerIds) {
        const playerSocket = this.getSocket(playerId);
        if (playerSocket) {
          this.updateAttachment(playerSocket, {
            roomCode: null,
            handoffPending: false
          });
          this.send(playerSocket, { type: "match-cancelled" });
        }
      }
      delete this.data.rooms[code];
      await this.save();
      return;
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
    if (this.getAttachment(socket).handoffPending === true) return;
    await this.leaveQueue(socket);
    await this.leaveRoom(socket);
  }
  async webSocketError(socket) {
    await this.ready;
    if (this.getAttachment(socket).handoffPending === true) return;
    await this.leaveQueue(socket);
    await this.leaveRoom(socket);
  }
};
var index_default = {
  async fetch(request, env) {
    const url = new URL(request.url);
    const regionProbeMatch = url.pathname.match(
      /^\/region-probe\/(australia|singapore|europe|north-america)$/
    );
    if (regionProbeMatch && request.method === "GET") {
      const region = regionProbeMatch[1];
      const regionHints = {
        australia: "oc",
        singapore: "apac-se",
        europe: "weur",
        "north-america": "enam"
      };
      const id = env.GAME_SERVER.idFromName(
        `sniper-contamination-region-probe-v1-${region}`
      );
      const stub = env.GAME_SERVER.get(id, {
        locationHint: regionHints[region]
      });
      const probeUrl = new URL(request.url);
      probeUrl.pathname = "/__region_probe";
      probeUrl.search = "";
      probeUrl.searchParams.set("region", region);
      return stub.fetch(new Request(probeUrl.toString(), {
        method: "GET"
      }));
    }
    const transferMatch = url.pathname.match(
      /^\/__internal\/room-transfer\/(australia|singapore|europe|north-america)\/(team|battle)\/([A-Z0-9]{5})$/
    );
    if (transferMatch && request.method === "POST") {
      const region = transferMatch[1];
      const mode = transferMatch[2];
      const code = transferMatch[3];
      const targetName = `match-${mode}-${code}`;
      const stubId = env.GAME_SERVER.idFromName(targetName);
      const stub = env.GAME_SERVER.get(stubId, {
        locationHint: REGIONAL_LOCATION_HINTS[region]
      });
      const contentLength = Number(request.headers.get("content-length") || 0);
      if (contentLength > 35e4) {
        return Response.json(
          { success: false, error: "transfer-too-large" },
          { status: 413 }
        );
      }
      const body = await request.arrayBuffer();
      if (body.byteLength > 35e4) {
        return Response.json(
          { success: false, error: "transfer-too-large" },
          { status: 413 }
        );
      }
      const headers = new Headers(request.headers);
      headers.delete("content-length");
      headers.set("x-sc-transfer-region", region);
      headers.set("x-sc-transfer-mode", mode);
      headers.set("x-sc-transfer-code", code);
      headers.set("x-sc-target-name", targetName);
      const transferUrl = new URL(request.url);
      transferUrl.pathname = "/__internal/room-transfer";
      const forwarded = new Request(transferUrl.toString(), {
        method: "POST",
        headers,
        body
      });
      return stub.fetch(forwarded);
    }
    const matchRoute = url.pathname.match(
      /^\/multiplayer-match\/(australia|singapore|europe|north-america)\/(team|battle)\/([A-Z0-9]{5})$/
    );
    if (matchRoute && request.method === "GET") {
      const region = matchRoute[1];
      const mode = matchRoute[2];
      const code = matchRoute[3];
      const targetName = `match-${mode}-${code}`;
      const id = env.GAME_SERVER.idFromName(targetName);
      const stub = env.GAME_SERVER.get(id, {
        locationHint: REGIONAL_LOCATION_HINTS[region]
      });
      return stub.fetch(request);
    }
    if (url.pathname === "/health") {
      return Response.json({
        status: "online",
        project: "Sniper Contamination"
      });
    }
    if (url.pathname === "/multiplayer" || url.pathname === "/test-game-server" || url.pathname === "/multiplayer-battle") {
      const isBattle = url.pathname === "/multiplayer-battle";
      const id = env.GAME_SERVER.idFromName(
        isBattle ? "sniper-contamination-battle-v3" : "sniper-contamination-global-v3"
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

// .wrangler/tmp/bundle-Vq5rWl/middleware-insertion-facade.js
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

// .wrangler/tmp/bundle-Vq5rWl/middleware-loader.entry.ts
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
