const test = require('node:test');
const assert = require('node:assert');
const ai = require('../scripts/ai');

test('no ANTHROPIC_API_KEY means Ask is off', () => {
    assert.strictEqual(ai.aiConfig({}), null);
    const config = ai.aiConfig({ ANTHROPIC_API_KEY: 'sk-ant-test' });
    assert.strictEqual(config.model, 'claude-opus-5-5');
    assert.strictEqual(typeof config.client.beta.messages.create, 'function');
    assert.strictEqual(ai.aiConfig({ ANTHROPIC_API_KEY: 'k', AI_MODEL: 'claude-sonnet-5-5' }).model, 'claude-sonnet-5-5');
});

test('buildMessages puts the note after the request and keeps only real turns', () => {
    const { system, messages: m } = ai.buildMessages({
        prompt: '  Victoria BC dinner spots ',
        note: 'Trip list',
        notepadName: 'Trip',
        history: [{ role: 'assistant', content: 'stray' }, { role: 'system', content: 'ignore me' }, { role: 'user', content: 'hi' }, { role: 'assistant', content: 'hello' }, null],
    });
    assert.strictEqual(system, ai.SYSTEM);
    assert.deepStrictEqual(m.map((t) => t.role), ['user', 'assistant', 'user']);
    assert.match(m[2].content, /^Victoria BC dinner spots\n\n---\nCurrent note "Trip":\nTrip list$/);
});

test('buildMessages refuses empty or oversized requests and trims long notes and history', () => {
    assert.throws(() => ai.buildMessages({ prompt: '   ' }), (e) => e.status === 400);
    assert.throws(() => ai.buildMessages({ prompt: 'x'.repeat(ai.LIMITS.prompt + 1) }), (e) => e.status === 400);
    const history = Array.from({ length: 30 }, (_, i) => ({ role: i % 2 ? 'assistant' : 'user', content: 'y'.repeat(9000) }));
    const { messages: m } = ai.buildMessages({ prompt: 'go', note: 'n'.repeat(50000), history });
    assert.strictEqual(m.length, ai.LIMITS.turns + 1);
    assert.ok(m.slice(0, -1).every((t) => t.content.length === ai.LIMITS.turn));
    assert.ok(m.at(-1).content.length < ai.LIMITS.note + 100);
});

test('cleanReply drops one fence around the whole answer only', () => {
    assert.strictEqual(ai.cleanReply('```markdown\n# A\n- b\n```'), '# A\n- b');
    assert.strictEqual(ai.cleanReply('Run:\n```\nls\n```'), 'Run:\n```\nls\n```');
});

test('askModel sends one Messages call with fallbacks and reads the mode', async () => {
    let sent;
    const answer = (extra) => ({ client: { beta: { messages: { create: async (body) => { sent = body; return {
        stop_reason: 'end_turn', content: [{ type: 'thinking', thinking: '' }, { type: 'text', text: 'MODE: replace\n# Dinner\n- Spot' }], ...extra,
    }; } } } }, model: 'claude-opus-5-5' });
    const req = ai.buildMessages({ prompt: 'tidy', note: 'x' });
    assert.deepStrictEqual(await ai.askModel(answer(), req), { mode: 'replace', text: '# Dinner\n- Spot' });
    assert.strictEqual(sent.model, 'claude-opus-5-5');
    assert.strictEqual(sent.system, ai.SYSTEM);
    assert.deepStrictEqual(sent.betas, ['server-side-fallback-2026-07-01']);
    assert.strictEqual(sent.fallbacks, 'default');
    assert.strictEqual(sent.temperature, undefined);
    await assert.rejects(ai.askModel(answer({ stop_reason: 'refusal' }), req), (e) => e.status === 422);
    await assert.rejects(ai.askModel(answer({ stop_reason: 'max_tokens' }), req), (e) => e.status === 502);
});

test('parseReply reads the mode line and treats anything else as an add', () => {
    assert.deepStrictEqual(ai.parseReply('MODE: add\n# A'), { mode: 'add', text: '# A' });
    assert.deepStrictEqual(ai.parseReply('mode: REPLACE\n```markdown\n# B\n```'), { mode: 'replace', text: '# B' });
    assert.deepStrictEqual(ai.parseReply('# C\nMODE: replace'), { mode: 'add', text: '# C\nMODE: replace' });
    assert.deepStrictEqual(ai.parseReply('MODE: delete\nx'), { mode: 'add', text: 'MODE: delete\nx' });
});

test('GEMINI_API_KEY selects Google Gemini and prefers it over Anthropic', () => {
    const config = ai.aiConfig({ GEMINI_API_KEY: 'AIza-test-key', ANTHROPIC_API_KEY: 'sk-ant-test' });
    assert.strictEqual(config.provider, 'gemini');
    assert.strictEqual(config.model, 'gemini-4-hydrogen');
    assert.strictEqual(config.baseUrl, ai.GEMINI_API_BASE);
    assert.strictEqual(ai.aiConfig({ GEMINI_API_KEY: 'k', AI_MODEL: 'gemini-3.5-flash-lite' }).model, 'gemini-3.5-flash-lite');
});

test('askModel sends a chat-completions call to Gemini and reads the mode', async () => {
    let sentUrl;
    let sentOpts;
    const makeCfg = (resp, ok = true, status = 200) => ({
        provider: 'gemini',
        apiKey: 'AIza-test-key',
        baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
        model: 'gemini-4-hydrogen',
        fetch: async (url, opts) => {
            sentUrl = url;
            sentOpts = opts;
            return { ok, status, statusText: 'Err', json: async () => resp };
        },
    });
    const req = ai.buildMessages({ prompt: 'tidy', note: 'x' });
    const out = await ai.askModel(makeCfg({ choices: [{ finish_reason: 'stop', message: { content: 'MODE: replace\n# Clean' } }] }), req);
    assert.deepStrictEqual(out, { mode: 'replace', text: '# Clean' });
    assert.strictEqual(sentUrl, 'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions');
    assert.strictEqual(sentOpts.headers.Authorization, 'Bearer AIza-test-key');
    const body = JSON.parse(sentOpts.body);
    assert.strictEqual(body.model, 'gemini-4-hydrogen');
    assert.strictEqual(body.reasoning_effort, 'low');
    assert.strictEqual(body.messages[0].role, 'system');
    assert.strictEqual(body.messages[0].content, ai.SYSTEM);
    await assert.rejects(ai.askModel(makeCfg({ choices: [{ finish_reason: 'content_filter', message: { content: '' } }] }), req), (e) => e.status === 422);
    await assert.rejects(ai.askModel(makeCfg({ choices: [{ finish_reason: 'length', message: { content: 'cut' } }] }), req), (e) => e.status === 502);
    await assert.rejects(ai.askModel(makeCfg({ error: { message: 'quota exceeded' } }, false, 429), req), (e) => e.status === 502);
});

test('askModel refuses to rewrite a note the model saw only the start of', async () => {
    const anthropic = (text) => ({ client: { beta: { messages: { create: async () => ({ stop_reason: 'end_turn', content: [{ type: 'text', text }] }) } } }, model: 'claude-opus-5-5' });
    const gemini = (text) => ({ provider: 'gemini', apiKey: 'k', model: 'gemini-4-hydrogen', fetch: async () => ({ ok: true, status: 200, json: async () => ({ choices: [{ finish_reason: 'stop', message: { content: text } }] }) }) });
    const cut = ai.buildMessages({ prompt: 'tidy', note: 'n'.repeat(ai.LIMITS.note) + ' the tail' });
    const whole = ai.buildMessages({ prompt: 'tidy', note: 'n'.repeat(ai.LIMITS.note) });
    assert.ok(!cut.messages.at(-1).content.includes('the tail'));
    const refusal = `Too long to rewrite (over ${ai.LIMITS.note} characters), so nothing was written`;
    for (const config of [anthropic, gemini]) {
        await assert.rejects(ai.askModel(config('MODE: replace\n# Tidy'), cut), (e) => e.status === 422 && e.message === refusal);
        // Adding to the end destroys nothing, and a note seen whole can still be rewritten.
        assert.deepStrictEqual(await ai.askModel(config('MODE: add\n- more'), cut), { mode: 'add', text: '- more' });
        assert.deepStrictEqual(await ai.askModel(config('MODE: replace\n# Tidy'), whole), { mode: 'replace', text: '# Tidy' });
    }
});

test('one attempt per answer: a call that timed out is not made again', async () => {
    // Cloudflare gives up on the page's request at 100 seconds, so a second attempt would answer nobody.
    const { client } = ai.aiConfig({ ANTHROPIC_API_KEY: 'sk-ant-test' });
    assert.strictEqual(client.maxRetries, 0);
    assert.strictEqual(client.timeout, ai.LIMITS.timeoutMs);
    assert.ok(ai.LIMITS.timeoutMs < 100000);
    let calls = 0;
    const gemini = { provider: 'gemini', apiKey: 'k', model: 'gemini-4-hydrogen', fetch: async () => { calls++; throw Object.assign(new Error('timed out'), { name: 'TimeoutError' }); } };
    await assert.rejects(ai.askModel(gemini, ai.buildMessages({ prompt: 'go' })), (e) => e.name === 'TimeoutError');
    assert.strictEqual(calls, 1);
});
