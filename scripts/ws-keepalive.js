// Ping every open live-sync socket so an idle one is never cut by a proxy's idle timer: Cloudflare
// closes a WebSocket after about 125 s without a frame, which dropped every open Scratch tab every
// two minutes. A socket that missed the previous ping is dead (a sleeping phone, a lost network) and
// is closed, so the online count stays honest. Browsers answer pings themselves; the page needs nothing.
function keepAlive(wss, intervalMs = 30000) {
    wss.on('connection', (ws) => {
        ws.isAlive = true;
        ws.on('pong', () => { ws.isAlive = true; });
    });
    const timer = setInterval(() => {
        for (const ws of wss.clients) {
            if (ws.isAlive === false) {
                ws.terminate();
                continue;
            }
            ws.isAlive = false;
            ws.ping();
        }
    }, intervalMs);
    timer.unref();
    wss.on('close', () => clearInterval(timer));
    return timer;
}

module.exports = { keepAlive };
