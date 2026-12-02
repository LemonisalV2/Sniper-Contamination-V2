const { WebSocket } = require('ws');

const url = process.env.MULTIPLAYER_TEST_URL || 'ws://127.0.0.1:8788/multiplayer';
const players = [new WebSocket(url), new WebSocket(url)];
const playerIds = [];
const started = [false, false];
let initialStateSent = false;
let completed = false;
let refreshTimer;

function finish(error) {
    if (completed) return;
    completed = true;
    clearTimeout(refreshTimer);
    clearTimeout(timeout);
    if (error) {
        console.error('\nFAILED:', error);
        process.exitCode = 1;
    } else {
        console.log('\nPASS: A team player remains alive after background-throttled state updates.');
    }
    players.forEach(player => player.close());
}

players.forEach((player, index) => {
    player.on('message', raw => {
        const message = JSON.parse(raw.toString());

        if (message.type === 'match-found') {
            playerIds[index] = message.playerId;
            player.send(JSON.stringify({ type: 'loading-ready' }));
        }

        if (message.type === 'game-start') {
            started[index] = true;
            if (started.every(Boolean) && !initialStateSent) {
                initialStateSent = true;
                players.forEach((peer, peerIndex) => {
                    peer.send(JSON.stringify({
                        type: 'player-state',
                        x: peerIndex ? 0.8 : 0.2,
                        y: 0.5,
                        alive: true
                    }));
                });
                refreshTimer = setTimeout(() => {
                    players[1].send(JSON.stringify({
                        type: 'player-state',
                        x: 0.81,
                        y: 0.5,
                        alive: true
                    }));
                }, 1700);
            }
        }

        if (message.type === 'player-states' && initialStateSent) {
            const backgroundPlayer = (message.players || [])
                .find(state => state.id === playerIds[0]);
            if (!backgroundPlayer) return;
            if (backgroundPlayer.alive !== true) {
                finish('A connected player was marked dead after delayed state updates.');
            } else if (Date.now() - initialStateAt >= 1500) {
                finish();
            }
        }
    });

    player.on('error', error => finish(error.message));
});

let initialStateAt = 0;
players.forEach(player => player.on('message', raw => {
    const message = JSON.parse(raw.toString());
    if (message.type === 'game-start' && started.every(Boolean) && !initialStateAt) {
        initialStateAt = Date.now();
    }
}));

Promise.all(players.map(player => new Promise((resolve, reject) => {
    player.once('open', resolve);
    player.once('error', reject);
}))).then(() => {
    players.forEach(player => player.send(JSON.stringify({
        type: 'queue-join',
        mode: 'team',
        requiredPlayers: 2
    })));
}).catch(error => finish(error.message));

const timeout = setTimeout(() => finish('Timed out waiting for the team player state.'), 12000);
