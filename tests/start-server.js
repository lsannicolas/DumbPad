const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const { spawn, execFileSync } = require('node:child_process');
const { once } = require('node:events');
const WebSocket = require('ws');

const ROOT = path.join(__dirname, '..');

// The app as it was at a commit, for what a browser still keeps of it. Needs the repository's history.
function filesOf(t, commit) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'scratch-before-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    execFileSync('tar', ['-x', '-C', dir], { input: execFileSync('git', ['archive', commit], { cwd: ROOT, maxBuffer: 1e8 }) });
    return dir;
}
const LIST = { notepads: [{ id: 'default', name: 'Default Notepad' }, { id: '1790000000001', name: 'Recipes' }, { id: '1790000000002', name: 'Jobs' }] };

async function freePort() {
    const free = net.createServer().listen(0, '127.0.0.1');
    await once(free, 'listening');
    const { port } = free.address();
    free.close();
    return port;
}

// The real server on a copy of the app, so its data folder is the test's own.
async function start(t, list = JSON.stringify(LIST), env = {}, from, root = ROOT) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'scratch-')), data = path.join(dir, 'data');
    for (const part of ['server.js', 'constants.js', 'package.json', 'config', 'scripts', 'utils', 'public']) fs.cpSync(path.join(root, part), path.join(dir, part), { recursive: true });
    fs.symlinkSync(path.join(ROOT, 'node_modules'), path.join(dir, 'node_modules'));
    fs.mkdirSync(data);
    fs.writeFileSync(path.join(data, 'notepads.json'), list);
    for (const name of ['default', 'Recipes', 'Jobs']) fs.writeFileSync(path.join(data, `${name}.txt`), `${name} text`);
    if (from) { fs.rmSync(data, { recursive: true }); fs.cpSync(from, data, { recursive: true }); }   // go on where another one stopped
    const port = env.PORT || await freePort();
    const app = spawn(process.execPath, ['server.js'], { cwd: dir, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, PORT: port, NODE_ENV: 'test', ALLOWED_ORIGINS: '*', DUMBPAD_PIN: '', ...env } });
    let log = '';
    for (const out of [app.stdout, app.stderr]) out.on('data', (text) => { log += text; });
    const stop = async () => { if (app.exitCode === null && app.signalCode === null) { app.kill(); await once(app, 'exit'); } };
    t.after(async () => { await stop(); fs.rmSync(dir, { recursive: true, force: true }); });
    const base = `http://127.0.0.1:${port}`;
    for (let i = 0; i < 200 && !await fetch(`${base}/health`).then(() => true, () => false); i++) await new Promise((r) => setTimeout(r, 25));
    const ask = async (method, url, body, headers) => {
        const res = await fetch(base + url, { method, headers: { ...(body !== undefined && { 'Content-Type': 'application/json' }), ...headers }, body: JSON.stringify(body) });
        return { status: res.status, headers: res.headers, data: await res.json().catch(() => null) };
    };
    const socket = async (options) => {
        const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, options), heard = [];
        ws.on('message', (m) => heard.push(JSON.parse(m)));
        await Promise.race([once(ws, 'open'), once(ws, 'error').then(([err]) => { throw err; })]);
        t.after(() => ws.terminate());
        return { heard, tell: (m) => ws.send(typeof m === 'string' ? m : JSON.stringify(m)) };
    };
    return { ask, app, stop, base, data, socket, log: () => log, pads: async () => (await ask('GET', '/api/notepads')).data.notepads_list };
}

module.exports = { start, filesOf, freePort, LIST };
