import { textMark } from './operations.js';
import { merge } from './merge.js';

// Keeps every pad's words until the server has them. Words belong to the pad they were typed in: each pad has its own
// draft with its own save, retry and joining, whichever pad is on screen, and drafts outlive a reload.

const KEY = 'dumbpad_unsaved:';

// The browser releases a page's locks when its tab closes or crashes. Claim old pages too, so two tabs
// starting together cannot both take the same draft. Never wait for a live page to close.
function claim(locks, page) {
    return new Promise((resolve) => {
        locks.request(KEY + page, { ifAvailable: true }, (lock) => {
            resolve(Boolean(lock));
            if (lock) return new Promise(() => {});
        }).catch(() => resolve(false));
    });
}

const PAUSE = 300;            // a save goes out this long after the last key
const LONGEST_WAIT = 30000;   // a failed save is tried again after 2 s, doubling up to this
const plain = (text) => text.replace(/\r\n?/g, '\n');   // as a textarea holds it

// What the server holds, as the text to type on.
const onServer = (content, version) => ({ text: plain(content), version, stored: plain(content) });

// An id the page picks for a new pad, so a request sent twice still makes one pad.
export const newPadId = () => `${Date.now()}${Math.floor(Math.random() * 1e6).toString().padStart(6, '0')}`;

export class PadSaver {
    // ask(method, path, body) answers { status, data } and never throws; status is 0 when no answer came.
    // on: what the page does with the news.
    //   state()                 a pad's save state changed
    //   text(id, text)          the draft of this pad now reads so
    //   busy(id)                true while the text of this pad must not be replaced (letters being composed)
    //   saved(id)               all words of this pad are on the server
    //   failed(draft, tooLong)  said once, until a save works again
    //   full()                  the browser has no room to keep unsent words; said once, until it has again
    //   joined(draft)           another device's changes were added to the words typed here
    //   gone(draft)             the pad was deleted; answer true to keep the words in a new one
    //   left(id)                its words were given up
    //   moved(id, pad, { why, was })  the words now live in this new pad, because `was` is 'gone' or 'changed'
    constructor({ ask, storage, on, page }) {
        Object.assign(this, { ask, storage, on, page });
        this.drafts = new Map();
        this.waiting = [];      // { id, key } of other pages' drafts for a pad that has one already; each takes its turn
        // The text that new words are typed on: { id, text, version, stored }. text is the server's, or that with another
        // device's live typing on top; then version is null, and stored still has the server's.
        this.base = null;
    }

    has(id) { return this.drafts.has(id); }
    any() { return this.drafts.size > 0; }
    keeping(id) { return Boolean(this.drafts.get(id)?.keep); }
    failing() { return [...this.drafts.values()].filter((d) => d.failed); }
    recovered(wanted, byId) {
        if (!wanted && this.drafts.size === 1) return this.drafts.values().next().value;
        if (byId) return this.drafts.get(wanted);
        if (!wanted) return;
        const drafts = [...this.drafts.values()];
        return drafts.find((d) => d.name === wanted) || this.drafts.get(wanted)
            || drafts.find((d) => d.name?.toLowerCase() === wanted.toLowerCase());
    }
    renamed(id, name) {
        const d = this.drafts.get(id);
        if (d && name !== d.name) {
            d.name = name;
            this.store(d);
        }
    }
    state(id) {
        const d = this.drafts.get(id);
        return !d ? 'saved' : d.sending ? 'saving' : d.failed ? 'error' : 'pending';
    }

    // A pad came from the server and goes on screen. Answers the text to show: words not sent yet win, and are sent.
    open(id, { content, version }) {
        this.base = { id, ...onServer(content, version) };
        const d = this.drafts.get(id);
        if (!d) return this.base.text;
        this.send(d);
        return d.text;
    }

    typed(id, name, text, pause = PAUSE) {
        let d = this.drafts.get(id);
        if (!d) {
            const { id: _, ...base } = this.base;
            this.drafts.set(id, d = { id, name, base, marks: [] });
        }
        d.name = name;
        d.text = text;
        // Keep the first key immediately. Batch subsequent large writes, even through continuous typing.
        if ((d.stored || d.full) && text.length + (d.base.text?.length || 0) > 128 * 1024) {
            d.storeTimer ??= setTimeout(() => this.store(d), 100);
        } else this.store(d);
        this.soon(d, pause);
        this.on.state();
    }

    // Another device's typing was just put in the text on screen, where nothing is unsent. Saving it stays that
    // device's work: each page saves only the words typed in it, so none are saved twice.
    heard(id, text) {
        this.base = { id, text, version: null, stored: this.base.stored };
    }

    // Leaving the pad or the page: do not wait for the pause.
    flush(id) {
        for (const d of [...this.drafts.values()]) {
            if (id && d.id !== id) continue;
            if (d.failed || d.sending) this.store(d); else this.send(d);
        }
    }

    // The line is back, or the person asked.
    retry(asked = false) {
        for (const d of [...this.drafts.values()]) {
            if (d.tooLong && !asked) continue;
            if (asked) d.failed = false;
            d.wait = 0;
            this.send(d);
        }
    }

    // The save of this pad that is on its way, if any.
    settled(id) { return this.drafts.get(id)?.sending; }

    // Only a delete made here also discards the waiting drafts. A remote delete asks about each one.
    forget(id, deletedHere = true) {
        if (deletedHere) {
            for (const w of this.waiting) if (w.id === id) this.storage.removeItem(w.key);
            this.waiting = this.waiting.filter((w) => w.id !== id);
        }
        const d = this.drafts.get(id);
        if (d) this.drop(d);
    }

    // Moves a pad's words to a new pad.
    keep(id, name, text, why = 'gone') {
        const d = this.drafts.get(id) || { id, name, base: {}, marks: [] };
        this.drafts.set(id, d);
        d.text = text;
        // content stays as it is here, however often it is sent, so that what others then change in the new pad stands out.
        d.keep = { id: newPadId(), name: why === 'gone' ? name : `${name.slice(0, 80)} (copy)`, content: text, why, was: name };
        return this.send(d);
    }

    async restore({ locks = globalThis.window?.navigator?.locks, Channel = globalThis.window?.BroadcastChannel } = {}) {
        const keys = Array.from({ length: this.storage?.length || 0 }, (_, i) => this.storage.key(i)).filter((k) => k?.startsWith(KEY));
        const owner = (key) => key.slice(KEY.length).split(':')[0];
        const pages = new Set(keys.map(owner));
        if (locks && await claim(locks, this.page)) {
            await Promise.all([...pages].map(async (page) => {
                if (page !== this.page && !await claim(locks, page)) pages.delete(page);
            }));
        } else if (Channel) {
            // Older browsers: ask open tabs which drafts they still own.
            pages.add(this.page);
            const channel = new Channel(KEY);
            channel.onmessage = ({ data }) => {
                if (data.ask) channel.postMessage({ held: [...pages] });
                else for (const page of data.held || []) pages.delete(page);
            };
            if (keys.length) {
                channel.postMessage({ ask: true });
                await new Promise((resolve) => setTimeout(resolve, 100));
            }
        }
        for (const key of keys) {
            if (!pages.has(owner(key))) continue;
            const id = this.read(key)?.d.id;
            if (id && this.drafts.has(id)) this.waiting.push({ id, key }); else if (id) this.adopt(key);
        }
    }
    read(key) {
        const raw = this.storage.getItem(key);
        try {
            const d = JSON.parse(raw);
            return typeof d?.text === 'string' && d.id ? { raw, d } : null;
        } catch { return null; }
    }
    // Reads it only now: its page may have written newer words since, or saved them and removed it.
    adopt(key) {
        const found = this.read(key);
        if (!found) return null;
        const { d, raw } = found;
        // Earlier pages saved entire attempts under sent. Upgrade on the next write.
        const { sent = [], marks = sent.map(textMark), ...saved } = d;
        const draft = { ...saved, base: d.base || {}, marks, from: { key, raw }, stored: true };
        this.drafts.set(draft.id, draft);
        return draft;
    }

    key(id) { return `${KEY}${this.page}:${id}`; }
    store(d) {
        clearTimeout(d.storeTimer);
        d.storeTimer = null;
        const { id, name, text, base: { text: was, version }, keep, marks } = d;
        // Update a recovered key in place: there may not be room for a second copy. Leave a newer draft alone.
        if (d.from && this.storage.getItem(d.from.key) !== d.from.raw) d.from = null;
        const key = d.from?.key ?? this.key(id);
        for (const history of [{ base: { text: was, version }, marks }, { base: { version }, marks }, { base: { version } }]) {
            const raw = JSON.stringify({ id, name, text, keep, ...history });
            try { this.storage.setItem(key, raw); } catch { continue; }
            if (d.from) d.from.raw = raw;
            d.stored = true;
            d.full = false;
            return;
        }
        if (!d.full) this.on.full();
        d.full = true;
    }
    drop(d, next = true) {
        clearTimeout(d.timer);
        clearTimeout(d.storeTimer);
        d.storeTimer = null;
        this.drafts.delete(d.id);
        if (!d.from) this.storage?.removeItem(this.key(d.id));
        else if (this.storage.getItem(d.from.key) === d.from.raw) this.storage.removeItem(d.from.key);
        d.from = null;
        if (next) this.pump(d.id);
    }
    pump(id) {
        while (!this.on.busy(id)) {
            const next = this.waiting.findIndex((w) => w.id === id);
            if (next < 0) return;
            const draft = this.adopt(this.waiting.splice(next, 1)[0].key);
            if (!draft) continue;
            if (this.base?.id === id) this.on.text(id, draft.text);
            return void this.send(draft);
        }
    }

    soon(d, ms) {
        clearTimeout(d.timer);
        d.timer = setTimeout(() => this.send(d), ms);
    }

    // One save at a time for each pad, so an older text never lands on a newer one.
    send(d) {
        clearTimeout(d.timer);
        if (d.sending) return d.sending;
        const { text, keep } = d;
        if (keep && d.tooLong) keep.content = text;   // refused, so there is no pad with the longer text
        if (!keep) {
            const mark = textMark(text);
            if (d.marks.at(-1) !== mark) d.marks = [...d.marks.filter((m) => m !== mark), mark].slice(-20);
        }
        this.store(d);
        const asked = keep
            ? this.ask('POST', '/api/notepads', { id: keep.id, name: keep.name, content: keep.content })
            : this.ask('POST', `/api/notes/${encodeURIComponent(d.id)}`, { content: text, base: d.base.version ?? null });
        d.sending = asked.then(async (answer) => {
            d.sending = null;
            if (this.drafts.get(d.id) === d) await this.answered(d, text, keep, answer);
            this.on.state();
        });
        this.on.state();
        return d.sending;
    }

    async answered(d, text, keep, { status, data }) {
        if (d.keep !== keep) return this.soon(d, 0);   // it is to go to a new pad since: what became of this save no longer matters
        const versioned = typeof data?.version === 'string' && data.version.length > 0;
        const readable = typeof data?.content === 'string' && versioned;   // an answer can be cut short on the way
        if (status === 200 && (keep ? data?.id && readable : data?.success === true && versioned)) {
            Object.assign(d, { failed: false, tooLong: false, wait: 0, marks: [] });
            const from = d.id;
            if (keep) {
                const made = onServer(data.content, data.version);
                this.drop(d, false);
                Object.assign(d, { id: data.id, name: data.name, keep: undefined, base: { text: plain(keep.content), version: null } });
                this.drafts.set(d.id, d);
                if (this.base?.id === from) this.base = { id: d.id, ...made };
                const told = this.on.moved(from, { id: data.id, name: data.name }, keep);
                this.join(d, made);   // the answer to an earlier try may have been lost, and the pad changed elsewhere since
                this.pump(from);
                return told;
            }
            d.base = onServer(text, data.version);
            if (this.base?.id === from) this.base = { id: from, ...d.base };
            if (d.text !== text) { this.store(d); return this.soon(d, PAUSE); }
            this.on.saved?.(from);
            return this.drop(d);
        }
        if (status === 409 && readable) return this.join(d, onServer(data.content, data.version));
        if (status === 410) {
            const keepWords = await this.on.gone(d);
            if (this.drafts.get(d.id) !== d) return; // deleted here while the question was open
            if (keepWords) return void this.keep(d.id, d.name, d.text);
            this.drop(d);
            return this.on.left(d.id);
        }
        const first = !d.failed;
        d.failed = true;
        d.tooLong = status === 413;
        if (!d.tooLong) {
            d.wait = Math.min((d.wait || 1000) * 2, LONGEST_WAIT);
            this.soon(d, d.wait);
        } else if (d.text !== text) {
            this.soon(d, PAUSE);
        }
        if (first) this.on.failed(d, d.tooLong);
    }

    // The pad on the server is not the one these words were typed on.
    join(d, theirs) {
        if (this.on.busy(d.id)) return this.soon(d, 1000);
        const mine = d.text, { base } = d, known = d.marks.includes(textMark(theirs.text));
        // Only live typing that its own device has not saved yet sets the two apart.
        const early = base.stored === theirs.text;
        const text = known ? mine : (typeof base.text === 'string' ? merge(base.text, mine, theirs.text) : null) ?? (early ? mine : null);
        if (text === null) return void this.keep(d.id, d.name, mine, 'changed');
        Object.assign(d, { text, base: theirs, marks: [], failed: false });
        if (this.base?.id === d.id) {
            this.base = { id: d.id, ...theirs };
            if (text !== mine) this.on.text(d.id, text);
        }
        if (text === theirs.text) return this.drop(d);
        if (text !== mine && !early) this.on.joined(d);
        return void this.send(d);
    }
}
