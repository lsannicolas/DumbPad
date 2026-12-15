const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs').promises;
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const WebSocket = require('ws');

const {
    normalizeEmail,
    hashUserEmail,
    extractVerifiedUser,
    resolveUserDataDir,
    migrateLegacyOwnerData,
} = require('../scripts/multi-user');
const { migrateAllNotepadsToNameBasedFiles } = require('../scripts/notepad-migration');

async function makeTempDir(prefix) {
    return fs.mkdtemp(path.join(os.tmpdir(), prefix));
}

function startDumbpadServer({ dataDir, accessEmailHeader = 'X-Access-Email', migrateOwnerEmail = '' }) {
    return new Promise((resolve, reject) => {
        const child = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], {
            env: {
                ...process.env,
                PORT: '0',
                NODE_ENV: 'production',
                ALLOWED_ORIGINS: '*',
                DATA_DIR: dataDir,
                ACCESS_EMAIL_HEADER: accessEmailHeader,
                MIGRATE_OWNER_EMAIL: migrateOwnerEmail,
                DUMBPAD_PIN: '',
                GEMINI_API_KEY: '',
                ANTHROPIC_API_KEY: '',
            },
            stdio: ['ignore', 'pipe', 'pipe'],
        });

        let stdout = '';
        let stderr = '';
        let settled = false;

        const timer = setTimeout(() => {
            if (!settled) {
                settled = true;
                child.kill('SIGKILL');
                reject(new Error(`Server startup timeout.\nstdout:\n${stdout}\nstderr:\n${stderr}`));
            }
        }, 10000);

        child.stdout.on('data', (chunk) => {
            stdout += chunk.toString();
            const m = stdout.match(/Server is running on port (\d+)/);
            if (m && !settled) {
                settled = true;
                clearTimeout(timer);
                const port = Number(m[1]);
                resolve({
                    port,
                    baseUrl: `http://127.0.0.1:${port}`,
                    wsUrl: `ws://127.0.0.1:${port}/ws`,
                    stop: () => new Promise((done) => {
                        if (child.exitCode !== null) return done();
                        child.once('exit', () => done());
                        child.kill('SIGTERM');
                    }),
                });
            }
        });

        child.stderr.on('data', (chunk) => {
            stderr += chunk.toString();
        });

        child.once('exit', (code) => {
            if (!settled) {
                settled = true;
                clearTimeout(timer);
                reject(new Error(`Server exited early (${code}).\nstdout:\n${stdout}\nstderr:\n${stderr}`));
            }
        });
    });
}

test('normalizeEmail, hashUserEmail, extractVerifiedUser, and resolveUserDataDir fail closed', () => {
    assert.equal(normalizeEmail('  Alice@Example.COM '), 'alice@example.com');
    assert.equal(normalizeEmail(''), null);
    assert.equal(normalizeEmail('not-an-email'), null);
    assert.equal(normalizeEmail('a@b.com,c@d.com'), null);
    assert.equal(normalizeEmail('a@b.com\nX-Other: 1'), null);
    assert.equal(normalizeEmail(null), null);

    const hashA = hashUserEmail('Alice@Example.com');
    const hashB = hashUserEmail('alice@example.com');
    assert.equal(hashA, hashB);
    assert.match(hashA, /^[0-9a-f]{64}$/);

    assert.equal(extractVerifiedUser({ headers: {} }, 'X-Access-Email'), null);
    assert.equal(extractVerifiedUser({ headers: { 'x-access-email': ['a@b.com', 'c@d.com'] } }, 'X-Access-Email'), null);
    assert.deepEqual(extractVerifiedUser({ headers: { 'x-access-email': 'Bob@Example.com' } }, 'X-Access-Email'), {
        email: 'bob@example.com',
        userKey: hashUserEmail('bob@example.com'),
    });

    assert.equal(resolveUserDataDir('/data', hashA), path.join('/data', 'users', hashA));
    assert.throws(() => resolveUserDataDir('/data', '../escape'), /Invalid user key/);
    assert.throws(() => resolveUserDataDir('/data', 'not-a-sha'), /Invalid user key/);
});

test('migrateLegacyOwnerData backs up, moves legacy notes once, never clobbers, and stores no raw email', async () => {
    const dir = await makeTempDir('dumbpad-mig-');
    try {
        await fs.writeFile(
            path.join(dir, 'notepads.json'),
            JSON.stringify({
                notepads: [
                    { id: 'default', name: 'Default Notepad' },
                    { id: '12345', name: 'Shopping List' },
                ],
            }),
            'utf8'
        );
        await fs.writeFile(path.join(dir, 'default.txt'), 'owner default note', 'utf8');
        await fs.writeFile(path.join(dir, 'Shopping List.txt'), 'milk and eggs', 'utf8');

        const first = await migrateLegacyOwnerData({
            baseDataDir: dir,
            ownerEmail: 'Owner@Example.com',
            migrateAllNotepadsToNameBasedFiles,
        });
        assert.equal(first.migrated, true);
        const ownerDir = resolveUserDataDir(dir, hashUserEmail('owner@example.com'));
        assert.equal(await fs.readFile(path.join(ownerDir, 'default.txt'), 'utf8'), 'owner default note');
        assert.equal(await fs.readFile(path.join(ownerDir, 'Shopping List.txt'), 'utf8'), 'milk and eggs');

        // Backup preserved
        assert.equal(await fs.readFile(path.join(first.backupDir, 'default.txt'), 'utf8'), 'owner default note');
        // Legacy root files moved away
        await assert.rejects(() => fs.access(path.join(dir, 'default.txt')));
        await assert.rejects(() => fs.access(path.join(dir, 'notepads.json')));
        // Marker stores hash only, never raw email
        const marker = await fs.readFile(path.join(dir, '.migrated-owner'), 'utf8');
        assert.ok(!marker.toLowerCase().includes('owner@example.com'));

        // Second run is an idempotent no-op
        const second = await migrateLegacyOwnerData({
            baseDataDir: dir,
            ownerEmail: 'owner@example.com',
            migrateAllNotepadsToNameBasedFiles,
        });
        assert.equal(second.migrated, false);
        assert.equal(second.reason, 'no_legacy_files');

        // If stray legacy files appear later, existing target user data is NEVER clobbered
        await fs.writeFile(path.join(dir, 'default.txt'), 'stale root file', 'utf8');
        const third = await migrateLegacyOwnerData({
            baseDataDir: dir,
            ownerEmail: 'owner@example.com',
            migrateAllNotepadsToNameBasedFiles,
        });
        assert.equal(third.migrated, false);
        assert.equal(third.reason, 'target_already_has_data');
        assert.equal(await fs.readFile(path.join(ownerDir, 'default.txt'), 'utf8'), 'owner default note');
    } finally {
        await fs.rm(dir, { recursive: true, force: true });
    }
});

test('multi-user HTTP isolation, fail-closed 401, and owner startup migration', async () => {
    const dir = await makeTempDir('dumbpad-http-');
    await fs.writeFile(
        path.join(dir, 'notepads.json'),
        JSON.stringify({ notepads: [{ id: 'default', name: 'Default Notepad' }] }),
        'utf8'
    );
    await fs.writeFile(path.join(dir, 'default.txt'), 'owner secret grocery list', 'utf8');

    const srv = await startDumbpadServer({
        dataDir: dir,
        accessEmailHeader: 'X-Access-Email',
        migrateOwnerEmail: 'owner@example.com',
    });

    try {
        // /health stays open for monitoring
        const health = await fetch(`${srv.baseUrl}/health`);
        assert.equal(health.status, 200);

        // Missing or malformed header fails closed with 401
        for (const p of ['/', '/api/notepads', '/api/notes/default', '/api/search?query=secret']) {
            const r = await fetch(`${srv.baseUrl}${p}`);
            assert.equal(r.status, 401, `expected 401 without header on ${p}`);
            const bad = await fetch(`${srv.baseUrl}${p}`, { headers: { 'X-Access-Email': 'bad-header' } });
            assert.equal(bad.status, 401, `expected 401 with bad header on ${p}`);
        }

        // Owner sees migrated note
        const ownerNote = await (
            await fetch(`${srv.baseUrl}/api/notes/default`, { headers: { 'X-Access-Email': 'owner@example.com' } })
        ).json();
        assert.equal(ownerNote.content, 'owner secret grocery list');

        // Alice creates and saves her own notes
        const aliceHeaders = { 'X-Access-Email': 'alice@example.com', 'Content-Type': 'application/json' };
        const bobHeaders = { 'X-Access-Email': 'bob@example.com', 'Content-Type': 'application/json' };

        const aliceNew = await (
            await fetch(`${srv.baseUrl}/api/notepads`, { method: 'POST', headers: aliceHeaders })
        ).json();
        assert.ok(aliceNew.id);

        await fetch(`${srv.baseUrl}/api/notepads/${aliceNew.id}`, {
            method: 'PUT',
            headers: aliceHeaders,
            body: JSON.stringify({ name: 'Alice Journal' }),
        });
        await fetch(`${srv.baseUrl}/api/notes/${aliceNew.id}`, {
            method: 'POST',
            headers: aliceHeaders,
            body: JSON.stringify({ content: 'purple elephant diary entry' }),
        });

        // Alice search finds her note, not owner's
        const aliceSearchOwn = await (
            await fetch(`${srv.baseUrl}/api/search?query=elephant`, { headers: aliceHeaders })
        ).json();
        assert.equal(aliceSearchOwn.results.length, 1);
        const aliceSearchOwner = await (
            await fetch(`${srv.baseUrl}/api/search?query=grocery`, { headers: aliceHeaders })
        ).json();
        assert.equal(aliceSearchOwner.results.length, 0);

        // Bob sees only his own empty default notepad, cannot read/search/delete Alice's
        const bobList = await (await fetch(`${srv.baseUrl}/api/notepads`, { headers: bobHeaders })).json();
        assert.equal(bobList.notepads_list.length, 1);
        assert.equal(bobList.notepads_list[0].id, 'default');

        const bobDefault = await (await fetch(`${srv.baseUrl}/api/notes/default`, { headers: bobHeaders })).json();
        assert.equal(bobDefault.content, '');

        const bobReadAlice = await (
            await fetch(`${srv.baseUrl}/api/notes/${aliceNew.id}`, { headers: bobHeaders })
        ).json();
        assert.equal(bobReadAlice.content, '');

        const bobSearchAlice = await (
            await fetch(`${srv.baseUrl}/api/search?query=elephant`, { headers: bobHeaders })
        ).json();
        assert.equal(bobSearchAlice.results.length, 0);

        const bobDeleteAlice = await fetch(`${srv.baseUrl}/api/notepads/${aliceNew.id}`, {
            method: 'DELETE',
            headers: bobHeaders,
        });
        assert.equal(bobDeleteAlice.status, 404);
    } finally {
        await srv.stop();
        await fs.rm(dir, { recursive: true, force: true });
    }
});

test('multi-user WebSocket rooms isolate sync, operations, cursors, and reject missing header', async () => {
    const dir = await makeTempDir('dumbpad-ws-');
    const srv = await startDumbpadServer({ dataDir: dir, accessEmailHeader: 'X-Access-Email' });

    const connectWs = (email) =>
        new Promise((resolve, reject) => {
            const headers = email ? { 'X-Access-Email': email } : {};
            const ws = new WebSocket(srv.wsUrl, { headers });
            ws.once('open', () => resolve(ws));
            ws.once('unexpected-response', (_req, res) => reject(Object.assign(new Error('rejected'), { statusCode: res.statusCode })));
            ws.once('error', reject);
        });

    try {
        // Missing header rejected with 401
        await assert.rejects(() => connectWs(null), (err) => err.statusCode === 401);

        const alice1 = await connectWs('alice@example.com');
        const alice2 = await connectWs('alice@example.com');
        const bob = await connectWs('bob@example.com');

        const alice2Msgs = [];
        const bobMsgs = [];
        const alice2Joined = new Promise((resolve) => {
            alice2.on('message', (raw) => {
                const msg = JSON.parse(raw.toString());
                alice2Msgs.push(msg);
                if (msg.type === 'user_connected') resolve();
            });
        });
        bob.on('message', (raw) => bobMsgs.push(JSON.parse(raw.toString())));

        alice1.send(JSON.stringify({ type: 'cursor', userId: 'a1', notepadId: 'default', position: 0 }));
        alice2.send(JSON.stringify({ type: 'cursor', userId: 'a2', notepadId: 'default', position: 0 }));
        bob.send(JSON.stringify({ type: 'cursor', userId: 'b1', notepadId: 'default', position: 0 }));
        await alice2Joined;

        alice1.send(JSON.stringify({
            type: 'operation',
            userId: 'a1',
            notepadId: 'default',
            operation: { id: 'op1', insert: 'alice private text' },
        }));

        await new Promise((r) => setTimeout(r, 150));

        assert.ok(alice2Msgs.some((m) => m.type === 'operation' && m.operation.insert === 'alice private text'));
        assert.equal(bobMsgs.length, 0, `Bob must never receive Alice's WebSocket messages: ${JSON.stringify(bobMsgs)}`);

        // Bob requesting sync_request gets empty history (not Alice's operations)
        const bobSync = await new Promise((resolve) => {
            bob.once('message', (raw) => resolve(JSON.parse(raw.toString())));
            bob.send(JSON.stringify({ type: 'sync_request', userId: 'b1', notepadId: 'default' }));
        });
        assert.equal(bobSync.type, 'sync_response');
        assert.deepEqual(bobSync.operations, []);

        alice1.close();
        alice2.close();
        bob.close();
    } finally {
        await srv.stop();
        await fs.rm(dir, { recursive: true, force: true });
    }
});
