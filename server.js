require('dotenv').config();
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { randomInt, randomUUID, randomBytes, createHash, createHmac } = require('node:crypto');
const { WebSocket, WebSocketServer } = require('ws');
const bcrypt = require('bcryptjs');
const { Pool } = require('pg');

const pool = new Pool({
    connectionString: process.env.DATABASE_URL,
    max: 10,
    connectionTimeoutMillis: 10000
});

const HOST = process.env.HOST || '0.0.0.0';
const PORT = Number(process.env.PORT || 3000);
const ROOT = __dirname;
const MAX_PLAYERS = 10;
const BATTLE_MAX_ROUND_WINS = 5;
const BATTLE_HIT_DAMAGE = 1;
const BATTLE_HIT_COOLDOWN_MS = 50;
const PLAYER_STATE_BROADCAST_INTERVAL_MS = 1000 / 60;
const BATTLE_ROUND_BREAK_MS = 6000;
const TEAM_SNIPER_TYPES = ['green', 'red', 'orange', 'purpleTriangle', 'blue', 'yellowStar'];
const TEAM_PROJECTILE_TYPES = ['green', 'red', 'orange', 'purple', 'blue', 'yellowStar'];
const TEAM_EMP_COOLDOWN_MS = 25000;
const ROOM_CODE_CHARACTERS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
const rooms = new Map();
const matchmakingQueues = new Map();
const contentTypes = {
    '.html': 'text/html; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.js': 'text/javascript; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.svg': 'image/svg+xml',
    '.mp3': 'audio/mpeg'
};

const OWNER_ACCOUNT_ID = String(process.env.OWNER_ACCOUNT_ID || '3');
const ADMIN_ACCESS_MANAGER_ACCOUNT_ID = '3';
const SESSION_COOKIE_NAME = 'sc_session';
const SESSION_DURATION_MS = 30 * 24 * 60 * 60 * 1000;
let adminAccessNotificationSchemaPromise = null;
const DATABASE_REQUIRED_ROUTES = new Set([
    '/api/register',
    '/api/login',
    '/api/me',
    '/api/multiplayer-token',
    '/api/admins'
]);

function ensureAdminAccessNotificationSchema() {
    if (!adminAccessNotificationSchemaPromise) {
        adminAccessNotificationSchemaPromise = (async () => {
            await pool.query(`
                CREATE TABLE IF NOT EXISTS account_admin_notifications (
                    id BIGSERIAL PRIMARY KEY,
                    account_id BIGINT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
                    action TEXT NOT NULL CHECK (action IN ('grant', 'revoke')),
                    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
                )
            `);
            await pool.query(`
                CREATE INDEX IF NOT EXISTS account_admin_notifications_account_id_idx
                ON account_admin_notifications (account_id, id)
            `);
        })().catch(error => {
            adminAccessNotificationSchemaPromise = null;
            throw error;
        });
    }

    return adminAccessNotificationSchemaPromise;
}

function hashToken(token) {
    return createHash('sha256').update(token).digest('hex');
}

function getCookie(request, name) {
    const cookies = request.headers.cookie || '';
    const entry = cookies.split(';').map(value => value.trim())
        .find(value => value.startsWith(`${name}=`));

    return entry ? decodeURIComponent(entry.slice(name.length + 1)) : null;
}

function shouldUseSecureSessionCookie(request) {
    if (request.socket?.encrypted) return true;

    const host = String(request.headers.host || '').toLowerCase();
    const hostname = host.startsWith('[')
        ? host.slice(1, host.indexOf(']'))
        : host.replace(/:\d+$/, '');
    const isLoopbackHost = ['localhost', '127.0.0.1', '::1'].includes(hostname);

    return process.env.NODE_ENV === 'production' && !isLoopbackHost;
}

function setSessionCookie(response, token, request) {
    const secure = shouldUseSecureSessionCookie(request);

    response.setHeader('Set-Cookie',
        `${SESSION_COOKIE_NAME}=${encodeURIComponent(token)}; HttpOnly; Path=/; SameSite=Lax; Max-Age=${SESSION_DURATION_MS / 1000}${secure ? '; Secure' : ''}`
    );
}

function clearSessionCookie(response, request) {
    const secure = shouldUseSecureSessionCookie(request);

    response.setHeader('Set-Cookie',
        `${SESSION_COOKIE_NAME}=; HttpOnly; Path=/; SameSite=Lax; Max-Age=0${secure ? '; Secure' : ''}`
    );
}

function sendJson(response, status, data) {
    response.writeHead(status, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store'
    });
    response.end(JSON.stringify(data));
}

async function readJsonBody(request) {
    let body = '';
    for await (const chunk of request) {
        body += chunk;
        if (body.length > 8192) {
            const error = new Error('Request body too large');
            error.status = 413;
            throw error;
        }
    }

    try {
        return JSON.parse(body || '{}');
    } catch {
        const error = new Error('Invalid JSON');
        error.status = 400;
        throw error;
    }
}

async function getAuthenticatedAccount(request) {
    const token = getCookie(request, SESSION_COOKIE_NAME);
    if (!token || token.length > 200) return null;

    const result = await pool.query(`
        SELECT accounts.id, accounts.username
        FROM account_sessions
        JOIN accounts ON accounts.id = account_sessions.account_id
        WHERE account_sessions.token_hash = $1
          AND account_sessions.expires_at > NOW()
        LIMIT 1
    `, [hashToken(token)]);

    return result.rows[0] || null;
}
async function handleAccountApi(request, response) {
    const url = new URL(request.url, `http://${request.headers.host}`);
    const route = url.pathname;

    if (!route.startsWith('/api/')) return false;

    if (DATABASE_REQUIRED_ROUTES.has(route) && !process.env.DATABASE_URL) {
        sendJson(response, 503, {
            error: 'The account service is not configured. Set DATABASE_URL in the server environment or the installed app account.env file.'
        });
        return true;
    }

    try {
        if (route === '/api/register' && request.method === 'POST') {
            const body = await readJsonBody(request);
            const username = String(body.username || '').trim();
            const password = String(body.password || '');

            if (!/^[A-Za-z0-9_]{3,20}$/.test(username)) {
                sendJson(response, 400, {
                    error: 'Username must be 3 to 20 characters using letters, numbers or underscores.'
                });
                return true;
            }

            if (password.length < 8 || Buffer.byteLength(password, 'utf8') > 72) {
                sendJson(response, 400, {
                    error: 'Password must be at least 8 characters and no more than 72 bytes.'
                });
                return true;
            }

            const passwordHash = await bcrypt.hash(password, 12);
            const normalized = username.toLowerCase();

            const result = await pool.query(`
                INSERT INTO accounts (username, username_normalized, password_hash)
                VALUES ($1, $2, $3)
                ON CONFLICT (username_normalized) DO NOTHING
                RETURNING id, username
            `, [username, normalized, passwordHash]);

            if (!result.rows.length) {
                sendJson(response, 409, { error: 'That username is already taken.' });
                return true;
            }

            const account = result.rows[0];
            const token = randomBytes(32).toString('hex');
            const expiresAt = new Date(Date.now() + SESSION_DURATION_MS);

            await pool.query(`
                INSERT INTO account_sessions (account_id, token_hash, expires_at)
                VALUES ($1, $2, $3)
            `, [account.id, hashToken(token), expiresAt]);

            setSessionCookie(response, token, request);
            sendJson(response, 201, {
                success: true,
                account: { id: account.id, username: account.username }
            });
            return true;
        }

        if (route === '/api/login' && request.method === 'POST') {
            const body = await readJsonBody(request);
            const username = String(body.username || '').trim();
            const password = String(body.password || '');

            if (username.length > 20 || password.length > 72) {
                sendJson(response, 400, { error: 'Invalid username or password.' });
                return true;
            }

            const result = await pool.query(`
                SELECT id, username, password_hash
                FROM accounts
                WHERE username_normalized = $1
                LIMIT 1
            `, [username.toLowerCase()]);

            const account = result.rows[0];
            const passwordMatches = account
                ? await bcrypt.compare(password, account.password_hash)
                : false;

            if (!passwordMatches) {
                sendJson(response, 401, { error: 'Invalid username or password.' });
                return true;
            }

            const token = randomBytes(32).toString('hex');
            const expiresAt = new Date(Date.now() + SESSION_DURATION_MS);

            await pool.query(`
                INSERT INTO account_sessions (account_id, token_hash, expires_at)
                VALUES ($1, $2, $3)
            `, [account.id, hashToken(token), expiresAt]);

            setSessionCookie(response, token, request);
            sendJson(response, 200, {
                success: true,
                account: { id: account.id, username: account.username }
            });
            return true;
        }

        if (route === '/api/me' && request.method === 'GET') {
            const account = await getAuthenticatedAccount(request);

            if (!account) {
                sendJson(response, 401, { error: 'Not logged in.' });
                return true;
            }

            await ensureAdminAccessNotificationSchema();
            const notificationsResult = await pool.query(`
                WITH removed AS (
                    DELETE FROM account_admin_notifications
                    WHERE account_id = $1
                    RETURNING id, action
                )
                SELECT id, action FROM removed ORDER BY id
            `, [account.id]);

            sendJson(response, 200, {
                success: true,
                account: { id: account.id, username: account.username },
                adminAccessNotifications: notificationsResult.rows.map(({ action }) => ({ action }))
            });
            return true;
        }

        if (route === '/api/multiplayer-token' && request.method === 'GET') {
            const account = await getAuthenticatedAccount(request);

            if (!account) {
                sendJson(response, 401, { error: 'Not logged in.' });
                return true;
            }

            const secret = process.env.MULTIPLAYER_TOKEN_SECRET;

            if (!secret || Buffer.byteLength(secret, 'utf8') < 32) {
                sendJson(response, 503, {
                    error: 'Multiplayer identity service is not configured.'
                });
                return true;
            }

            await pool.query(`
                CREATE TABLE IF NOT EXISTS account_admins (
                    account_id BIGINT PRIMARY KEY REFERENCES accounts(id) ON DELETE CASCADE,
                    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
                )
            `);

            const accountId = String(account.id);
            let role = 'player';

            if (accountId === OWNER_ACCOUNT_ID) {
                role = 'owner';
            } else {
                const adminResult = await pool.query(
                    'SELECT 1 FROM account_admins WHERE account_id = $1 LIMIT 1',
                    [account.id]
                );
                if (adminResult.rows.length) role = 'admin';
            }

            const payload = {
                sub: accountId,
                username: account.username,
                role,
                exp: Math.floor(Date.now() / 1000) + 120,
                iss: 'sniper-contamination'
            };

            const encodedPayload = Buffer
                .from(JSON.stringify(payload))
                .toString('base64url');

            const signature = createHmac('sha256', secret)
                .update(encodedPayload)
                .digest('base64url');

            sendJson(response, 200, {
                success: true,
                token: `${encodedPayload}.${signature}`,
                expiresIn: 120
            });
            return true;
        }
        if (route === '/api/admins' && ['GET', 'POST'].includes(request.method)) {
            const account = await getAuthenticatedAccount(request);

            if (!account) {
                sendJson(response, 401, { error: 'Your account session was not recognized. Sign in again.' });
                return true;
            }

            if (String(account.id) !== ADMIN_ACCESS_MANAGER_ACCOUNT_ID) {
                sendJson(response, 403, { error: 'Only account ID 3 can manage admin access.' });
                return true;
            }

            await pool.query(`
                CREATE TABLE IF NOT EXISTS account_admins (
                    account_id BIGINT PRIMARY KEY REFERENCES accounts(id) ON DELETE CASCADE,
                    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
                )
            `);

            if (request.method === 'GET') {
                const result = await pool.query(`
                    SELECT accounts.id, accounts.username, account_admins.created_at
                    FROM account_admins
                    JOIN accounts ON accounts.id = account_admins.account_id
                    ORDER BY accounts.username_normalized
                `);

                sendJson(response, 200, {
                    success: true,
                    admins: result.rows
                });
                return true;
            }

            const body = await readJsonBody(request);
            const action = String(body.action || '');
            const username = String(body.username || '').trim();

            if (!['grant', 'revoke'].includes(action) ||
                !/^[A-Za-z0-9_]{3,20}$/.test(username)) {
                sendJson(response, 400, { error: 'Invalid action or username.' });
                return true;
            }

            const targetResult = await pool.query(`
                SELECT id, username
                FROM accounts
                WHERE username_normalized = $1
                LIMIT 1
            `, [username.toLowerCase()]);

            const target = targetResult.rows[0];

            if (!target) {
                sendJson(response, 404, { error: 'Account not found.' });
                return true;
            }

            if (String(target.id) === ADMIN_ACCESS_MANAGER_ACCOUNT_ID) {
                sendJson(response, 403, { error: 'The owner role cannot be changed.' });
                return true;
            }

            await ensureAdminAccessNotificationSchema();
            let changedResult;
            if (action === 'grant') {
                changedResult = await pool.query(`
                    WITH changed AS (
                        INSERT INTO account_admins (account_id)
                        VALUES ($1)
                        ON CONFLICT (account_id) DO NOTHING
                        RETURNING account_id
                    ),
                    notification AS (
                        INSERT INTO account_admin_notifications (account_id, action)
                        SELECT account_id, 'grant' FROM changed
                        RETURNING id
                    )
                    SELECT EXISTS (SELECT 1 FROM changed) AS changed
                `, [target.id]);
            } else {
                changedResult = await pool.query(`
                    WITH changed AS (
                        DELETE FROM account_admins
                        WHERE account_id = $1
                        RETURNING account_id
                    ),
                    notification AS (
                        INSERT INTO account_admin_notifications (account_id, action)
                        SELECT account_id, 'revoke' FROM changed
                        RETURNING id
                    )
                    SELECT EXISTS (SELECT 1 FROM changed) AS changed
                `, [target.id]);
            }

            sendJson(response, 200, {
                success: true,
                action,
                changed: changedResult.rows[0]?.changed === true,
                account: { id: String(target.id), username: target.username }
            });
            return true;
        }
        if (route === '/api/logout' && request.method === 'POST') {
            const token = getCookie(request, SESSION_COOKIE_NAME);

            if (token && token.length <= 200) {
                await pool.query(
                    'DELETE FROM account_sessions WHERE token_hash = $1',
                    [hashToken(token)]
                );
            }

            clearSessionCookie(response, request);
            sendJson(response, 200, { success: true });
            return true;
        }

        sendJson(response, 404, { error: 'API endpoint not found.' });
        return true;

    } catch (error) {
        console.error('Account API error:', error.message);

        if (!response.headersSent) {
            const databaseUnavailable = (
                typeof error.code === 'string'
                && (error.code.startsWith('08') || [
                    'ECONNRESET',
                    'ETIMEDOUT',
                    'ECONNREFUSED',
                    'ENOTFOUND',
                    'EAI_AGAIN',
                    '57P01',
                    '57P02',
                    '57P03'
                ].includes(error.code))
            ) || /connection terminated due to connection timeout|ECONNRESET|ETIMEDOUT|ECONNREFUSED|ENOTFOUND|EAI_AGAIN/i
                .test(String(error.message || ''));
            sendJson(response, error.status || (databaseUnavailable ? 503 : 500), {
                error: error.status === 413
                    ? 'Request too large.'
                    : error.status === 400
                        ? 'Invalid request.'
                        : databaseUnavailable
                            ? 'The account database is temporarily unavailable. Try again when connected.'
                            : 'An account service error occurred.'
            });
        }

        return true;
    }
}
const server = http.createServer(async (request, response) => {
    const handled = await handleAccountApi(request, response);
    if (handled) return;
    const requestPath = new URL(request.url, `http://${request.headers.host}`).pathname;
    const relativePath = requestPath === '/' ? 'index.html' : decodeURIComponent(requestPath.slice(1));
    const filePath = path.resolve(ROOT, relativePath);
    if (!filePath.startsWith(`${ROOT}${path.sep}`) && filePath !== path.join(ROOT, 'index.html')) {
        response.writeHead(403).end('Forbidden');
        return;
    }

    fs.stat(filePath, (statError, stats) => {
        if (statError || !stats.isFile()) {
            response.writeHead(404).end('Not found');
            return;
        }
        response.writeHead(200, {
            'Content-Type': contentTypes[path.extname(filePath)] || 'application/octet-stream',
            'Cache-Control': 'no-store'
        });
        fs.createReadStream(filePath).pipe(response);
    });
});

const socketServer = new WebSocketServer({ noServer: true, maxPayload: 262144 });

server.on('upgrade', (request, socket, head) => {
    if (new URL(request.url, `http://${request.headers.host}`).pathname !== '/multiplayer') {
        socket.destroy();
        return;
    }
    socketServer.handleUpgrade(request, socket, head, client => {
        socketServer.emit('connection', client, request);
    });
});

function send(client, message) {
    if (client.readyState === WebSocket.OPEN) client.send(JSON.stringify(message));
}

function playersIn(room) {
    return [...room.players.values()].map(player => ({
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

function battlePlayersIn(room) {
    return [...room.battleRoster.values()].map(player => ({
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

function broadcast(room, message) {
    for (const client of room.players.keys()) send(client, message);
}
function startPlayerStateBroadcast(room) {
    room.playerStateInterval = setInterval(() => {
        if (!room.playerStateDirty) return;

        room.playerStateDirty = false;

        if (!rooms.has(room.code) || room.players.size === 0) return;

        broadcast(room, {
            type: 'player-states',
            players: room.mode === 'battle'
                ? battlePlayersIn(room)
                : playersIn(room)
        });
    }, PLAYER_STATE_BROADCAST_INTERVAL_MS);
}

function leaveRoom(client) {
    const room = client.room;
    if (!room) return;
    if (room.matchmade && room.startedAt === null) {
        clearTimeout(room.countdownTimeout);
        for (const member of room.players.keys()) {
            member.room = null;
            if (member !== client) send(member, { type: 'match-cancelled' });
        }
        room.players.clear();
        clearInterval(room.interval);
        clearInterval(room.playerStateInterval);
        rooms.delete(room.code);
        client.room = null;
        return;
    }
    const departingPlayer = room.players.get(client);
    if (room.mode === 'battle' && room.startedAt !== null && departingPlayer) {
        departingPlayer.connected = false;
        departingPlayer.alive = false;
    }
    room.players.delete(client);
    client.room = null;
    if (room.players.size === 0) {
        clearInterval(room.interval);
        clearInterval(room.playerStateInterval);
        clearTimeout(room.battleRoundTimeout);
        rooms.delete(room.code);
        return;
    }
    if (room.mode === 'battle' && room.startedAt !== null) {
        broadcast(room, { type: 'battle-state', players: battlePlayersIn(room), round: room.battleRound });
        const remainingTeams = new Set([...room.players.values()]
            .filter(player => player.hp > 0 && player.connected)
            .map(player => player.teamId));
        if (remainingTeams.size <= 1) {
            const winningTeamId = remainingTeams.size ? [...remainingTeams][0] : null;
            if (room.battleRoundOver) {
                clearTimeout(room.battleRoundTimeout);
                room.battleEnded = true;
                broadcast(room, {
                    type: 'battle-match-ended',
                    winnerTeamId: winningTeamId,
                    players: battlePlayersIn(room)
                });
            } else {
                finishBattleRound(room, winningTeamId, true);
            }
            return;
        }
        return;
    }
    if (room.host === client) room.host = room.players.keys().next().value;
    broadcast(room, {
        type: 'room-update',
        code: room.code,
        hostId: room.players.get(room.host).id,
        started: room.startedAt !== null,
        players: playersIn(room)
    });
}

function leaveQueue(client, notify = false) {
    const queueKey = client.queueKey;
    if (!queueKey) return;
    const queue = matchmakingQueues.get(queueKey);
    client.queueKey = null;
    if (!queue) return;
    const index = queue.indexOf(client);
    if (index !== -1) queue.splice(index, 1);
    if (notify) send(client, { type: 'queue-cancelled' });
    if (queue.length === 0) {
        matchmakingQueues.delete(queueKey);
        return;
    }
    const [mode, requiredPlayersText] = queueKey.split(':');
    const requiredPlayers = Number(requiredPlayersText);
    queue.forEach((queuedClient, position) => send(queuedClient, {
        type: 'queue-status',
        mode,
        requiredPlayers,
        position: position + 1,
        queuedPlayers: queue.length
    }));
}

function createPlayer() {
    return {
        id: randomUUID(),
        x: 0.5,
        y: 0.5,
        angle: 0,
        sprinting: false,
        phaseShift: false,
        touchDeathActive: false,
        touchDeathTimer: 0,
        alive: true,
        score: 0,
        lastStateAt: Date.now()
    };
}

function createMatch(clients, mode, requiredPlayers) {
    let code;
    do {
        code = Array.from({ length: 5 }, () => ROOM_CODE_CHARACTERS[randomInt(ROOM_CODE_CHARACTERS.length)]).join('');
    } while (rooms.has(code));

    const host = clients[0];
    const room = {
        code,
        host,
        players: new Map(),
        oxygen: 35.5,
        startedAt: null,
        lastTick: Date.now(),
        interval: null,
        playerStateInterval: null,
        playerStateDirty: false,
        mode,
        requiredPlayers,
        matchmade: true,
        loadedPlayers: new Set(),
        countdownTimeout: null,
        countdownEndsAt: null,
        battleEndsAt: null,
        battleEnded: false,
        battleRound: 0,
        battleRoundOver: false,
        battleRoundReset: false,
        battleRoster: new Map(),
        teamScores: [0, 0],
        battleShots: new Map(),
        resolvedBattleShots: new Set(),
        lastBattleHitAt: new Map(),
        lastTeamEmpAt: new Map(),
        battleRoundTimeout: null
    };
    const teamAssignments = new Map();
    if (mode === 'battle') {
        const assignedClients = [...clients];
        if (requiredPlayers > 2) {
            for (let index = assignedClients.length - 1; index > 0; index--) {
                const swapIndex = randomInt(index + 1);
                [assignedClients[index], assignedClients[swapIndex]] =
                    [assignedClients[swapIndex], assignedClients[index]];
            }
        }
        const teamSize = requiredPlayers / 2;
        assignedClients.forEach((client, index) => {
            teamAssignments.set(client, {
                teamId: Math.floor(index / teamSize),
                teamSlot: index % teamSize + 1
            });
        });
    }
    for (const client of clients) {
        const player = createPlayer();
        const team = teamAssignments.get(client);
        player.teamId = team ? team.teamId : null;
        player.teamSlot = team ? team.teamSlot : null;
        player.connected = true;
        player.hp = 100;
        player.roundWins = 0;
        player.matchScore = 0;
        room.players.set(client, player);
        if (mode === 'battle') room.battleRoster.set(player.id, player);
        client.room = room;
    }
    for (const client of clients) {
        const player = room.players.get(client);
        send(client, {
            type: 'match-found',
            code,
            mode,
            requiredPlayers,
            playerId: player.id,
            hostId: room.players.get(host).id,
            players: playersIn(room)
        });
    }
    rooms.set(code, room);
    startPlayerStateBroadcast(room);

    room.interval = setInterval(() => {
        if (room.startedAt === null || room.battleEnded || room.battleRoundOver) return;
        if (room.mode === 'battle') {
            broadcast(room, { type: 'battle-state', players: playersIn(room), round: room.battleRound });
            return;
        }
        const now = Date.now();
        const delta = Math.max(0, Math.min(1, (now - room.lastTick) / 1000));
        room.lastTick = now;
        room.oxygen = Math.max(0, room.oxygen - delta);
        broadcast(room, oxygenState(room));
    }, 250);
}

function joinMatchmakingQueue(client, message) {
    const mode = message.mode;
    const requiredPlayers = message.requiredPlayers;
    const isValidSize = mode === 'team'
        ? Number.isInteger(requiredPlayers) && requiredPlayers >= 2 && requiredPlayers <= 5
        : mode === 'battle'
        && Number.isInteger(requiredPlayers) && requiredPlayers >= 2
        && requiredPlayers <= 10 && requiredPlayers % 2 === 0;
    if (!isValidSize) {
        send(client, { type: 'error', code: 'invalid-match-size' });
        return;
    }
    leaveRoom(client);
    leaveQueue(client);
    const queueKey = `${mode}:${requiredPlayers}`;
    const queue = matchmakingQueues.get(queueKey) || [];
    queue.push(client);
    client.queueKey = queueKey;
    matchmakingQueues.set(queueKey, queue);

    while (queue.length >= requiredPlayers) {
        const players = queue.splice(0, requiredPlayers);
        players.forEach(queuedClient => {
            queuedClient.queueKey = null;
        });
        createMatch(players, mode, requiredPlayers);
    }

    if (queue.length === 0) {
        matchmakingQueues.delete(queueKey);
        return;
    }
    queue.forEach((queuedClient, position) => send(queuedClient, {
        type: 'queue-status',
        mode,
        requiredPlayers,
        position: position + 1,
        queuedPlayers: queue.length
    }));
}

function handleTeamSniperState(client, message) {
    const room = client.room;
    if (!room || room.mode !== 'team' || room.startedAt === null || room.host !== client
        || !Array.isArray(message.snipers) || message.snipers.length > 512) return;

    const now = Date.now();
    if (room.lastTeamSniperStateAt && now - room.lastTeamSniperStateAt < 100) return;
    const playerIds = new Set([...room.players.values()].map(player => player.id));
    const ids = new Set();
    const counts = Object.fromEntries(TEAM_SNIPER_TYPES.map(type => [type, 0]));
    const snipers = [];
    for (const state of message.snipers) {
        if (!state || !TEAM_SNIPER_TYPES.includes(state.type)
            || typeof state.id !== 'string' || !/^[A-Z0-9-]{1,64}$/i.test(state.id)
            || ids.has(state.id)
            || !Number.isFinite(state.x) || state.x < 0 || state.x > 1
            || !Number.isFinite(state.y) || state.y < 0 || state.y > 1
            || !Number.isFinite(state.radius) || state.radius <= 0 || state.radius > 0.2
            || !Number.isFinite(state.hp) || state.hp < 0
            || !Number.isFinite(state.maxHp) || state.maxHp < 1 || state.maxHp > 1000
            || state.hp > state.maxHp
            || !Number.isFinite(state.vx) || Math.abs(state.vx) > 5
            || !Number.isFinite(state.vy) || Math.abs(state.vy) > 5
            || !Number.isFinite(state.knockImpulseX) || Math.abs(state.knockImpulseX) > 5
            || !Number.isFinite(state.knockImpulseY) || Math.abs(state.knockImpulseY) > 5
            || !Number.isFinite(state.knockTime) || state.knockTime < 0 || state.knockTime > 60
            || !Number.isFinite(state.stunTimer) || state.stunTimer < 0 || state.stunTimer > 60
            || !Number.isFinite(state.shootTimer) || state.shootTimer < 0 || state.shootTimer > 60
            || !Number.isFinite(state.spawnProgress) || state.spawnProgress < 0 || state.spawnProgress > 1
            || (state.targetPlayerId !== null && !playerIds.has(state.targetPlayerId))) return;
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
    for (const peer of room.players.keys()) {
        if (peer !== client) send(peer, { type: 'team-sniper-state', hostId: room.players.get(client).id, snipers });
    }
}

function handleTeamEnemyProjectiles(client, message) {
    const room = client.room;
    if (!room || room.mode !== 'team' || room.startedAt === null || room.host !== client
        || !Array.isArray(message.projectiles) || message.projectiles.length < 1
        || message.projectiles.length > 64) return;

    const now = Date.now();
    if (!room.teamProjectileRate || now - room.teamProjectileRate.startedAt >= 1000) {
        room.teamProjectileRate = { startedAt: now, count: 0 };
    }
    if (room.teamProjectileRate.count + message.projectiles.length > 600) return;
    const playerIds = new Set([...room.players.values()].map(player => player.id));
    const projectiles = [];
    for (const projectile of message.projectiles) {
        if (!projectile || !TEAM_PROJECTILE_TYPES.includes(projectile.projectileType)
            || !Number.isFinite(projectile.x) || projectile.x < 0 || projectile.x > 1
            || !Number.isFinite(projectile.y) || projectile.y < 0 || projectile.y > 1
            || !Number.isFinite(projectile.vx) || Math.abs(projectile.vx) > 5
            || !Number.isFinite(projectile.vy) || Math.abs(projectile.vy) > 5
            || !Number.isFinite(projectile.radius) || projectile.radius <= 0 || projectile.radius > 0.1
            || (projectile.targetPlayerId !== null && !playerIds.has(projectile.targetPlayerId))) return;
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
    for (const peer of room.players.keys()) {
        if (peer !== client) send(peer, {
            type: 'team-enemy-projectiles',
            hostId: room.players.get(client).id,
            projectiles
        });
    }
}

function handleTeamEmpRequest(client) {
    const room = client.room;
    if (!room || room.mode !== 'team' || room.startedAt === null) return;
    if (!(room.lastTeamEmpAt instanceof Map)) room.lastTeamEmpAt = new Map();
    const now = Date.now();
    if (now - (room.lastTeamEmpAt.get(client) || 0) < TEAM_EMP_COOLDOWN_MS) return;
    const player = room.players.get(client);
    if (!player || !Number.isFinite(player.x) || !Number.isFinite(player.y)) return;
    room.lastTeamEmpAt.set(client, now);
    broadcast(room, { type: 'team-emp-effect', hostId: room.players.get(room.host)?.id, x: player.x, y: player.y });
}

function handleTeamEmpEffect(client, message) {
    const room = client.room;
    if (!room || room.mode !== 'team' || room.startedAt === null || room.host !== client
        || !Number.isFinite(message.x) || message.x < 0 || message.x > 1
        || !Number.isFinite(message.y) || message.y < 0 || message.y > 1) return;
    if (!(room.lastTeamEmpAt instanceof Map)) room.lastTeamEmpAt = new Map();
    const now = Date.now();
    if (now - (room.lastTeamEmpAt.get(client) || 0) < TEAM_EMP_COOLDOWN_MS) return;
    room.lastTeamEmpAt.set(client, now);
    for (const peer of room.players.keys()) {
        if (peer !== client) send(peer, {
            type: 'team-emp-effect',
            hostId: room.players.get(client).id,
            x: message.x,
            y: message.y
        });
    }
}

function oxygenState(room) {
    return {
        type: 'oxygen-update',
        oxygen: room.oxygen,
        elapsed: room.startedAt === null ? 0 : (Date.now() - room.startedAt) / 1000,
        startedAt: room.startedAt,
        serverTime: Date.now()
    };
}

function createRoom(client) {
    let code;
    do {
        code = Array.from({ length: 5 }, () => ROOM_CODE_CHARACTERS[randomInt(ROOM_CODE_CHARACTERS.length)]).join('');
    } while (rooms.has(code));

    const room = {
        code,
        host: client,
        players: new Map(),
        oxygen: 35.5,
        startedAt: null,
        lastTick: Date.now(),
        interval: null,
        playerStateInterval: null,
        playerStateDirty: false,
        mode: 'team',
        requiredPlayers: 2,
        matchmade: false,
        loadedPlayers: new Set(),
        countdownTimeout: null,
        countdownEndsAt: null,
        battleEndsAt: null,
        battleEnded: false
    };
    room.players.set(client, createPlayer());
    client.room = room;
    rooms.set(code, room);

    startPlayerStateBroadcast(room);

    room.interval = setInterval(() => {
        if (room.startedAt !== null && room.mode !== 'battle') {
            const now = Date.now();
            const delta = Math.max(0, Math.min(1, (now - room.lastTick) / 1000));
            room.lastTick = now;
            room.oxygen = Math.max(0, room.oxygen - delta);
            broadcast(room, oxygenState(room));
        }
    }, 250);

    send(client, {
        type: 'room-created',
        code,
        hostId: room.players.get(client).id,
        players: playersIn(room)
    });
}

function joinRoom(client, code) {
    const room = rooms.get(code);
    if (!room) {
        send(client, { type: 'error', code: 'room-not-found' });
        return;
    }
    if (room.players.size >= MAX_PLAYERS) {
        send(client, { type: 'error', code: 'room-full', maxPlayers: MAX_PLAYERS });
        return;
    }
    if (room.players.has(client)) return;

    const player = {
        id: randomUUID(),
        x: 0.5,
        y: 0.5,
        angle: 0,
        sprinting: false,
        phaseShift: false,
        touchDeathActive: false,
        touchDeathTimer: 0,
        alive: true,
        lastStateAt: Date.now()
    };
    room.players.set(client, player);
    client.room = room;
    send(client, {
        type: 'room-joined',
        code,
        playerId: player.id,
        hostId: room.players.get(room.host).id,
        started: room.startedAt !== null,
        players: playersIn(room),
        oxygen: room.oxygen,
        elapsed: room.startedAt === null ? 0 : (Date.now() - room.startedAt) / 1000,
        startedAt: room.startedAt,
        serverTime: Date.now()
    });
    broadcast(room, {
        type: 'room-update',
        code,
        hostId: room.players.get(room.host).id,
        started: room.startedAt !== null,
        players: playersIn(room)
    });
    if (room.startedAt !== null) send(client, oxygenState(room));
}

function startGame(room) {
    if (!room || room.host.room !== room || room.players.size < 2 || room.startedAt !== null) return;
    room.oxygen = 35.5;
    room.startedAt = Date.now();
    room.lastTick = room.startedAt;
    broadcast(room, {
        type: 'game-start',
        mode: room.mode,
        oxygen: room.oxygen,
        elapsed: 0,
        startedAt: room.startedAt,
        serverTime: room.startedAt
    });
    if (room.mode === 'battle') startBattleRound(room);
}

function markPlayerLoaded(client) {
    const room = client.room;
    if (!room || !room.matchmade || room.startedAt !== null || room.countdownTimeout) return;
    room.loadedPlayers.add(client);
    broadcast(room, {
        type: 'loading-status',
        loadedPlayers: room.loadedPlayers.size,
        requiredPlayers: room.requiredPlayers
    });
    if (room.loadedPlayers.size !== room.requiredPlayers) return;
    room.countdownEndsAt = Date.now() + 3000;
    broadcast(room, { type: 'match-countdown', countdownEndsAt: room.countdownEndsAt });
    room.countdownTimeout = setTimeout(() => {
        room.countdownTimeout = null;
        room.countdownEndsAt = null;
        startGame(room);
    }, 3000);
}

function startBattleRound(room) {
    const activeTeams = new Set([...room.players.values()]
        .filter(player => player.connected && player.hp > 0)
        .map(player => player.teamId));
    if (activeTeams.size < 2) {
        finishBattleRound(room, activeTeams.size ? [...activeTeams][0] : null);
        return;
    }
    room.battleRound += 1;
    room.battleRoundOver = false;
    room.battleRoundReset = false;
    room.battleShots.clear();
    room.resolvedBattleShots.clear();
    room.lastBattleHitAt.clear();
    const entries = [...room.players.entries()];
    entries.forEach(([client, player], index) => {
        player.hp = 100;
        player.alive = true;
        player.x = (index + 1) / (entries.length + 1);
        player.y = 0.5;
        player.lastStateAt = Date.now();
        player.connected = true;
    });
    const players = battlePlayersIn(room);
    entries.forEach(([client]) => {
        send(client, {
            type: 'battle-round-start',
            round: room.battleRound,
            players
        });
    });
}

function finishBattleRound(room, winningTeamId, forfeit = false) {
    if (room.battleRoundOver || room.battleEnded) return;
    room.battleRoundOver = true;
    room.battleRoundReset = false;
    if (winningTeamId === 0 || winningTeamId === 1) {
        room.teamScores[winningTeamId] += 1;
        for (const player of room.battleRoster.values()) {
            player.roundWins = room.teamScores[player.teamId];
            if (player.teamId === winningTeamId) player.matchScore += 1;
        }
    }
    const players = battlePlayersIn(room);
    const matchEnded = winningTeamId === 0 || winningTeamId === 1
        ? room.teamScores[winningTeamId] >= BATTLE_MAX_ROUND_WINS || forfeit
        : false;
    broadcast(room, {
        type: 'battle-round-over',
        winnerTeamId: winningTeamId,
        round: room.battleRound,
        matchEnded,
        players
    });
    if (matchEnded) {
        room.battleEnded = true;
        broadcast(room, {
            type: 'battle-match-ended',
            winnerTeamId: winningTeamId,
            players
        });
        return;
    }
    room.battleRoundTimeout = setTimeout(() => {
        room.battleRoundReset = true;
        const entries = [...room.players.entries()];
        const resetPositions = new Map(entries.map(([, player], index) => [
            player.id,
            (index + 1) / (entries.length + 1)
        ]));
        entries.forEach(([, player], index) => {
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
        for (const player of room.battleRoster.values()) {
            if (player.connected) {
                player.hp = 100;
                player.alive = true;
                player.x = resetPositions.get(player.id) || 0.5;
                player.y = 0.5;
                player.sprinting = false;
                player.phaseShift = false;
                player.touchDeathActive = false;
                player.touchDeathTimer = 0;
                player.lastStateAt = Date.now();
            } else {
                player.hp = 0;
                player.alive = false;
            }
        }
        const resetPlayers = battlePlayersIn(room);
        for (const [client] of entries) {
            send(client, { type: 'battle-round-reset', players: resetPlayers });
        }
        room.battleRoundTimeout = setTimeout(() => {
            room.battleRoundTimeout = null;
            if (!room.battleEnded && room.players.size >= 2) startBattleRound(room);
        }, BATTLE_ROUND_BREAK_MS - 3000);
    }, 3000);
}

function endBattleMatch(room, winnerTeamId = null) {
    if (room.battleEnded) return;
    clearTimeout(room.battleRoundTimeout);
    room.battleRoundTimeout = null;
    room.battleEnded = true;
    room.battleRoundOver = true;
    broadcast(room, {
        type: 'battle-match-ended',
        winnerTeamId,
        teamScores: room.teamScores,
        players: battlePlayersIn(room)
    });
}

function distanceToSegmentSquared(pointX, pointY, startX, startY, endX, endY) {
    const segmentX = endX - startX;
    const segmentY = endY - startY;
    const segmentLengthSquared = segmentX * segmentX + segmentY * segmentY;
    const projection = segmentLengthSquared > 0
        ? Math.max(0, Math.min(1,
            ((pointX - startX) * segmentX + (pointY - startY) * segmentY)
            / segmentLengthSquared))
        : 0;
    const closestX = startX + projection * segmentX;
    const closestY = startY + projection * segmentY;
    return (pointX - closestX) ** 2 + (pointY - closestY) ** 2;
}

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
        const timeToVerticalWall = vx > 0
            ? (scaleX - x) / vx
            : vx < 0 ? -x / vx : Infinity;
        const timeToHorizontalWall = vy > 0
            ? (scaleY - y) / vy
            : vy < 0 ? -y / vy : Infinity;
        const timeToWall = Math.min(timeToVerticalWall, timeToHorizontalWall);
        const segmentTime = Math.min(remaining, timeToWall);
        const endX = x + vx * segmentTime;
        const endY = y + vy * segmentTime;

        if (distanceToSegmentSquared(
            scaledTargetX, scaledTargetY, x, y, endX, endY
        ) <= radiusSquared) return true;
        if (!Number.isFinite(timeToWall) || timeToWall > remaining || bounces >= 3) return false;

        x = endX;
        y = endY;
        if (Math.abs(timeToVerticalWall - timeToWall) < 1e-9) vx = -vx;
        if (Math.abs(timeToHorizontalWall - timeToWall) < 1e-9) vy = -vy;
        bounces++;
        remaining -= timeToWall;
    }
    return false;
}

function battleShotCanHitGuidedTarget(shot, targetX, targetY, radius, now = Date.now()) {
    const elapsed = (now - shot.createdAt) / 1000;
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

function applyBattleHit(client, message) {
    const room = client.room;
    const shooter = room && room.players.get(client);
    const target = room && [...room.players.entries()]
        .find(([member, player]) => player.id === message.targetId && member !== client);
    if (!room || room.mode !== 'battle' || room.startedAt === null || room.battleEnded
        || room.battleRoundOver || !shooter || !target || shooter.hp <= 0 || target[1].hp <= 0
        || typeof message.shotId !== 'string' || !room.battleShots.has(message.shotId)
        || room.resolvedBattleShots.has(message.shotId)
        || (room.requiredPlayers > 2 && shooter.teamId === target[1].teamId)) return;
    const shot = room.battleShots.get(message.shotId);
    if (shot.client !== client) return;
    const lastHitAt = room.lastBattleHitAt.get(client) || 0;
    if (Date.now() - lastHitAt < BATTLE_HIT_COOLDOWN_MS) return;

    const [targetClient, targetPlayer] = target;
    const radius = Math.max(0.012, Math.min(0.05, Number(message.hitRadius) || 0.03));
    const directHit = battleShotCanHitTarget(shot, targetPlayer.x, targetPlayer.y, radius);
    const guidedHit = shot.aimAssistTargetId === targetPlayer.id
        && battleShotCanHitGuidedTarget(shot, targetPlayer.x, targetPlayer.y, radius);
    if (!directHit && !guidedHit) return;

    room.resolvedBattleShots.add(message.shotId);
    room.lastBattleHitAt.set(client, Date.now());
    if (targetPlayer.invincible === true) {
        broadcast(room, { type: 'battle-state', players: battlePlayersIn(room), round: room.battleRound });
        send(targetClient, { type: 'battle-hit-confirmed', hp: targetPlayer.hp });
        return;
    }
    targetPlayer.hp = Math.max(0, targetPlayer.hp - BATTLE_HIT_DAMAGE);
    if (targetPlayer.hp === 0) {
        targetPlayer.alive = false;
        shooter.matchScore += 1;
        const remainingTeams = new Set([...room.players.values()]
            .filter(player => player.hp > 0 && player.connected)
            .map(player => player.teamId));
        broadcast(room, {
            type: 'battle-player-eliminated',
            playerId: targetPlayer.id,
            x: targetPlayer.x,
            y: targetPlayer.y,
            remainingPlayers: [...room.players.values()].filter(player => player.hp > 0 && player.connected).length
        });
        if (remainingTeams.size <= 1) {
            finishBattleRound(room, remainingTeams.size ? [...remainingTeams][0] : null);
            return;
        }
    }
    broadcast(room, { type: 'battle-state', players: battlePlayersIn(room), round: room.battleRound });
    send(targetClient, { type: 'battle-hit-confirmed', hp: targetPlayer.hp });
}

async function getWebSocketAccountRole(account) {
    if (!account) return 'player';
    if (String(account.id) === OWNER_ACCOUNT_ID) return 'owner';
    try {
        const result = await pool.query(
            'SELECT 1 FROM account_admins WHERE account_id = $1 LIMIT 1',
            [account.id]
        );
        return result.rows.length ? 'admin' : 'player';
    } catch (error) {
        console.error('[CHAT] Admin role lookup failed:', error.message);
        return 'player';
    }
}

socketServer.on('connection', (client, request) => {
    client.accountPromise = getAuthenticatedAccount(request)
        .then(account => {
            console.log('[CHAT] WebSocket account:', account?.username || 'NOT AUTHENTICATED');
            return account;
        })
        .catch(error => {
            console.error('[CHAT] Account lookup failed:', error.message);
            return null;
        });

    client.room = null;
    client.queueKey = null;
    client.lastChatAt = 0;
    client.on('message', async rawMessage => {
        let message;
        try {
            message = JSON.parse(rawMessage.toString());
        } catch {
            send(client, { type: 'error', code: 'invalid-message' });
            return;
        }
        if (!message || typeof message.type !== 'string') return;

        if (message.type === 'ping') {
            send(client, {
                type: 'pong',
                requestId: Number.isSafeInteger(message.requestId) ? message.requestId : null,
                clientTime: Number.isFinite(message.clientTime) ? message.clientTime : null,
                serverTime: Date.now()
            });
        } else if (message.type === 'queue-join') {
            joinMatchmakingQueue(client, message);
        } else if (message.type === 'queue-leave') {
            leaveQueue(client, true);
        } else if (message.type === 'loading-ready') {
            markPlayerLoaded(client);

        } else if (message.type === 'chat-message') {
            const room = client.room;
            const player = room && room.players.get(client);

            console.log('[CHAT TEST] Message received:', {
                hasRoom: !!room,
                hasPlayer: !!player,
                started: room ? room.startedAt !== null : false,
                mode: room?.mode,
                text: message.text
            });

            if (
                !room ||
                !player ||
                room.startedAt === null ||
                !['team', 'battle'].includes(room.mode) ||
                typeof message.text !== 'string'
            ) {
                console.log('[CHAT TEST] Message rejected by validation');
                return;
            }

            const now = Date.now();

            if (now - client.lastChatAt < 700) {
                console.log('[CHAT TEST] Rate limited');
                return;
            }

            const text = message.text
                .replace(/[\u0000-\u001F\u007F]/g, ' ')
                .trim()
                .slice(0, 120);

            if (!text) {
                console.log('[CHAT TEST] Empty message');
                return;
            }

            client.lastChatAt = now;

            const account = await client.accountPromise;
            if (text.startsWith('/')) {
                const [command] = text.split(/\s+/);
                const normalizedCommand = command.toLowerCase();
                const role = await getWebSocketAccountRole(account);
                const reply = content => send(client, {
                    type: 'chat-message',
                    senderId: 'server',
                    senderName: 'SERVER',
                    text: content
                });

                if (normalizedCommand === '/adminhelp' || normalizedCommand === '/help') {
                    reply(role === 'player'
                        ? 'Admin access required.'
                        : 'ADMIN: /status | /players | /room | /snipers | /announce message. BATTLE: /god on|off | /freeze on|off | /speed 0.5–2 | /aimassist on|off | /refill | /clear | /reset | /kill | /heal [player] | /resetround | /endmatch | /spectate [player|off] | /setscore <teamA|teamB> <0–5>');
                    return;
                }

                if (normalizedCommand === '/god' || normalizedCommand === '/freeze'
                    || normalizedCommand === '/speed' || normalizedCommand === '/aimassist'
                    || normalizedCommand === '/refill' || normalizedCommand === '/clear'
                    || normalizedCommand === '/reset' || normalizedCommand === '/kill'
                    || normalizedCommand === '/heal' || normalizedCommand === '/resetround'
                    || normalizedCommand === '/endmatch' || normalizedCommand === '/spectate'
                    || normalizedCommand === '/setscore') {
                    if (role === 'player') {
                        reply('Admin access required.');
                        return;
                    }
                    if (room.mode !== 'battle') {
                        reply('These commands are only available in battle mode.');
                        return;
                    }
                    if (room.battleEnded && normalizedCommand !== '/endmatch') {
                        reply('The match has already ended.');
                        return;
                    }

                    const args = text.trim().split(/\s+/).slice(1);
                    const setting = args[0]?.toLowerCase();
                    const requester = player;
                    const sendSetting = (name, value) => send(client, {
                        type: 'battle-admin-setting',
                        setting: name,
                        value
                    });
                    const broadcastBattleState = () => broadcast(room, {
                        type: 'battle-state',
                        players: battlePlayersIn(room),
                        round: room.battleRound
                    });

                    if (normalizedCommand === '/god') {
                        if (args.length !== 1 || !['on', 'off'].includes(setting)) {
                            reply('Usage: /god on|off');
                        } else {
                            requester.invincible = setting === 'on';
                            sendSetting('god', requester.invincible);
                            broadcastBattleState();
                            reply(`Battle invulnerability ${setting}.`);
                        }
                        return;
                    }
                    if (normalizedCommand === '/freeze') {
                        if (args.length !== 1 || !['on', 'off'].includes(setting)) {
                            reply('Usage: /freeze on|off');
                        } else {
                            sendSetting('freeze', setting === 'on');
                            reply(`Battle movement freeze ${setting}.`);
                        }
                        return;
                    }
                    if (normalizedCommand === '/speed') {
                        const speed = Number(args[0]);
                        if (args.length !== 1 || !Number.isFinite(speed) || speed < 0.5 || speed > 2) {
                            reply('Usage: /speed 0.5–2');
                        } else {
                            const value = Math.round(speed * 10) / 10;
                            sendSetting('speed', value);
                            reply(`Battle movement speed set to ${value.toFixed(1)}×.`);
                        }
                        return;
                    }
                    if (normalizedCommand === '/aimassist') {
                        if (args.length !== 1 || !['on', 'off'].includes(setting)) {
                            reply('Usage: /aimassist on|off');
                        } else {
                            requester.aimAssist = setting === 'on';
                            sendSetting('aimassist', requester.aimAssist);
                            reply(`Battle sniper aim assist ${setting}.`);
                        }
                        return;
                    }
                    if (normalizedCommand === '/refill' || normalizedCommand === '/heal') {
                        let targetClient = client;
                        if (normalizedCommand === '/refill' && args.length !== 0) {
                            reply('Usage: /refill');
                            return;
                        }
                        if (args.length) {
                            const targetName = args.join(' ').toLowerCase();
                            const matchingPlayers = await Promise.all([...room.players.entries()].map(async ([peer]) => ({
                                peer,
                                username: (await peer.accountPromise)?.username || `Player ${room.players.get(peer).id.slice(0, 4)}`
                            })));
                            targetClient = matchingPlayers.find(entry =>
                                entry.username.toLowerCase() === targetName)?.peer;
                            if (!targetClient) {
                                reply('Player not found. Use /heal [player].');
                                return;
                            }
                        }
                        const targetPlayer = room.players.get(targetClient);
                        if (!targetPlayer) {
                            reply('Player is no longer in the battle.');
                            return;
                        }
                        targetPlayer.hp = 100;
                        targetPlayer.alive = true;
                        targetPlayer.connected = true;
                        targetPlayer.lastStateAt = Date.now();
                        broadcast(room, { type: 'battle-player-healed', playerId: targetPlayer.id, hp: targetPlayer.hp });
                        broadcastBattleState();
                        reply(normalizedCommand === '/refill'
                            ? 'Your battle health was restored.'
                            : `Battle health restored for ${(await targetClient.accountPromise)?.username || 'player'}.`);
                        return;
                    }
                    if (normalizedCommand === '/clear') {
                        if (args.length) {
                            reply('Usage: /clear');
                            return;
                        }
                        room.battleShots.clear();
                        room.resolvedBattleShots.clear();
                        broadcast(room, { type: 'battle-clear-projectiles' });
                        reply('Battle projectiles cleared.');
                        return;
                    }
                    if (normalizedCommand === '/reset') {
                        if (args.length) {
                            reply('Usage: /reset');
                            return;
                        }
                        requester.invincible = false;
                        requester.aimAssist = false;
                        sendSetting('reset', true);
                        broadcastBattleState();
                        reply('Battle admin controls reset.');
                        return;
                    }
                    if (normalizedCommand === '/kill') {
                        if (args.length) {
                            reply('Usage: /kill');
                            return;
                        }
                        if (requester.hp > 0) {
                            requester.hp = 0;
                            requester.alive = false;
                            broadcast(room, {
                                type: 'battle-player-eliminated',
                                playerId: requester.id,
                                x: requester.x,
                                y: requester.y,
                                remainingPlayers: [...room.players.values()]
                                    .filter(member => member.hp > 0 && member.connected).length
                            });
                            const remainingTeams = new Set([...room.players.values()]
                                .filter(member => member.hp > 0 && member.connected)
                                .map(member => member.teamId));
                            if (remainingTeams.size <= 1) {
                                finishBattleRound(room, remainingTeams.size ? [...remainingTeams][0] : null);
                            } else {
                                broadcastBattleState();
                            }
                        }
                        reply('You were eliminated from the battle round.');
                        return;
                    }
                    if (normalizedCommand === '/resetround') {
                        if (args.length) {
                            reply('Usage: /resetround');
                            return;
                        }
                        if (room.battleEnded) {
                            reply('The match has already ended.');
                            return;
                        }
                        clearTimeout(room.battleRoundTimeout);
                        room.battleRoundTimeout = null;
                        room.battleRoundOver = false;
                        room.battleRoundReset = false;
                        for (const battlePlayer of room.battleRoster.values()) {
                            if (!battlePlayer.connected) continue;
                            battlePlayer.hp = 100;
                            battlePlayer.alive = true;
                        }
                        startBattleRound(room);
                        reply('Battle round restarted.');
                        return;
                    }
                    if (normalizedCommand === '/endmatch') {
                        if (args.length) {
                            reply('Usage: /endmatch');
                            return;
                        }
                        const winnerTeamId = room.teamScores[0] === room.teamScores[1]
                            ? null
                            : room.teamScores[0] > room.teamScores[1] ? 0 : 1;
                        endBattleMatch(room, winnerTeamId);
                        reply('Battle match ended.');
                        return;
                    }
                    if (normalizedCommand === '/spectate') {
                        if (!args.length || (args.length === 1 && setting === 'off')) {
                            send(client, { type: 'battle-spectate', playerId: null });
                            reply('Battle spectating is off.');
                            return;
                        }
                        const targetName = args.join(' ').toLowerCase();
                        const matchingPlayers = await Promise.all([...room.players.entries()].map(async ([peer, member]) => ({
                            peer,
                            id: member.id,
                            username: (await peer.accountPromise)?.username || `Player ${member.id.slice(0, 4)}`
                        })));
                        const target = matchingPlayers.find(entry =>
                            entry.username.toLowerCase() === targetName);
                        if (!target) {
                            reply('Player not found. Use /spectate <player|off>.');
                            return;
                        }
                        send(client, {
                            type: 'battle-spectate',
                            playerId: target.id,
                            playerName: target.username
                        });
                        reply(`Now spectating ${target.username}.`);
                        return;
                    }
                    if (normalizedCommand === '/setscore') {
                        const teamToken = setting;
                        const score = Number(args[1]);
                        const teamId = teamToken === 'teama' ? 0 : teamToken === 'teamb' ? 1 : -1;
                        if (args.length !== 2 || teamId < 0 || !Number.isInteger(score) || score < 0 || score > BATTLE_MAX_ROUND_WINS) {
                            reply('Usage: /setscore <teamA|teamB> <0–5>');
                            return;
                        }
                        room.teamScores[teamId] = score;
                        for (const battlePlayer of room.battleRoster.values()) {
                            if (battlePlayer.teamId === teamId) battlePlayer.roundWins = score;
                        }
                        if (score === BATTLE_MAX_ROUND_WINS) {
                            endBattleMatch(room, teamId);
                        } else {
                            broadcastBattleState();
                        }
                        reply(`Team ${teamId === 0 ? 'A' : 'B'} score set to ${score}.`);
                        return;
                    }
                }

                if (['/players', '/room', '/status', '/snipers'].includes(normalizedCommand)) {
                    if (role === 'player') {
                        reply('Admin access required.');
                        return;
                    }

                    if (normalizedCommand === '/players') {
                        const names = await Promise.all([...room.players.entries()].map(async ([peer, member]) => {
                            const peerAccount = await peer.accountPromise;
                            return peerAccount?.username || `Player ${member.id.slice(0, 4)}`;
                        }));
                        reply(`PLAYERS (${names.length}/${room.players.size}): ${names.join(', ')}`);
                    } else if (normalizedCommand === '/room') {
                        reply(`ROOM: ${room.mode.toUpperCase()} MODE · ${room.players.size} PLAYER(S)`);
                    } else if (normalizedCommand === '/snipers') {
                        const counts = room.teamSniperCounts || {};
                        const total = TEAM_SNIPER_TYPES.reduce((sum, type) => sum + (counts[type] || 0), 0);
                        const summary = TEAM_SNIPER_TYPES
                            .filter(type => counts[type] > 0)
                            .map(type => `${type}: ${counts[type]}`)
                            .join(', ');
                        reply(`TEAM SNIPERS: ${total}${summary ? ` · ${summary}` : ''}`);
                    } else {
                        const connectedCount = [...room.players.keys()]
                            .filter(peer => peer.readyState === WebSocket.OPEN).length;
                        reply(`STATUS: ${room.mode.toUpperCase()} MODE · ${connectedCount}/${room.players.size} PLAYER(S) CONNECTED · YOUR ROLE: ${role.toUpperCase()}`);
                    }
                    return;
                }

                if (normalizedCommand === '/announce') {
                    if (role === 'player') {
                        reply('Admin access required.');
                        return;
                    }
                    const announcement = text.slice(command.length).trim().slice(0, 100);
                    if (!announcement) {
                        reply('Usage: /announce message');
                        return;
                    }
                    broadcast(room, {
                        type: 'chat-message',
                        senderId: 'server',
                        senderName: 'ANNOUNCEMENT',
                        text: announcement
                    });
                    return;
                }

                reply('Unknown command. Use /adminhelp to see available commands.');
                return;
            }

            const chatMessage = {
                type: 'chat-message',
                senderId: player.id,
                senderName: account?.username || `Player ${player.id.slice(0, 4)}`,
                text
            };

            broadcast(room, chatMessage);

            console.log('[CHAT TEST] Message broadcast:', {
                roomCode: room.code,
                recipients: room.players.size,
                text
            });
        } else if (message.type === 'battle-score') {
            return;
        } else if (message.type === 'battle-hit') {
            applyBattleHit(client, message);
        } else if (message.type === 'create-room') {
            leaveQueue(client);
            leaveRoom(client);
            createRoom(client);
        } else if (message.type === 'join-room') {
            leaveQueue(client);
            if (typeof message.code !== 'string' || !/^[A-Z0-9]{5}$/.test(message.code)) {
                send(client, { type: 'error', code: 'invalid-room-code' });
                return;
            }
            leaveRoom(client);
            joinRoom(client, message.code);
        } else if (message.type === 'start-game') {
            if (!client.room || !client.room.matchmade) startGame(client.room);
        } else if (message.type === 'restart-game') {
            const room = client.room;
            if (!room || room.host !== client || room.startedAt === null) return;
            room.oxygen = 35.5;
            room.startedAt = Date.now();
            room.lastTick = room.startedAt;
            broadcast(room, {
                type: 'game-restart',
                oxygen: room.oxygen,
                elapsed: 0,
                startedAt: room.startedAt,
                serverTime: room.startedAt
            });
        } else if (message.type === 'player-state') {
            const room = client.room;
            const player = room && room.players.get(client);
            if (!player || !Number.isFinite(message.x) || !Number.isFinite(message.y)) return;
            if (room.mode === 'battle' && room.battleRoundOver && room.battleRoundReset) return;
            player.x = Math.max(0, Math.min(1, message.x));
            player.y = Math.max(0, Math.min(1, message.y));
            if (Number.isFinite(message.angle)) player.angle = message.angle;
            player.sprinting = message.sprinting === true;
            player.phaseShift = message.phaseShift === true;
            player.touchDeathActive = message.touchDeathActive === true;
            player.touchDeathTimer = Number.isFinite(message.touchDeathTimer)
                ? Math.max(0, Math.min(3, message.touchDeathTimer))
                : 0;
            player.alive = message.alive !== false;
            player.lastStateAt = Date.now();
            room.playerStateDirty = true;
        } else if (message.type === 'player-projectile') {
            const room = client.room;
            if (!room || room.startedAt === null
                || !['shot', 'grenade'].includes(message.kind)
                || (room.mode === 'battle' && message.kind !== 'shot')
                || !Number.isFinite(message.x) || !Number.isFinite(message.y)
                || !Number.isFinite(message.vx) || !Number.isFinite(message.vy)
                || (room.mode === 'battle'
                    && (!Number.isFinite(message.aspectRatio)
                        || message.aspectRatio < 0.1 || message.aspectRatio > 10))
                || message.x < 0 || message.x > 1 || message.y < 0 || message.y > 1
                || Math.abs(message.vx) > 5 || Math.abs(message.vy) > 5
                || Math.hypot(message.vx, message.vy) > 5) return;
            if (message.kind === 'grenade'
                && (!Number.isFinite(message.targetX) || !Number.isFinite(message.targetY)
                    || message.targetX < 0 || message.targetX > 1
                    || message.targetY < 0 || message.targetY > 1)) return;
            const shooter = room.players.get(client);
            const guidedTarget = room.mode === 'battle' && message.kind === 'shot'
                && shooter?.aimAssist === true && typeof message.aimAssistTargetId === 'string'
                ? [...room.players.entries()].find(([peer, target]) =>
                    peer !== client
                    && target.id === message.aimAssistTargetId
                    && target.connected
                    && target.hp > 0
                    && (room.requiredPlayers === 2 || target.teamId !== shooter.teamId))
                : null;
            const aimAssistTargetId = guidedTarget ? guidedTarget[1].id : '';
            const polarity = message.polarity === 'positive' || message.polarity === 'negative'
                ? message.polarity
                : 'neutral';
            const forwarded = {
                type: 'player-projectile',
                shooterId: room.players.get(client).id,
                shotId: typeof message.shotId === 'string' && /^[A-Z0-9-]{1,64}$/i.test(message.shotId)
                    ? message.shotId
                    : undefined,
                kind: message.kind,
                x: message.x,
                y: message.y,
                vx: message.vx,
                vy: message.vy
            };
            if (message.kind === 'shot') forwarded.polarity = polarity;
            if (room.mode === 'battle' && message.kind === 'shot') {
                forwarded.aspectRatio = message.aspectRatio;
                if (aimAssistTargetId) forwarded.aimAssistTargetId = aimAssistTargetId;
            }
            if (message.kind === 'grenade') {
                forwarded.targetX = message.targetX;
                forwarded.targetY = message.targetY;
            }
            if (room.mode === 'battle' && message.kind === 'shot' && forwarded.shotId) {
                room.battleShots.set(forwarded.shotId, {
                    client,
                    x: message.x,
                    y: message.y,
                    vx: message.vx,
                    vy: message.vy,
                    aspectRatio: message.aspectRatio,
                    aimAssistTargetId,
                    createdAt: Date.now()
                });
                if (room.battleShots.size > 500) {
                    for (const [shotId, shot] of room.battleShots) {
                        if (Date.now() - shot.createdAt > 5000 || room.battleShots.size > 500) {
                            room.battleShots.delete(shotId);
                            room.resolvedBattleShots.delete(shotId);
                        }
                    }
                }
            }
            for (const recipient of room.players.keys()) {
                if (recipient !== client) send(recipient, forwarded);
            }
        } else if (message.type === 'team-sniper-state') {
            handleTeamSniperState(client, message);
        } else if (message.type === 'team-enemy-projectiles') {
            handleTeamEnemyProjectiles(client, message);
        } else if (message.type === 'team-emp-request') {
            handleTeamEmpRequest(client);
        } else if (message.type === 'team-emp-effect') {
            handleTeamEmpEffect(client, message);
        } else if (message.type === 'oxygen-event') {
            const room = client.room;
            if (!room || room.startedAt === null || !Number.isFinite(message.amount)) return;
            const amount = Math.max(-100, Math.min(20, message.amount));
            if (amount === 0) return;
            room.oxygen = Math.max(0, Math.min(100, room.oxygen + amount));
            broadcast(room, oxygenState(room));
        } else if (message.type === 'leave-room') {
            leaveQueue(client);
            leaveRoom(client);
        }
    });
    client.on('close', () => {
        leaveQueue(client);
        leaveRoom(client);
    });
    client.on('error', () => {
        leaveQueue(client);
        leaveRoom(client);
    });
});

server.listen(PORT, HOST, () => {
    console.log(`SNIPER CONTAMINATION server listening on http://${HOST}:${PORT}`);
});
function shutdown() {
    for (const room of rooms.values()) {
        clearInterval(room.interval);
        clearInterval(room.playerStateInterval);
        clearTimeout(room.countdownTimeout);
        clearTimeout(room.battleRoundTimeout);
    }

    socketServer.close();
    server.close(() => process.exit(0));
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
