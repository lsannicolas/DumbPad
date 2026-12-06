// Ask: the floating bar at the foot of the page. A question goes to /api/ai with the open note, and the answer is
// written into that note straight away: added at the end, or replacing it when the model was asked to rework the
// whole note. A one-line status above the bar says what happened and offers Undo until the note is typed in again.

export class AskManager {
    constructor({ fetchWithPin, getNote, addToNote, setNote, editor }) {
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
        // Undo restores the note as it was, so it stops being offered once the note is typed in.
        editor.addEventListener('input', () => { if (!this.applying && this.undoTo != null) this.showStatus(''); });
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

    showStatus(text, { kind = '', action = null } = {}) {
        this.undoTo = null;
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
        this.busy = true;
        this.send.disabled = true;
        this.input.value = '';
        this.fit();
        this.showStatus('Writing…', { kind: 'is-busy' });

        try {
            const res = await this.fetchWithPin('/api/ai', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ prompt, note: note.content, notepadName: note.name, history: this.history }),
            });
            const data = await res.json().catch(() => ({}));
            if (!res.ok) throw new Error(data.error || `Ask answered ${res.status}`);
            if (this.getNote().id !== note.id) throw new Error('You switched notes, so nothing was written');

            const before = this.getNote().content;
            const replace = data.mode === 'replace' && before.trim();
            this.applying = true;
            try { replace ? this.setNote(data.text) : this.addToNote(data.text); } finally { this.applying = false; }
            this.history.push({ role: 'user', content: prompt }, { role: 'assistant', content: `MODE: ${data.mode}\n${data.text}` });

            this.showStatus(`${replace ? 'Rewrote' : 'Added to'} ${note.name}`, {
                action: { label: 'Undo', run: () => { this.applying = true; this.setNote(before); this.applying = false; this.showStatus('Undone'); setTimeout(() => this.status.textContent === 'Undone' && this.showStatus(''), 2000); } },
            });
            this.undoTo = before;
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
