const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const { spawn } = require('node:child_process');
const { once } = require('node:events');

const ROOT = path.join(__dirname, '..');
const LIST = { notepads: [{ id: 'default', name: 'Default Notepad' }, { id: '1790000000001', name: 'Recipes' }, { id: '1790000000002', name: 'Jobs' }] };

// The real server on a copy of the app, so its data folder is the test's own.
async function start(t, list = JSON.stringify(LIST)) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'scratch-')), data = path.join(dir, 'data');
    for (const part of ['server.js', 'constants.js', 'package.json', 'config', 'scripts', 'utils', 'public']) fs.cpSync(path.join(ROOT, part), path.join(dir, part), { recursive: true });
    fs.symlinkSync(path.join(ROOT, 'node_modules'), path.join(dir, 'node_modules'));
    fs.mkdirSync(data);
    fs.writeFileSync(path.join(data, 'notepads.json'), list);
    for (const name of ['default', 'Recipes', 'Jobs']) fs.writeFileSync(path.join(data, `${name}.txt`), `${name} text`);
    const free = net.createServer().listen(0, '127.0.0.1');
    await once(free, 'listening');
    const { port } = free.address();
    free.close();
    const app = spawn(process.execPath, ['server.js'], { cwd: dir, stdio: 'ignore', env: { ...process.env, PORT: port, NODE_ENV: 'test', ALLOWED_ORIGINS: '*', DUMBPAD_PIN: '' } });
    t.after(async () => { app.kill(); if (app.exitCode === null) await once(app, 'exit'); fs.rmSync(dir, { recursive: true, force: true }); });
    const base = `http://127.0.0.1:${port}`;
    for (let i = 0; i < 200 && !await fetch(`${base}/health`).then(() => true, () => false); i++) await new Promise((r) => setTimeout(r, 25));
    const ask = async (method, url, body) => {
        const res = await fetch(base + url, { method, ...(body !== undefined && { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }) });
        return { status: res.status, headers: res.headers, data: await res.json().catch(() => null) };
    };
    return { ask, data, pads: async () => (await ask('GET', '/api/notepads')).data.notepads_list };
}
const NOTE = '/api/notes/1790000000001';

test('a save on top of newer words is turned away with them; one without a base saves as it always did', async (t) => {
    const { ask } = await start(t);
    const { data: { version: base } } = await ask('GET', NOTE);
    const mine = await ask('POST', NOTE, { content: 'mine', base });
    assert.strictEqual(mine.status, 200);
    assert.strictEqual((await ask('POST', NOTE, { content: 'mine', base })).status, 200, 'the same save sent twice');
    const late = await ask('POST', NOTE, { content: 'late', base });
    assert.deepStrictEqual([late.status, late.data.content, late.data.version], [409, 'mine', mine.data.version]);
    assert.strictEqual((await ask('GET', NOTE)).data.content, 'mine');
    assert.strictEqual((await ask('POST', NOTE, { content: 'an old page' })).status, 200);
    assert.strictEqual((await ask('GET', NOTE)).data.content, 'an old page');
    assert.strictEqual((await ask('POST', NOTE, {})).status, 400);
    assert.strictEqual((await ask('GET', NOTE)).data.content, 'an old page');
});

test('a deleted pad does not come back under its number', async (t) => {
    const { ask, pads, data } = await start(t);
    const { data: { version: base } } = await ask('GET', NOTE);
    await ask('DELETE', '/api/notepads/1790000000001');
    assert.strictEqual((await ask('POST', NOTE, { content: 'more', base })).status, 410);
    assert.strictEqual((await ask('GET', NOTE)).status, 404);
    assert.deepStrictEqual((await pads()).map((p) => p.name), ['Default Notepad', 'Jobs']);
    // A page from before this still keeps its words that way when its owner refuses the delete.
    assert.strictEqual((await ask('POST', NOTE, { content: 'kept' })).status, 200);
    assert.strictEqual(fs.readFileSync(path.join(data, '1790000000001.txt'), 'utf8'), 'kept');
});

test('changes to the list at the same moment all land', async (t) => {
    const { ask, pads } = await start(t);
    for (let i = 0; i < 12; i++) {
        const [, , a, b] = await Promise.all([
            ask('PUT', '/api/notepads/1790000000001', { name: `Recipes ${i}` }), ask('PUT', '/api/notepads/1790000000002', { name: `Jobs ${i}` }),
            ask('POST', '/api/notepads'), ask('POST', '/api/notepads', {}), ask('POST', NOTE, { content: `words ${i}` }),
        ]);
        const now = await pads();
        assert.deepStrictEqual(now.slice(0, 3).map((p) => p.name), ['Default Notepad', `Recipes ${i}`, `Jobs ${i}`]);
        assert.notStrictEqual(a.data.id, b.data.id);
        assert.strictEqual(now.length, 3 + 2 * (i + 1));
        assert.strictEqual((await ask('GET', NOTE)).data.content, `words ${i}`);
    }
});

test('a damaged list is an error and stays as it is', async (t) => {
    const damaged = JSON.stringify(LIST).slice(0, 60);
    const { ask, data } = await start(t, damaged);
    assert.strictEqual((await ask('GET', '/api/notepads')).status, 500);
    for (const [method, url, body] of [['POST', '/api/notepads', {}], ['POST', NOTE, { content: 'x' }], ['PUT', '/api/notepads/default', { name: 'x' }], ['DELETE', '/api/notepads/1790000000001']]) {
        assert.strictEqual((await ask(method, url, body)).status, 500, `${method} ${url}`);
    }
    assert.strictEqual((await ask('GET', '/health')).status, 200);
    assert.strictEqual(fs.readFileSync(path.join(data, 'notepads.json'), 'utf8'), damaged);
    assert.strictEqual(fs.readFileSync(path.join(data, 'Recipes.txt'), 'utf8'), 'Recipes text');
});

test('a pad that cannot be read is an error, not an empty pad', async (t) => {
    const { ask, data } = await start(t);
    fs.rmSync(path.join(data, 'Recipes.txt'));
    fs.mkdirSync(path.join(data, 'Recipes.txt'));
    assert.strictEqual((await ask('GET', NOTE)).status, 500);
});

test('a new pad can bring its text, and asking twice makes one pad', async (t) => {
    const { ask, pads, data } = await start(t);
    const want = { id: '1790000000009123456', name: 'Recipes', content: 'my version' };
    const [one, two] = [await ask('POST', '/api/notepads', want), await ask('POST', '/api/notepads', want)];
    assert.deepStrictEqual(one.data, two.data);
    assert.strictEqual(one.data.name, 'Recipes-1');
    assert.strictEqual((await pads()).length, 4);
    assert.strictEqual((await ask('GET', `/api/notes/${want.id}`)).data.content, 'my version');
    assert.strictEqual((await ask('GET', NOTE)).data.content, 'Recipes text');
    // Nor may a new pad write over a file that was dropped into the folder and is not listed yet.
    fs.writeFileSync(path.join(data, 'Dropped.txt'), 'by hand');
    assert.strictEqual((await ask('POST', '/api/notepads', { name: 'Dropped' })).data.name, 'Dropped-1');
    assert.strictEqual(fs.readFileSync(path.join(data, 'Dropped.txt'), 'utf8'), 'by hand');
    // Names that make the same file name must not share a file.
    await ask('PUT', '/api/notepads/1790000000001', { name: 'a/b' });
    assert.strictEqual((await ask('PUT', '/api/notepads/1790000000002', { name: 'a:b' })).data.name, 'a:b-1');
    assert.strictEqual((await ask('GET', NOTE)).data.content, 'Recipes text');
});

test('a pad of a few megabytes is saved, a longer one is refused as too long', async (t) => {
    const { ask } = await start(t);
    const { data: { version: base } } = await ask('GET', NOTE);
    assert.strictEqual((await ask('POST', NOTE, { content: 'long '.repeat(600000), base })).status, 200);
    assert.strictEqual((await ask('POST', NOTE, { content: 'long '.repeat(1200000), base })).status, 413);
    assert.strictEqual((await ask('GET', NOTE)).data.content.length, 3000000);
});

test('the browser is told to run only the app\'s own scripts', async (t) => {
    const { ask } = await start(t);
    const policy = (await ask('GET', '/api/config')).headers.get('content-security-policy');
    assert.match(policy, /^script-src 'self'( 'sha256-[\w+/=]+')+; /);
    assert.doesNotMatch(policy, /unsafe/);
});
