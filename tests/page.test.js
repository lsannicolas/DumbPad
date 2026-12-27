const test = require('node:test');
const assert = require('node:assert');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

// The page's own script, run on just enough of a page: elements that keep values, classes and listeners.
const ROOT = path.join(__dirname, '..');
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (what) => { for (let i = 0; i < 300 && !what(); i++) await wait(10); assert.ok(what(), `never: ${what}`); };

function element() {
    const classes = new Set(), listeners = {}, kids = [];
    const el = {
        value: '', textContent: '', dataset: {}, style: { setProperty() {} }, options: [], attributes: {}, selectionStart: 0, selectionEnd: 0,
        classList: { add: (c) => classes.add(c), remove: (c) => classes.delete(c), contains: (c) => classes.has(c), toggle() {} },
        addEventListener: (type, run) => (listeners[type] ??= []).push(run), removeEventListener() {},
        fire: (type, more) => Promise.all((listeners[type] || []).map((run) => run({ target: el, preventDefault() {}, ...more }))),
        setAttribute: (k, v) => { el.attributes[k] = v; }, getAttribute: (k) => el.attributes[k] ?? null, removeAttribute() {},
        querySelector: () => null, querySelectorAll: () => [], appendChild: (c) => kids.push(c), append: (...c) => kids.push(...c), remove() {}, removeChild() {},
        replaceChildren: (...c) => { el.options = c; }, setSelectionRange() {}, focus() {}, show() {}, close() {}, get kids() { return kids; },
    };
    return el;
}

let pages = 0;
async function open(hold = null, { drafts = [], url = '', old = false } = {}) {
    const pads = [{ id: 'default', name: 'Default', text: 'first' }, { id: 'b', name: 'Recipes', text: 'cake' }], fails = new Set(), els = {};
    const page = { pads, fails, hold, offline: drafts.length > 0, el: (id) => (els[id] ??= element()), said: () => page.el('toast-container').kids.map((k) => k.textContent) };
    const reply = (status, data) => ({ ok: status < 300, status, json: async () => data });
    const fetch = async (url, { method = 'GET', body } = {}) => {
        const [, , kind, id] = url.split(/[/?]/), pad = pads.find((p) => p.id === id), sent = body && JSON.parse(body);
        if (kind === 'search') { page.searched = pads.map((p) => p.text); return reply(200, { results: [] }); }
        if (kind === 'config') return reply(500, { error: 'not in this test' });
        if (method === 'GET' && id) await page.hold;
        await wait(5);
        if (page.offline) return reply(0, null);
        if (fails.has(`${method} ${kind}`)) return reply(500, { error: 'Something went wrong' });
        if (kind === 'notes' && method === 'GET') return reply(200, { content: pad.text, version: pad.text });
        if (kind === 'notes') { pad.text = sent.content; return reply(200, { success: true, version: pad.text }); }
        if (method === 'GET') return reply(200, { notepads_list: pads.map(({ id, name }) => ({ id, name })), note_history: 'default' });
        if (method === 'DELETE') { pads.splice(pads.indexOf(pad), 1); return reply(200, { success: true }); }
        if (method === 'PUT') { pad.name = sent.name; return reply(200, { id, name: sent.name }); }
        const made = { id: `new${pads.length}`, name: `Notepad ${pads.length}`, text: '' };
        pads.push(made);
        return reply(200, { id: made.id, name: made.name });
    };
    const select = page.el('notepad-selector');
    Object.defineProperty(select, 'selectedIndex', { get: () => select.options.findIndex((o) => o.value === select.value), set: (i) => { select.value = select.options[i]?.value ?? ''; } });
    let start;
    page.store = new Map(drafts.map((d) => [`dumbpad_unsaved:old:${d.id}`, JSON.stringify(d)]));
    const store = {
        getItem: (k) => page.store.get(k) ?? null, setItem: (k, v) => page.store.set(k, v), removeItem: (k) => page.store.delete(k),
        key: (i) => [...page.store.keys()][i], get length() { return page.store.size; },
    };
    const events = element();
    page.fire = events.fire;
    const page_ = {
        document: { getElementById: (id) => old && id === 'pad-status' ? null : page.el(id), querySelectorAll: () => [], querySelector: () => null, createElement: element, addEventListener: (type, run) => { if (type === 'DOMContentLoaded') start = run; },
            activeElement: null, body: element(), head: element(), documentElement: element(), visibilityState: 'visible' },
        window: globalThis, location: new URL('http://scratch.example/' + url), history: { pushState() {} }, matchMedia: () => ({ matches: true }), getComputedStyle: () => ({}),
        addEventListener: events.addEventListener, localStorage: store, sessionStorage: store, fetch, WebSocket: class { static OPEN = 1; readyState = 0; sent = []; constructor() { page.ws = this; } send(m) { this.sent.push(JSON.parse(m)); } }, navigator: { userAgent: '', onLine: true, locks: { request: (name, options, run) => run({ name }) } },
        Option: class { constructor(text, value) { this.text = this.textContent = text; this.value = value; } },
    };
    for (const [name, value] of Object.entries(page_)) Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
    await import(`${pathToFileURL(path.join(ROOT, 'public/app.js')).href}?page=${++pages}`);
    await start();
    page.editor = page.el('editor');
    if (!hold && !page.offline) await until(() => page.editor.value === 'first');
    page.type = (text) => { page.editor.value = text; return page.editor.fire('input', { inputType: 'insertText', data: text.at(-1) }); };
    page.pick = (id) => { select.value = id; return select.fire('change'); };
    page.text = (id) => pads.find((p) => p.id === id).text;
    return page;
}

test('a pad that does not load leaves the open pad, its name and its words in place', async () => {
    const p = await open();
    p.fails.add('GET notes');
    await p.pick('b');
    assert.strictEqual(p.editor.value, 'first');
    assert.strictEqual(p.el('notepad-selector').value, 'default');
    assert.ok(p.said().includes('Could not open "Recipes". Check your connection and try again.'));
    await p.type('first, more');
    await until(() => p.text('default') === 'first, more');
    assert.strictEqual(p.text('b'), 'cake');
});

test('words typed while the next pad loads, or just before, stay in the pad on screen', async () => {
    const p = await open();
    let ready;
    p.hold = new Promise((r) => { ready = r; });
    await p.type('first, before');
    const picked = p.pick('b');
    await wait(20);
    await p.type('first, before and during');
    ready();
    await picked;
    assert.strictEqual(p.editor.value, 'cake');
    await wait(400);
    assert.deepStrictEqual([p.text('default'), p.text('b')], ['first, before and during', 'cake']);
});

test('a new pad or a new name that failed says so and changes nothing', async () => {
    const p = await open();
    p.fails.add('POST notepads').add('PUT notepads');
    await p.el('new-notepad').fire('click');
    assert.deepStrictEqual([p.editor.value, p.el('notepad-selector').value, p.pads.length], ['first', 'default', 2]);
    await p.el('rename-notepad').fire('click');
    p.el('rename-input').value = 'Dinner';
    await p.el('rename-confirm').fire('click');
    assert.ok(p.el('rename-modal').classList.contains('visible'), 'the box stays open with the name in it');
    assert.deepStrictEqual(p.said(), ['Could not make a new pad. Try again.', 'Not renamed. Try again, or try a shorter name.']);
    p.fails.clear();
    await wait(5);
    await p.el('rename-confirm').fire('click');
    assert.ok(!p.el('rename-modal').classList.contains('visible'));
    assert.strictEqual(p.pads[0].name, 'Dinner');
});

test('the Enter that opens a window does not submit it, a new one does', async () => {
    const p = await open(), shown = (id) => p.el(id).classList.contains('visible');
    const named = () => p.pads[0].name;
    for (const [button, field, box] of [['rename-notepad', 'rename-input', 'rename-modal'], ['settings-button', 'settings-remote-connection-messages', 'settings-modal']]) {
        await p.el(button).fire('click');
        p.el('rename-input').value = 'Dinner';
        await p.el(field).fire('keydown', { key: 'Enter', repeat: true });
        await p.el(field).fire('keydown', { key: 'Enter', isComposing: true });
        await p.el(field).fire('keyup', { key: 'Enter' });
        assert.ok(shown(box), `${box} stays open`);
        assert.deepStrictEqual([named(), p.said()], [button === 'rename-notepad' ? 'Default' : 'Dinner', button === 'rename-notepad' ? [] : ['Renamed notepad']]);
        await p.el(field).fire('keydown', { key: 'Enter' });
        assert.ok(!shown(box), `${box} is done`);
    }
    assert.deepStrictEqual([named(), p.said()], ['Dinner', ['Renamed notepad', 'Settings Saved']]);
});

test('two quick taps on New make one pad', async () => {
    const p = await open();
    const first = p.el('new-notepad').fire('click');
    await wait(70);
    await Promise.all([first, p.el('new-notepad').fire('click')]);
    assert.strictEqual(p.pads.length, 3);
    assert.strictEqual(p.el('notepad-selector').value, 'new2');
});

test('a box that asks about one pad never acts on another', async () => {
    const p = await open(), shown = (id) => p.el(id).classList.contains('visible');
    await p.pick('b');
    await p.el('delete-notepad').fire('click');
    assert.ok(shown('delete-modal'));
    await p.pick('default');
    assert.ok(!shown('delete-modal'));
    await p.el('delete-confirm').fire('click');
    assert.strictEqual(p.pads.length, 2);

    await p.pick('b');
    await p.el('rename-notepad').fire('click');
    let ready;
    p.hold = new Promise((r) => { ready = r; });
    const picked = p.pick('default');              // still on its way when the button is pressed
    p.el('rename-input').value = 'Dinner';
    await p.el('rename-confirm').fire('click');
    ready();
    await picked;
    assert.deepStrictEqual(p.pads.map((x) => x.name), ['Default', 'Dinner']);
});

test('live typing goes in only where the text is the same and nothing is unsent', async () => {
    const { OperationsManager, textMark } = await import('../public/managers/operations.js');
    const p = await open(), ops = new OperationsManager();
    const arrives = (operation) => p.ws.onmessage({ data: JSON.stringify({ type: 'operation', notepadId: 'default', userId: 'other', operation }) });
    const made = (before, after) => {
        let text = before;
        return ops.operationsBetween(before, after, 'other').map((op) => {
            const from = textMark(text);
            text = ops.applyOperation(op, text);
            return { ...op, before: from, after: textMark(text) };
        });
    };
    made('first', 'second word').forEach(arrives);
    assert.strictEqual(p.editor.value, 'second word');
    const late = made('second word', 'word');
    await p.type('second word, buy');
    late.forEach(arrives);                         // made before these words were typed
    assert.strictEqual(p.editor.value, 'second word, buy');
    await until(() => p.text('default') === 'second word, buy');
    await wait(50);
    late.forEach(arrives);                         // nothing unsent now, but it is another text
    arrives({ id: 1, type: 'delete', position: 0, text: 'second' });   // a page from before this does not say what it was made on
    assert.strictEqual(p.editor.value, 'second word, buy');

    // What this page sends says it, also for a paste over other words.
    p.ws.readyState = 1; p.ws.sent.length = 0;
    await p.editor.fire('input', { inputType: 'insertFromPaste', data: null, target: Object.assign(p.editor, { value: 'second try, buy' }) });
    const sent = p.ws.sent.filter((m) => m.type === 'operation').map((m) => m.operation);
    assert.deepStrictEqual(sent.map((o) => [o.type, o.position, o.text]), [['delete', 7, 'word'], ['insert', 7, 'try']]);
    assert.deepStrictEqual([sent[0].before, sent[0].after, sent[1].after], [textMark('second word, buy'), sent[1].before, textMark('second try, buy')]);
});

test('a pad picked while the first one is still opening stays open', async (t) => {
    const later = globalThis.setTimeout;
    globalThis.setTimeout = (run, ms, ...args) => later(run, ms === 5000 ? 50 : ms, ...args);   // the page's pause before it tries again
    t.after(() => { globalThis.setTimeout = later; });
    let ready;
    const p = await open(new Promise((r) => { ready = r; }));
    await until(() => p.el('notepad-selector').options.length === 2);
    await wait(10);
    const picked = p.pick('b');
    await wait(10);
    ready();
    await picked;
    assert.strictEqual(p.editor.value, 'cake');
    await wait(150);
    assert.strictEqual(p.editor.value, 'cake');
    assert.strictEqual(p.el('notepad-selector').value, 'b');
});

test('a search knows the words typed just before it', async () => {
    const p = await open();
    await p.type('first, then quinoa');
    await p.el('search-box').fire('input', { target: { value: 'quinoa' } });
    await p.type('first, then quinoa and rice');
    await wait(290);
    await p.type('first, then quinoa and more rice');       // its own save would only come after the search
    await until(() => p.searched);
    assert.strictEqual(p.searched[0], 'first, then quinoa and more rice');
});

test('a very long name is not put in the address', async () => {
    const p = await open(), shown = [];
    globalThis.history.pushState = (state, title, url) => shown.push(new URL(url).searchParams.get('id'));
    await p.pick('b');
    for (const name of ['Dinner', 'Long '.repeat(1000)]) {
        await p.el('rename-notepad').fire('click');
        p.el('rename-input').value = name;
        await p.el('rename-confirm').fire('click');
        assert.strictEqual(p.pads[1].name, name.trim());
        await wait(5);
    }
    assert.deepStrictEqual(shown.slice(-2), ['Dinner', 'b']);
});

test('an older cached page without the status line can still open a pad', async () => {
    const p = await open(null, { old: true });
    assert.strictEqual(p.editor.value, 'first');
});

test('the offline picker names the draft and reconnect keeps it open over server history', async () => {
    const p = await open(null, { drafts: [{ id: 'b', name: 'Recipes', text: 'pie' }] });
    await until(() => p.editor.value === 'pie');
    const picker = p.el('notepad-selector'), actions = ['rename-notepad', 'delete-notepad', 'copy-link', 'new-notepad'].map(p.el);
    const offline = [picker.value, picker.options[picker.selectedIndex]?.text, actions.every((b) => b.disabled), p.editor.readOnly];
    await wait(30);
    p.offline = false;
    await p.fire('online');
    await until(() => !p.editor.readOnly);
    assert.deepStrictEqual(offline, ['b', 'Recipes', true, true]);
    assert.deepStrictEqual([picker.value, p.editor.value], ['b', 'pie']);
    assert.ok(actions.every((b) => !b.disabled));
});

test('reconnecting from a named draft retries the other pads right away', async () => {
    const drafts = [{ id: 'b', name: 'Recipes', text: 'pie' }, { id: 'default', name: 'Default', text: 'other' }];
    const p = await open(null, { drafts, url: '?id=Recipes' });
    await until(() => p.editor.value === 'pie');
    await wait(30);
    p.offline = false;
    await p.fire('online');
    await until(() => !p.editor.readOnly);
    await wait(60);
    assert.deepStrictEqual(p.pads.map((pad) => pad.text), ['other', 'pie']);
});

test('a rename updates the stored draft without another keystroke', async () => {
    const p = await open();
    await p.type('new words');
    await p.el('rename-notepad').fire('click');
    p.el('rename-input').value = 'Dinner';
    await p.el('rename-confirm').fire('click');
    const key = [...p.store.keys()].find((k) => k.startsWith('dumbpad_unsaved:'));
    assert.strictEqual(JSON.parse(p.store.get(key)).name, 'Dinner');
});
