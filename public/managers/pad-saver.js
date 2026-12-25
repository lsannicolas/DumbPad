import { merge } from './merge.js';

// Keeps every pad's words until the server has them. Words belong to the pad they were typed in: each pad has its own
// draft with its own save, retry and joining, whichever pad is on screen, and drafts outlive a reload.

const KEY = 'dumbpad_unsaved:';
const PAUSE = 300;            // a save goes out this long after the last key
const LONGEST_WAIT = 30000;   // a failed save is tried again after 2 s, doubling up to this
const plain = (text) => text.replace(/\r\n?/g, '\n');   // as a textarea holds it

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
    //   joined(draft)           another device's changes were added to the words typed here
    //   gone(draft)             the pad was deleted; answer true to keep the words in a new one
    //   left(id)                its words were given up
    //   moved(id, pad, { why, was })  the words now live in this new pad, because `was` is 'gone' or 'changed'
    constructor({ ask, storage, on, page }) {
        Object.assign(this, { ask, storage, on, page });
        this.drafts = new Map();
        this.waiting = [];      // drafts of other pages for a pad that has one already; each takes its turn
        this.base = null;       // the server's text of the pad on screen: { id, text, version }
        this.heardFrom = null;  // the pad on screen, once another device's typing has come in live since it was opened
    }

    has(id) { return this.drafts.has(id); }
    any() { return this.drafts.size > 0; }
    keeping(id) { return Boolean(this.drafts.get(id)?.keep); }
    failing() { return [...this.drafts.values()].filter((d) => d.failed); }
    state(id) {
        const d = this.drafts.get(id);
        return !d ? 'saved' : d.sending ? 'saving' : d.failed ? 'error' : 'pending';
    }

    // A pad came from the server and goes on screen. Answers the text to show: words not sent yet win, and are sent.
    open(id, { content, version }) {
        this.base = { id, text: plain(content), version };
        this.heardFrom = null;
        const d = this.drafts.get(id);
        if (!d) return this.base.text;
        this.send(d);
        return d.text;
    }

    typed(id, name, text, pause = PAUSE) {
        let d = this.drafts.get(id);
        if (!d) {
            const { text: was, version } = this.base;
            this.drafts.set(id, d = { id, name, base: { text: was, version }, sent: [] });
        }
        d.text = text;
        this.soon(d, pause);
        this.on.state();
    }

    // Another device's typing was just put in the text on screen.
    heard(id, name, text) {
        this.heardFrom = id;
        if (this.has(id)) this.typed(id, name, text);
    }

    // Leaving the pad or the page: do not wait for the pause.
    flush(id) {
        for (const d of [...this.drafts.values()]) {
            if (id && d.id !== id) continue;
            if (d.failed) this.store(d); else this.send(d);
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

    // The pad was deleted here: its words go with it.
    forget(id) {
        const d = this.drafts.get(id);
        if (d) this.drop(d);
    }

    // Moves a pad's words to a new pad.
    keep(id, name, text, why = 'gone') {
        const d = this.drafts.get(id) || { id, name, base: {}, sent: [] };
        this.drafts.set(id, d);
        d.text = text;
        d.keep = { id: newPadId(), name: why === 'gone' ? name : `${name.slice(0, 80)} (copy)`, why, was: name };
        return this.send(d);
    }

    // Drafts left by an earlier page, or by one still open: sending the same words twice does no harm.
    restore() {
        const keys = Array.from({ length: this.storage?.length || 0 }, (_, i) => this.storage.key(i)).filter((k) => k.startsWith(KEY));
        for (const key of keys) {
            let d;
            try { d = JSON.parse(this.storage.getItem(key)); } catch { continue; }
            if (typeof d?.text !== 'string' || !d.id) continue;
            if (this.drafts.has(d.id)) this.waiting.push({ key, d }); else this.adopt({ key, d });
        }
    }
    adopt({ key, d }) {
        const draft = { ...d, base: d.base || {}, sent: [] };
        this.drafts.set(d.id, draft);
        if (this.store(draft) && key !== this.key(d.id)) this.storage.removeItem(key);
        return draft;
    }

    key(id) { return `${KEY}${this.page}:${id}`; }
    store(d) {
        const { id, name, text, base, keep } = d;
        // A very long pad may only fit without the text it grew from.
        for (const from of [base, { version: base.version }]) {
            try { this.storage.setItem(this.key(id), JSON.stringify({ id, name, text, base: from, keep })); return true; } catch { /* full */ }
        }
        return false;
    }
    drop(d) {
        clearTimeout(d.timer);
        this.drafts.delete(d.id);
        this.storage?.removeItem(this.key(d.id));
        const next = this.on.busy(d.id) ? -1 : this.waiting.findIndex((w) => w.d.id === d.id);
        if (next < 0) return;
        const draft = this.adopt(this.waiting.splice(next, 1)[0]);
        this.on.text(draft.id, draft.text);
        this.send(draft);
    }

    soon(d, ms) {
        clearTimeout(d.timer);
        d.timer = setTimeout(() => this.send(d), ms);
    }

    // One save at a time for each pad, so an older text never lands on a newer one.
    send(d) {
        clearTimeout(d.timer);
        this.store(d);
        if (d.sending) return d.sending;
        const { text, keep } = d;
        const asked = keep
            ? this.ask('POST', '/api/notepads', { id: keep.id, name: keep.name, content: text })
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
        if (keep ? status === 200 && data?.id : status === 200 && data?.success) {
            Object.assign(d, { failed: false, tooLong: false, wait: 0, sent: [] });
            const from = d.id;
            if (keep) {
                this.drop(d);
                Object.assign(d, { id: data.id, name: data.name, keep: undefined, base: { text: plain(data.content ?? ''), version: data.version } });
                if (this.base?.id === from) this.base = { id: d.id, ...d.base };
                if (d.text !== d.base.text) { this.drafts.set(d.id, d); this.soon(d, 0); this.store(d); }
                return this.on.moved(from, { id: data.id, name: data.name }, keep);
            }
            d.base = { text, version: data.version };
            if (this.base?.id === from) this.base = { id: from, ...d.base };
            if (d.text !== text) { this.store(d); return this.soon(d, PAUSE); }
            this.on.saved(from);
            return this.drop(d);
        }
        if (status === 409) return this.join(d, { text: plain(data.content), version: data.version });
        if (status === 410) {
            if (await this.on.gone(d)) return void this.keep(d.id, d.name, d.text);
            this.drop(d);
            return this.on.left(d.id);
        }
        const first = !d.failed;
        d.failed = true;
        d.tooLong = status === 413;
        if (!d.tooLong) {
            if (d.sent.at(-1) !== text) d.sent = [...d.sent, text].slice(-20);   // it may have landed with its answer lost
            d.wait = Math.min((d.wait || 1000) * 2, LONGEST_WAIT);
            this.soon(d, d.wait);
        }
        if (first) this.on.failed(d, d.tooLong);
    }

    // The pad on the server is not the one these words were typed on.
    join(d, theirs) {
        if (this.on.busy(d.id)) return this.soon(d, 1000);
        const mine = d.text, known = d.sent.includes(theirs.text);
        const text = known ? mine : typeof d.base.text === 'string' ? merge(d.base.text, mine, theirs.text, this.heardFrom === d.id) : null;
        if (text === null) return void this.keep(d.id, d.name, mine, 'changed');
        Object.assign(d, { text, base: theirs, sent: [], failed: false });
        if (this.base?.id === d.id) this.base = { id: d.id, ...theirs };
        if (text !== mine) this.on.text(d.id, text);
        if (text === theirs.text) return this.drop(d);
        if (text !== mine) this.on.joined(d);
        return void this.send(d);
    }
}
