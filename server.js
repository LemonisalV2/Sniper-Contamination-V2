require('dotenv').config();
const http = require('node:http');
const https = require('node:https');
const dgram = require('node:dgram');
const os = require('node:os');
const fs = require('node:fs');
const path = require('node:path');
const { randomInt, randomUUID, randomBytes, createHash, createHmac } = require('node:crypto');
const { WebSocket, WebSocketServer } = require('ws');
const bcrypt = require('bcryptjs');
const { Pool } = require('pg');

const pool = new Pool({
    connectionString: process.env.DATABASE_URL,
    max: 10,
    connectionTimeoutMillis: 10000,
    keepAlive: true,
    keepAliveInitialDelayMillis: 10000
});
pool.on('error', error => {
    console.error('Unexpected account database connection error:', error.message);
});

const HOST = process.env.HOST || '0.0.0.0';
const PORT = Number(process.env.PORT || 3000);
const ROOT = __dirname;
const LOCAL_SERVER_BUILD_ID = createHash('sha256')
    .update(fs.readFileSync(__filename))
    .update(fs.readFileSync(path.join(ROOT, 'index.html')))
    .digest('hex');
const MAX_PLAYERS = 10;
const BATTLE_MAX_ROUND_WINS = 5;
const BATTLE_HIT_DAMAGE = 1;
const BATTLE_MAX_WEAPON_DAMAGE = 50;
const BATTLE_MAX_CLIENT_WEAPON_DAMAGE = 25;
const BATTLE_HIT_COOLDOWN_MS = 50;
const BATTLE_WEAPON_PROFILES = new Set([
    'assault', 'bow', 'burst', 'crossbow', 'gunblade', 'rocket', 'shotgun',
    'sniper', 'wildcat', 'daggers', 'flare', 'handgun', 'revolver', 'shorty',
    'slingshot', 'spray', 'uzi'
]);
const BATTLE_WEAPON_BASE_DAMAGE = {
    assault: 2.1,
    bow: 7.5,
    burst: 1.65,
    crossbow: 35,
    gunblade: 4.2,
    rocket: 9,
    shotgun: 0.58,
    sniper: 50,
    wildcat: 1.45,
    daggers: 2.8,
    flare: 3.5,
    handgun: 3.4,
    revolver: 6.2,
    shorty: 0.72,
    slingshot: 2.35,
    spray: 1.1,
    uzi: 1.25
};
const PLAYER_STATE_BROADCAST_INTERVAL_MS = 1000 / 60;
const BATTLE_ROUND_BREAK_MS = 6000;
const TEAM_SNIPER_TYPES = ['green', 'red', 'orange', 'purpleTriangle', 'blue', 'yellowStar'];
const TEAM_PROJECTILE_TYPES = ['green', 'red', 'orange', 'purple', 'blue', 'yellowStar'];
const TEAM_EMP_COOLDOWN_MS = 25000;
const ROOM_CODE_CHARACTERS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
const rooms = new Map();
const matchmakingQueues = new Map();
const uiTranslationRateLimits = new Map();
const uiTranslationCache = new Map();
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
let socialMessagingSchemaPromise = null;
let deeplLanguagesCache = null;
const messageRateLimits = new Map();
const DATABASE_REQUIRED_ROUTES = new Set([
    '/api/register',
    '/api/login',
    '/api/me',
    '/api/multiplayer-token',
    '/api/admins',
    '/api/friends',
    '/api/friends/request',
    '/api/friends/respond',
    '/api/friends/remove',
    '/api/messages'
]);
const ACCOUNT_API_ROUTES = new Set([
    ...DATABASE_REQUIRED_ROUTES,
    '/api/logout',
    '/api/translate-ui'
]);
const accountApiUrl = process.env.ACCOUNT_API_URL
    ? new URL(process.env.ACCOUNT_API_URL)
    : null;
if (accountApiUrl && accountApiUrl.protocol !== 'https:') {
    throw new Error('ACCOUNT_API_URL must use HTTPS.');
}

function getAccountServiceMode() {
    if (accountApiUrl) return 'proxy';
    return process.env.DATABASE_URL ? 'direct' : 'none';
}

function isTransientDatabaseError(error) {
    return (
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
}

async function queryDatabaseWithRetry(query, parameters = []) {
    try {
        return await pool.query(query, parameters);
    } catch (error) {
        if (!isTransientDatabaseError(error)) throw error;
        await new Promise(resolve => setTimeout(resolve, 300));
        return pool.query(query, parameters);
    }
}

function createBattleFireZone(client, message) {
    const room = client.room;
    const owner = room && room.players.get(client);
    if (!room || room.mode !== 'battle' || room.startedAt === null || room.battleEnded
        || room.battleRoundOver || !owner || owner.alive === false || owner.hp <= 0
        || typeof message.zoneId !== 'string' || !/^[A-Z0-9_-]{1,64}$/i.test(message.zoneId)
        || !['flare', 'molotov'].includes(message.kind)
        || !Number.isFinite(message.x) || message.x < 0 || message.x > 1
        || !Number.isFinite(message.y) || message.y < 0 || message.y > 1
        || !Number.isFinite(message.radius) || message.radius <= 0 || message.radius > 0.25
        || !Number.isFinite(message.aspectRatio) || message.aspectRatio < 0.1 || message.aspectRatio > 10
        || Math.hypot(
            (message.x - owner.x) * Math.max(1, message.aspectRatio),
            (message.y - owner.y) * Math.max(1, 1 / message.aspectRatio)
        ) > 2.5) return;

    const now = Date.now();
    for (const [zoneId, zone] of room.battleFireZones) {
        if (zone.expiresAt <= now) room.battleFireZones.delete(zoneId);
    }
    const ownedZones = [...room.battleFireZones.values()].filter(zone => zone.ownerClient === client);
    if (ownedZones.length >= 8 || room.battleFireZones.has(message.zoneId)) return;
    const zone = {
        id: message.zoneId,
        ownerClient: client,
        ownerId: owner.id,
        ownerTeamId: owner.teamId,
        kind: message.kind,
        x: message.x,
        y: message.y,
        radius: message.radius,
        aspectRatio: message.aspectRatio,
        expiresAt: now + (message.kind === 'molotov' ? 30000 : 10000),
        lastCheckAt: 0,
        burnStates: new Map()
    };
    room.battleFireZones.set(zone.id, zone);
    broadcast(room, {
        type: 'battle-fire-zone',
        zoneId: zone.id,
        ownerId: owner.id,
        kind: zone.kind,
        x: zone.x,
        y: zone.y,
        radius: zone.radius
    });
}

function applyBattleFireHit(client, message) {
    const room = client.room;
    const shooter = room && room.players.get(client);
    const zone = room && typeof message.zoneId === 'string'
        ? room.battleFireZones.get(message.zoneId)
        : null;
    const now = Date.now();
    if (!room || room.mode !== 'battle' || room.startedAt === null || room.battleEnded
        || room.battleRoundOver || !shooter || shooter.alive === false || shooter.hp <= 0
        || !zone || zone.ownerClient !== client || zone.expiresAt <= now
        || now - zone.lastCheckAt < 200) return;
    zone.lastCheckAt = now;

    const aspectRatio = zone.aspectRatio;
    const scaleX = Math.max(1, aspectRatio);
    const scaleY = Math.max(1, 1 / aspectRatio);
    const activeTargets = new Set();
    const damagedTargets = [];
    for (const [targetClient, target] of room.players) {
        if (targetClient === client || !target.connected || target.alive === false || target.hp <= 0
            || (room.requiredPlayers > 2 && target.teamId === shooter.teamId)) continue;
        const inFire = Math.hypot(
            (target.x - zone.x) * scaleX,
            (target.y - zone.y) * scaleY
        ) <= zone.radius + 0.035;
        if (!inFire) continue;
        activeTargets.add(target.id);
        let burn = zone.burnStates.get(target.id);
        if (!burn) {
            burn = { nextDamageAt: now + 500 };
            zone.burnStates.set(target.id, burn);
        }
        if (now < burn.nextDamageAt) continue;
        burn.nextDamageAt = now + 250;
        if (target.invincible !== true) target.hp = Math.max(0, target.hp - 5);
        damagedTargets.push([targetClient, target]);
        if (target.hp === 0 && target.alive !== false) {
            target.alive = false;
            shooter.matchScore += 1;
            broadcast(room, {
                type: 'battle-player-eliminated',
                playerId: target.id,
                x: target.x,
                y: target.y,
                remainingPlayers: [...room.players.values()]
                    .filter(player => player.hp > 0 && player.connected).length
            });
        }
    }
    for (const targetId of zone.burnStates.keys()) {
        if (!activeTargets.has(targetId)) zone.burnStates.delete(targetId);
    }
    if (!damagedTargets.length) return;

    const remainingTeams = new Set([...room.players.values()]
        .filter(player => player.hp > 0 && player.connected)
        .map(player => player.teamId));
    if (remainingTeams.size <= 1) {
        finishBattleRound(room, remainingTeams.size ? [...remainingTeams][0] : null);
        return;
    }
    broadcast(room, { type: 'battle-state', players: battlePlayersIn(room), round: room.battleRound });
    for (const [targetClient, target] of damagedTargets) {
        send(targetClient, { type: 'battle-hit-confirmed', hp: target.hp });
    }
}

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

function ensureSocialMessagingSchema() {
    if (!socialMessagingSchemaPromise) {
        socialMessagingSchemaPromise = (async () => {
            await queryDatabaseWithRetry(`
                CREATE TABLE IF NOT EXISTS account_friendships (
                    account_low_id BIGINT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
                    account_high_id BIGINT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
                    requested_by BIGINT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
                    status TEXT NOT NULL CHECK (status IN ('pending', 'accepted')),
                    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
                    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
                    PRIMARY KEY (account_low_id, account_high_id),
                    CHECK (account_low_id < account_high_id),
                    CHECK (requested_by = account_low_id OR requested_by = account_high_id)
                )
            `);
            await queryDatabaseWithRetry(`
                CREATE INDEX IF NOT EXISTS account_friendships_inbox_idx
                ON account_friendships (account_high_id, status, requested_by)
            `);
            await queryDatabaseWithRetry(`
                CREATE TABLE IF NOT EXISTS account_messages (
                    id BIGSERIAL PRIMARY KEY,
                    sender_id BIGINT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
                    recipient_id BIGINT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
                    body TEXT NOT NULL CHECK (char_length(body) BETWEEN 1 AND 2000),
                    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
                    CHECK (sender_id <> recipient_id)
                )
            `);
            await queryDatabaseWithRetry(`
                CREATE INDEX IF NOT EXISTS account_messages_conversation_idx
                ON account_messages (sender_id, recipient_id, id)
            `);
            await queryDatabaseWithRetry(`
                CREATE INDEX IF NOT EXISTS account_messages_recipient_idx
                ON account_messages (recipient_id, sender_id, id)
            `);
            await queryDatabaseWithRetry(`
                CREATE TABLE IF NOT EXISTS account_message_translations (
                    message_id BIGINT NOT NULL REFERENCES account_messages(id) ON DELETE CASCADE,
                    target_language TEXT NOT NULL,
                    translated_text TEXT NOT NULL,
                    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
                    PRIMARY KEY (message_id, target_language)
                )
            `);
        })().catch(error => {
            socialMessagingSchemaPromise = null;
            throw error;
        });
    }

    return socialMessagingSchemaPromise;
}

function getDeepLApiBaseUrl(apiKey) {
    const configuredUrl = process.env.DEEPL_API_URL;
    const baseUrl = configuredUrl || (apiKey.endsWith(':fx')
        ? 'https://api-free.deepl.com'
        : 'https://api.deepl.com');
    let parsed;

    try {
        parsed = new URL(baseUrl);
    } catch {
        throw Object.assign(new Error('Invalid DeepL API URL configuration.'), {
            status: 503,
            publicMessage: 'Message translation is not configured correctly on the game server.'
        });
    }

    if (parsed.protocol !== 'https:' ||
        !['api.deepl.com', 'api-free.deepl.com'].includes(parsed.hostname) ||
        parsed.pathname !== '/' || parsed.search || parsed.hash) {
        throw Object.assign(new Error('Invalid DeepL API URL configuration.'), {
            status: 503,
            publicMessage: 'Message translation is not configured correctly on the game server.'
        });
    }

    return parsed.origin;
}

async function fetchDeepL(url, options, operation) {
    for (let attempt = 0; attempt < 3; attempt++) {
        let response;
        try {
            response = await fetch(url, {
                ...options,
                signal: AbortSignal.timeout(operation === 'translate' ? 15000 : 10000)
            });
        } catch (error) {
            console.error('[TRANSLATION] DeepL request could not be completed:', operation, error.name || 'UnknownError');
            throw Object.assign(new Error('DeepL request could not be completed.'), {
                status: 502,
                code: 'translation_provider_unavailable',
                publicMessage: 'Automatic translation is temporarily unavailable.'
            });
        }

        if ((response.status === 429 || response.status >= 500) && attempt < 2) {
            await new Promise(resolve => setTimeout(resolve, 250 * (attempt + 1)));
            continue;
        }
        return response;
    }

    throw Object.assign(new Error('DeepL request could not be completed.'), {
        status: 502,
        code: 'translation_provider_unavailable',
        publicMessage: 'Automatic translation is temporarily unavailable.'
    });
}

async function getDeepLTargetLanguage(language) {
    const apiKey = process.env.DEEPL_API_KEY;
    if (!apiKey) {
        throw Object.assign(new Error('DeepL translation is not configured.'), {
            status: 503,
            code: 'translation_not_configured',
            publicMessage: 'Automatic translation is not configured. The server owner must set DEEPL_API_KEY.'
        });
    }

    if (!deeplLanguagesCache || deeplLanguagesCache.expiresAt <= Date.now()) {
        const baseUrl = getDeepLApiBaseUrl(apiKey);
        const response = await fetchDeepL(`${baseUrl}/v3/languages?resource=translate_text`, {
            headers: { Authorization: `DeepL-Auth-Key ${apiKey}` }
        }, 'languages');
        const traceId = response.headers.get('x-trace-id');

        if (!response.ok) {
            console.error('[TRANSLATION] DeepL language lookup failed:', response.status, traceId || 'no-trace-id');
            throw Object.assign(new Error('DeepL language lookup failed.'), {
                status: 503,
                code: 'translation_provider_unavailable',
                publicMessage: 'Automatic translation is temporarily unavailable.'
            });
        }

        const languages = await response.json();
        if (!Array.isArray(languages)) {
            throw Object.assign(new Error('DeepL returned an invalid language list.'), {
                status: 503,
                code: 'translation_provider_invalid_response',
                publicMessage: 'Automatic translation is temporarily unavailable.'
            });
        }

        deeplLanguagesCache = {
            expiresAt: Date.now() + 6 * 60 * 60 * 1000,
            targetLanguages: languages
                .filter(item => item && item.usable_as_target && typeof item.lang === 'string')
                .map(item => item.lang)
        };
    }

    const requestedLanguage = String(language || '').toLowerCase();
    const exact = deeplLanguagesCache.targetLanguages.find(
        target => target.toLowerCase() === requestedLanguage
    );
    if (exact) return exact;

    const baseLanguage = requestedLanguage.split('-')[0];
    const sameBase = deeplLanguagesCache.targetLanguages.filter(
        target => target.toLowerCase().split('-')[0] === baseLanguage
    );
    if (sameBase.length === 1) return sameBase[0];
    if (sameBase.length > 1) {
        const preferred = sameBase.find(target => {
            const lower = target.toLowerCase();
            return lower === `${baseLanguage}-us` || lower === `${baseLanguage}-br`
                || lower === `${baseLanguage}-hans`;
        });
        if (preferred) return preferred;
        return sameBase[0];
    }

    throw Object.assign(new Error('DeepL does not support the selected target language.'), {
        status: 422,
        code: 'translation_language_unsupported',
        publicMessage: 'Automatic translation is not available for the selected game language.'
    });
}

async function translateWithDeepL(texts, targetLanguage) {
    const apiKey = process.env.DEEPL_API_KEY;
    if (!apiKey) {
        throw Object.assign(new Error('DeepL translation is not configured.'), {
            status: 503,
            code: 'translation_not_configured',
            publicMessage: 'Automatic translation is not configured. The server owner must set DEEPL_API_KEY.'
        });
    }

    const baseUrl = getDeepLApiBaseUrl(apiKey);
    const response = await fetchDeepL(`${baseUrl}/v2/translate`, {
        method: 'POST',
        headers: {
            Authorization: `DeepL-Auth-Key ${apiKey}`,
            'Content-Type': 'application/json'
        },
        body: JSON.stringify({ text: texts, target_lang: targetLanguage.toUpperCase() })
    }, 'translate');

    if (!response.ok) {
        const traceId = response.headers.get('x-trace-id');
        console.error('[TRANSLATION] DeepL request failed:', response.status, traceId || 'no-trace-id');
        const quotaExceeded = response.status === 456;
        throw Object.assign(new Error('DeepL translation request failed.'), {
            status: quotaExceeded ? 503 : 502,
            code: quotaExceeded ? 'translation_quota_exceeded' : 'translation_provider_error',
            publicMessage: quotaExceeded
                ? 'Automatic translation is unavailable because the translation quota has been reached.'
                : 'Automatic translation is temporarily unavailable.'
        });
    }

    const data = await response.json();
    if (!Array.isArray(data.translations) ||
        data.translations.length !== texts.length ||
        data.translations.some(item => !item || typeof item.text !== 'string')) {
        throw Object.assign(new Error('DeepL returned an invalid translation response.'), {
            status: 502,
            code: 'translation_provider_invalid_response',
            publicMessage: 'Automatic translation is temporarily unavailable.'
        });
    }

    return data.translations.map(item => item.text);
}

function hashToken(token) {
    return createHash('sha256').update(token).digest('hex');
}

function isValidAccountId(value) {
    if (typeof value !== 'string' || !/^[1-9]\d{0,18}$/.test(value)) return false;
    return BigInt(value) <= 9223372036854775807n;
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

    const result = await queryDatabaseWithRetry(`
        SELECT accounts.id, accounts.username
        FROM account_sessions
        JOIN accounts ON accounts.id = account_sessions.account_id
        WHERE account_sessions.token_hash = $1
          AND account_sessions.expires_at > NOW()
        LIMIT 1
    `, [hashToken(token)]);

    return result.rows[0] || null;
}

function proxyAccountApiRequest(request, response, url) {
    const upstreamUrl = new URL(`${url.pathname}${url.search}`, accountApiUrl);
    const headers = {};
    for (const headerName of ['accept', 'content-type', 'cookie']) {
        const value = request.headers[headerName];
        if (value) headers[headerName] = value;
    }

    const upstreamRequest = https.request(upstreamUrl, {
        method: request.method,
        headers
    }, upstreamResponse => {
        const responseHeaders = {
            'Cache-Control': 'no-store'
        };
        if (upstreamResponse.headers['content-type']) {
            responseHeaders['Content-Type'] = upstreamResponse.headers['content-type'];
        }
        if (upstreamResponse.headers['set-cookie']) {
            responseHeaders['Set-Cookie'] = upstreamResponse.headers['set-cookie']
                .map(cookie => cookie.replace(/;\s*Secure(?=;|$)/ig, ''));
        }
        response.writeHead(upstreamResponse.statusCode || 502, responseHeaders);
        upstreamResponse.pipe(response);
    });

    upstreamRequest.setTimeout(60000, () => {
        upstreamRequest.destroy(new Error('Hosted account service request timed out.'));
    });
    upstreamRequest.on('error', error => {
        console.error('Hosted account service proxy error:', error.message);
        if (!response.headersSent) {
            sendJson(response, 502, {
                error: 'The online account service could not be reached. Check the connection and try again.'
            });
        } else {
            response.destroy(error);
        }
    });
    request.on('aborted', () => upstreamRequest.destroy());
    request.pipe(upstreamRequest);
}

async function handleAccountApi(request, response) {
    const url = new URL(request.url, `http://${request.headers.host}`);
    const route = url.pathname;

    if (!route.startsWith('/api/')) return false;
    if (route === '/api/health' && request.method === 'GET') {
        sendJson(response, 200, {
            buildId: LOCAL_SERVER_BUILD_ID,
            accountServiceConfigured: getAccountServiceMode() !== 'none',
            accountServiceMode: getAccountServiceMode()
        });
        return true;
    }

    if (accountApiUrl && ACCOUNT_API_ROUTES.has(route)) {
        proxyAccountApiRequest(request, response, url);
        return true;
    }

    if (DATABASE_REQUIRED_ROUTES.has(route) && !process.env.DATABASE_URL) {
        sendJson(response, 503, {
            error: 'The account service is not configured. Set DATABASE_URL in the server environment or the installed app account.env file.'
        });
        return true;
    }

    try {
        if (route === '/api/translate-ui' && request.method === 'POST') {
            const body = await readJsonBody(request);
            const targetLanguage = String(body.language || '').toLowerCase();
            const texts = body.texts;
            if (!/^[a-z]{2,3}(?:-[a-z0-9]{2,8}){0,2}$/.test(targetLanguage) ||
                !Array.isArray(texts) || texts.length > 40 ||
                texts.some(text => typeof text !== 'string' || !text.trim() || text.length > 500)) {
                sendJson(response, 400, { error: 'Invalid interface translation request.' });
                return true;
            }

            if (targetLanguage === 'en') {
                sendJson(response, 200, { success: true, translations: texts });
                return true;
            }

            const clientIp = request.socket.remoteAddress || 'unknown';
            const now = Date.now();
            const rateLimit = uiTranslationRateLimits.get(clientIp) || { startedAt: now, count: 0 };
            if (now - rateLimit.startedAt >= 60000) {
                rateLimit.startedAt = now;
                rateLimit.count = 0;
            }
            if (rateLimit.count >= 12) {
                sendJson(response, 429, { error: 'Interface translation is being requested too often. Try again shortly.' });
                return true;
            }

            const cacheKeys = texts.map(text => `${targetLanguage}\u0000${text}`);
            const translated = new Array(texts.length);
            const missingIndexes = [];
            for (let index = 0; index < texts.length; index++) {
                if (uiTranslationCache.has(cacheKeys[index])) {
                    translated[index] = uiTranslationCache.get(cacheKeys[index]);
                } else {
                    missingIndexes.push(index);
                }
            }

            if (missingIndexes.length) {
                rateLimit.count++;
                uiTranslationRateLimits.set(clientIp, rateLimit);
                const deeplTarget = await getDeepLTargetLanguage(targetLanguage);
                const translatedTexts = await translateWithDeepL(
                    missingIndexes.map(index => texts[index]),
                    deeplTarget
                );
                missingIndexes.forEach((index, translatedIndex) => {
                    const value = translatedTexts[translatedIndex];
                    translated[index] = value;
                    uiTranslationCache.set(cacheKeys[index], value);
                });
                while (uiTranslationCache.size > 10000) {
                    uiTranslationCache.delete(uiTranslationCache.keys().next().value);
                }
            }

            sendJson(response, 200, { success: true, translations: translated });
            return true;
        }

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
            const role = await getWebSocketAccountRole(account);

            sendJson(response, 200, {
                success: true,
                account: { id: account.id, username: account.username },
                role,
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
        if (route === '/api/friends' && request.method === 'GET') {
            const account = await getAuthenticatedAccount(request);
            if (!account) {
                sendJson(response, 401, { error: 'Sign in to use friends and messages.' });
                return true;
            }

            await ensureSocialMessagingSchema();
            const result = await queryDatabaseWithRetry(`
                SELECT
                    friendship.requested_by::text AS requested_by,
                    friendship.status,
                    other_account.id::text AS account_id,
                    other_account.username
                FROM account_friendships AS friendship
                JOIN accounts AS other_account
                  ON other_account.id = CASE
                      WHEN friendship.account_low_id = $1 THEN friendship.account_high_id
                      ELSE friendship.account_low_id
                  END
                WHERE friendship.account_low_id = $1 OR friendship.account_high_id = $1
                ORDER BY other_account.username_normalized
            `, [account.id]);
            const friends = [];
            const incomingRequests = [];
            const outgoingRequests = [];
            const accountId = String(account.id);

            for (const row of result.rows) {
                const contact = { id: row.account_id, username: row.username };
                if (row.status === 'accepted') {
                    friends.push(contact);
                } else if (row.requested_by === accountId) {
                    outgoingRequests.push(contact);
                } else {
                    incomingRequests.push(contact);
                }
            }

            sendJson(response, 200, { success: true, friends, incomingRequests, outgoingRequests });
            return true;
        }
        if (route === '/api/friends/request' && request.method === 'POST') {
            const account = await getAuthenticatedAccount(request);
            if (!account) {
                sendJson(response, 401, { error: 'Sign in to use friends and messages.' });
                return true;
            }

            const body = await readJsonBody(request);
            const username = String(body.username || '').trim();
            if (!/^[A-Za-z0-9_]{3,20}$/.test(username)) {
                sendJson(response, 400, { error: 'Enter a valid account username.' });
                return true;
            }

            const targetResult = await queryDatabaseWithRetry(`
                SELECT id::text, username
                FROM accounts
                WHERE username_normalized = $1
                LIMIT 1
            `, [username.toLowerCase()]);
            const target = targetResult.rows[0];
            if (!target) {
                sendJson(response, 404, { error: 'No account was found with that username.' });
                return true;
            }
            if (target.id === String(account.id)) {
                sendJson(response, 400, { error: 'You cannot send a friend request to yourself.' });
                return true;
            }

            await ensureSocialMessagingSchema();
            const inserted = await pool.query(`
                INSERT INTO account_friendships (
                    account_low_id, account_high_id, requested_by, status
                )
                VALUES (
                    LEAST($1::bigint, $2::bigint),
                    GREATEST($1::bigint, $2::bigint),
                    $1::bigint,
                    'pending'
                )
                ON CONFLICT (account_low_id, account_high_id) DO NOTHING
                RETURNING status
            `, [account.id, target.id]);

            if (!inserted.rowCount) {
                const existing = await queryDatabaseWithRetry(`
                    SELECT requested_by::text, status
                    FROM account_friendships
                    WHERE account_low_id = LEAST($1::bigint, $2::bigint)
                      AND account_high_id = GREATEST($1::bigint, $2::bigint)
                `, [account.id, target.id]);
                const row = existing.rows[0];
                const message = row?.status === 'accepted'
                    ? 'You are already friends with this account.'
                    : row?.requested_by === String(account.id)
                        ? 'A friend request is already pending.'
                        : 'This account has already sent you a request. Accept it from incoming requests.';
                sendJson(response, 409, { error: message });
                return true;
            }

            sendJson(response, 201, {
                success: true,
                request: { id: target.id, username: target.username }
            });
            return true;
        }
        if (route === '/api/friends/respond' && request.method === 'POST') {
            const account = await getAuthenticatedAccount(request);
            if (!account) {
                sendJson(response, 401, { error: 'Sign in to use friends and messages.' });
                return true;
            }

            const body = await readJsonBody(request);
            const username = String(body.username || '').trim();
            const action = String(body.action || '');
            if (!/^[A-Za-z0-9_]{3,20}$/.test(username) || !['accept', 'decline'].includes(action)) {
                sendJson(response, 400, { error: 'Invalid friend request response.' });
                return true;
            }

            const targetResult = await queryDatabaseWithRetry(
                'SELECT id::text, username FROM accounts WHERE username_normalized = $1 LIMIT 1',
                [username.toLowerCase()]
            );
            const target = targetResult.rows[0];
            if (!target || target.id === String(account.id)) {
                sendJson(response, 404, { error: 'Incoming friend request not found.' });
                return true;
            }

            await ensureSocialMessagingSchema();
            const parameters = [account.id, target.id];
            const result = action === 'accept'
                ? await pool.query(`
                    UPDATE account_friendships
                    SET status = 'accepted', updated_at = NOW()
                    WHERE account_low_id = LEAST($1::bigint, $2::bigint)
                      AND account_high_id = GREATEST($1::bigint, $2::bigint)
                      AND status = 'pending'
                      AND requested_by = $2::bigint
                    RETURNING status
                `, parameters)
                : await pool.query(`
                    DELETE FROM account_friendships
                    WHERE account_low_id = LEAST($1::bigint, $2::bigint)
                      AND account_high_id = GREATEST($1::bigint, $2::bigint)
                      AND status = 'pending'
                      AND requested_by = $2::bigint
                    RETURNING status
                `, parameters);

            if (!result.rowCount) {
                sendJson(response, 404, { error: 'Incoming friend request not found.' });
                return true;
            }

            sendJson(response, 200, { success: true, action, account: target });
            return true;
        }
        if (route === '/api/friends/remove' && request.method === 'POST') {
            const account = await getAuthenticatedAccount(request);
            if (!account) {
                sendJson(response, 401, { error: 'Sign in to use friends and messages.' });
                return true;
            }

            const body = await readJsonBody(request);
            const friendId = String(body.friendId || '');
            if (!isValidAccountId(friendId) || friendId === String(account.id)) {
                sendJson(response, 400, { error: 'Invalid friend account.' });
                return true;
            }

            await ensureSocialMessagingSchema();
            const result = await pool.query(`
                DELETE FROM account_friendships
                WHERE account_low_id = LEAST($1::bigint, $2::bigint)
                  AND account_high_id = GREATEST($1::bigint, $2::bigint)
                  AND status = 'accepted'
                RETURNING status
            `, [account.id, friendId]);
            if (!result.rowCount) {
                sendJson(response, 404, { error: 'Friend not found.' });
                return true;
            }

            sendJson(response, 200, { success: true });
            return true;
        }
        if (route === '/api/messages' && ['GET', 'POST'].includes(request.method)) {
            const account = await getAuthenticatedAccount(request);
            if (!account) {
                sendJson(response, 401, { error: 'Sign in to use friends and messages.' });
                return true;
            }

            await ensureSocialMessagingSchema();
            if (request.method === 'POST') {
                const body = await readJsonBody(request);
                const recipientId = String(body.recipientId || '');
                const messageText = typeof body.text === 'string' ? body.text.trim() : '';
                if (!isValidAccountId(recipientId) ||
                    recipientId === String(account.id) ||
                    !messageText ||
                    Array.from(messageText).length > 2000) {
                    sendJson(response, 400, { error: 'Messages must contain 1–2000 characters and have a valid recipient.' });
                    return true;
                }

                const now = Date.now();
                const limit = messageRateLimits.get(String(account.id)) || { startedAt: now, count: 0 };
                if (now - limit.startedAt >= 10000) {
                    limit.startedAt = now;
                    limit.count = 0;
                }
                if (limit.count >= 12) {
                    sendJson(response, 429, { error: 'You are sending messages too quickly. Try again shortly.' });
                    return true;
                }
                limit.count++;
                if (messageRateLimits.size > 10000) {
                    for (const [id, entry] of messageRateLimits) {
                        if (now - entry.startedAt > 60000) messageRateLimits.delete(id);
                    }
                }
                messageRateLimits.set(String(account.id), limit);

                const relationship = await queryDatabaseWithRetry(`
                    SELECT 1
                    FROM account_friendships
                    WHERE account_low_id = LEAST($1::bigint, $2::bigint)
                      AND account_high_id = GREATEST($1::bigint, $2::bigint)
                      AND status = 'accepted'
                    LIMIT 1
                `, [account.id, recipientId]);
                if (!relationship.rowCount) {
                    sendJson(response, 403, { error: 'You can only message an accepted friend.' });
                    return true;
                }

                const inserted = await pool.query(`
                    INSERT INTO account_messages (sender_id, recipient_id, body)
                    VALUES ($1, $2, $3)
                    RETURNING id::text, sender_id::text, recipient_id::text, body, created_at
                `, [account.id, recipientId, messageText]);
                const message = inserted.rows[0];
                sendJson(response, 201, {
                    success: true,
                    message: {
                        id: message.id,
                        senderId: message.sender_id,
                        recipientId: message.recipient_id,
                        senderName: account.username,
                        text: message.body,
                        createdAt: message.created_at
                    }
                });
                return true;
            }

            const friendId = String(url.searchParams.get('with') || '');
            const targetLanguage = String(url.searchParams.get('language') || '').toLowerCase();
            if (!isValidAccountId(friendId) ||
                friendId === String(account.id) ||
                !/^[a-z]{2,3}(?:-[a-z0-9]{2,8}){0,2}$/.test(targetLanguage)) {
                sendJson(response, 400, { error: 'Invalid conversation or target language.' });
                return true;
            }

            const relationship = await queryDatabaseWithRetry(`
                SELECT 1
                FROM account_friendships
                WHERE account_low_id = LEAST($1::bigint, $2::bigint)
                  AND account_high_id = GREATEST($1::bigint, $2::bigint)
                  AND status = 'accepted'
                LIMIT 1
            `, [account.id, friendId]);
            if (!relationship.rowCount) {
                sendJson(response, 403, { error: 'You can only read messages with an accepted friend.' });
                return true;
            }

            const messagesResult = await queryDatabaseWithRetry(`
                SELECT recent.id::text, recent.sender_id::text, recent.recipient_id::text,
                       recent.body, recent.created_at, sender.username AS sender_name
                FROM (
                    SELECT id, sender_id, recipient_id, body, created_at
                    FROM account_messages
                    WHERE (sender_id = $1 AND recipient_id = $2)
                       OR (sender_id = $2 AND recipient_id = $1)
                    ORDER BY id DESC
                    LIMIT 100
                ) AS recent
                JOIN accounts AS sender ON sender.id = recent.sender_id
                ORDER BY recent.id ASC
            `, [account.id, friendId]);
            const messages = messagesResult.rows.map(row => ({
                id: row.id,
                senderId: row.sender_id,
                recipientId: row.recipient_id,
                senderName: row.sender_name,
                text: row.body,
                createdAt: row.created_at,
                translatedText: null
            }));
            const incoming = messages.filter(message => message.senderId !== String(account.id));
            let translationWarning = null;

            if (incoming.length) {
                const incomingIds = incoming.map(message => message.id);
                const cachedResult = await queryDatabaseWithRetry(`
                    SELECT message_id::text, translated_text
                    FROM account_message_translations
                    WHERE target_language = $1 AND message_id = ANY($2::bigint[])
                `, [targetLanguage, incomingIds]);
                const translatedById = new Map(
                    cachedResult.rows.map(row => [row.message_id, row.translated_text])
                );
                const missing = incoming.filter(message => !translatedById.has(message.id));

                if (missing.length) {
                    try {
                        const deeplTarget = await getDeepLTargetLanguage(targetLanguage);
                        const translatedTexts = [];
                        for (let offset = 0; offset < missing.length; offset += 50) {
                            const batch = missing.slice(offset, offset + 50);
                            translatedTexts.push(...await translateWithDeepL(
                                batch.map(message => message.text),
                                deeplTarget
                            ));
                        }

                        await pool.query(`
                            INSERT INTO account_message_translations (
                                message_id, target_language, translated_text
                            )
                            SELECT message_id, $1, translated_text
                            FROM unnest($2::bigint[], $3::text[]) AS item(message_id, translated_text)
                            ON CONFLICT (message_id, target_language) DO NOTHING
                        `, [targetLanguage, missing.map(message => message.id), translatedTexts]);
                        missing.forEach((message, index) => {
                            translatedById.set(message.id, translatedTexts[index]);
                        });
                    } catch (error) {
                        if (!error.code || !error.publicMessage) throw error;
                        translationWarning = error.publicMessage;
                    }
                }

                for (const message of incoming) {
                    message.translatedText = translatedById.get(message.id) || null;
                }
            }

            sendJson(response, 200, {
                success: true,
                messages,
                translationWarning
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
            const databaseUnavailable = isTransientDatabaseError(error);
            sendJson(response, error.status || (databaseUnavailable ? 503 : 500), {
                error: error.publicMessage || (error.status === 413
                    ? 'Request too large.'
                    : error.status === 400
                        ? 'Invalid request.'
                        : databaseUnavailable
                            ? 'The account database is temporarily unavailable. Try again when connected.'
                            : 'An account service error occurred.')
            });
        }

        return true;
    }
}

// ==========================================
// LOCAL NETWORK GAME DISCOVERY
// ==========================================
const LAN_DISCOVERY_PORT = 41234;
const LAN_DISCOVERY_INTERVAL_MS = 2500;
const LAN_DISCOVERY_EXPIRY_MS = 9000;
const LAN_DISCOVERY_ENABLED = process.env.LAN_DISCOVERY === '1'
    || (process.env.LAN_DISCOVERY !== '0'
        && process.env.RENDER !== 'true'
        && process.env.NODE_ENV !== 'production');
const lanDiscoveredHosts = new Map();
const lanServerId = randomUUID();
const lanDiscoverySocket = LAN_DISCOVERY_ENABLED ? dgram.createSocket({ type: 'udp4', reuseAddr: true }) : null;

function getLanIPv4Addresses() {
    const result = [];
    for (const addresses of Object.values(os.networkInterfaces())) {
        for (const address of addresses || []) {
            if (address.family !== 'IPv4' || address.internal) continue;
            const ip = address.address;
            if (ip.startsWith('169.254.')) continue;
            result.push(ip);
        }
    }
    return [...new Set(result)];
}

function getLanBroadcastAddresses() {
    const result = new Set(['255.255.255.255']);
    for (const addresses of Object.values(os.networkInterfaces())) {
        for (const address of addresses || []) {
            if (address.family !== 'IPv4' || address.internal || !address.netmask) continue;
            const ipParts = address.address.split('.').map(Number);
            const maskParts = address.netmask.split('.').map(Number);
            if (ipParts.length !== 4 || maskParts.length !== 4) continue;
            const broadcast = ipParts.map((part, index) =>
                (part & maskParts[index]) | (255 ^ maskParts[index])
            ).join('.');
            if (!broadcast.startsWith('169.254.')) result.add(broadcast);
        }
    }
    return [...result];
}

function getLanHostName() {
    return String(process.env.LAN_SERVER_NAME || os.hostname() || 'Sniper Contamination')
        .replace(/[^\w .-]/g, '').slice(0, 40) || 'Sniper Contamination';
}

function sendLanAnnouncement() {
    if (!lanDiscoverySocket) return;
    const addresses = getLanIPv4Addresses();
    if (!addresses.length) return;
    const packet = Buffer.from(JSON.stringify({
        app: 'sniper-contamination',
        version: 1,
        id: lanServerId,
        name: getLanHostName(),
        port: PORT,
        addresses,
        players: [...rooms.values()].reduce((total, room) => total + room.players.size, 0),
        timestamp: Date.now()
    }));
    for (const broadcastAddress of getLanBroadcastAddresses()) {
        lanDiscoverySocket.send(packet, LAN_DISCOVERY_PORT, broadcastAddress, () => {});
    }
}

if (lanDiscoverySocket) {
    lanDiscoverySocket.on('error', error => {
        console.warn('[LAN discovery] UDP error:', error.message);
    });
    lanDiscoverySocket.on('message', (packet, remote) => {
        if (packet.length > 2048) return;
        let announcement;
        try { announcement = JSON.parse(packet.toString('utf8')); } catch { return; }
        if (!announcement || announcement.app !== 'sniper-contamination'
            || announcement.version !== 1 || typeof announcement.id !== 'string'
            || announcement.id === lanServerId || !Number.isInteger(announcement.port)
            || announcement.port < 1 || announcement.port > 65535
            || !Array.isArray(announcement.addresses)) return;

        const addresses = announcement.addresses
            .filter(value => typeof value === 'string'
                && /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(value))
            .slice(0, 8);
        if (!addresses.length) return;

        lanDiscoveredHosts.set(announcement.id, {
            id: announcement.id,
            name: String(announcement.name || 'Sniper Contamination').slice(0, 40),
            port: announcement.port,
            addresses,
            players: Number.isFinite(announcement.players)
                ? Math.max(0, Math.min(MAX_PLAYERS, announcement.players)) : 0,
            lastSeen: Date.now(),
            sourceAddress: remote.address
        });
    });
    lanDiscoverySocket.bind(LAN_DISCOVERY_PORT, '0.0.0.0', () => {
        try { lanDiscoverySocket.setBroadcast(true); } catch {}
        sendLanAnnouncement();
        setInterval(sendLanAnnouncement, LAN_DISCOVERY_INTERVAL_MS).unref();
        console.log(`[LAN discovery] Listening on UDP ${LAN_DISCOVERY_PORT}`);
    });
}

function getDiscoveredLanHosts() {
    const now = Date.now();
    for (const [id, host] of lanDiscoveredHosts) {
        if (now - host.lastSeen > LAN_DISCOVERY_EXPIRY_MS) lanDiscoveredHosts.delete(id);
    }
    return [...lanDiscoveredHosts.values()].map(host => ({
        id: host.id,
        name: host.name,
        port: host.port,
        addresses: host.addresses,
        players: host.players,
        lastSeenSeconds: Math.max(0, Math.round((now - host.lastSeen) / 1000))
    }));
}

const server = http.createServer(async (request, response) => {
    const requestUrl = new URL(request.url, `http://${request.headers.host}`);
    if (request.method === 'GET' && requestUrl.pathname === '/api/lan/hosts') {
        sendJson(response, 200, {
            enabled: LAN_DISCOVERY_ENABLED,
            hosts: LAN_DISCOVERY_ENABLED ? getDiscoveredLanHosts() : []
        });
        return;
    }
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
        alive: player.alive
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
        alive: player.connected && player.alive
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
        battleFireZones: new Map(),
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
    room.battleFireZones.clear();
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
    if (['SCW-1-004', 'SCW-1-008'].includes(shot.weaponId)
        && Number.isFinite(shot.range) && shot.range > 0) {
        const speed = Math.hypot(vx, vy);
        if (speed <= 0) return false;
        const offsetX = scaledTargetX - x;
        const offsetY = scaledTargetY - y;
        const alongShot = (offsetX * vx + offsetY * vy) / speed;
        const distanceFromShot = Math.abs(offsetX * vy - offsetY * vx) / speed;
        return alongShot >= -radius
            && alongShot <= shot.range + radius
            && distanceFromShot <= radius;
    }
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

function getBattleWeaponDamage(weaponId, weaponProfile, damage) {
    if (weaponId === 'SCW-1-004' || weaponProfile === 'crossbow') return 35;
    if (weaponId === 'SCW-1-008' || weaponProfile === 'sniper') return BATTLE_MAX_WEAPON_DAMAGE;
    const resolvedDamage = Number.isFinite(damage) && damage > 0
        ? damage
        : BATTLE_WEAPON_BASE_DAMAGE[weaponProfile];
    return Number.isFinite(resolvedDamage)
        ? Math.max(0, Math.min(BATTLE_MAX_CLIENT_WEAPON_DAMAGE, resolvedDamage))
        : BATTLE_HIT_DAMAGE;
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
    const [targetClient, targetPlayer] = target;
    const lastHit = room.lastBattleHitAt.get(client);
    const sameVolley = lastHit
        && Math.abs(shot.createdAt - lastHit.shotCreatedAt) <= 30;
    if (lastHit && Date.now() - lastHit.at < BATTLE_HIT_COOLDOWN_MS && !sameVolley) return;
    const radius = Math.max(0.012, Math.min(0.05, Number(message.hitRadius) || 0.03));
    const directHit = battleShotCanHitTarget(shot, targetPlayer.x, targetPlayer.y, radius);
    const guidedHit = shot.aimAssistTargetId === targetPlayer.id
        && battleShotCanHitGuidedTarget(shot, targetPlayer.x, targetPlayer.y, radius);
    if (!directHit && !guidedHit) return;

    room.resolvedBattleShots.add(message.shotId);
    room.lastBattleHitAt.set(client, { at: Date.now(), shotCreatedAt: shot.createdAt });
    if (targetPlayer.invincible === true) {
        broadcast(room, { type: 'battle-state', players: battlePlayersIn(room), round: room.battleRound });
        send(targetClient, { type: 'battle-hit-confirmed', hp: targetPlayer.hp });
        return;
    }
    const damage = getBattleWeaponDamage(shot.weaponId, shot.weaponProfile, shot.damage);
    targetPlayer.hp = Math.max(0, targetPlayer.hp - damage);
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

function applyBattleAbilityHit(client, message) {
    const room = client.room;
    const shooter = room && room.players.get(client);
    if (!room || room.mode !== 'battle' || room.startedAt === null || room.battleEnded
        || room.battleRoundOver || !shooter || shooter.alive === false || shooter.hp <= 0) return;

    const aspectRatio = Number.isFinite(message.aspectRatio)
        ? Math.max(0.1, Math.min(10, message.aspectRatio))
        : 1;
    const scaleX = Math.max(1, aspectRatio);
    const scaleY = Math.max(1, 1 / aspectRatio);
    let centerX = shooter.x;
    let centerY = shooter.y;
    let radius;
    if (message.ability === 'melee' && Number.isFinite(message.reach)) {
        radius = Math.max(0.01, Math.min(0.4, message.reach));
    } else if (message.ability === 'explosion'
        && Number.isFinite(message.x) && message.x >= 0 && message.x <= 1
        && Number.isFinite(message.y) && message.y >= 0 && message.y <= 1
        && Number.isFinite(message.radius)) {
        centerX = message.x;
        centerY = message.y;
        radius = Math.max(0.01, Math.min(0.6, message.radius));
        if (Math.hypot(
            (centerX - shooter.x) * scaleX,
            (centerY - shooter.y) * scaleY
        ) > 2.5) return;
    } else {
        return;
    }

    const maxDamage = message.weaponId === 'SCW-5-001' ? 50 : 25;
    const damage = Number.isFinite(message.damage)
        ? Math.max(0, Math.min(maxDamage, message.damage))
        : 0;
    if (damage <= 0) return;
    const targets = [...room.players.entries()].filter(([targetClient, target]) => {
        if (targetClient === client || !target.connected || target.alive === false || target.hp <= 0
            || (room.requiredPlayers > 2 && target.teamId === shooter.teamId)) return false;
        return Math.hypot(
            (target.x - centerX) * scaleX,
            (target.y - centerY) * scaleY
        ) <= radius + 0.035;
    });
    if (!targets.length) return;

    room.lastBattleAbilityAt = room.lastBattleAbilityAt || new Map();
    if (Date.now() - (room.lastBattleAbilityAt.get(client) || 0) < 100) return;
    room.lastBattleAbilityAt.set(client, Date.now());
    for (const [targetClient, target] of targets) {
        if (target.invincible !== true) {
            target.hp = Math.max(0, target.hp - damage);
        }
        if (target.hp === 0 && target.alive !== false) {
            target.alive = false;
            shooter.matchScore += 1;
            broadcast(room, {
                type: 'battle-player-eliminated',
                playerId: target.id,
                x: target.x,
                y: target.y,
                remainingPlayers: [...room.players.values()]
                    .filter(player => player.hp > 0 && player.connected).length
            });
        }
    }

    const remainingTeams = new Set([...room.players.values()]
        .filter(player => player.hp > 0 && player.connected)
        .map(player => player.teamId));
    if (remainingTeams.size <= 1) {
        finishBattleRound(room, remainingTeams.size ? [...remainingTeams][0] : null);
        return;
    }
    broadcast(room, { type: 'battle-state', players: battlePlayersIn(room), round: room.battleRound });
    for (const [targetClient, target] of targets) {
        send(targetClient, { type: 'battle-hit-confirmed', hp: target.hp });
    }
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
                serverTime: Date.now(),
                serverLocation: 'Local'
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
                        : 'ADMIN: /status | /players | /room | /snipers | /announce message. TEAM/BATTLE: /god on|off | /freeze on|off | /speed 0.5–2 | /aimassist on|off | /refill | /clear | /reset | /kill. BATTLE: /heal [player] | /resetround | /endmatch | /spectate [player|off] | /setscore <teamA|teamB> <0–5>');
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
                    const battleOnlyCommands = ['/heal', '/resetround', '/endmatch', '/spectate', '/setscore'];
                    if (room.mode !== 'battle' && room.mode !== 'team') {
                        reply('These commands are only available during an online match.');
                        return;
                    }
                    if (room.mode === 'team' && battleOnlyCommands.includes(normalizedCommand)) {
                        reply(`${normalizedCommand} is only available in battle mode.`);
                        return;
                    }
                    if (room.mode === 'battle' && room.battleEnded && normalizedCommand !== '/endmatch') {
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
                            if (room.mode === 'battle') broadcastBattleState();
                            reply(`Invulnerability ${setting}.`);
                        }
                        return;
                    }
                    if (normalizedCommand === '/freeze') {
                        if (args.length !== 1 || !['on', 'off'].includes(setting)) {
                            reply('Usage: /freeze on|off');
                        } else {
                            sendSetting('freeze', setting === 'on');
                            reply(`Movement freeze ${setting}.`);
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
                            reply(`Movement speed set to ${value.toFixed(1)}×.`);
                        }
                        return;
                    }
                    if (normalizedCommand === '/aimassist') {
                        if (args.length !== 1 || !['on', 'off'].includes(setting)) {
                            reply('Usage: /aimassist on|off');
                        } else {
                            requester.aimAssist = setting === 'on';
                            sendSetting('aimassist', requester.aimAssist);
                            reply(`Sniper aim assist ${setting}.`);
                        }
                        return;
                    }
                    if (normalizedCommand === '/refill' || normalizedCommand === '/heal') {
                        if (room.mode === 'team') {
                            if (args.length !== 0) {
                                reply('Usage: /refill');
                                return;
                            }
                            room.oxygen = 100;
                            room.lastTick = Date.now();
                            broadcast(room, oxygenState(room));
                            reply('Team oxygen refilled.');
                            return;
                        }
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
                        if (room.mode === 'team') {
                            broadcast(room, { type: 'team-admin-clear' });
                            reply('Team snipers and projectiles cleared.');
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
                        if (room.mode === 'battle') broadcastBattleState();
                        reply('Admin controls reset.');
                        return;
                    }
                    if (normalizedCommand === '/kill') {
                        if (args.length) {
                            reply('Usage: /kill');
                            return;
                        }
                        if (room.mode === 'team') {
                            if (room.host === client) {
                                const nextHost = [...room.players.keys()].find(peer => peer !== client);
                                if (nextHost) {
                                    room.host = nextHost;
                                    broadcast(room, {
                                        type: 'room-update',
                                        code: room.code,
                                        hostId: room.players.get(nextHost).id,
                                        players: playersIn(room),
                                        started: true,
                                        startedAt: room.startedAt
                                    });
                                }
                            }
                            send(client, { type: 'team-admin-kill' });
                            reply('You were eliminated.');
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
        } else if (message.type === 'battle-ability-hit') {
            applyBattleAbilityHit(client, message);
        } else if (message.type === 'battle-fire-zone') {
            createBattleFireZone(client, message);
        } else if (message.type === 'battle-fire-hit') {
            applyBattleFireHit(client, message);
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
            const mobileAimAssist = message.aimAssistMode === 'mobile-controller';
            const guidedTarget = room.mode === 'battle' && message.kind === 'shot'
                && (shooter?.aimAssist === true || mobileAimAssist)
                && typeof message.aimAssistTargetId === 'string'
                ? [...room.players.entries()].find(([peer, target]) =>
                    peer !== client
                    && target.id === message.aimAssistTargetId
                    && target.connected
                    && target.hp > 0
                    && (room.requiredPlayers === 2 || target.teamId !== shooter.teamId)
                    && (shooter?.aimAssist === true || battleShotNearAimAssistTarget({
                        x: message.x,
                        y: message.y,
                        vx: message.vx,
                        vy: message.vy,
                        aspectRatio: message.aspectRatio
                    }, target.x, target.y)))
                : null;
            const aimAssistTargetId = guidedTarget ? guidedTarget[1].id : '';
            const teamAimAssistTargetId = room.mode === 'team' && message.kind === 'shot'
                && (shooter?.aimAssist === true || mobileAimAssist)
                && typeof message.aimAssistTargetId === 'string'
                && /^[A-Z0-9-]{1,64}$/i.test(message.aimAssistTargetId)
                ? message.aimAssistTargetId
                : '';
            const polarity = message.polarity === 'positive' || message.polarity === 'negative'
                ? message.polarity
                : 'neutral';
            const projectileWeaponId = typeof message.weaponId === 'string'
                && /^SCW-\d+-\d{3}$/i.test(message.weaponId)
                ? message.weaponId
                : '';
            const projectileWeaponProfile = BATTLE_WEAPON_PROFILES.has(message.weaponProfile)
                ? message.weaponProfile
                : '';
            const projectileDamage = getBattleWeaponDamage(
                projectileWeaponId,
                projectileWeaponProfile,
                message.damage
            );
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
            if (message.kind === 'shot') {
                forwarded.polarity = polarity;
                forwarded.weaponId = projectileWeaponId;
                forwarded.weaponProfile = projectileWeaponProfile;
                forwarded.damage = projectileDamage;
                forwarded.radius = Number.isFinite(message.radius)
                    ? Math.max(0, Math.min(0.05, message.radius))
                    : 0.005;
                forwarded.knock = Number.isFinite(message.knock)
                    ? Math.max(0, Math.min(1200, message.knock))
                    : 180;
                forwarded.weaponAbility = [
                    'rapid-cycle', 'piercing', 'wide-sweep', 'disruptor', 'blast-radius'
                ].includes(message.weaponAbility) ? message.weaponAbility : 'standard';
                forwarded.abilityPower = Number.isFinite(message.abilityPower)
                    ? Math.max(0, Math.min(5, message.abilityPower))
                    : 1;
                forwarded.pierceRemaining = Number.isFinite(message.pierceRemaining)
                    ? Math.max(0, Math.min(5, Math.floor(message.pierceRemaining)))
                    : 0;
                forwarded.color = typeof message.color === 'string'
                    && /^#[0-9a-f]{6}$/i.test(message.color)
                    ? message.color
                    : '#ffffff';
            }
            if (room.mode === 'battle' && message.kind === 'shot') {
                forwarded.aspectRatio = message.aspectRatio;
                if (aimAssistTargetId) forwarded.aimAssistTargetId = aimAssistTargetId;
            }
            if (teamAimAssistTargetId) forwarded.aimAssistTargetId = teamAimAssistTargetId;
            if (message.kind === 'grenade') {
                forwarded.targetX = message.targetX;
                forwarded.targetY = message.targetY;
                forwarded.weaponId = typeof message.weaponId === 'string' ? message.weaponId : '';
                forwarded.isMolotov = message.isMolotov === true;
            }
            const instantWeaponProfile = projectileWeaponId === 'SCW-1-004' ? 'crossbow'
                : projectileWeaponId === 'SCW-1-008' ? 'sniper'
                    : '';
            if (message.kind === 'shot' && instantWeaponProfile) {
                forwarded.weaponProfile = instantWeaponProfile;
                forwarded.range = Number.isFinite(message.range)
                    ? Math.max(0, Math.min(6.5, message.range))
                    : 0;
            }
            if (room.mode === 'battle' && message.kind === 'shot' && forwarded.shotId) {
                room.battleShots.set(forwarded.shotId, {
                    client,
                    x: message.x,
                    y: message.y,
                    vx: message.vx,
                    vy: message.vy,
                    aspectRatio: message.aspectRatio,
                    weaponId: projectileWeaponId,
                    weaponProfile: projectileWeaponProfile,
                    damage: projectileDamage,
                    range: Number.isFinite(message.range) ? Math.max(0, Math.min(6.5, message.range)) : 0,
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
    if (lanDiscoverySocket) {
        try { lanDiscoverySocket.close(); } catch {}
    }
    server.close(() => process.exit(0));
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
