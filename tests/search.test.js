const test = require('node:test');
const assert = require('node:assert');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

test('only the answer to the last search is shown, and each search asks the server', async () => {
    const element = () => ({ kids: [], on: {}, dataset: {}, classList: { add() {}, remove() {}, contains: () => false }, append() {}, addEventListener(name, run) { this.on[name] = run; }, focus() {},
        replaceChildren(...kids) { this.kids = kids; }, querySelectorAll() { return this.kids; } });
    const list = element();
    const box = element();
    globalThis.document = { getElementById: (id) => ({ 'search-results': list, 'search-box': box })[id] || element(), createElement: element, addEventListener() {} };
    const { default: SearchManager } = await import(pathToFileURL(path.join(__dirname, '../public/managers/search.js')).href);
    const asked = [];
    const search = new SearchManager((url) => new Promise((answer) => asked.push({ url, answer: (...ids) => answer({ json: async () => ({ results: ids.map((id) => ({ id, name: id, match: 'notepad' })) }) }) })), async () => {}, { show() {}, hide: () => search.closed() });
    const shown = () => list.kids.map((li) => li.dataset.id);
    const [old, now] = [search.search('ca'), search.search('cake')];
    assert.match(asked[1].url, /query=cake&page=1$/);
    asked[1].answer('new');
    await now;
    asked[0].answer('old');
    await old;
    assert.deepStrictEqual(shown(), ['new']);

    const again = search.search('cake');        // the pad was renamed since
    assert.strictEqual(asked.length, 3);
    asked[2].answer();
    await again;
    assert.deepStrictEqual(shown(), []);

    const late = search.search('tea');
    search.closeModal();
    asked[3].answer('late');
    await late;
    assert.deepStrictEqual(shown(), []);

    search.addEventListeners();
    const typedOver = search.search('soup');
    box.on.input({ target: { value: '' } });    // more was typed, and its own search has not started yet
    asked[4].answer('soup');
    await typedOver;
    assert.deepStrictEqual(shown(), []);
});
