const WebSocket = require("ws");

const url = "wss://sniper-contamination-server.lemonisalgd-86.workers.dev/multiplayer";
const players = [new WebSocket(url), new WebSocket(url)];
const received = [[], []];
let finished = false;

function finish(success, message) {
    if (finished) return;
    finished = true;
    console.log(success ? "\nSUCCESS:" : "\nFAILED:", message);
    for (const player of players) {
        if (player.readyState === WebSocket.OPEN) {
            player.send(JSON.stringify({ type: "leave-room" }));
            player.close();
        }
    }
    process.exitCode = success ? 0 : 1;
}

players.forEach((player, index) => {
    player.on("message", raw => {
        const message = JSON.parse(raw.toString());
        received[index].push(message);
        console.log(`Player ${index + 1}:`, message);

        if (message.type === "match-found") {
            player.send(JSON.stringify({ type: "loading-ready" }));
        }

        if (received.every(list =>
            list.some(item => item.type === "game-start")
        )) {
            finish(true, "Both players received game-start!");
        }

        if (message.type === "error") {
            finish(false, `Server error: ${message.code}`);
        }
    });

    player.on("error", error => finish(false, error.message));
});

Promise.all(players.map(player => new Promise((resolve, reject) => {
    player.once("open", resolve);
    player.once("error", reject);
}))).then(() => {
    console.log("Both players connected. Joining 2-player team queue...");
    for (const player of players) {
        player.send(JSON.stringify({
            type: "queue-join",
            mode: "team",
            requiredPlayers: 2
        }));
    }
}).catch(error => finish(false, error.message));

setTimeout(() => {
    if (!finished) finish(false, "Timed out waiting for both players to start.");
}, 15000);
