const WebSocket = require('ws');

// One dedicated upgrade path, so a health probe or static path can never open the live-sync socket.
const WS_PATH = '/ws';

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

function createWebSocketServer({ server, validateOrigin = () => true, authorizeClient = null, intervalMs } = {}) {
    const wss = new WebSocket.Server({
        server,
        path: WS_PATH,
        verifyClient: (info, done) => {
            const origin = info.req.headers.origin;
            const isOriginValid = validateOrigin(origin);
            if (!isOriginValid) {
                console.warn('Blocked connection from origin:', { origin });
                return done(false, 403, 'Forbidden');
            }
            if (typeof authorizeClient === 'function') {
                const auth = authorizeClient(info.req);
                if (!auth || !auth.ok) {
                    return done(false, (auth && auth.status) || 401, (auth && auth.message) || 'Unauthorized');
                }
                info.req.dumbpadUserKey = auth.userKey || null;
            }
            done(true);
        },
    });
    keepAlive(wss, intervalMs);
    return wss;
}

module.exports = { WS_PATH, keepAlive, createWebSocketServer };
