const test = require('node:test');
const assert = require('node:assert');

const plain = (map) => ({
    get length() { return map.size; }, key: (i) => [...map.keys()][i], getItem: (k) => map.get(k) ?? null,
    setItem: (k, v) => map.set(k, v), removeItem: (k) => map.delete(k),
});
const until = async (what) => { for (let i = 0; i < 300 && !what(); i++) await new Promise((r) => setTimeout(r, 10)); assert.ok(what(), `never: ${what}`); };

// The server's side of a save (tests/pads.test.js holds the real one to it): a version for each text, 409 when it moved on.
function server(pads) {
    const s = { pads, posts: [], down: false, status: 0, loseAnswer: false };
    s.ask = async (method, url, body) => {
        await null;
        if (s.down) return { status: s.status, data: null };
        s.posts.push([url, body]);
        const id = url.split('/')[3];
        let answer;
        if (!id) {
            pads[body.id] ??= body.content;
            answer = { status: 200, data: { id: body.id, name: body.name, content: pads[body.id], version: pads[body.id] } };
        } else if (!(id in pads)) answer = { status: 410, data: {} };
        else if (pads[id] !== body.content && pads[id] !== body.base) answer = { status: 409, data: { content: pads[id], version: pads[id] } };
        else { pads[id] = body.content; answer = { status: 200, data: { success: true, version: body.content } }; }
        if (s.loseAnswer) { s.loseAnswer = false; return { status: 0, data: null }; }
        return answer;
    };
    return s;
}
async function page(s, { store = new Map(), name = 'p1', keep = () => true } = {}) {
    const { PadSaver } = await import('../public/managers/pad-saver.js');
    const news = [], note = (what) => (...args) => { news.push([what, ...args.map((a) => a?.name ?? a)]); };
    const saver = new PadSaver({ ask: s.ask, storage: plain(store), page: name, on: {
        state() {}, busy: () => false, text: note('text'), saved: note('saved'), failed: note('failed'), joined: note('joined'),
        left: note('left'), moved: note('moved'), full: note('full'), gone: (d) => { note('gone')(d); return keep(); },
    } });
    return { saver, news, store, said: (what) => news.filter(([w]) => w === what), open: (id) => saver.open(id, { content: s.pads[id], version: s.pads[id] }) };
}

test('words go to the pad they were typed in, whichever pad is open by then', async () => {
    const s = server({ a: 'Recipes', b: 'Jobs' }), p = await page(s);
    p.open('a'); p.saver.typed('a', 'A', 'Recipes, limes');
    p.open('b');
    await until(() => !p.saver.any());
    assert.deepStrictEqual(s.pads, { a: 'Recipes, limes', b: 'Jobs' });
    assert.strictEqual(p.store.size, 0);
});

test('words typed offline wait for their pad, over a change of pad and a reload', async () => {
    const s = server({ a: 'Recipes', b: 'Jobs' }), p = await page(s);
    p.open('a'); s.down = true;
    p.saver.typed('a', 'A', 'Recipes, limes'); p.saver.flush();
    await until(() => p.said('failed').length);
    assert.strictEqual(p.saver.state('a'), 'error');
    p.open('b');
    assert.strictEqual(p.saver.failing()[0].id, 'a');
    p.saver.drafts.forEach((d) => clearTimeout(d.timer));   // the page is closed

    s.down = false;
    const later = await page(s, { store: p.store, name: 'p2' });
    later.saver.restore();
    assert.strictEqual(later.open('a'), 'Recipes, limes');
    await until(() => !later.saver.any());
    assert.deepStrictEqual(s.pads, { a: 'Recipes, limes', b: 'Jobs' });
    assert.strictEqual(p.store.size, 0);
});

test('two pages that stored words for one pad both have them sent', async () => {
    const s = server({ a: 'list' }), store = new Map();
    s.down = true;
    for (const [name, text] of [['p1', 'list\nmilk'], ['p2', 'list\neggs']]) {
        const p = await page(s, { store, name });
        p.open('a'); p.saver.typed('a', 'A', text); p.saver.flush();
        await until(() => p.said('failed').length);
        p.saver.drafts.forEach((d) => clearTimeout(d.timer));
    }
    assert.strictEqual(store.size, 2);
    s.down = false;
    const p = await page(s, { store, name: 'p3' });
    p.saver.restore(); p.saver.retry();
    await until(() => !p.saver.any());
    assert.deepStrictEqual(s.pads.a.split('\n').sort(), ['eggs', 'list', 'milk']);
    assert.strictEqual(store.size, 0);
});

test('a pad changed on another device keeps both, and says so', async () => {
    const s = server({ a: 'list' }), p = await page(s);
    p.open('a'); s.pads.a = 'list\nmilk';
    p.saver.typed('a', 'A', 'list\neggs');
    await until(() => !p.saver.any());
    assert.strictEqual(s.pads.a, 'list\nmilk\neggs');
    assert.deepStrictEqual(p.said('text'), [['text', 'a', 'list\nmilk\neggs']]);
    assert.strictEqual(p.said('joined').length, 1);
});

test('the same words changed in two ways: the newer pad stays and mine get a pad of their own', async () => {
    const s = server({ a: 'dinner at six' }), p = await page(s);
    p.open('a'); s.pads.a = 'dinner at eight';
    p.saver.typed('a', 'A', 'dinner at seven');
    await until(() => !p.saver.any());
    assert.strictEqual(s.pads.a, 'dinner at eight');
    const [, , copy] = p.said('moved')[0];
    assert.strictEqual(copy, 'A (copy)');
    assert.deepStrictEqual(Object.values(s.pads), ['dinner at eight', 'dinner at seven']);
});

test('a save whose answer was lost is not taken for a change from elsewhere', async () => {
    const s = server({ a: 'one' }), p = await page(s);
    p.open('a'); s.loseAnswer = true;
    p.saver.typed('a', 'A', 'one two'); p.saver.flush();
    await until(() => p.said('failed').length);
    p.saver.typed('a', 'A', 'one three');
    await until(() => !p.saver.any());
    assert.deepStrictEqual(s.pads, { a: 'one three' });
    assert.strictEqual(p.said('joined').length, 0);
});

test('a deleted pad: the words move to one new pad when asked, and are let go when not', async () => {
    let s = server({ a: 'one' }), p = await page(s, { keep: () => s.loseAnswer = true });   // even when the answer to making it is lost
    p.open('a'); delete s.pads.a;
    p.saver.typed('a', 'A', 'one two');
    await until(() => p.said('gone').length);
    await until(() => !p.saver.any());
    assert.deepStrictEqual(Object.values(s.pads), ['one two']);
    assert.strictEqual(p.said('gone').length, 1);

    s = server({ a: 'one' }); p = await page(s, { keep: () => false });
    p.open('a'); delete s.pads.a;
    p.saver.typed('a', 'A', 'one two');
    await until(() => p.said('left').length);
    assert.deepStrictEqual(s.pads, {});
    assert.strictEqual(p.saver.any(), false);
});

test('a pad that is too long says so once and is not sent over and over', async () => {
    const s = server({ a: 'one' }), p = await page(s);
    p.open('a'); s.down = true; s.status = 413;
    p.saver.typed('a', 'A', 'one two'); p.saver.flush();
    await until(() => p.said('failed').length);
    assert.deepStrictEqual(p.said('failed'), [['failed', 'A', true]]);
    p.saver.retry();
    assert.strictEqual(p.saver.state('a'), 'error');
    s.down = false;
    p.saver.typed('a', 'A', 'two');
    await until(() => !p.saver.any());
    assert.strictEqual(s.pads.a, 'two');
});

test('a page takes the newest words another page has stored, and leaves words it has not read', async () => {
    const s = server({ a: 'list' }), store = new Map(), open = [];
    s.down = true;
    for (const [name, text] of [['p1', 'list\nfish'], ['p2', 'list\nbread']]) {
        const p = await page(s, { store, name });
        p.open('a'); p.saver.typed('a', 'A', text); p.saver.flush();
        await until(() => p.said('failed').length);
        open.push(p);
    }
    const p = await page(s, { store, name: 'p3' });
    p.saver.restore();
    open[1].saver.typed('a', 'A', 'list\nbread\ncarrots'); open[1].saver.flush();
    open[0].saver.typed('a', 'A', 'list\nfish\nsalt'); open[0].saver.flush();   // p3 has read this one already
    for (const { saver } of open) saver.drafts.forEach((d) => clearTimeout(d.timer));
    s.down = false;
    p.saver.retry();
    await until(() => !p.saver.any());
    assert.deepStrictEqual(s.pads.a.split('\n').sort(), ['bread', 'carrots', 'fish', 'list']);
    assert.deepStrictEqual([...store.values()].map((d) => JSON.parse(d).text), ['list\nfish\nsalt']);
});

test('a new pad made for kept words is not written over when its answer was lost and it changed since', async () => {
    const s = server({ a: 'one' }), p = await page(s, { keep: () => s.loseAnswer = true });
    p.open('a'); delete s.pads.a;
    p.saver.typed('a', 'A', 'one two');
    await until(() => p.said('failed').length);
    const [id] = Object.keys(s.pads);
    s.pads[id] = 'one two\nfrom elsewhere';
    p.saver.typed('a', 'A', 'one two three');
    p.saver.retry();
    await until(() => !p.saver.any());
    assert.deepStrictEqual(s.pads, { [id]: 'one two three\nfrom elsewhere' });
});

test('no room in the browser is said once, and the words still go to the server', async () => {
    const s = server({ a: 'one' }), p = await page(s);
    p.saver.storage = { ...plain(p.store), setItem() { throw new Error('full'); } };
    p.open('a'); s.down = true;
    p.saver.typed('a', 'A', 'one two'); p.saver.flush();
    await until(() => p.said('failed').length);
    p.saver.typed('a', 'A', 'one two three'); p.saver.flush();
    assert.strictEqual(p.said('full').length, 1);
    s.down = false;
    p.saver.retry();
    await until(() => !p.saver.any());
    assert.strictEqual(s.pads.a, 'one two three');
});

test('an answer that cannot be read is a failed save, tried again', async () => {
    const s = server({ a: 'one' }), p = await page(s);
    p.open('a'); s.down = true; s.status = 409;
    p.saver.typed('a', 'A', 'one two'); p.saver.flush();
    await until(() => p.said('failed').length);
    assert.strictEqual(p.saver.state('a'), 'error');
    s.down = false; s.pads.a = 'zero one';
    p.saver.retry();
    await until(() => !p.saver.any());
    assert.strictEqual(s.pads.a, 'zero one two');
});

test('typing after live words from another device saves only what was typed here', async () => {
    const s = server({ a: 'list' }), p = await page(s), q = await page(s, { name: 'p2' });
    p.open('a'); q.open('a');
    q.saver.typed('a', 'A', 'list\negg', 5000);
    p.saver.heard('a', 'list\negg');            // seen here before it is saved
    p.saver.typed('a', 'A', 'list, milk\negg');
    await until(() => !p.saver.any());
    assert.strictEqual(s.pads.a, 'list, milk');
    assert.strictEqual(p.said('joined').length, 0);
    q.saver.typed('a', 'A', 'list\neggs');
    await until(() => !q.saver.any());
    assert.strictEqual(s.pads.a, 'list, milk\neggs');

    // Letters added to a word its own device has not saved: nothing to join them to, so the whole word is kept.
    p.open('a');
    p.saver.heard('a', 'list, milk\neggs\nbre');
    p.saver.typed('a', 'A', 'list, milk\neggs\nbread');
    await until(() => !p.saver.any());
    assert.strictEqual(s.pads.a, 'list, milk\neggs\nbread');
    assert.strictEqual(p.said('moved').length, 0);
});

test('joining two versions loses no words', async () => {
    const { merge } = await import('../public/managers/merge.js');
    assert.strictEqual(merge('a b c d', 'a X c d', 'a b c Y'), 'a X c Y');
    assert.strictEqual(merge('a\nb\nc\n', 'a\nc\n', 'a\nb\nc\nd\n'), 'a\nc\nd\n');
    assert.strictEqual(merge('list\n', 'list\neggs', 'list\nmilk'), 'list\nmilk\neggs');
    assert.strictEqual(merge('cat', 'hat', 'cut'), null);
    // Both in one place: each word stays whole, and what both added is there once.
    for (const [base, mine, theirs, joined] of [
        ['list', 'list\ncar', 'list\ncarrots', 'list\ncarrots\ncar'], ['', 'tea', 'eat', 'eat\ntea'], ['x', 'x hello', 'x hel', 'x hel hello'],
        ['list', 'list\neggs\nbread', 'list\neggs\napples', 'list\neggs\napples\nbread'], ['list', 'list\nmilk\neggs', 'list\neggs\nmilk', 'list\neggs\nmilk'],
        ['list', 'list, milk', 'list\neggs', 'list, milk\neggs'], ['cat dog', 'buy cat dog', ' dog', 'buy dog'], ['b', 'oranges b', 'apples b', 'apples oranges b'],
    ]) assert.strictEqual(merge(base, mine, theirs), joined);
    // Taken out on one side and changed on the other: the change stays.
    assert.strictEqual(merge('- call Anna\n- shop', '- shop', '- call Anna at two\n- shop'), '- call Anna at two\n- shop');
    assert.strictEqual(merge('keep this', '', 'keep this one'), 'keep this one');
    assert.strictEqual(merge('a\nb\nc\nd', 'd', 'a\nb, too\nc\nd'), 'b, too\nd');
    // Two versions of the first words in an empty pad: no telling, so mine goes to a copy.
    assert.strictEqual(merge('', 'buy eggs', 'eggs and milk'), null);
});

test('whatever two people do to a pad, no word they added is lost and a shared one is there once', async () => {
    const { merge } = await import('../public/managers/merge.js');
    let seed = 7, joined = 0, rounds = 6000;
    const rand = (n) => { seed = (Math.imul(1664525, seed) + 1013904223) >>> 0; return (seed >>> 8) % n; };
    const known = ['cook', 'salt', 'boat', 'milk', 'tea', 'tea', '-', 'car'];
    for (let round = 0; round < rounds; round++) {
        let next = 0;
        const fresh = (who) => `${who}${next++}`;
        const pad = Array.from({ length: rand(6) }, () => Array.from({ length: rand(5) }, () => known[rand(known.length)]));
        const change = (lines, who, times) => {
            for (let i = 0; i < times; i++) {
                const line = lines[rand(lines.length)], what = rand(5);
                if (what === 0 || !line) lines.splice(rand(lines.length + 1), 0, Array.from({ length: 1 + rand(3) }, () => fresh(who)));
                else if (what === 1) line.splice(rand(line.length + 1), 0, fresh(who));
                else if (what === 2 && line.length) line[rand(line.length)] = fresh(who);
                else if (what === 3) line.splice(rand(line.length + 1), 1);
                else lines.splice(lines.indexOf(line), 1);
            }
        };
        const space = () => [' ', '  ', '\t'][rand(3)];
        const text = (lines) => lines.map((l) => l[0] === 'both' ? 'both' : l.join(space())).join('\n'), base = text(pad);
        const [mine, theirs] = [structuredClone(pad), structuredClone(pad)];
        change(mine, 'm', rand(4)); change(theirs, 't', rand(4));
        // The same new line on both sides, at the end of the pad
        if (rand(2)) for (const side of [mine, theirs]) side.push(['both']);
        const [m, t] = [text(mine), text(theirs)], one = merge(base, m, t), other = merge(base, t, m);
        if (base.trim()) {
            const gap = space(), changed = base.replace(/\S+/, 'new');
            assert.strictEqual(merge(base, gap + base, changed), gap + changed);
        }
        assert.strictEqual(merge(base, m, m), m);
        assert.strictEqual(merge(base, m, base), m);
        assert.strictEqual(merge(base, base, m), m);
        const words = (s) => s.split(/\s+/).filter(Boolean).sort(), said = JSON.stringify({ base, m, t, one, other });
        assert.deepStrictEqual(one === null ? null : words(one), other === null ? null : words(other), said);
        if (one === null) continue;
        joined++;
        for (const word of new Set([...words(m), ...words(t)].filter((w) => /^([mt]\d+|both)$/.test(w)))) {
            assert.strictEqual(words(one).filter((w) => w === word).length, 1, `${word} in ${said}`);
        }
    }
    assert.ok(joined > rounds * 0.7, `only ${joined} of ${rounds} joined`);
});

test('the very first keystroke is in local storage before the save timer runs', async () => {
    const s = server({ a: 'list' }), p = await page(s);
    p.open('a');
    p.saver.typed('a', 'A', 'list 🥕', 5000);
    clearTimeout(p.saver.drafts.get('a').timer);

    const recovered = await page(s, { store: p.store, name: 'reloaded' });
    recovered.saver.restore();
    assert.strictEqual(recovered.open('a'), 'list 🥕');
    await until(() => !recovered.saver.any());
    assert.strictEqual(s.pads.a, 'list 🥕');
});

test('a success response with no version leaves the latest words recoverable', async () => {
    const s = server({ a: 'list' });
    s.ask = async () => ({ status: 200, data: { success: true } });
    const p = await page(s);
    p.open('a');
    p.saver.typed('a', 'A', 'list with eggs');
    p.saver.flush();
    await until(() => p.saver.state('a') !== 'saving');
    assert.strictEqual(p.saver.state('a'), 'error');
    assert.strictEqual(p.store.size, 1);
    clearTimeout(p.saver.drafts.get('a').timer);
});

test('a reload remembers a save that may have landed before newer typing', async () => {
    const s = server({ a: 'one' }), p = await page(s);
    p.open('a');
    s.loseAnswer = true;
    p.saver.typed('a', 'A', 'one two');
    p.saver.flush();
    await until(() => p.said('failed').length);
    p.saver.typed('a', 'A', 'one three', 5000);
    clearTimeout(p.saver.drafts.get('a').timer);

    const recovered = await page(s, { store: p.store, name: 'reloaded' });
    recovered.saver.restore();
    recovered.saver.retry();
    await until(() => !recovered.saver.any());
    assert.deepStrictEqual(s.pads, { a: 'one three' });
});

function waiting() {
    return new Map(['important words', 'other words'].map((text, i) => [
        `dumbpad_unsaved:old${i}:a`, JSON.stringify({ id: 'a', name: 'Notes', text, base: { text: 'base', version: 'base' } }),
    ]));
}

test('a waiting draft never replaces the words in a newly made copy', async () => {
    const s = server({ a: 'conflict' }), p = await page(s, { store: waiting() });
    let id = 'a', editor;
    p.saver.on.text = (pad, text) => { if (id === pad) editor = text; };
    p.saver.on.moved = (from, pad) => { if (id === from) id = pad.id; };
    await p.saver.restore();
    editor = p.open('a');
    await until(() => !p.saver.any());
    p.saver.typed(id, 'Copy', editor + '!');
    p.saver.flush();
    await until(() => !p.saver.any());
    assert.strictEqual(s.pads[id], 'important words!');
    assert.ok(Object.values(s.pads).includes('other words'));
});

test('deleting a pad here also discards its waiting drafts without asking to restore it', async () => {
    const s = server({}), p = await page(s, { store: waiting() });
    await p.saver.restore();
    p.saver.forget('a');
    await until(() => !p.saver.any());
    assert.deepStrictEqual(s.posts, []);
    assert.strictEqual(p.store.size, 0);
});

test('a late reply to a recovery prompt cannot undo a local delete', async () => {
    let answer;
    const s = server({}), p = await page(s, { store: waiting(), keep: () => new Promise((resolve) => { answer = resolve; }) });
    await p.saver.restore();
    p.saver.retry();
    const pending = p.saver.settled('a');
    await until(() => answer);
    p.saver.forget('a');
    answer(true);
    await pending;
    assert.deepStrictEqual(s.pads, {});
    assert.strictEqual(p.saver.any(), false);
});

test('a live page keeps its unfinished word to itself, a closed one leaves its draft', async () => {
    const held = new Set(), locks = {
        request(name, options, run) {
            if (held.has(name)) return Promise.resolve(run(null));
            held.add(name);
            return run({ name });
        },
    };
    const s = server({ a: 'hello' }), store = new Map();
    const p = await page(s, { store }), q = await page(s, { store, name: 'p2' });
    await p.saver.restore({ locks });
    p.open('a');
    p.saver.typed('a', 'A', 'hello wor');
    clearTimeout(p.saver.drafts.get('a').timer);
    await q.saver.restore({ locks });
    q.saver.retry();
    await until(() => !q.saver.any());
    p.saver.typed('a', 'A', 'hello world');
    p.saver.flush();
    await until(() => !p.saver.any());
    assert.strictEqual(s.pads.a, 'hello world');
    assert.strictEqual(s.posts.length, 1);

    p.saver.typed('a', 'A', 'hello world!');
    clearTimeout(p.saver.drafts.get('a').timer);
    held.clear();
    const later = await page(s, { store, name: 'p3' });
    await later.saver.restore({ locks });
    assert.strictEqual(later.open('a'), 'hello world!');
    await until(() => !later.saver.any());
});

test('without Web Locks a tab asks its neighbors before taking their drafts', async (t) => {
    class Channel extends BroadcastChannel {
        constructor(name) {
            super(name);
            t.after(() => this.close());
        }
    }
    const s = server({ a: 'hello' }), store = new Map();
    const p = await page(s, { store }), q = await page(s, { store, name: 'p2' });
    await p.saver.restore({ Channel });
    p.open('a');
    p.saver.typed('a', 'A', 'hello wor');
    clearTimeout(p.saver.drafts.get('a').timer);
    await q.saver.restore({ Channel });
    assert.strictEqual(q.saver.any(), false);
});

test('a lost answer stays recognizable through several offline attempts and a reload', async () => {
    const s = server({ a: 'list' }), p = await page(s);
    p.open('a');
    s.loseAnswer = true;
    for (const text of ['list\nmilk', 'list\nmilk\neggs', 'list\nmilk\neggs\nbread']) {
        p.saver.typed('a', 'A', text);
        p.saver.retry();
        await p.saver.settled('a');
        s.down = true;
    }
    const latest = 'list\noat milk\neggs\nbread';
    p.saver.typed('a', 'A', latest);
    clearTimeout(p.saver.drafts.get('a').timer);
    const later = await page(s, { store: p.store, name: 'p2' });
    s.down = false;
    await later.saver.restore();
    later.saver.retry();
    await until(() => !later.saver.any());
    assert.deepStrictEqual(s.pads, { a: latest });
});

test('a draft over half the quota can still be edited and recovered again', async () => {
    const big = 'a'.repeat(550), store = new Map([['dumbpad_unsaved:old:a', JSON.stringify({ id: 'a', name: 'A', text: big })]]);
    const p = await page(server({}), { store });
    p.saver.storage.setItem = (key, value) => {
        const next = new Map(store).set(key, value);
        if ([...next.values()].join('').length > 1000) throw new Error('full');
        store.set(key, value);
    };
    await p.saver.restore();
    p.saver.typed('a', 'A', big + ' new');
    clearTimeout(p.saver.drafts.get('a').timer);
    assert.deepStrictEqual([...store.values()].map((v) => JSON.parse(v).text), [big + ' new']);
    assert.strictEqual(p.said('full').length, 0);
});

test('storing a small draft does not reset the space warning for a large one', async () => {
    const p = await page(server({ a: 'a', b: 'b' }));
    p.saver.storage.setItem = (k, v) => { if (k.endsWith(':a')) throw new Error('full'); p.store.set(k, v); };
    for (const id of ['a', 'b', 'a']) {
        p.open(id);
        p.saver.typed(id, id, 'edit');
        clearTimeout(p.saver.drafts.get(id).timer);
    }
    assert.strictEqual(p.said('full').length, 1);
});

test('large edits share a storage write and leaving flushes even during a send', async () => {
    const big = 'a'.repeat(1024 * 1024), p = await page(server({ a: big }));
    let writes = 0;
    p.saver.storage.setItem = (k, v) => { writes++; p.store.set(k, v); };
    p.saver.open('a', { content: big, version: 'v0' });
    p.saver.typed('a', 'A', big + '1');
    p.saver.flush();
    for (let i = 2; i <= 10; i++) p.saver.typed('a', 'A', big + i);
    p.saver.flush();
    const raw = [...p.store.values()][0];
    assert.ok(writes <= 3, `${writes} writes`);
    assert.ok(raw.length < big.length * 2 + 500);
    assert.ok(JSON.parse(raw).text.endsWith('10'));
    await until(() => !p.saver.any());
});

test('a draft follows its new name even with different capitalization', async () => {
    const p = await page(server({ a: 'one' }));
    p.open('a');
    p.saver.typed('a', 'Recipes', 'two');
    p.saver.typed('a', 'Dinner', 'three');
    clearTimeout(p.saver.drafts.get('a').timer);
    assert.strictEqual(p.saver.recovered('dinner', false)?.text, 'three');
    assert.strictEqual(p.saver.recovered('Recipes', false), undefined);
});

test('spacing follows a word through edits on either side', async () => {
    const { merge } = await import('../public/managers/merge.js');
    for (const [base, mine, theirs, expected] of [
        ['hello world', '\thello world', 'hello earth', '\thello earth'],
        ['a b c', 'a  b c', 'a b C', 'a  b C'],
        ['a b', 'a b  ', 'a B', 'a B  '],
        ['a b c', 'A  b c', 'a B c', 'A  B c'],
        ['x', '  a', 'a c', '  a c'],
        ['  x', 'a', '  a c', 'a c'],
        ['a b', 'a\nb', 'a B', 'a\nB'],
        ['a\nb', 'a\n\nb', 'a\nB', 'a\n\nB'],
    ]) {
        assert.strictEqual(merge(base, mine, theirs), expected);
        assert.strictEqual(merge(base, theirs, mine), expected);
    }
    assert.ok(['a  b', 'a   b'].includes(merge('a b', 'a  b', 'a   b')));
    assert.ok(['A  b X', 'A   b X'].includes(merge('a b c', 'a  b X', 'A   b c')));
    assert.ok(['a b  ', 'a b   '].includes(merge('a b', 'a b  ', 'a b   ')));
});
