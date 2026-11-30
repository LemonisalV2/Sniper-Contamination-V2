const { WebSocket } = require("ws");

const url = "ws://127.0.0.1:8788/multiplayer";
const players = [new WebSocket(url), new WebSocket(url)];
const received = [[], []];

let finished = false;
let started = [false, false];

function fail(message) {
    if (finished) return;
    finished = true;
    console.error("\nFAILED:", message);
    players.forEach(p => p.close());
    process.exitCode = 1;
}

function finish() {
    if (finished) return;

    const expected = "A".repeat(120);

    for (let i = 0; i < 2; i++) {
        const messages = received[i];

        if (messages.length !== 1) {
            return fail(`Player ${i + 1} received ${messages.length} chat messages instead of 1`);
        }

        if (messages[0].text !== expected) {
            return fail(`Player ${i + 1}: message was not truncated to 120 characters`);
        }
    }

    finished = true;
    console.log("\nPASS: Empty messages rejected");
    console.log("PASS: Messages truncated to 120 characters");
    console.log("PASS: Rapid repeated messages rate-limited");
    console.log("PASS: Both players received the valid message");
    console.log("\nCHAT SAFEGUARDS TEST SUCCESS");

    players.forEach(p => p.close());
}

players.forEach((player, index) => {
    player.on("message", raw => {
        const message = JSON.parse(raw.toString());

        if (message.type === "match-found") {
            player.send(JSON.stringify({ type: "loading-ready" }));
        }

        if (message.type === "game-start") {
            started[index] = true;
            console.log(`Player ${index + 1}: game started`);

            if (started.every(Boolean)) {
                setTimeout(() => {
                    console.log("\nTesting empty message...");
                    players[0].send(JSON.stringify({
                        type: "chat-message",
                        text: "   "
                    }));

                    setTimeout(() => {
                        console.log("Testing 120-character limit...");
                        players[0].send(JSON.stringify({
                            type: "chat-message",
                            text: "A".repeat(150)
                        }));

                        console.log("Testing rapid-message cooldown...");
                        players[0].send(JSON.stringify({
                            type: "chat-message",
                            text: "TOO FAST"
                        }));

                        setTimeout(finish, 1100);
                    }, 800);
                }, 200);
            }
        }

        if (message.type === "chat-message") {
            received[index].push(message);
            console.log(`Player ${index + 1}: received ${message.text.length} characters`);
        }
    });

    player.on("error", error => fail(error.message));
});

Promise.all(players.map(p => new Promise((resolve, reject) => {
    p.once("open", resolve);
    p.once("error", reject);
}))).then(() => {
    console.log("Both players connected");

    players.forEach(p => p.send(JSON.stringify({
        type: "queue-join",
        mode: "team",
        requiredPlayers: 2
    })));
}).catch(error => fail(error.message));

setTimeout(() => {
    if (!finished) fail("Timed out waiting for safeguards test");
}, 15000);
