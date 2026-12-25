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
async function page(s, { store = new Map(), name = 'p1', keep = true } = {}) {
    const { PadSaver } = await import('../public/managers/pad-saver.js');
    const news = [], note = (what) => (...args) => { news.push([what, ...args.map((a) => a?.name ?? a)]); };
    const saver = new PadSaver({ ask: s.ask, storage: plain(store), page: name, on: {
        state() {}, busy: () => false, text: note('text'), saved: note('saved'), failed: note('failed'), joined: note('joined'),
        left: note('left'), moved: note('moved'), gone: (d) => { note('gone')(d); return keep; },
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
    let s = server({ a: 'one' }), p = await page(s);
    p.open('a'); delete s.pads.a;
    p.saver.typed('a', 'A', 'one two');
    await until(() => p.said('gone').length);
    s.loseAnswer = true;   // even when the answer to making it is lost
    await until(() => !p.saver.any());
    assert.deepStrictEqual(Object.values(s.pads), ['one two']);
    assert.strictEqual(p.said('gone').length, 1);

    s = server({ a: 'one' }); p = await page(s, { keep: false });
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

test('joining two versions loses no words', async () => {
    const { merge } = await import('../public/managers/merge.js');
    assert.strictEqual(merge('a b c d', 'a X c d', 'a b c Y'), 'a X c Y');
    assert.strictEqual(merge('x', 'x hello', 'x hel'), 'x hello');          // live typing: the other device saved a moment earlier
    assert.strictEqual(merge('a\nb\nc\n', 'a\nc\n', 'a\nb\nc\nd\n'), 'a\nc\nd\n');
    assert.strictEqual(merge('list\n', 'list\neggs', 'list\nmilk'), 'list\nmilk\neggs');
    assert.strictEqual(merge('cat', 'hat', 'cut'), null);
    assert.strictEqual(merge('', 'xAxA', 'AAx', true), 'xAxA');             // both typing in one spot, letters arriving live
    assert.strictEqual(merge('', 'eggs', 'ge'), 'ge\neggs');                // the same letters, but never heard live
    assert.strictEqual(merge('keep this', '', 'keep this one'), null);
});
