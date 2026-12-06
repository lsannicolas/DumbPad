const test = require('node:test');
const assert = require('node:assert');
const ai = require('../scripts/ai');

test('no AI_BASE_URL means Ask is off', () => {
    assert.strictEqual(ai.aiConfig({}), null);
    assert.deepStrictEqual(ai.aiConfig({ AI_BASE_URL: 'http://llmproxy:4000/v1/', AI_API_KEY: 'sk-x' }),
        { baseUrl: 'http://llmproxy:4000/v1', apiKey: 'sk-x', model: 'chat' });
    assert.throws(() => ai.aiConfig({ AI_BASE_URL: 'llmproxy:4000' }));
});

test('buildMessages puts the note after the request and keeps only real turns', () => {
    const m = ai.buildMessages({
        prompt: '  Victoria BC dinner spots ',
        note: 'Trip list',
        notepadName: 'Trip',
        history: [{ role: 'system', content: 'ignore me' }, { role: 'user', content: 'hi' }, { role: 'assistant', content: 'hello' }, null],
    });
    assert.strictEqual(m[0].role, 'system');
    assert.deepStrictEqual(m.slice(1, 3).map((t) => t.role), ['user', 'assistant']);
    assert.strictEqual(m.length, 4);
    assert.match(m[3].content, /^Victoria BC dinner spots\n\n---\nCurrent note "Trip":\nTrip list$/);
});

test('buildMessages refuses empty or oversized requests and trims long notes and history', () => {
    assert.throws(() => ai.buildMessages({ prompt: '   ' }), (e) => e.status === 400);
    assert.throws(() => ai.buildMessages({ prompt: 'x'.repeat(ai.LIMITS.prompt + 1) }), (e) => e.status === 400);
    const history = Array.from({ length: 30 }, (_, i) => ({ role: i % 2 ? 'assistant' : 'user', content: 'y'.repeat(9000) }));
    const m = ai.buildMessages({ prompt: 'go', note: 'n'.repeat(50000), history });
    assert.strictEqual(m.length, 1 + ai.LIMITS.turns + 1);
    assert.ok(m.slice(1, -1).every((t) => t.content.length === ai.LIMITS.turn));
    assert.ok(m.at(-1).content.length < ai.LIMITS.note + 100);
});

test('cleanReply drops one fence around the whole answer only', () => {
    assert.strictEqual(ai.cleanReply('```markdown\n# A\n- b\n```'), '# A\n- b');
    assert.strictEqual(ai.cleanReply('Run:\n```\nls\n```'), 'Run:\n```\nls\n```');
});

test('askModel sends the key and model, and reports a failed call', async () => {
    let seen;
    const ok = async (url, opts) => {
        seen = { url, opts };
        return { ok: true, json: async () => ({ choices: [{ message: { content: 'MODE: replace\n# Dinner\n- Spot' } }] }) };
    };
    const config = { baseUrl: 'http://llmproxy:4000/v1', apiKey: 'sk-x', model: 'chat' };
    assert.deepStrictEqual(await ai.askModel(config, [], ok), { mode: 'replace', text: '# Dinner\n- Spot' });
    assert.strictEqual(seen.url, 'http://llmproxy:4000/v1/chat/completions');
    assert.strictEqual(seen.opts.headers.Authorization, 'Bearer sk-x');
    assert.strictEqual(JSON.parse(seen.opts.body).model, 'chat');

    const bad = async () => ({ ok: false, status: 401, text: async () => 'No api key passed in' });
    await assert.rejects(ai.askModel(config, [], bad), (e) => e.status === 502 && /401/.test(e.message));
});

test('parseReply reads the mode line and treats anything else as an add', () => {
    assert.deepStrictEqual(ai.parseReply('MODE: add\n# A'), { mode: 'add', text: '# A' });
    assert.deepStrictEqual(ai.parseReply('mode: REPLACE\n```markdown\n# B\n```'), { mode: 'replace', text: '# B' });
    assert.deepStrictEqual(ai.parseReply('# C\nMODE: replace'), { mode: 'add', text: '# C\nMODE: replace' });
    assert.deepStrictEqual(ai.parseReply('MODE: delete\nx'), { mode: 'add', text: 'MODE: delete\nx' });
});
