// Joins two versions of a pad that grew from the same text, so a pad typed in on two devices keeps both people's words.

// Words, runs of spaces and line ends: small enough to join a line two people added to, whole enough to keep words whole.
const split = (text) => text.match(/\n|[^\S\n]+|\S+/g) || [];
const MOST_EDITS = 2000;   // beyond this the search costs too much; the whole stretch then counts as one change

// What turns `a` into `b`, as [{ from, to, text }]: a[from..to] gives way to text. Myers' shortest edit script.
function changes(a, b) {
    let start = 0, aEnd = a.length, bEnd = b.length;
    while (start < aEnd && start < bEnd && a[start] === b[start]) start++;
    while (aEnd > start && bEnd > start && a[aEnd - 1] === b[bEnd - 1]) { aEnd--; bEnd--; }
    if (start === aEnd && start === bEnd) return [];
    const whole = [{ from: start, to: aEnd, text: b.slice(start, bEnd).join('') }];
    const n = aEnd - start, m = bEnd - start;
    if (!n || !m) return whole;

    const most = Math.min(n + m, MOST_EDITS), mid = most + 1, far = new Int32Array(2 * mid + 1), steps = [];
    for (let d = 0; d <= most; d++) {
        steps.push(far.slice(mid - d - 1, mid + d + 2));
        for (let k = -d; k <= d; k += 2) {
            const down = k === -d || (k !== d && far[mid + k - 1] < far[mid + k + 1]);
            let x = down ? far[mid + k + 1] : far[mid + k - 1] + 1;
            while (x < n && x - k < m && a[start + x] === b[start + x - k]) x++;
            far[mid + k] = x;
            if (x >= n && x - k >= m) return trace(steps, d);
        }
    }
    return whole;

    // Walks the search back from the end, gathering edits that touch into one change.
    function trace(steps, last) {
        const found = [];
        let x = n, y = m;
        for (let d = last; d > 0; d--) {
            const was = steps[d], at = (k) => was[k + d + 1], k = x - y;
            const down = k === -d || (k !== d && at(k - 1) < at(k + 1));
            const fromK = down ? k + 1 : k - 1, fromX = at(fromK), fromY = fromX - fromK;
            const edit = { from: start + fromX, to: start + fromX + (down ? 0 : 1), text: down ? b[start + fromY] : '' };
            const next = found[0];
            if (next && next.from === edit.to) { next.from = edit.from; next.text = edit.text + next.text; } else found.unshift(edit);
            x = fromX; y = fromY;
        }
        return found;
    }
}

// Whether every letter of `part` is in `whole`, in whatever order.
function holdsLetters(whole, part) {
    const left = new Map();
    for (const c of whole) left.set(c, (left.get(c) || 0) + 1);
    for (const c of part) {
        if (/\s/.test(c)) continue;
        if (!left.get(c)) return false;
        left.set(c, left.get(c) - 1);
    }
    return true;
}

// Both sides changed the same place. Null when nothing keeps both.
function settle(was, mine, theirs, live) {
    if (mine === theirs || theirs === was) return mine;
    if (mine === was) return theirs;
    // One holds the other: live typing, where one device saved a moment before the other's next letters.
    if (theirs && (mine.startsWith(theirs) || mine.endsWith(theirs))) return mine;
    if (mine && (theirs.startsWith(mine) || theirs.endsWith(mine))) return theirs;
    // Two people typing in one spot at once: each has the other's letters already, only mixed in another order.
    if (live && holdsLetters(mine, theirs)) return mine;
    if (live && holdsLetters(theirs, mine)) return theirs;
    if (was.trim()) return null;
    return theirs + (/\s$/.test(theirs) || /^\s/.test(mine) ? '' : '\n') + mine;
}

// `mine` with what `theirs` changed since `base`, or null when both changed the same words in different ways.
// live: the other device's typing has been arriving here letter by letter, so `mine` holds most of it already.
export function merge(base, mine, theirs, live = false) {
    const tokens = split(base), ours = changes(tokens, split(mine)), others = changes(tokens, split(theirs));
    let out = '', at = 0;
    while (ours.length || others.length) {
        const from = Math.min(ours[0]?.from ?? Infinity, others[0]?.from ?? Infinity);
        let to = from;
        const taken = [[], []];
        for (let grew = true; grew;) {
            grew = false;
            [ours, others].forEach((side, i) => {
                while (side.length && side[0].from <= to) { to = Math.max(to, side[0].to); taken[i].push(side.shift()); grew = true; }
            });
        }
        const [mineHere, theirsHere] = taken.map((side) => {
            let text = '', pos = from;
            for (const c of side) { text += tokens.slice(pos, c.from).join('') + c.text; pos = c.to; }
            return text + tokens.slice(pos, to).join('');
        });
        const joined = settle(tokens.slice(from, to).join(''), mineHere, theirsHere, live);
        if (joined === null) return null;
        out += tokens.slice(at, from).join('') + joined;
        at = to;
    }
    return out + tokens.slice(at).join('');
}
