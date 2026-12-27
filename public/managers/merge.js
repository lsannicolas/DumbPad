// Joins two versions of a pad that grew from the same text, so a pad changed on two devices keeps both people's words:
// first line by line, then word by word inside the lines both changed. What both did alike counts once.

const MOST_EDITS = 2000;   // beyond this the search costs too much; the whole stretch then counts as one change
const blank = (tokens) => tokens.every((t) => !t.trim());
const add = (out, tokens) => { for (const t of tokens) out.push(t); };   // a long pad has too many for push(...tokens)
const same = (a, b) => a.length === b.length && a.every((t, i) => t === b[i]);

// What turns `a` into `b`, as [{ from, to, text }]: a[from..to] gives way to the tokens in text. Myers' shortest edit
// script. Tokens are compared by key(token).
function changes(a, b, key) {
    const ka = a.map(key), kb = b.map(key);
    let start = 0, aEnd = a.length, bEnd = b.length;
    while (start < aEnd && start < bEnd && ka[start] === kb[start]) start++;
    while (aEnd > start && bEnd > start && ka[aEnd - 1] === kb[bEnd - 1]) { aEnd--; bEnd--; }
    if (start === aEnd && start === bEnd) return [];
    const whole = [{ from: start, to: aEnd, text: b.slice(start, bEnd) }];
    const n = aEnd - start, m = bEnd - start;
    if (!n || !m) return whole;

    const most = Math.min(n + m, MOST_EDITS), mid = most + 1, far = new Int32Array(2 * mid + 1), steps = [];
    for (let d = 0; d <= most; d++) {
        steps.push(far.slice(mid - d - 1, mid + d + 2));
        for (let k = -d; k <= d; k += 2) {
            const down = k === -d || (k !== d && far[mid + k - 1] < far[mid + k + 1]);
            let x = down ? far[mid + k + 1] : far[mid + k - 1] + 1;
            while (x < n && x - k < m && ka[start + x] === kb[start + x - k]) x++;
            far[mid + k] = x;
            if (x >= n && x - k >= m) return trace(d);
        }
    }
    return whole;

    // Walks the search back from the end, gathering edits that touch into one change.
    function trace(last) {
        const found = [];
        let x = n, y = m;
        for (let d = last; d > 0; d--) {
            const was = steps[d], at = (k) => was[k + d + 1], k = x - y;
            const down = k === -d || (k !== d && at(k - 1) < at(k + 1));
            const fromK = down ? k + 1 : k - 1, fromX = at(fromK), fromY = fromX - fromK;
            const edit = { from: start + fromX, to: start + fromX + (down ? 0 : 1), text: down ? [b[start + fromY]] : [] };
            const next = found[0];
            if (next && next.from === edit.to) { next.from = edit.from; next.text.unshift(...edit.text); } else found.unshift(edit);
            x = fromX; y = fromY;
        }
        return found;
    }
}

// Three lists of tokens joined into one, or null when that would drop something. level: how tokens compare, and what
// to do where both sides changed the same place.
function weave(level, base, mine, theirs) {
    if (same(mine, theirs) || same(mine, base)) return theirs;
    if (same(theirs, base)) return mine;
    const sides = [[mine, changes(base, mine, level.key)], [theirs, changes(base, theirs, level.key)]], out = [];
    if (level === words) {
        carrySpaces(base, ...sides);
        carrySpaces(base, sides[1], sides[0]);
    }
    let at = 0;
    const moved = [0, 0];   // how far each side's tokens have shifted against the base
    const unchanged = (to) => {   // no word changed here, but the spaces before one may have
        for (; at < to; at++) {
            const m = mine[at + moved[0]];
            out.push(m === base[at] ? theirs[at + moved[1]] : m);
        }
    };
    while (sides.some(([, left]) => left.length)) {
        const from = Math.min(...sides.map(([, left]) => left[0]?.from ?? Infinity));
        let to = from;
        const taken = [[], []];
        for (let grew = true; grew;) {   // changes that touch are looked at together
            grew = false;
            sides.forEach(([, left], i) => {
                while (left.length && left[0].from <= to) { to = Math.max(to, left[0].to); taken[i].push(left.shift()); grew = true; }
            });
        }
        unchanged(from);
        const [m, t] = sides.map(([tokens], i) => {
            const start = from + moved[i];
            for (const c of taken[i]) moved[i] += c.text.length - (c.to - c.from);
            return tokens.slice(start, to + moved[i]);
        });
        const joined = !taken[0].length ? t : !taken[1].length ? m : clash(level, base.slice(from, to), m, t, ...taken);
        if (!joined) return null;
        add(out, joined);
        at = to;
    }
    unchanged(base.length);
    return out;
}

// Both sides changed this stretch.
function clash(level, base, mine, theirs, myChanges, theirChanges) {
    const { key } = level, alike = (a, b) => a !== undefined && b !== undefined && key(a) === key(b);
    // What both begin or end with, they agree on.
    let start = 0, baseStart = 0, end = 0, baseEnd = 0;
    for (; alike(mine[start], theirs[start]); start++) if (alike(base[baseStart], mine[start])) baseStart++;
    const most = Math.min(mine.length, theirs.length) - start;
    for (; end < most && alike(mine.at(-1 - end), theirs.at(-1 - end)); end++) {
        if (baseEnd < base.length - baseStart && alike(base.at(-1 - baseEnd), mine.at(-1 - end))) baseEnd++;
    }
    if (start || end) {
        const inner = (tokens, from, to) => tokens.slice(from, tokens.length - to);
        const joined = weave(level, inner(base, baseStart, baseEnd), inner(mine, start, end), inner(theirs, start, end));
        // Shared words can still differ in their indentation.
        const shared = (i) => {
            const m = mine.at(i), t = theirs.at(i), was = base.at(i);
            if (m === t) return m;
            if (was === undefined) return m.length >= t.length ? m : t;
            return spaces(m) === spaces(was) ? t : m;
        };
        return joined && [...Array.from({ length: start }, (_, i) => shared(i)), ...joined,
            ...Array.from({ length: end }, (_, i) => shared(i - end))];
    }
    return level.settle(base, mine, theirs, myChanges, theirChanges);
}

// Changes side by side in one stretch, each in its place. Null when they overlap, or when both added the same thing.
function sideBySide(key, myChanges, theirChanges) {
    const added = (list) => list.flatMap((c) => c.text).filter((t) => t.trim()).map(key), mine = new Set(added(myChanges));
    if (added(theirChanges).some((t) => mine.has(t))) return null;
    const all = [...theirChanges, ...myChanges].sort((a, b) => a.from - b.from || a.to - b.to);
    if (all.some((c, i) => i && c.from < all[i - 1].to)) return null;
    return all.flatMap((c) => c.text);
}

// Lines both sides added in one place: all of them, theirs first, and a line both added once.
function allLines(mine, theirs) {
    const found = changes(theirs, mine, (line) => line), out = [], spare = new Map();
    for (const c of found) for (const line of theirs.slice(c.from, c.to)) if (line.trim()) spare.set(line, (spare.get(line) || 0) + 1);
    let at = 0;
    for (const c of found) {
        add(out, theirs.slice(at, c.to));
        for (const line of c.text) {
            if (spare.get(line)) spare.set(line, spare.get(line) - 1); else out.push(line);
        }
        at = c.to;
    }
    return [...out, ...theirs.slice(at)];
}

// A token is a word, or a line end, with the spaces before it.
const spaces = (token) => token.match(/^[^\S\n]*/)[0];
const words = {
    key: (token) => token.replace(/^[^\S\n]+/, ''),
    settle(base, mine, theirs, myChanges, theirChanges) {
        const joined = sideBySide(words.key, myChanges, theirChanges), added = [myChanges, theirChanges].map((list) => list.flatMap((c) => c.text));
        // Two pieces typed in one spot can stand in one line, but not when one of them goes on to other lines.
        if (joined && !(added.every((a) => !blank(a)) && added.flat().some((t) => words.key(t) === '\n'))) return joined;
        if (added.every((a) => !a.length)) return [];
        // Taken out on one side, changed on the other: the change stays.
        return !mine.length ? theirs : !theirs.length ? mine : null;
    },
};

// A replacement can change the word on one side and just its indentation on the other.
// Match by position in the base, allowing for earlier insertions and deletions on either side.
function carrySpaces(base, [tokens, edits], [other, theirs]) {
    let shift = 0, offset = 0, next = 0;
    for (const { from, to, text } of edits) {
        for (let i = from; i < to && i - from < text.length; i++) {
            while (next < theirs.length && theirs[next].to <= i) {
                const c = theirs[next++];
                offset += c.text.length - (c.to - c.from);
            }
            if (theirs[next]?.from <= i) continue; // both rewrote this word
            const token = text[i - from], gap = spaces(other[i + offset]);
            if (spaces(token) === spaces(base[i])) tokens[i + shift] = text[i - from] = gap + words.key(token);
        }
        shift += text.length - (to - from);
    }
}

function mergeWords(base, mine, theirs) {
    const [b, m, t] = [base, mine, theirs].map((text) => ({ words: text.match(/[^\S\n]*(?:\n|\S+)/g) || [], tail: text.match(/[^\S\n]*$/)[0] }));
    const joined = weave(words, b.words, m.words, t.words);
    if (!joined) return null;
    // Where the two sides meet, words still need a space between them.
    const glued = (token, i) => i && /^\S/.test(token) && !joined[i - 1].endsWith('\n');
    return joined.map((token, i) => (glued(token, i) ? ` ${token}` : token)).join('') + (m.tail === b.tail ? t.tail : m.tail);
}

// `mine` with what `theirs` changed since `base`, or null when both changed the same words in different ways. No word
// that either side added is ever left out.
export function merge(base, mine, theirs) {
    const wordsOf = (lines) => lines.join(' ').split(/\s+/).filter(Boolean);
    const lines = {
        key: (line) => line,
        settle(b, m, t, myChanges, theirChanges) {
            if (blank(b)) {
                // In an empty pad there is no line to tell two versions of one text from two texts.
                const mineToo = new Set(wordsOf(m));
                return !base.trim() && wordsOf(t).some((w) => mineToo.has(w)) ? null : allLines(m, t);
            }
            const joined = sideBySide(lines.key, myChanges, theirChanges);
            if (joined) return joined;
            // Taken out on one side: of these lines only the ones the other side wrote or changed stay.
            if (blank(m) || blank(t)) return (blank(m) ? theirChanges : myChanges).flatMap((c) => c.text);
            return mergeWords(b.join('\n'), m.join('\n'), t.join('\n'))?.split('\n') ?? null;
        },
    };
    return weave(lines, ...[base, mine, theirs].map((text) => text.split('\n')))?.join('\n') ?? null;
}
