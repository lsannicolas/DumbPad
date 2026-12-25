const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

// The worker's own script, with a browser's caches as plain lists, in the order they were made.
const code = fs.readFileSync(path.join(__dirname, '../public/service-worker.js'), 'utf8');

function worker(stored, version = '2') {
    const caches = {
        keys: async () => [...stored.keys()],
        delete: async (name) => stored.delete(name),
        open: async (name) => {
            if (!stored.has(name)) stored.set(name, []);
            return { keys: async () => stored.get(name), addAll: async (files) => { stored.set(name, files.map((f) => `${f}@${version}`)); } };
        },
        match: async (file) => [...stored.values()].flat().find((f) => f.startsWith(`${file}@`)),
    };
    const answers = { '/api/config': { version }, '/asset-manifest.json': ['/app.js'] }, on = {};
    vm.runInNewContext(code, { caches, console: { log() {}, warn() {}, error() {} }, fetch: async (url) => ({ json: async () => answers[url] }),
        self: { addEventListener: (type, run) => { on[type] = run; } } });
    return {
        check: () => new Promise((resolve) => { on.message({ data: { type: 'CHECK_VERSION' }, ports: [{ postMessage: resolve }] }); }),
        shown: () => caches.match('/app.js'),
    };
}

test('a version check leaves only the files of the version the server has', async () => {
    const old = ['DUMBPAD_CACHE_1', ['/app.js@1']], now = ['DUMBPAD_CACHE_2', ['/app.js@2']];
    for (const [what, stored, updated, firstInstall] of [
        ['nothing stored yet', [], true, true],
        ['an older version', [old], true, false],
        ['a check cut short before it took the older version away', [old, now], true, false],
        ['a check cut short before the new files were there', [old, ['DUMBPAD_CACHE_2', []]], true, false],
        ['up to date', [now], false, false],
    ]) {
        const files = new Map(stored), page = worker(files), said = await page.check();
        assert.deepEqual([said.updated, said.firstInstall], [updated, firstInstall], what);
        assert.equal(await page.shown(), '/app.js@2', what);
        assert.deepEqual([...files.keys()], ['DUMBPAD_CACHE_2'], what);
        assert.equal((await page.check()).updated, false, `${what}: and then it is quiet`);
    }
});
