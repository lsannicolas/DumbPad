const test = require('node:test');
const assert = require('node:assert');
const playwright = require('playwright');
const { start } = require('../start-server');

// What only a real browser shows: where the focus is, what a key does, what a screen reader is told, what has room.
module.exports = (engine) => test(engine, { timeout: 120000 }, async (t) => {
    const browser = await playwright[engine].launch();
    t.after(() => browser.close());
    const TAB = engine === 'webkit' && process.platform === 'darwin' ? 'Alt+Tab' : 'Tab';   // Safari's Tab on a Mac passes over buttons
    const focus = (p) => p.evaluate(() => document.activeElement.id);
    // One page on a server of its own, with the pad "Recipes" open.
    const open = async (t, { width = 1280, before = () => {}, ...more } = {}) => {
        const server = await start(t), context = await browser.newContext({ baseURL: server.base, viewport: { width, height: 844 }, serviceWorkers: 'block', ...more });
        t.after(() => context.close());
        const p = await context.newPage(), wrong = [];
        p.setDefaultTimeout(4000);
        p.on('pageerror', (err) => wrong.push(err.message));
        t.after(() => assert.deepStrictEqual(wrong, []));
        await before(p, server);
        await p.goto('/?id=Recipes');
        if (!more.unready) await p.waitForFunction(() => document.getElementById('editor').value === 'Recipes text');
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
});
