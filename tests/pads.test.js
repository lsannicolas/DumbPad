const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { once } = require('node:events');
const { start, LIST } = require('./start-server');

const NOTE = '/api/notes/1790000000001';

test('a save on top of newer words is turned away with them', async (t) => {
    const { ask } = await start(t);
    const { data: { version: base } } = await ask('GET', NOTE);
    const mine = await ask('POST', NOTE, { content: 'mine', base });
    assert.strictEqual(mine.status, 200);
    assert.strictEqual((await ask('POST', NOTE, { content: 'mine', base })).status, 200, 'the same save sent twice');
    const late = await ask('POST', NOTE, { content: 'late', base });
    assert.deepStrictEqual([late.status, late.data.content, late.data.version], [409, 'mine', mine.data.version]);
    assert.strictEqual((await ask('GET', NOTE)).data.content, 'mine');
    assert.strictEqual((await ask('POST', NOTE, {})).status, 400);
    assert.strictEqual((await ask('GET', NOTE)).data.content, 'mine');
});

test('a page from before versions saves as it did, but newer words it never saw go to a copy first', async (t) => {
    const { ask, pads } = await start(t);
    const names = async () => (await pads()).map((p) => p.name), old = async (content) => assert.strictEqual((await ask('POST', NOTE, { content })).status, 200);
    const text = async (id) => (await ask('GET', `/api/notes/${id}`, undefined, { 'X-Pad-Versions': '1' })).data;
    await ask('GET', NOTE);
    for (const content of ['Recipes', 'cake', 'tea']) await old(content);   // its own saves follow on each other
    assert.deepStrictEqual(await names(), ['Default Notepad', 'Recipes', 'Jobs']);
    const { version: base } = await text('1790000000001');
    await ask('POST', NOTE, { content: 'tea and milk', base });
    await old('tea, bread');
    assert.deepStrictEqual(await names(), ['Default Notepad', 'Recipes', 'Jobs', 'Recipes (copy)']);
    assert.strictEqual((await text('1790000000001')).content, 'tea, bread');
    assert.strictEqual((await text((await pads())[3].id)).content, 'tea and milk');
    // Nothing is replaced when the newer words are all in it.
    await ask('POST', NOTE, { content: 'tea', base: (await text('1790000000001')).version });
    await old('tea and cake');
    assert.strictEqual((await pads()).length, 4);
});

test('a deleted pad does not come back under its number', async (t) => {
    const { ask, pads, data } = await start(t);
    const { data: { version: base } } = await ask('GET', NOTE);
    await ask('DELETE', '/api/notepads/1790000000001');
    assert.strictEqual((await ask('POST', NOTE, { content: 'more', base })).status, 410);
    assert.strictEqual((await ask('GET', NOTE)).status, 404);
    assert.deepStrictEqual((await pads()).map((p) => p.name), ['Default Notepad', 'Jobs']);
    // Nor for a page from before versions.
    assert.strictEqual((await ask('POST', NOTE, { content: 'more' })).status, 410);
    assert.ok(!fs.existsSync(path.join(data, '1790000000001.txt')));
    assert.strictEqual((await pads()).length, 2);
});

test('changes to the list at the same moment all land', async (t) => {
    const { ask, pads } = await start(t);
    await ask('GET', NOTE);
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
    // Also when the pad that file would be is known under another name.
    await ask('PUT', '/api/notepads/Dropped', { name: 'Archive' });
    fs.writeFileSync(path.join(data, 'Dropped.txt'), 'a second one');
    const again = (await ask('POST', '/api/notepads', { name: 'Dropped', content: 'new' })).data;
    assert.strictEqual(again.name, 'Dropped-2');
    assert.strictEqual((await ask('PUT', '/api/notepads/1790000000002', { name: 'Dropped' })).data.name, 'Dropped-3');
    assert.strictEqual((await ask('GET', '/api/notes/1790000000002')).data.content, 'Jobs text');
    assert.strictEqual(fs.readFileSync(path.join(data, 'Dropped.txt'), 'utf8'), 'a second one');
    // Names that make the same file name must not share a file.
    await ask('PUT', '/api/notepads/1790000000001', { name: 'a/b' });
    assert.strictEqual((await ask('PUT', '/api/notepads/1790000000002', { name: 'a:b' })).data.name, 'a:b-1');
    assert.strictEqual((await ask('GET', NOTE)).data.content, 'Recipes text');
});

test('a name too long for a file is kept whole, and two that begin alike stay two pads', async (t) => {
    const { ask, pads, data } = await start(t);
    const long = '\u{1F9C1} Ideas / plans '.repeat(60), names = [`${long}one`, `${long}two`], ids = [];
    for (const name of names) {
        const made = await ask('POST', '/api/notepads', { name, content: `words of ${name.slice(-3)}` });
        assert.deepStrictEqual([made.status, made.data?.name], [200, name]);
        ids.push(made.data.id);
    }
    assert.strictEqual((await ask('PUT', '/api/notepads/1790000000001', { name: `${long}three` })).data.name, `${long}three`);
    assert.strictEqual((await ask('PUT', '/api/notepads/1790000000002', { name: names[0] })).data.name, `${names[0]}-1`, 'the same name twice');
    const texts = async () => Promise.all([...ids, '1790000000001', '1790000000002'].map(async (id) => (await ask('GET', `/api/notes/${id}`)).data.content));
    assert.deepStrictEqual(await texts(), ['words of one', 'words of two', 'Recipes text', 'Jobs text']);
    assert.strictEqual((await pads()).length, 5, 'no file is taken for a pad of its own');
    const files = fs.readdirSync(data).filter((file) => file.endsWith('.txt'));
    assert.strictEqual(files.length, 5);
    for (const file of files) assert.ok(Buffer.byteLength(file) <= 255 && !file.includes('\uFFFD'), file);
    await ask('PUT', `/api/notepads/${ids[0]}`, { name: 'Short' });
    await ask('DELETE', `/api/notepads/${ids[1]}`);
    assert.strictEqual(fs.readFileSync(path.join(data, 'Short.txt'), 'utf8'), 'words of one');
    assert.strictEqual((await pads()).length, 4);
    // The longest name that always fitted keeps its file.
    const fits = 'x'.repeat(251);
    fs.writeFileSync(path.join(data, `${fits}.txt`), 'by hand');
    assert.strictEqual((await pads())[4].name, fits);
    assert.strictEqual((await ask('GET', `/api/notes/${fits}`)).data.content, 'by hand');
});

test('a search finds what was saved just before it', async (t) => {
    const { ask, data } = await start(t);
    for (let i = 0; i < 40; i++) fs.writeFileSync(path.join(data, `More ${i}.txt`), 'filler '.repeat(20000)); // so that reading takes a moment
    const finds = async (word) => (await ask('GET', `/api/search?query=${word}`)).data.results.some((r) => r.id === '1790000000001');
    let { data: { version: base } } = await ask('GET', NOTE);
    for (const word of ['zucchini', 'quinoa']) {
        base = (await ask('POST', NOTE, { content: word, base })).data.version;
        assert.ok(await finds(word), word);
    }
    assert.ok(!await finds('zucchini'));
    await ask('DELETE', '/api/notepads/1790000000001');
    assert.ok(!await finds('quinoa'));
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

test('live typing goes to the other pages once, a repeat is only answered, and none of it is logged', async (t) => {
    const { socket, log } = await start(t);
    const [a, b] = [await socket(), await socket()], op = { id: 5, type: 'insert', position: 0, text: 'secretword' };
    const send = (operation) => a.tell({ type: 'operation', operation, notepadId: 'default', userId: 'a' });
    b.tell({ type: 'cursor', userId: 'b', notepadId: 'default', position: 0 });
    send(op); send(op);
    send({ ...op, type: 'delete' }); send(op);      // undo and redo keep the id
    a.tell('{ "text": "secretword" oops');
    const of = (page, type) => page.heard.filter((m) => m.type === type);
    for (let i = 0; i < 200 && !(of(a, 'ack').length === 4 && /message error/.test(log())); i++) await new Promise((r) => setTimeout(r, 10));
    assert.strictEqual(of(a, 'ack').length, 4);
    assert.deepStrictEqual(of(b, 'operation').map((m) => m.operation.type), ['insert', 'delete', 'insert']);
    assert.match(log(), /WebSocket message error/);
    assert.doesNotMatch(log(), /secretword/);
});

test('live updates ask for the PIN when there is one', async (t) => {
    const { ask, socket } = await start(t, undefined, { DUMBPAD_PIN: '4321' });
    assert.strictEqual((await ask('GET', '/api/notepads')).status, 401);
    await assert.rejects(socket(), /401/);
    await assert.rejects(socket({ headers: { Cookie: 'dumbpad_auth=1234' } }), /401/);
    await socket({ headers: { Cookie: 'theme=dark; dumbpad_auth=4321' } });
});

test('only pages of its own addresses may save or follow live typing; scripts, links and the health check still work', async (t) => {
    const mine = 'https://scratch.example', second = 'https://scratch.second', evil = 'https://evil.example';
    for (const [ALLOWED_ORIGINS, allowed, refused] of [
        [`${mine}, ${second}/, not a website`, [mine, second], [evil, 'null', `${mine}.evil.example`, 'http://scratch.example']],
        ['', [mine], [second, evil, 'null']],
    ]) {
        const { ask, socket, pads, log } = await start(t, undefined, { ALLOWED_ORIGINS, BASE_URL: `${mine}/`, NODE_ENV: 'production' });
        const save = (Origin) => ask('POST', NOTE, { content: `from ${Origin}` }, Origin && { Origin });
        for (const Origin of refused) {
            await assert.rejects(socket({ headers: { Origin } }), /403/, Origin);
            for (const [method, url] of [['POST', NOTE], ['POST', '/api/notepads'], ['PUT', '/api/notepads/1790000000001'], ['DELETE', '/api/notepads/1790000000001']]) {
                assert.strictEqual((await ask(method, url, { content: 'x', name: 'x' }, { Origin })).status, 403, `${method} ${Origin}`);
            }
        }
        // A form on another website needs no permission from the browser to be sent
        assert.strictEqual((await ask('POST', '/api/notepads', undefined, { Origin: evil, 'Content-Type': 'application/x-www-form-urlencoded' })).status, 403);
        assert.deepStrictEqual([(await pads()).length, (await ask('GET', NOTE)).data.content], [3, 'Recipes text']);
        for (const Origin of [...allowed, undefined]) {
            await socket(Origin && { headers: { Origin } });
            assert.strictEqual((await save(Origin)).status, 200, String(Origin));
        }
        // The health check opens the page by its loopback address; a link on another website names that one as the referrer
        for (const headers of [{}, { Referer: `${evil}/` }]) assert.strictEqual((await ask('GET', '/', undefined, headers)).status, 200);
        assert.strictEqual(/ALLOWED_ORIGINS is not set: only pages from https:\/\/scratch\.example /.test(log()), !ALLOWED_ORIGINS);
        assert.strictEqual(/Ignoring an address that is not a website.*: not a website/.test(log()), !!ALLOWED_ORIGINS);
    }
});

test('a stop at any point of a rename leaves one pad with its text', async (t) => {
    const hook = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'scratch-stop-')), 'stop.js');
    t.after(() => fs.rmSync(path.dirname(hook), { recursive: true }));
    // Every step of a rename ends with one move of a file. This stops the server right before the nth.
    fs.writeFileSync(hook, `const fs = require('fs').promises, move = fs.rename; let step = 0;
        fs.rename = (from, to) => {
            if (step || to.endsWith('.renaming.json')) step++;
            if (step === Number(process.env.STOP_AT)) process.kill(process.pid, 'SIGKILL');
            return move(from, to);
        };`);
    const seen = [];
    for (let step = 1; step <= 4; step++) {
        const first = await start(t, undefined, { NODE_OPTIONS: `--require ${hook}`, STOP_AT: step });
        const renamed = await first.ask('PUT', '/api/notepads/1790000000001', { name: 'New name' }).catch(() => null);
        if (renamed) { seen.push('answered'); break; }
        if (first.app.signalCode === null) await once(first.app, 'exit');
        const { ask, pads, data } = await start(t, undefined, {}, first.data);
        const list = await pads();
        assert.deepStrictEqual([list.length, list[1].id, (await ask('GET', NOTE)).data.content], [3, '1790000000001', 'Recipes text'], `stopped before step ${step}`);
        assert.ok(!fs.existsSync(path.join(data, '.renaming.json')));
        seen.push(list[1].name);
    }
    assert.deepStrictEqual(seen, ['Recipes', 'Recipes', 'New name', 'answered']);
});

test('a note about a rename never joins a file that was put in the folder by hand', async (t) => {
    const { data, stop } = await start(t);
    await stop(); // Or it takes the note away while the folder is copied
    fs.writeFileSync(path.join(data, 'By hand.txt'), 'hand');
    for (const note of [{ id: '1790000000001', from: 'Recipes.txt', name: 'By hand' }, { id: 'gone', from: 'x.txt', name: 'By hand' }, 'damaged']) {
        fs.writeFileSync(path.join(data, '.renaming.json'), JSON.stringify(note).slice(0, note === 'damaged' ? 4 : undefined));
        const next = await start(t, undefined, {}, data);
        assert.deepStrictEqual((await next.pads()).map((p) => p.name).sort(), ['By hand', 'Default Notepad', 'Jobs', 'Recipes']);
        assert.strictEqual((await next.ask('GET', NOTE)).data.content, 'Recipes text');
    }
});

test('a note about a rename that holds something else is said in the log and removed', async (t) => {
    const { data, stop } = await start(t);
    await stop(); // Or it would take the note itself
    for (const note of ['null', '7', '"text"', '[]', '{}', '{"id":"1790000000001","from":"Recipes.txt","name":7}', '{"id":"179']) {
        fs.writeFileSync(path.join(data, '.renaming.json'), note);
        const next = await start(t, undefined, {}, data);
        assert.deepStrictEqual((await next.pads()).map((p) => p.name), ['Default Notepad', 'Recipes', 'Jobs'], note);
        assert.ok(!fs.existsSync(path.join(next.data, '.renaming.json')), note);
        const said = /note about the last rename is damaged/;
        for (let i = 0; i < 200 && !said.test(next.log()); i++) await new Promise((r) => setTimeout(r, 10));   // the log comes by its own way
        assert.match(next.log(), said, note);
    }
});

test('names that differ only in capitals never share a file, and a pad may change its own', async (t) => {
    const { ask, pads, data } = await start(t);
    const text = async (id) => (await ask('GET', `/api/notes/${id}`)).data.content;
    const made = (await ask('POST', '/api/notepads', { name: 'recipes', content: 'another' })).data;
    assert.strictEqual(made.name, 'recipes-1');
    assert.strictEqual((await ask('PUT', '/api/notepads/1790000000002', { name: 'RECIPES' })).data.name, 'RECIPES-2');
    assert.strictEqual((await ask('PUT', '/api/notepads/1790000000001', { name: 'recipes' })).data.name, 'recipes');
    assert.deepStrictEqual([await text('1790000000001'), await text('1790000000002'), await text(made.id)], ['Recipes text', 'Jobs text', 'another']);
    // Accents are written in two ways, which some disks do not tell apart either
    assert.strictEqual((await ask('POST', '/api/notepads', { name: 'Caf\u00e9' })).data.name, 'Caf\u00e9');
    assert.strictEqual((await ask('POST', '/api/notepads', { name: 'cafe\u0301' })).data.name, 'cafe\u0301-1');
    assert.strictEqual((await pads()).length, 6, 'no file is taken for a pad of its own');
    assert.ok(fs.readdirSync(data).includes('recipes.txt'));

    // The same file put back by hand in other capitals: still that pad where the disk sees one file, else a pad beside it
    fs.renameSync(path.join(data, 'recipes.txt'), path.join(data, 'Recipes.txt'));
    const oneFile = fs.existsSync(path.join(data, 'recipes.txt'));
    fs.writeFileSync(path.join(data, 'Recipes-3.txt'), 'by hand');
    const now = await pads(), names = now.map((p) => p.name.toLowerCase());
    assert.strictEqual(now.length, oneFile ? 7 : 8);
    assert.strictEqual(new Set(names).size, names.length, names.join());
    assert.strictEqual(await text('Recipes-3'), 'by hand');
    assert.strictEqual(await text(oneFile ? '1790000000001' : 'Recipes'), 'Recipes text');
});

test('a pad is never left without a name', async (t) => {
    const { ask, pads } = await start(t);
    for (const body of [{ name: '' }, { name: ' \n ' }, { name: 7 }, { name: null }, {}, undefined]) {
        assert.strictEqual((await ask('PUT', '/api/notepads/1790000000001', body)).status, 400, JSON.stringify(body));
    }
    assert.deepStrictEqual((await pads()).map((p) => p.name), ['Default Notepad', 'Recipes', 'Jobs']);
    assert.strictEqual((await ask('PUT', '/api/notepads/1790000000001', { name: ' Dinner ' })).data.name, 'Dinner');
});

test('the note about a rename goes with the rename, and a delete ends a rename that was cut short', async (t) => {
    const hook = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'scratch-fail-')), 'fail.js');
    t.after(() => fs.rmSync(path.dirname(hook), { recursive: true }));
    // The disk refuses these files, once each, from the first rename on.
    fs.writeFileSync(hook, `const fs = require('fs').promises, move = fs.rename, no = new Set(process.env.REFUSE.split(',')); let on = false;
        fs.rename = async (from, to) => {
            const name = require('path').basename(to);
            if (name === '.renaming.json') on = true;
            if (on && no.delete(name)) throw new Error('no room');
            return move(from, to);
        };`);
    for (const [REFUSE, status, noted] of [['', 200, false], ['New name.txt', 500, false], ['notepads.json', 500, false], ['notepads.json,Recipes.txt', 500, true]]) {
        const { ask, pads, data } = await start(t, undefined, { NODE_OPTIONS: `--require ${hook}`, REFUSE });
        assert.strictEqual((await ask('PUT', '/api/notepads/1790000000001', { name: 'New name' })).status, status, REFUSE);
        if (!noted) assert.ok(!fs.existsSync(path.join(data, '.renaming.json')), REFUSE);
        assert.strictEqual((await ask('DELETE', '/api/notepads/1790000000001')).status, 200, REFUSE);
        assert.deepStrictEqual((await pads()).map((p) => p.name), ['Default Notepad', 'Jobs'], REFUSE);
        assert.deepStrictEqual(fs.readdirSync(data).filter((f) => /Recipes|New name|renaming/.test(f)), [], REFUSE);
    }
});

test('only /api speaks to other websites: the files the page keeps are the same for everyone', async (t) => {
    const mine = 'https://scratch.example', second = 'https://scratch.second';
    const { ask } = await start(t, undefined, { ALLOWED_ORIGINS: second, BASE_URL: mine, NODE_ENV: 'production' });
    for (const url of ['/', '/app.js', '/Assets/kit.css', '/js/marked/marked.esm.js', '/asset-manifest.json', '/service-worker.js']) {
        const { status, headers } = await ask('GET', url, undefined, { Origin: second });
        assert.strictEqual(status, 200, url);
        assert.doesNotMatch(headers.get('vary') || '', /origin/i, url);
        assert.strictEqual(headers.get('access-control-allow-origin'), null, url);
    }
    assert.strictEqual((await ask('GET', '/api/config', undefined, { Origin: second })).headers.get('access-control-allow-origin'), second);
});
