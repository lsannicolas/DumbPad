// Ask: the floating bar at the foot of the page. A question goes to /api/ai with the open note, and the answer is
// written into that note straight away: added at the end, or replacing it when the model was asked to rework the
// whole note. A one-line status above the bar says what happened and offers Undo until the note is typed in again.

// What the server reads of a request (LIMITS in scripts/ai.js; tests/ask.test.js keeps the two equal). Only that much
// is posted: the server takes a 100 KB body, and the whole note with every earlier answer soon went over it.
// bytes stays under express.json's 100 KB: text that is not plain ASCII takes up to 3 bytes a character.
const READS = { note: 20000, turn: 8000, turns: 12, bytes: 90000 };

export class AskManager {
    constructor({ fetchWithPin, getNote, addToNote, setNote }) {
        Object.assign(this, { fetchWithPin, getNote, addToNote, setNote });
        this.enabled = false;
        this.history = [];
        this.historyNoteId = null;
        this.busy = false;
        this.root = document.getElementById('ask');
        this.status = document.getElementById('ask-status');
        this.form = document.getElementById('ask-form');
        this.input = document.getElementById('ask-input');
        this.send = document.getElementById('ask-send');

        this.form.addEventListener('submit', (e) => { e.preventDefault(); this.ask(this.input.value); });
        this.input.addEventListener('keydown', (e) => {
            if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); this.ask(this.input.value); }
            if (e.key === 'Escape') { e.stopPropagation(); this.input.blur(); }
        });
        this.input.addEventListener('input', () => this.fit());
    }

    enable() {
        this.enabled = true;
        this.root.hidden = false;
        document.body.classList.add('has-ask');
    }

    focus() { this.input.focus(); }

    fit() {
        this.input.style.height = 'auto';
        this.input.style.height = `${Math.min(this.input.scrollHeight, 144)}px`;
    }

    // Undo puts back one note as it was before the answer, so it ends with a change of note or of its text.
    noteChanged() {
        if (!this.undo || this.applying) return;
        const { id, content } = this.getNote();
        if (id !== this.undo.id || content !== this.undo.after) this.showStatus('');
    }

    undoAnswer() {
        this.noteChanged();
        if (!this.undo) return;
        const { before } = this.undo;
        this.applying = true;
        try { this.setNote(before); } finally { this.applying = false; }
        this.showStatus('Undone');
        setTimeout(() => this.status.textContent === 'Undone' && this.showStatus(''), 2000);
    }

    showStatus(text, { kind = '', action = null } = {}) {
        this.undo = null;
        this.status.replaceChildren();
        this.status.hidden = !text;
        this.status.className = `ask-status ${kind}`.trim();
        if (!text) return;
        this.status.append(Object.assign(document.createElement('span'), { textContent: text }));
        if (action) {
            const b = Object.assign(document.createElement('button'), { type: 'button', className: 'ask-action', textContent: action.label });
            b.addEventListener('click', action.run);
            this.status.append(b);
        }
    }

    async ask(text) {
        const prompt = text.trim();
        if (!prompt || this.busy) return;
        const note = this.getNote();
        if (this.historyNoteId !== note.id) { this.history = []; this.historyNoteId = note.id; }
        const sent = note.content.slice(0, READS.note);
        const history = this.history.slice(-READS.turns).map((t) => ({ role: t.role, content: t.content.slice(0, READS.turn) }));
        const post = () => JSON.stringify({ prompt, note: sent, notepadName: note.name, history });
        let body = post();
        // The oldest question and answer make room first; the note itself always fits (3 bytes x 20,000).
        while (history.length && new TextEncoder().encode(body).length > READS.bytes) { history.splice(0, 2); body = post(); }
        this.busy = true;
        this.send.disabled = true;
        this.input.value = '';
        this.fit();
        this.showStatus('Writing…', { kind: 'is-busy' });

        try {
            const res = await this.fetchWithPin('/api/ai', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body,
            });
            const data = await res.json().catch(() => ({}));
            if (!res.ok) throw new Error(data.error || `Ask answered ${res.status}`);
            if (typeof data.text !== 'string' || !data.text) throw new Error('Ask gave no answer, so nothing was written');
            if (this.getNote().id !== note.id) throw new Error('You switched notes, so nothing was written');

            const before = this.getNote().content;
            const replace = data.mode === 'replace' && before.trim();
            // A rewrite overwrites the whole note, so it goes only over the exact text Ask was given: never over a
            // tail too long to send, nor over what was typed or synced in while Ask was writing.
            if (replace && before !== sent) {
                throw new Error(note.content.length > sent.length
                    ? `Too long to rewrite (over ${READS.note} characters), so nothing was written`
                    : 'The note changed while Ask was writing, so nothing was written');
            }
            this.applying = true;
            try { replace ? this.setNote(data.text) : this.addToNote(data.text); } finally { this.applying = false; }
            this.history.push({ role: 'user', content: prompt }, { role: 'assistant', content: `MODE: ${data.mode}\n${data.text}` });

            this.showStatus(`${replace ? 'Rewrote' : 'Added to'} ${note.name}`, {
                action: { label: 'Undo', run: () => this.undoAnswer() },
            });
            this.undo = { id: note.id, before, after: this.getNote().content };
        } catch (err) {
            this.showStatus(err.message || 'Ask could not answer', {
                kind: 'is-error',
                action: { label: 'Try again', run: () => this.ask(prompt) },
            });
        } finally {
            this.busy = false;
            this.send.disabled = false;
        }
    }
}
