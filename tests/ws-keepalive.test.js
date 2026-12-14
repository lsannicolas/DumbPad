const test = require('node:test');
const assert = require('node:assert');
const { once } = require('node:events');
const WebSocket = require('ws');
const { keepAlive } = require('../scripts/ws-keepalive');

async function serverWithKeepAlive(t, intervalMs) {
    const wss = new WebSocket.Server({ port: 0, host: '127.0.0.1' });
    await once(wss, 'listening');
    keepAlive(wss, intervalMs);
    // ws 8's close() waits for open sockets, so end them first.
    t.after(() => new Promise((resolve) => {
        for (const ws of wss.clients) ws.terminate();
        wss.close(resolve);
    }));
    return `ws://127.0.0.1:${wss.address().port}`;
}

test('an idle socket gets a ping every interval and stays open', async (t) => {
    const url = await serverWithKeepAlive(t, 40);
    const client = new WebSocket(url);
    t.after(() => client.terminate());
    let pings = 0;
    client.on('ping', () => { pings += 1; });
    await once(client, 'open');
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.ok(pings >= 3, `expected at least 3 pings in 300 ms, got ${pings}`);
    assert.strictEqual(client.readyState, WebSocket.OPEN);
});

test('a socket that never answers a ping is closed after the next interval', async (t) => {
    const url = await serverWithKeepAlive(t, 40);
    const client = new WebSocket(url, { autoPong: false });
    t.after(() => client.terminate());
    await once(client, 'open');
    const closed = once(client, 'close');
    const timeout = new Promise((_, reject) => setTimeout(() => reject(new Error('still open after 1 s')), 1000));
    await Promise.race([closed, timeout]);
    assert.strictEqual(client.readyState, WebSocket.CLOSED);
});
