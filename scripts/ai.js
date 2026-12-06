// Ask: the AI that writes into a note. The server calls an OpenAI-compatible chat endpoint (at home, the llmproxy
// service: AI_BASE_URL=http://llmproxy:4000/v1, model "chat"); the browser never sees the key. The model says whether
// its text adds to the note or replaces it; the page applies it at once and offers Undo.

const LIMITS = { prompt: 4000, note: 20000, turn: 8000, turns: 12, maxTokens: 2000, timeoutMs: 90000 };

const SYSTEM = [
    'You write notes for Scratch, a personal notepad. Your answer goes straight into the open note.',
    'Start with one line, MODE: add or MODE: replace, then the note text. Use add to put new text at the end of the',
    'note (a new list, notes on a topic, a draft). Use replace only when asked to change the note as a whole (tidy,',
    'reorganise, shorten, turn into a checklist, translate), and then write the complete new note.',
    'Write in Markdown: short headings, lists and plain sentences. No preamble ("Sure", "Here is"), no closing offer,',
    'and no code fence around the whole answer.',
    "The person's current note follows their request. Use it when they refer to it (\"tidy this\", \"add to my list\").",
    'Do not repeat the whole note back unless they ask you to rewrite it.',
    'You cannot browse the web. Places, prices and opening hours come from what you know and may be out of date, so',
    'when a note lists businesses, end it with one short line in italics saying to check hours before going.',
    'Make it as long as the request needs and no longer.',
].join(' ');

function aiConfig(env = process.env) {
    const baseUrl = (env.AI_BASE_URL || '').trim().replace(/\/+$/, '');
    if (!baseUrl) return null;
    if (!/^https?:\/\//.test(baseUrl)) throw new Error('AI_BASE_URL must start with http:// or https://');
    return { baseUrl, apiKey: (env.AI_API_KEY || '').trim(), model: (env.AI_MODEL || 'chat').trim() };
}

// Checks the browser's request and builds the model's messages. Throws an Error with .status 400 on bad input.
function buildMessages(body) {
    const bad = (msg) => Object.assign(new Error(msg), { status: 400 });
    if (!body || typeof body !== 'object') throw bad('Expected a JSON body');
    const prompt = typeof body.prompt === 'string' ? body.prompt.trim() : '';
    if (!prompt) throw bad('Ask for something first');
    if (prompt.length > LIMITS.prompt) throw bad(`Keep the request under ${LIMITS.prompt} characters`);
    const note = typeof body.note === 'string' ? body.note.slice(0, LIMITS.note) : '';
    const name = typeof body.notepadName === 'string' ? body.notepadName.slice(0, 200) : 'Untitled';

    const history = Array.isArray(body.history) ? body.history : [];
    const turns = history
        .filter((t) => t && (t.role === 'user' || t.role === 'assistant') && typeof t.content === 'string' && t.content.trim())
        .slice(-LIMITS.turns)
        .map((t) => ({ role: t.role, content: t.content.slice(0, LIMITS.turn) }));

    const context = note.trim()
        ? `\n\n---\nCurrent note "${name}":\n${note}`
        : `\n\n---\nThe current note "${name}" is empty.`;
    return [{ role: 'system', content: SYSTEM }, ...turns, { role: 'user', content: prompt + context }];
}

// Strips one code fence wrapped around the whole reply, which models add despite being asked not to.
function cleanReply(text) {
    const t = String(text || '').trim();
    const m = t.match(/^```(?:markdown|md)?\n([\s\S]*?)\n```$/);
    return m ? m[1].trim() : t;
}

// Splits the model's first line, MODE: add|replace, from the text. Anything else is an add.
function parseReply(raw) {
    const t = String(raw || '').trim();
    const m = t.match(/^MODE:\s*(add|replace)\s*(?:\n|$)/i);
    return { mode: m ? m[1].toLowerCase() : 'add', text: cleanReply(m ? t.slice(m[0].length) : t) };
}

async function askModel(config, messages, fetchImpl = fetch) {
    const headers = { 'Content-Type': 'application/json' };
    if (config.apiKey) headers.Authorization = `Bearer ${config.apiKey}`;
    const res = await fetchImpl(`${config.baseUrl}/chat/completions`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ model: config.model, messages, max_tokens: LIMITS.maxTokens, temperature: 0.4 }),
        signal: AbortSignal.timeout(LIMITS.timeoutMs),
    });
    if (!res.ok) {
        const detail = (await res.text().catch(() => '')).slice(0, 300);
        throw Object.assign(new Error(`Model answered ${res.status}: ${detail}`), { status: 502 });
    }
    const data = await res.json();
    const reply = parseReply(data?.choices?.[0]?.message?.content);
    if (!reply.text) throw Object.assign(new Error('Model gave an empty answer'), { status: 502 });
    return reply;
}

module.exports = { LIMITS, SYSTEM, aiConfig, buildMessages, cleanReply, parseReply, askModel };
