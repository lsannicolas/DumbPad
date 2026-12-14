const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { once } = require('node:events');
const WebSocket = require('ws');
const { WS_PATH, createWebSocketServer } = require('../scripts/ws-keepalive');

async function startServer(t, { intervalMs = 40, validateOrigin = () => true } = {}) {
    const server = http.createServer((req, res) => {
        if (req.url === '/health') {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ status: 'ok' }));
            return;
        }
        res.writeHead(404);
        res.end();
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const wss = createWebSocketServer({ server, validateOrigin, intervalMs });
    // ws 8's close() waits for open sockets, and attaching to an external http.Server means closing both.
    t.after(async () => {
        for (const ws of wss.clients) ws.terminate();
        await new Promise((resolve) => wss.close(resolve));
        server.closeAllConnections?.();
        await new Promise((resolve) => server.close(resolve));
    });
    const { port } = server.address();
    return {
        wss,
        httpOrigin: `http://127.0.0.1:${port}`,
        wsOrigin: `ws://127.0.0.1:${port}`,
    };
}

function rejectUpgrade(url, options) {
    return new Promise((resolve, reject) => {
        const client = new WebSocket(url, options);
        client.once('open', () => {
            client.terminate();
            reject(new Error(`expected upgrade to ${url} to be rejected, but it opened`));
        });
        client.once('unexpected-response', (_req, res) => {
            res.resume();
            client.terminate();
            resolve(res.statusCode);
        });
        client.once('error', reject);
    });
}

test('an idle socket on the dedicated path gets a ping every interval and stays open', async (t) => {
    const { wsOrigin } = await startServer(t, { intervalMs: 40 });
    const client = new WebSocket(`${wsOrigin}${WS_PATH}`);
    t.after(() => client.terminate());
    let pings = 0;
    client.on('ping', () => { pings += 1; });
    await once(client, 'open');
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.ok(pings >= 3, `expected at least 3 pings in 300 ms, got ${pings}`);
    assert.strictEqual(client.readyState, WebSocket.OPEN);
});

test('a socket that never answers a ping is closed after the next interval', async (t) => {
    const { wsOrigin } = await startServer(t, { intervalMs: 40 });
    const client = new WebSocket(`${wsOrigin}${WS_PATH}`, { autoPong: false });
    t.after(() => client.terminate());
    await once(client, 'open');
    let timer;
    const timeout = new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('still open after 1 s')), 1000);
        timer.unref();
    });
    try {
        await Promise.race([once(client, 'close'), timeout]);
    } finally {
        clearTimeout(timer);
    }
    assert.strictEqual(client.readyState, WebSocket.CLOSED);
});

test('upgrades on paths other than /ws are rejected while normal HTTP still works', async (t) => {
    const { wss, httpOrigin, wsOrigin } = await startServer(t, { intervalMs: 1000 });
    let connections = 0;
    wss.on('connection', () => { connections += 1; });

    for (const badPath of ['/', '/health', '/api/health', '/manifest.json', `${WS_PATH}/extra`]) {
        const status = await rejectUpgrade(`${wsOrigin}${badPath}`);
        assert.strictEqual(status, 400, `expected 400 for upgrade on ${badPath}, got ${status}`);
    }
    assert.strictEqual(connections, 0);
    assert.strictEqual(wss.clients.size, 0);

    const res = await fetch(`${httpOrigin}/health`);
    assert.strictEqual(res.status, 200);
    await res.text();
});

test('disallowed origin on /ws is still rejected with 403', async (t) => {
    const { wsOrigin } = await startServer(t, {
        intervalMs: 1000,
        validateOrigin: (origin) => origin === 'https://scratch.lsannicolas.com',
    });
    const status = await rejectUpgrade(`${wsOrigin}${WS_PATH}`, {
        headers: { Origin: 'https://evil.example' },
    });
    assert.strictEqual(status, 403);
});

test('browser client connects to the dedicated WebSocket path', () => {
    const clientSource = fs.readFileSync(
        path.join(__dirname, '..', 'public', 'managers', 'collaboration.js'),
        'utf8'
    );
    assert.match(clientSource, new RegExp(`window\\.location\\.host\\}${WS_PATH}\``));
});
