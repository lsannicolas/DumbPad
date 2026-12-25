const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const HTML = 'http://www.w3.org/1999/xhtml', SVG = 'http://www.w3.org/2000/svg';
// Page nodes, as far as copyClean looks at them, and back to text.
function el(localName, attributes = {}, ...childNodes) {
    return {
        nodeType: 1, localName, namespaceURI: ['svg', 'path'].includes(localName) ? SVG : HTML,
        childNodes: childNodes.map((c) => (typeof c === 'string' ? { nodeType: 3, nodeValue: c } : c)), attributes: { ...attributes },
        getAttribute(name) { return this.attributes[name] ?? null; }, setAttribute(name, value) { this.attributes[name] = value; },
        append(child) { this.childNodes.push(child); },
    };
}
const doc = { createElement: (n) => el(n), createElementNS: (ns, n) => el(n), createTextNode: (nodeValue) => ({ nodeType: 3, nodeValue }) };
const show = (n) => (n.nodeType === 3 ? n.nodeValue
    : `<${n.localName}${Object.entries(n.attributes).map(([k, v]) => ` ${k}="${v}"`).join('')}>${n.childNodes.map(show).join('')}</>`);
async function clean(...nodes) {
    const { copyClean } = await import('../public/managers/clean-html.js');
    const out = el('body');
    copyClean(el('body', {}, ...nodes), out, doc, 'https://scratch.example/?id=1');
    return out.childNodes.map(show).join('');
}

test('nothing in a pad can run', async () => {
    assert.strictEqual(await clean(el('img', { src: 'x', onerror: 'run()', id: 'editor', style: 'position:fixed' })), '<img src="x"></>');
    for (const tag of ['script', 'style', 'iframe', 'object', 'embed', 'math', 'template', 'textarea', 'select', 'noscript', 'base', 'meta']) {
        assert.strictEqual(await clean('a', el(tag, { src: 'x', href: 'x' }, 'run()'), 'b'), 'ab', tag);
    }
    for (const href of ['javascript:run()', 'JaVa\tScRiPt:run()', ' \u0001javascript:run()', 'vbscript:run()', 'data:text/html,<script>run()</script>', 'blob:x']) {
        assert.strictEqual(await clean(el('a', { href }, 'here')), '<a>here</>', href);
    }
    assert.strictEqual(await clean(el('img', { src: 'data:image/svg+xml,<svg onload=run()>' })), '<img></>');
    assert.strictEqual(await clean(el('svg', { onload: 'run()' }, el('path', { d: 'M0 0', onclick: 'run()' }), el('script', {}, 'run()'))), '<svg><path d="M0 0"></></>');
    assert.strictEqual(await clean(el('form', { action: 'x' }, el('button', { onclick: 'run()' }, 'press'), el('input', { type: 'password' }))), 'press');
    assert.strictEqual(await clean(el('div', { class: 'modal visible' }, 'text')), '<div>text</>');
});

test('what Markdown shows is left as it was', async () => {
    for (const same of [
        el('a', { href: 'https://example.com/a?b=c#d' }, 'link'), el('a', { href: 'mailto:a@example.com' }, 'mail'), el('a', { href: '/?id=Trip' }, 'pad'),
        el('img', { src: 'https://example.com/a.png', alt: 'a picture' }), el('img', { src: 'data:image/png;base64,AAAA' }),
        el('table', {}, el('thead', {}, el('tr', {}, el('th', { align: 'right', colspan: '2' }, 'a')))),
        el('pre', {}, el('code', { class: 'hljs language-bash' }, el('span', { class: 'hljs-title function_' }, 'ls'))),
        el('div', { class: 'markdown-alert markdown-alert-tip' }, el('p', { class: 'markdown-alert-title' }, el('svg', { viewBox: '0 0 16 16', class: 'octicon octicon-info' }, el('path', { d: 'M0 8' })), 'Tip')),
        el('details', { open: '' }, el('summary', {}, 'more'), 'text'), el('ol', { start: '3' }, el('li', {}, 'c')),
    ]) assert.strictEqual(await clean(same), show(same));
    // Links inside the pad still find their heading, under a name that is no part of the app's.
    assert.strictEqual(await clean(el('h2', { id: 'trip' }, 'Trip'), el('a', { href: '#trip' }, 'Jump')), '<h2 id="pad-trip">Trip</><a href="#pad-trip">Jump</>');
    assert.strictEqual(await clean(el('li', {}, el('input', { checked: '', disabled: '', type: 'checkbox' }), ' done')), '<li><input checked="" type="checkbox" disabled=""></> done</>');
});

test('search marks what was looked for and shows names as text', async () => {
    global.document = { createElement: (tag) => ({ tag }) };
    const { default: SearchManager } = await import('../public/managers/search.js');
    const parts = SearchManager.prototype.highlightMatch.call({ query: '<IMG (' }, 'a <img ( src=x onerror=run()>');
    assert.deepStrictEqual(parts, ['a ', { tag: 'mark', textContent: '<img (' }, ' src=x onerror=run()>']);
});

test('no page file writes a pad or its name as HTML', () => {
    const dir = path.join(__dirname, '../public'), files = ['app.js', ...fs.readdirSync(path.join(dir, 'managers')).map((f) => `managers/${f}`)];
    const written = files.flatMap((f) => [...fs.readFileSync(path.join(dir, f), 'utf8').matchAll(/innerHTML\s*=\s*([^;\n]*)/g)].map((m) => `${f}: ${m[1].trim()}`));
    // Fixed markup, and the print text that getFormattedContentForPrint has cleaned already.
    assert.deepStrictEqual(written.sort(), [
        "app.js: '<br/><strong>One or more Collaborators are connected<strong><br/>'",
        'managers/preview.js: `', 'managers/preview.js: formattedContent', 'managers/preview.js: target',
        'managers/search.js: ""', 'managers/search.js: ""',
    ]);
});
