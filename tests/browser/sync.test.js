const test = require('node:test');
const assert = require('node:assert/strict');
const { chromium } = require('playwright');
const { start, freePort } = require('../start-server');

const ID = '1790000000001';
const NOTE = `/api/notes/${ID}`;
const LINK = '/?id=Recipes';
const editor = (page) => page.locator('#editor');
const shows = (page, text) => page.waitForFunction((value) => document.querySelector('#editor').value === value, text);
const saved = (page) => page.locator('#save-status[data-state="saved"]').waitFor();

test('Scratch across connections', { timeout: 50000 }, async (t) => {
    const browser = await chromium.launch({ args: ['--disable-gpu'] });
    t.after(() => browser.close());

    async function open(t, server, width, options = {}) {
        const context = await browser.newContext({ baseURL: server.base, viewport: { width, height: 844 }, serviceWorkers: 'block', ...options });
        t.after(() => context.close());
        const page = await context.newPage();
        page.setDefaultTimeout(5000);
        return page;
    }

    await t.test('phone and desktop converge when both type in one pad', async (t) => {
        const server = await start(t);
        const desktop = await open(t, server, 1440);
        const phone = await open(t, server, 390);
        await desktop.goto(LINK);
        await phone.goto(LINK);
        await Promise.all([shows(phone, 'Recipes text'), shows(desktop, 'Recipes text')]);
        await Promise.all([
            editor(desktop).fill('Recipes text\nDesktop 🫐'),
            editor(phone).fill('Recipes text\nهاتف 🥕'),
        ]);
        const hasBoth = (page) => page.waitForFunction(() => {
            return ['Desktop 🫐', 'هاتف 🥕'].every((line) => document.querySelector('#editor').value.split('\n').includes(line));
        });
        await Promise.all([hasBoth(phone), hasBoth(desktop)]);
        await Promise.all([saved(phone), saved(desktop)]);
        const savedText = (await server.ask('GET', NOTE)).data.content;
        assert.deepEqual(savedText.split('\n').sort(), ['Desktop 🫐', 'Recipes text', 'هاتف 🥕']);
        assert.equal(await editor(phone).inputValue(), savedText);
        assert.equal(await editor(desktop).inputValue(), savedText);
    });

    await t.test('a socket dropped mid-word still delivers the saved word to a watching device', async (t) => {
        const server = await start(t);
        const desktop = await open(t, server, 1440);
        const phone = await open(t, server, 390);
        let line, upstream;
        await phone.routeWebSocket('**/ws', (socket) => {
            if (line) return socket.close();
            line = socket;
            upstream = socket.connectToServer();
        });
        await desktop.goto(LINK);
        await phone.goto(LINK);
        await Promise.all([shows(phone, 'Recipes text'), shows(desktop, 'Recipes text')]);
        await editor(phone).fill('Recipes text\nblue');
        await line.close();
        await upstream.close();
        await phone.keyboard.insertText('berry 🫐');
        await saved(phone);
        await shows(desktop, 'Recipes text\nblueberry 🫐');
        assert.equal((await server.ask('GET', NOTE)).data.content, await editor(desktop).inputValue());
    });

    await t.test('a phone returning after an hour catches up with the desktop', async (t) => {
        const server = await start(t);
        const desktop = await open(t, server, 1440);
        const phone = await open(t, server, 390);
        let firstLine;
        await phone.addInitScript(() => {
            Object.defineProperty(document, 'visibilityState', { get: () => window.testHidden ? 'hidden' : 'visible' });
        });
        await phone.routeWebSocket('**/ws', (socket) => {
            if (firstLine) return socket.close();
            firstLine = socket.connectToServer();
        });
        await phone.clock.install();
        await desktop.goto(LINK);
        await phone.goto(LINK);
        await Promise.all([shows(phone, 'Recipes text'), shows(desktop, 'Recipes text')]);
        await phone.evaluate(() => {
            window.testHidden = true;
            document.dispatchEvent(new Event('visibilitychange'));
        });
        await firstLine.close();
        await editor(desktop).fill('Shared after sleep.');
        await saved(desktop);
        await phone.clock.fastForward('01:00:00');
        await phone.evaluate(() => {
            window.testHidden = false;
            document.dispatchEvent(new Event('visibilitychange'));
        });
        await shows(phone, 'Shared after sleep.');
    });

    await t.test('a one MiB paste saves exactly and reaches the other device', async (t) => {
        const server = await start(t);
        const desktop = await open(t, server, 1440, { permissions: ['clipboard-read', 'clipboard-write'] });
        const phone = await open(t, server, 390);
        await desktop.goto(LINK);
        await phone.goto(LINK);
        await Promise.all([shows(phone, 'Recipes text'), shows(desktop, 'Recipes text')]);
        const line = `${'A line of synthetic clipboard text. '.repeat(8)}\n`;
        const paste = line.repeat(Math.ceil(1024 * 1024 / line.length)).slice(0, 1024 * 1024);
        assert.equal(Buffer.byteLength(paste), 1024 * 1024);
        await desktop.bringToFront();
        await desktop.evaluate((value) => navigator.clipboard.writeText(value), paste);
        await editor(desktop).focus();
        await desktop.keyboard.press('ControlOrMeta+a');
        await desktop.keyboard.press('ControlOrMeta+v');
        await shows(desktop, paste);
        await saved(desktop);
        await shows(phone, paste);
        assert.ok((await server.ask('GET', NOTE)).data.content === paste);
    });

    await t.test('an offline reload of a named pad shows the unsent draft', async (t) => {
        const PORT = await freePort();
        const server = await start(t, undefined, { PORT });
        const phone = await open(t, server, 390, { serviceWorkers: 'allow' });
        phone.on('dialog', (dialog) => dialog.accept());
        await phone.goto(LINK);
        await shows(phone, 'Recipes text');
        await phone.waitForFunction(() => Boolean(navigator.serviceWorker.controller));
        const buttons = ['new-notepad', 'rename-notepad', 'delete-notepad', 'copy-link']
            .map((id) => phone.locator(`#${id}`));
        const opacity = (button) => button.evaluate((el) => Number(getComputedStyle(el).opacity));
        const online = await Promise.all(buttons.map(opacity));
        await server.stop(); // Context offline emulation does not stop a service worker's own fetches.
        await phone.context().setOffline(true);
        await editor(phone).fill('Recipes text\noffline draft 🥕');
        await phone.reload();
        await shows(phone, 'Recipes text\noffline draft 🥕');
        await phone.getByRole('status').filter({ hasText: 'Offline' }).waitFor();
        assert.equal(await phone.locator('#notepad-selector option:checked').textContent(), 'Recipes');
        for (const [i, button] of buttons.entries()) {
            assert.ok(await button.isDisabled());
            assert.equal(await button.getAttribute('aria-describedby'), 'pad-status');
            assert.ok(await opacity(button) < online[i], 'disabled controls must look dimmer');
        }
        const restarted = await start(t, undefined, { PORT }, server.data);
        await phone.context().setOffline(false);
        await phone.waitForFunction(() => !document.querySelector('#editor').readOnly);
        await saved(phone);
        for (const button of buttons) assert.ok(await button.isEnabled());
        assert.equal((await restarted.ask('GET', NOTE)).data.content, 'Recipes text\noffline draft 🥕');
    });

    await t.test('a device deleting a pad offers to keep the other device’s unsaved words', async (t) => {
        const server = await start(t);
        const desktop = await open(t, server, 1440);
        const phone = await open(t, server, 390);
        const prompts = [];
        phone.on('dialog', (dialog) => {
            prompts.push(dialog.message());
            return dialog.accept();
        });
        await phone.route(`**${NOTE}`, (route) => route.request().method() === 'POST' ? route.abort() : route.continue());
        await desktop.goto(LINK);
        await phone.goto(LINK);
        await Promise.all([shows(phone, 'Recipes text'), shows(desktop, 'Recipes text')]);
        await editor(phone).fill('Recipes text\nKeep me 🥕');
        await phone.locator('#save-status[data-state="error"]').waitFor();
        await desktop.locator('#delete-notepad').click();
        await desktop.locator('#delete-confirm').click();
        await phone.getByText('Your words are now in "Recipes".').waitFor();
        const copies = (await server.pads()).filter(({ name }) => name === 'Recipes');
        assert.equal(prompts.length, 1);
        assert.equal(copies.length, 1);
        assert.notEqual(copies[0].id, ID);
        assert.equal((await server.ask('GET', `/api/notes/${copies[0].id}`)).data.content, 'Recipes text\nKeep me 🥕');
    });

    await t.test('a copied link opens the same pad after it is renamed', async (t) => {
        const server = await start(t);
        const desktop = await open(t, server, 1440);
        const phone = await open(t, server, 390);
        let link;
        await desktop.exposeFunction('rememberClipboard', (value) => { link = value; });
        await desktop.addInitScript(() => {
            Object.defineProperty(navigator.clipboard, 'writeText', { value: window.rememberClipboard });
        });
        await desktop.goto(LINK);
        await shows(desktop, 'Recipes text');
        await desktop.locator('#copy-link').click();
        await desktop.getByText('Link copied to clipboard').waitFor();
        assert.ok(link);
        assert.equal((await server.ask('PUT', `/api/notepads/${ID}`, { name: 'Dinner notes' })).status, 200);
        await phone.goto(link);
        await shows(phone, 'Recipes text');
        assert.equal(await phone.locator('#notepad-selector option:checked').textContent(), 'Dinner notes');
    });

    await t.test('settings preview modes show keyboard focus and have phone-sized targets', async (t) => {
        const server = await start(t);
        const phone = await open(t, server, 390, { hasTouch: true });
        await phone.goto(LINK);
        await shows(phone, 'Recipes text');
        await phone.locator('#settings-button').focus();
        await phone.keyboard.press('Enter');
        await phone.keyboard.press('Tab');
        assert.equal(await phone.evaluate(() => document.activeElement.id), 'settings-default-preview-editor');
        const label = phone.locator('label:has(> #settings-default-preview-editor)');
        const { outline, height } = await label.evaluate((el) => ({
            outline: getComputedStyle(el).outlineStyle,
            height: el.offsetHeight,
        }));
        assert.equal(outline, 'solid');
        assert.ok(height >= 44);
        assert.ok(await phone.getByRole('radiogroup', { name: 'Default preview mode' }).isVisible());
    });
});
