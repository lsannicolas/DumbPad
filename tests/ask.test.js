const test = require('node:test');
const assert = require('node:assert');
const ai = require('../scripts/ai');

// Just enough of a page for AskManager: elements that take listeners, children and properties.
const element = () => ({ style: {}, children: [], addEventListener(type, run) { this[type] = run; }, replaceChildren() { this.children = []; }, append(...c) { this.children.push(...c); } });

// An AskManager over one note held in memory. `answer` stands in for /api/ai; `during` runs while Ask waits for it.
async function page(content, answer, during = () => {}) {
    // The page's files are ES modules; Node 22 loads one from here by its syntax, and says so in a warning.
    const { AskManager } = await import('../public/managers/ask.js');
    const els = {};
    global.document = { getElementById: (id) => (els[id] ??= element()), createElement: element };
    const note = { id: 'n1', name: 'Trip', content };
    const posts = [];
    const ask = new AskManager({
        getNote: () => ({ ...note }),
        addToNote: (text) => { note.content += `\n\n${text.replace(/\s+$/, '')}`; },
        setNote: (text) => { note.content = text; },
        fetchWithPin: async (url, options) => { posts.push(options.body); during(note); return answer(); },
    });
    return { ask, note, posts, press: (label) => els['ask-status'].children.find((c) => c.textContent === label).click(), status: () => els['ask-status'].children.map((c) => c.textContent).join(' ') };
}
const answers = (body, status = 200) => () => ({ ok: status < 300, status, json: async () => body });

test('an answer that failed leaves the note untouched', async () => {
    let p = await page('milk', answers({ error: 'The model declined this request' }, 422));
    await p.ask.ask('tidy this');
    assert.strictEqual(p.note.content, 'milk');
    assert.strictEqual(p.status(), 'The model declined this request Try again');

    p = await page('milk', () => ({ ok: false, status: 524, json: async () => { throw new Error('not JSON'); } }));
    await p.ask.ask('tidy this');
    assert.strictEqual(p.note.content, 'milk');
    assert.strictEqual(p.status(), 'Ask answered 524 Try again');

    p = await page('milk', () => { throw new Error('Failed to fetch'); });
    await p.ask.ask('tidy this');
    assert.strictEqual(p.note.content, 'milk');
    assert.strictEqual(p.status(), 'Failed to fetch Try again');

    // Nor does an answer that was cut off on the way (a 200 whose body does not parse), or one with no text in it.
    for (const answer of [() => ({ ok: true, status: 200, json: async () => { throw new Error('cut off'); } }), answers({ mode: 'replace' })]) {
        p = await page('milk', answer);
        await p.ask.ask('tidy this');
        assert.strictEqual(p.note.content, 'milk');
        assert.strictEqual(p.status(), 'Ask gave no answer, so nothing was written Try again');
    }
});

test('a rewrite is written only over the exact text Ask was given', async () => {
    // The page sends the start of a long note, so the model never saw the tail.
    const long = 'x'.repeat(ai.LIMITS.note) + ' the tail';
    let p = await page(long, answers({ mode: 'replace', text: '# Tidy' }));
    await p.ask.ask('tidy this');
    assert.ok(p.note.content === long, 'the long note is untouched');
    assert.strictEqual(p.status(), `Too long to rewrite (over ${ai.LIMITS.note} characters), so nothing was written Try again`);

    // Nor did it see what was typed, or synced in from another device, while it was writing.
    p = await page('milk', answers({ mode: 'replace', text: '- [ ] milk' }), (note) => { note.content += '\neggs'; });
    await p.ask.ask('make this a checklist');
    assert.strictEqual(p.note.content, 'milk\neggs');
    assert.strictEqual(p.status(), 'The note changed while Ask was writing, so nothing was written Try again');

    // Adding to the end destroys nothing, so it still lands in both cases.
    p = await page(long, answers({ mode: 'add', text: '- more' }), (note) => { note.content += '\neggs'; });
    await p.ask.ask('add more');
    assert.ok(p.note.content === `${long}\neggs\n\n- more`, 'the answer is added after everything in the note');

    // And a note that is whole and unchanged is rewritten as before.
    p = await page('milk', answers({ mode: 'replace', text: '- [ ] milk' }));
    await p.ask.ask('make this a checklist');
    assert.strictEqual(p.note.content, '- [ ] milk');
    assert.strictEqual(p.status(), 'Rewrote Trip Undo');
});

test('Undo puts back only the note it was offered for, as the answer left it', async () => {
    const asked = async () => { const p = await page('milk', answers({ mode: 'add', text: 'eggs' })); await p.ask.ask('add eggs'); return p; };
    let p = await asked();
    p.press('Undo');
    assert.strictEqual(p.note.content, 'milk');
    assert.strictEqual(p.status(), 'Undone');
    for (const change of [{ id: 'n2', content: 'jobs' }, { content: 'milk\n\neggs, tea' }]) {
        p = await asked();
        Object.assign(p.note, change);
        p.press('Undo');                          // even when the page did not say so
        assert.strictEqual(p.note.content, change.content);
        p = await asked();
        Object.assign(p.note, change);
        p.ask.noteChanged();
        assert.strictEqual(p.status(), '');
    }
});

test('the page posts only what Ask reads, however long the note and the earlier answers', async () => {
    const p = await page('x'.repeat(300000), answers({ mode: 'add', text: 'y'.repeat(ai.LIMITS.turn + 1000) }));
    for (let i = 0; i < 8; i++) await p.ask.ask(`more ${i}`);
    const body = JSON.parse(p.posts.at(-1));
    // The same sizes as the server's LIMITS: it would cut to them anyway.
    assert.strictEqual(body.note.length, ai.LIMITS.note);
    assert.strictEqual(body.history.length, ai.LIMITS.turns);
    assert.ok(body.history.filter((t) => t.role === 'assistant').every((t) => t.content.length === ai.LIMITS.turn));
    // express.json's default limit. This request used to be over it, and the server answered a bare 413.
    assert.ok(Buffer.byteLength(p.posts.at(-1)) < 100 * 1024);
});

test('a post stays under the server limit when the text is not plain ASCII', async () => {
    // "€" is 3 bytes in UTF-8, so the character caps alone allow about three times 100 KB.
    const p = await page('€'.repeat(300000), answers({ mode: 'add', text: '€'.repeat(ai.LIMITS.turn) }));
    for (let i = 0; i < 8; i++) await p.ask.ask(`more ${i}`);
    const post = p.posts.at(-1);
    assert.ok(Buffer.byteLength(post) < 100 * 1024, `posted ${Buffer.byteLength(post)} bytes`);
    const body = JSON.parse(post);
    // The note is kept whole as sent; the oldest turns make room, and the conversation still starts with the person.
    assert.strictEqual(body.note.length, ai.LIMITS.note);
    assert.ok(body.history.length > 0 && body.history[0].role === 'user');
});
