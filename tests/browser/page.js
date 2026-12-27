const test = require('node:test');
const assert = require('node:assert');
const playwright = require('playwright');
const { start, filesOf, freePort, LIST } = require('../start-server');

// What only a real browser shows: where the focus is, what a key does, what a screen reader is told, what has room.
module.exports = (engine) => test(engine, { timeout: 120000 }, async (t) => {
    const browser = await playwright[engine].launch();
    t.after(() => browser.close());
    const TAB = engine === 'webkit' && process.platform === 'darwin' ? 'Alt+Tab' : 'Tab';   // Safari's Tab on a Mac passes over buttons
    const focus = (p) => p.evaluate(() => document.activeElement.id);
    // One page on a server of its own, with the pad "Recipes" open.
    const open = async (t, { width = 1280, before = () => {}, server, loses = false, ...more } = {}) => {
        server ??= await start(t);
        const context = await browser.newContext({ baseURL: server.base, viewport: { width, height: 844 }, serviceWorkers: 'block', ...more });
        t.after(() => context.close());
        const p = await context.newPage(), wrong = [];
        p.setDefaultTimeout(4000);
        if (!loses) p.on('pageerror', (err) => wrong.push(err.message));   // Safari calls each request that a stop or a reload cut short an error
        t.after(() => assert.deepStrictEqual(wrong, []));
        await before(p, server);
        await p.goto('/?id=Recipes');
        // The first page of a cold WebKit took more than 4 s there with the other test files running beside it.
        if (!more.unready) await p.waitForFunction(() => document.getElementById('editor').value === 'Recipes text', null, { timeout: 20000 });
        // Drawn once, before anything is clicked: a click waits for two frames, and WebKit without a graphics card (GitHub's machines)
        // was seen to need 3.8 s for the first two of this page while its script had nothing to do.
        await p.evaluate(() => new Promise((drawn) => requestAnimationFrame(() => requestAnimationFrame(drawn))));
        return Object.assign(p, { server });
    };

    await t.test('Enter opens a window and does nothing more; a new Enter submits it', async (t) => {
        const p = await open(t), changes = [];
        p.on('request', (r) => { if (r.method() !== 'GET') changes.push(r.method()); });
        for (const [button, name, field] of [['rename-notepad', 'Rename Notepad', 'rename-input'], ['settings-button', 'Settings', 'settings-remote-connection-messages']]) {
            const box = p.getByRole('dialog', { name });
            for (const how of [() => p.keyboard.press('Enter'), () => p.keyboard.press('Space'), () => p.locator(`#${button}`).click()]) {
                await p.locator(`#${button}`).focus();
                await how();
                assert.ok(await box.isVisible());
                assert.strictEqual(await focus(p), field);
                await p.keyboard.press('Escape');
                assert.ok(!await box.isVisible());
            }
            await p.locator(`#${button}`).focus();
            await p.keyboard.down('Enter'); await p.keyboard.down('Enter'); await p.keyboard.down('Enter');   // held down
            await p.keyboard.up('Enter');
            assert.ok(await box.isVisible());
            await p.keyboard.press('Escape');
        }
        assert.deepStrictEqual([changes, await p.locator('.toast').count()], [[], 0]);
        await p.locator('#rename-notepad').focus();
        await p.keyboard.press('Enter');
        await p.locator('#rename-input').fill('Dinner');
        await p.keyboard.down('Enter');
        await p.locator('#rename-modal').waitFor({ state: 'hidden' });
        await p.keyboard.down('Enter');   // still held: the button that has the focus again does not open it anew
        await p.keyboard.up('Enter');
        assert.ok(!await p.locator('#rename-modal').isVisible());
        assert.deepStrictEqual([changes, await focus(p)], [['PUT'], 'rename-notepad']);
        assert.strictEqual((await p.server.pads())[1].name, 'Dinner');
    });

    await t.test('a window has a name, keeps Tab inside and gives the focus back to its button', async (t) => {
        const p = await open(t);
        for (const [button, name, first] of [['delete-notepad', 'Delete Notepad', 'delete-cancel'], ['download-notepad', 'Download Format', 'download-cancel'],
            ['rename-notepad', 'Rename Notepad', 'rename-input'], ['settings-button', 'Settings', 'settings-remote-connection-messages'], ['search-open', 'Search', 'search-box']]) {
            await p.locator(`#${button}`).focus();
            await p.keyboard.press('Enter');
            const box = p.getByRole('dialog', { name });
            assert.ok(await box.isVisible(), name);
            assert.strictEqual(await focus(p), first);
            for (const key of [...Array(8).fill(TAB), ...Array(8).fill(`Shift+${TAB}`)]) {
                await p.keyboard.press(key);
                assert.ok(await box.evaluate((el) => el.contains(document.activeElement)), `${name}: ${key} left it`);
            }
            assert.deepStrictEqual(await p.evaluate(() => ['copy-link', 'editor', 'ask-input', 'toast-container'].map((id) => !!document.getElementById(id).closest('[inert]'))),
                [true, true, true, false], 'a screen reader gets the messages, and nothing else behind the window');
            await p.keyboard.press('Escape');
            assert.deepStrictEqual([await box.count(), await focus(p)], [0, button]);
        }
        // From the text, by its shortcut: back to the text
        await p.locator('#editor').focus();
        await p.keyboard.press('Control+k');
        await p.keyboard.press('Escape');
        assert.strictEqual(await focus(p), 'editor');
    });

    await t.test('a pad found by the search opens with the focus in its text', async (t) => {
        const p = await open(t);
        await p.locator('#search-open').focus();
        await p.keyboard.press('Enter');
        await p.keyboard.type('Jobs');
        await p.locator('#search-results li').first().waitFor();
        await p.keyboard.press('Enter');
        await p.waitForFunction(() => document.getElementById('editor').value === 'Jobs text' && document.activeElement.id === 'editor');
        assert.ok(!await p.locator('#search-modal').isVisible());
        assert.strictEqual(await p.locator('#search-box').inputValue(), '');
    });

    await t.test('every header button has a name, and messages are read out, also over a window', async (t) => {
        const p = await open(t);
        const header = await p.locator('header').ariaSnapshot();
        assert.ok(!/- (button|combobox)(?! ")/.test(header), header);
        for (const name of ['Copy link', 'Search', 'Settings']) await p.getByRole('button', { name, exact: true }).waitFor();
        await p.route('**/api/notepads/*', (r) => r.fulfill({ status: 500, body: '{}' }));
        await p.locator('#rename-notepad').click();
        await p.keyboard.press('Enter');
        await p.getByRole('status').filter({ hasText: 'Not renamed.' }).waitFor();
        assert.ok(await p.locator('#rename-modal').isVisible());
    });

    await t.test('no header button moves when the pads arrive, and nothing of the preview is loaded', async (t) => {
        for (const width of [820, 1440]) {
            let arrive, asked = [];
            const held = new Promise((r) => { arrive = r; });
            const p = await open(t, { width, unready: true, before: async (page) => {
                page.on('request', (r) => asked.push(new URL(r.url()).pathname));
                await page.route(/\/api\/(config|notepads)$/, async (r) => { await held; await r.continue(); });
            } });
            const at = () => p.evaluate(() => [...document.querySelectorAll('header button')].map((b) => b.getBoundingClientRect().x));
            const before = await at();
            arrive();
            await p.waitForFunction(() => document.getElementById('editor').value === 'Recipes text');
            assert.deepStrictEqual(await at(), before, `${width} px`);
            assert.deepStrictEqual(asked.filter((url) => /preview|marked|highlight/.test(url)), []);
        }
    });

    await t.test('the preview opens, is never wider than its box, and lets a wide table scroll inside itself', async (t) => {
        const p = await open(t, { width: 390 }), cell = 'word'.repeat(15);
        await p.locator('#editor').fill(`# Title\n\nSee https://example.com/${'long'.repeat(40)} and **bold**.\n\n| a | b |\n|---|---|\n| ${cell} | ${cell} |\n\n\`\`\`js\nconst ${'x'.repeat(200)} = 1;\n\`\`\``);
        for (const mode of ['split-view', 'preview-only']) {
            await p.locator('#preview-markdown').click();
            await p.locator(`#editor-preview-wrapper.${mode} #preview-pane pre code .hljs-keyword`).waitFor();
            const [box, table] = await p.evaluate(() => ['#preview-container', '#preview-pane table'].map((s) => { const e = document.querySelector(s); return e.scrollWidth - e.clientWidth; }));
            assert.ok(box <= 0, `${mode}: ${box} px too wide`);
            assert.ok(table > 0, 'the table scrolls');
        }
        // The kit's rules still go over the preview's own
        assert.deepStrictEqual(await p.evaluate(() => [...document.querySelectorAll('link[rel=stylesheet]')].map((l) => l.href.split('/').pop())), ['base.css', 'styles.css', 'preview-styles.css', 'kit.css', 'github.min.css']);
        await p.locator('#preview-markdown').click();
        assert.ok(!await p.locator('#preview-container').isVisible());
    });

    await t.test('Tab indents; Escape, then Tab, leaves the text for the buttons', async (t) => {
        const p = await open(t), editor = p.locator('#editor'), at = async () => [await focus(p), await editor.inputValue()];
        const press = async (...keys) => { for (const key of keys) await p.keyboard.press(key); return at(); };
        await editor.evaluate((e) => e.setSelectionRange(0, 0));
        assert.deepStrictEqual(await press('Tab'), ['editor', '  Recipes text']);
        assert.deepStrictEqual(await press('Shift+Tab'), ['editor', 'Recipes text']);
        assert.deepStrictEqual(await press('Escape', TAB), ['copy-link', 'Recipes text']);
        await editor.focus();
        assert.deepStrictEqual(await press('Escape', `Shift+${TAB}`), ['preview-markdown', 'Recipes text']);
        await editor.focus();
        assert.deepStrictEqual(await press('Escape', 'x', 'Tab'), ['editor', 'x  Recipes text'], 'typing on takes it back');
        assert.deepStrictEqual(await press('Escape', 'ArrowRight', 'Tab'), ['editor', 'x  R  ecipes text']);
    });

    await t.test('the back button changes the pad and closes the window that was open over it', async (t) => {
        const p = await open(t);
        for (const [button, box] of [['rename-notepad', 'rename-modal'], ['download-notepad', 'download-modal'], ['settings-button', 'settings-modal'], ['search-open', 'search-modal']]) {
            await p.locator('#notepad-selector').selectOption({ label: 'Jobs' });
            await p.waitForFunction(() => document.getElementById('editor').value === 'Jobs text');
            await p.locator(`#${button}`).focus();
            await p.keyboard.press('Enter');
            assert.ok(await p.locator(`#${box}`).isVisible());
            await p.evaluate(() => history.back());
            await p.waitForFunction(() => document.getElementById('editor').value === 'Recipes text');
            assert.deepStrictEqual([await p.locator(`#${box}`).isVisible(), await focus(p)], [false, 'editor'], box);
        }
    });

    await t.test('a link opens the pad of that very name, not one in other capitals', async (t) => {
        const pads = [...LIST.notepads, { id: '1790000000003', name: 'recipes' }];
        const p = await open(t, { server: await start(t, JSON.stringify({ notepads: pads })) }), select = p.locator('#notepad-selector');
        for (const [link, id] of [['recipes', '1790000000003'], ['Recipes', '1790000000001'], ['jobs', '1790000000002']]) {
            await p.goto(`/?id=${link}`);
            await p.waitForFunction(() => !document.getElementById('editor').readOnly);
            assert.strictEqual(await select.inputValue(), id, link);
        }
    });

    await t.test('with the keyboard of a phone up, every window stays above it and scrolls inside', async (t) => {
        const p = await open(t, { width: 390 }), top = 40, height = 230;
        await p.evaluate(([top, height]) => {   // What iOS does: only the visible part gets smaller, and may move down
            Object.defineProperties(visualViewport, { height: { value: height, configurable: true }, offsetTop: { value: top, configurable: true } });
            visualViewport.dispatchEvent(new Event('resize'));
        }, [top, height]);
        await p.route('**/api/search*', (r) => r.fulfill({ json: { results: Array.from({ length: 30 }, (_, i) => ({ id: `${i}`, name: `Found ${i}`, match: 'notepad' })) } }));
        for (const button of ['rename-notepad', 'delete-notepad', 'download-notepad', 'settings-button', 'search-open']) {
            await p.locator(`#${button}`).focus();
            await p.keyboard.press('Enter');
            const box = p.locator('dialog.visible > div');
            if (button === 'search-open') { await p.keyboard.type('Found'); await box.locator('li').nth(29).waitFor(); }
            await box.evaluate((e) => Promise.all(e.getAnimations().map((a) => a.finished)));
            const places = await box.evaluate((e) => [e, ...e.querySelectorAll('button, input:not([type=radio]), li:last-child')].map((part) => {
                part.scrollIntoView({ block: 'nearest' });
                const { top, bottom } = part.getBoundingClientRect();
                return [part.id || part.className || part.tagName, top, bottom];
            }));
            for (const [part, from, to] of places) assert.ok(from >= top && to <= top + height, `${button}: ${part} is at ${from} to ${to}`);
            await p.keyboard.press('Escape');
        }
    });

    // Its browser holds what the version before this one left there; then the server is a new one.
    for (const vary of [false, true]) await t.test(`an update never shows a stray window, and leaves a whole set of files that works offline${vary ? ' (kept files that vary by origin)' : ''}`, async (t) => {
        const PORT = await freePort(), BASE_URL = `http://127.0.0.1:${PORT}`;
        const env = { PORT, BASE_URL, NODE_ENV: 'production', ALLOWED_ORIGINS: vary ? `${BASE_URL},https://scratch.second` : '*' };
        const old = await start(t, undefined, env, undefined, filesOf(t, 'e30e9f4c15120ee34a7d6bcdb81b50a3a00447a3'));
        const p = await open(t, { server: old, serviceWorkers: 'allow', loses: true });
        const said = [], began = Date.now(), workers = () => p.evaluate(async () => { const r = await navigator.serviceWorker.getRegistration(); return ['installing', 'waiting', 'active'].map((s) => r?.[s]?.state); });
        for (const [type, text] of [['load', () => 'load'], ['console', (m) => m.text().slice(0, 120)]]) p.on(type, (m) => said.push(`${Date.now() - began} ${text(m)}`));
        // [how many versions are kept, the wanted files that are missing, the oldest version]
        const kept = () => p.evaluate(async () => {
            const names = await caches.keys(), cache = await caches.open(names.at(-1) ?? 'none');
            const urls = (await cache.keys()).map((r) => new URL(r.url).pathname);
            return [names.length, ['/app.js', '/Assets/kit.css', '/managers/preview.js', '/js/marked/marked.esm.js', '/js/marked-highlight/index.js', '/js/@highlightjs/languages/css.min.js'].filter((url) => !urls.includes(url)), names[0]];
        }).catch(() => []);   // the page is loading again
        const until = async (what) => { for (let i = 0; i < 200 && !await what(); i++) await new Promise((r) => setTimeout(r, 50)); assert.ok(await what(), `never: ${what}; ${JSON.stringify([await kept(), await workers(), said])}`); };
        await until(async () => { const [names, missing] = await kept(); return names === 1 && missing.length <= 1; });
        await p.evaluate(() => navigator.serviceWorker.ready);
        await p.reload();   // from here on the old worker hands out the old files
        assert.ok(await p.evaluate(() => !!navigator.serviceWorker.controller));
        const [, , before] = await kept();

        await old.stop();
        const now = await start(t, undefined, env);
        const seen = [];
        await p.exposeFunction('sawWindow', (id) => seen.push(id));
        await p.addInitScript(() => setInterval(() => document.querySelectorAll('.modal').forEach((m) => { if (getComputedStyle(m).display !== 'none') window.sawWindow(m.id); }), 20));
        await p.goto('/?id=Recipes');
        await until(async () => { const [names, missing, name] = await kept(); return names === 1 && name !== before && missing.length === 0; });
        await p.waitForTimeout(1200);   // the page loads itself again a second after an update
        await p.waitForFunction(() => document.getElementById('editor').value === 'Recipes text');
        assert.deepStrictEqual(seen, []);

        // The next visit, for a browser that let the old worker go on as long as its page was open
        await p.goto('about:blank');
        await p.goto('/?id=Recipes');
        await until(async () => { const [installing, waiting, active] = await workers().catch(() => []); return !installing && !waiting && active === 'activated'; });
        await p.waitForFunction(() => document.getElementById('editor').value === 'Recipes text');
        if (vary) await p.evaluate(async () => {   // As the server answered for a while
            const cache = await caches.open((await caches.keys())[0]);
            for (const request of await cache.keys()) {
                const answer = await cache.match(request);
                await cache.put(request, new Response(await answer.blob(), { headers: { 'Content-Type': answer.headers.get('Content-Type'), Vary: 'Origin' } }));
            }
        });
        await now.stop();
        await p.locator('#editor').fill('**offline**');
        await p.locator('#preview-markdown').click();
        await p.locator('#preview-pane strong').waitFor();
    });
});
