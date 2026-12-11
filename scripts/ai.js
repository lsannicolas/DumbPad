// Ask: the AI that writes into a note. Prefers Google Gemini (GEMINI_API_KEY, default gemini-4-hydrogen, via Google's
// OpenAI-compatible endpoint) and falls back to Anthropic (ANTHROPIC_API_KEY, default claude-opus-5-5) when only that
// key is set; the browser never sees the key. The model says whether its text adds to the note or replaces it; the
// page applies it at once and offers Undo.
const Anthropic = require('@anthropic-ai/sdk');

const GEMINI_API_BASE = 'https://generativelanguage.googleapis.com/v1beta/openai';
// timeoutMs stays under Cloudflare's 100 seconds per answer.
const LIMITS = { prompt: 4000, note: 20000, turn: 8000, turns: 12, maxTokens: 16000, timeoutMs: 90000 };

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

// Ask is on when GEMINI_API_KEY or ANTHROPIC_API_KEY is set. Returns the client config, or null.
function aiConfig(env = process.env) {
    const geminiKey = (env.GEMINI_API_KEY || '').trim();
    if (geminiKey) {
        const baseUrl = (env.AI_BASE_URL || GEMINI_API_BASE).trim().replace(/\/+$/, '');
        return {
            provider: 'gemini',
            apiKey: geminiKey,
            baseUrl,
            model: (env.AI_MODEL || 'gemini-4-hydrogen').trim(),
            timeoutMs: LIMITS.timeoutMs,
        };
    }
    const apiKey = (env.ANTHROPIC_API_KEY || '').trim();
    if (!apiKey) return null;
    // No retries: the SDK would start a timed-out call again, and the answer would come after Cloudflare gave up.
    const client = new Anthropic({ apiKey, timeout: LIMITS.timeoutMs, maxRetries: 0 });
    return { provider: 'anthropic', client, model: (env.AI_MODEL || 'claude-opus-5-5').trim() };
}

// Checks the browser's request and builds { system, messages, noteCut }: noteCut says the note was too long for the
// model to be shown all of it. Throws an Error with .status 400 on bad input.
function buildMessages(body) {
    const bad = (msg) => Object.assign(new Error(msg), { status: 400 });
    if (!body || typeof body !== 'object') throw bad('Expected a JSON body');
    const prompt = typeof body.prompt === 'string' ? body.prompt.trim() : '';
    if (!prompt) throw bad('Ask for something first');
    if (prompt.length > LIMITS.prompt) throw bad(`Keep the request under ${LIMITS.prompt} characters`);
    const whole = typeof body.note === 'string' ? body.note : '';
    const note = whole.slice(0, LIMITS.note);
    const name = typeof body.notepadName === 'string' ? body.notepadName.slice(0, 200) : 'Untitled';

    const history = Array.isArray(body.history) ? body.history : [];
    const turns = history
        .filter((t) => t && (t.role === 'user' || t.role === 'assistant') && typeof t.content === 'string' && t.content.trim())
        .slice(-LIMITS.turns)
        .map((t) => ({ role: t.role, content: t.content.slice(0, LIMITS.turn) }));

    const context = note.trim()
        ? `\n\n---\nCurrent note "${name}":\n${note}`
        : `\n\n---\nThe current note "${name}" is empty.`;
    // The Messages API wants the conversation to start with the person and alternate; drop a leading answer.
    while (turns.length && turns[0].role !== 'user') turns.shift();
    return { system: SYSTEM, messages: [...turns, { role: 'user', content: prompt + context }], noteCut: whole.length > note.length };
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

// One chat-completions call to Google's OpenAI-compatible Gemini API.
async function askGemini(config, { system, messages }) {
    const fetchImpl = config.fetch || global.fetch;
    const url = `${(config.baseUrl || GEMINI_API_BASE).replace(/\/+$/, '')}/chat/completions`;
    let res;
    try {
        res = await fetchImpl(url, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                Authorization: `Bearer ${config.apiKey}`,
            },
            body: JSON.stringify({
                model: config.model,
                max_tokens: LIMITS.maxTokens,
                reasoning_effort: 'low',
                messages: [{ role: 'system', content: system }, ...messages],
            }),
            signal: AbortSignal.timeout(config.timeoutMs || LIMITS.timeoutMs),
        });
    } catch (err) {
        if (err && (err.name === 'TimeoutError' || err.name === 'AbortError')) {
            throw Object.assign(new Error('The model took too long'), { name: 'TimeoutError' });
        }
        throw err;
    }
    let data = null;
    try {
        data = await res.json();
    } catch (_) {
        data = null;
    }
    if (!res.ok) {
        const msg = (data && data.error && data.error.message) || res.statusText || 'request failed';
        throw Object.assign(new Error(`Gemini API answered ${res.status}: ${msg}`), { status: 502 });
    }
    const choice = data && Array.isArray(data.choices) ? data.choices[0] : null;
    if (!choice) throw Object.assign(new Error('Model gave an empty answer'), { status: 502 });
    if (choice.finish_reason === 'content_filter') throw Object.assign(new Error('The model declined this request'), { status: 422 });
    if (choice.finish_reason === 'length') throw Object.assign(new Error('The answer was too long'), { status: 502 });
    const text = choice.message && typeof choice.message.content === 'string' ? choice.message.content : '';
    const reply = parseReply(text);
    if (!reply.text) throw Object.assign(new Error('Model gave an empty answer'), { status: 502 });
    return reply;
}

// One answer for the page. A replace overwrites the whole note, so it is an error when the model was shown only the
// start of the note: the rest would be lost. The page posts at most LIMITS.note characters and refuses a long rewrite
// itself, so this backs up other callers.
async function askModel(config, request) {
    const reply = await callModel(config, request);
    if (reply.mode === 'replace' && request.noteCut) {
        throw Object.assign(new Error(`Too long to rewrite (over ${LIMITS.note} characters), so nothing was written`), { status: 422 });
    }
    return reply;
}

// One model call: Gemini when configured, else Anthropic Messages API. Refusal or truncation is an error rather than half a note.
async function callModel(config, { system, messages }) {
    if (config.provider === 'gemini') return askGemini(config, { system, messages });
    let response;
    try {
        response = await config.client.beta.messages.create({
            model: config.model,
            max_tokens: LIMITS.maxTokens,
            output_config: { effort: 'medium' },
            betas: ['server-side-fallback-2026-07-01'],
            fallbacks: 'default',
            system,
            messages,
        });
    } catch (err) {
        if (err instanceof Anthropic.APIConnectionTimeoutError) throw Object.assign(new Error('The model took too long'), { name: 'TimeoutError' });
        if (err instanceof Anthropic.APIError) throw Object.assign(new Error(`Anthropic API answered ${err.status}: ${err.message}`), { status: 502 });
        throw err;
    }
    if (response.stop_reason === 'refusal') throw Object.assign(new Error('The model declined this request'), { status: 422 });
    if (response.stop_reason === 'max_tokens') throw Object.assign(new Error('The answer was too long'), { status: 502 });
    const text = response.content.filter((b) => b.type === 'text').map((b) => b.text).join('');
    const reply = parseReply(text);
    if (!reply.text) throw Object.assign(new Error('Model gave an empty answer'), { status: 502 });
    return reply;
}

module.exports = { GEMINI_API_BASE, LIMITS, SYSTEM, aiConfig, buildMessages, cleanReply, parseReply, askModel };
