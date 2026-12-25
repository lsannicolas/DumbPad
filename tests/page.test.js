const test = require('node:test');
const assert = require('node:assert');
const path = require('node:path');
const { registerHooks } = require('node:module');
const { pathToFileURL } = require('node:url');

// The page's own script, run on just enough of a page: elements that keep values, classes and listeners.
const ROOT = path.join(__dirname, '..');
registerHooks({ resolve: (name, context, next) => next(name === '/js/marked/marked.esm.js' ? pathToFileURL(path.join(ROOT, 'node_modules/marked/lib/marked.esm.js')).href : name, context) });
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
        replaceChildren: (...c) => { el.options = c; }, setSelectionRange() {}, focus() {}, get kids() { return kids; },
    };
    return el;
}

let pages = 0;
async function open() {
    const pads = [{ id: 'default', name: 'Default', text: 'first' }, { id: 'b', name: 'Recipes', text: 'cake' }], fails = new Set(), els = {};
    const page = { pads, fails, hold: null, el: (id) => (els[id] ??= element()), said: () => page.el('toast-container').kids.map((k) => k.textContent) };
    const reply = (status, data) => ({ ok: status < 300, status, json: async () => data });
    const fetch = async (url, { method = 'GET', body } = {}) => {
        const [, , kind, id] = url.split('/'), pad = pads.find((p) => p.id === id), sent = body && JSON.parse(body);
        if (kind === 'config') return reply(500, { error: 'not in this test' });
        if (method === 'GET' && id) await page.hold;
        await wait(5);
        if (fails.has(`${method} ${kind}`)) return reply(500, { error: 'Something went wrong' });
        if (kind === 'notes' && method === 'GET') return reply(200, { content: pad.text, version: pad.text });
        if (kind === 'notes') { pad.text = sent.content; return reply(200, { success: true, version: pad.text }); }
        if (method === 'GET') return reply(200, { notepads_list: pads.map(({ id, name }) => ({ id, name })), note_history: 'default' });
        if (method === 'PUT') { pad.name = sent.name; return reply(200, { id, name: sent.name }); }
        const made = { id: `new${pads.length}`, name: `Notepad ${pads.length}`, text: '' };
        pads.push(made);
        return reply(200, { id: made.id, name: made.name });
    };
    const select = page.el('notepad-selector');
    Object.defineProperty(select, 'selectedIndex', { get: () => select.options.findIndex((o) => o.value === select.value), set: (i) => { select.value = select.options[i]?.value ?? ''; } });
    let start;
    const store = { getItem: () => null, setItem() {}, removeItem() {}, key: () => null, length: 0 };
    const page_ = {
        document: { getElementById: page.el, querySelectorAll: () => [], querySelector: () => null, createElement: element, addEventListener: (type, run) => { if (type === 'DOMContentLoaded') start = run; },
            body: element(), head: element(), documentElement: element(), visibilityState: 'visible' },
        window: globalThis, location: new URL('http://scratch.example/'), history: { pushState() {} }, matchMedia: () => ({ matches: true }), getComputedStyle: () => ({}),
        addEventListener() {}, localStorage: store, sessionStorage: store, fetch, WebSocket: class { static OPEN = 1; readyState = 0; }, navigator: { userAgent: '' },
        Option: class { constructor(text, value) { this.text = this.textContent = text; this.value = value; } },
    };
    for (const [name, value] of Object.entries(page_)) Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
    await import(`${pathToFileURL(path.join(ROOT, 'public/app.js')).href}?page=${++pages}`);
    await start();
    page.editor = page.el('editor');
    await until(() => page.editor.value === 'first');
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

test('two quick taps on New make one pad', async () => {
    const p = await open();
    const first = p.el('new-notepad').fire('click');
    await wait(70);
    await Promise.all([first, p.el('new-notepad').fire('click')]);
    assert.strictEqual(p.pads.length, 3);
    assert.strictEqual(p.el('notepad-selector').value, 'new2');
});
