'use strict';

// Optional native desktop test: only synthetic exports and isolated userData.
// Native picker responses are mocked in main; the sandboxed preload/IPC,
// Python backend, registry, DOM and actual Electron window remain real.
const { _electron: electron } = require('playwright');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const ROOT = path.resolve(__dirname, '../..');

(async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'chat-ui-smoke-'));
    const artifacts = process.env.CHAT_ARCHIVE_ARTIFACTS || fs.mkdtempSync(path.join(os.tmpdir(), 'chat-ui-artifacts-'));
    fs.mkdirSync(artifacts, { recursive: true });
    const source = path.join(root, 'Synthetic export'), parent = path.join(root, 'storage'), userData = path.join(root, 'user-data');
    fs.mkdirSync(source); fs.mkdirSync(parent); fs.mkdirSync(userData);
    const legacy = JSON.stringify({ archives: [{ archiveId: 'old', label: 'Old cache', path: '/unused/synthetic/path' }] });
    fs.writeFileSync(path.join(userData, 'config.json'), legacy);
    const longBody = '한글😀e\u0301'.repeat(12000);
    const hostileSender = '<img src=x onerror=alert(1)>';
    const lines = ['Talk synthetic', '저장한 날짜 : 2026-05-27 오후 4:13', '', '2026년 5월 25일 월요일'];
    for (let i = 0; i < 205; i++) {
        const sender = i === 0 ? hostileSender : 'Alice';
        // Keep all records in 08:00-11:24 AM; 12 AM would sort before 09 AM.
        const hour = String(8 + Math.floor(i / 60));
        lines.push(`2026-05-25 오전 ${hour}:${String(i % 60).padStart(2, '0')}, ${sender} : ${i === 1 ? longBody : `Synthetic message ${i}`}`);
    }
    fs.writeFileSync(path.join(source, 'chat.txt'), lines.join('\n'));
    fs.writeFileSync(path.join(source, '20260525_090100_1.jpg'), Buffer.from('synthetic attachment'));
    const before = fs.readFileSync(path.join(source, 'chat.txt'));
    const env = { ...process.env, CHAT_ARCHIVE_USER_DATA: userData, NODE_ENV: 'production' };
    delete env.ELECTRON_RUN_AS_NODE;
    let app;
    const rendererErrors = [];
    const launch = async () => {
        app = await electron.launch({ executablePath: require('electron'), args: [ROOT], env, timeout: 30000 });
        const page = await app.firstWindow();
        // Prove the upgraded binary is running, not a previously cached executable.
        const runtime = await app.evaluate(({ app, BrowserWindow }) => ({
            version: process.versions.electron,
            preferences: BrowserWindow.getAllWindows()[0].webContents.getLastWebPreferences(),
        }));
        assert.equal(runtime.version, require('electron/package.json').version);
        assert.equal(runtime.preferences.sandbox, true);
        assert.equal(runtime.preferences.contextIsolation, true);
        assert.equal(runtime.preferences.nodeIntegration, false);
        page.setDefaultTimeout(30000);
        page.on('pageerror', error => { rendererErrors.push(error.message); });
        await page.waitForFunction(() => window.archivesAPI && document.getElementById('status'));
        return page;
    };
    try {
        let page = await launch();
        await app.evaluate(({ dialog }, folders) => {
            let index = 0;
            dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [folders[index++]] });
            dialog.showMessageBox = async () => ({ response: 0 });
        }, [source, parent]);
        await page.getByRole('button', { name: 'Import archive', exact: true }).click();
        await page.waitForFunction(() => document.querySelectorAll('.message').length === 100);
        assert.equal(await page.locator('.username').first().textContent(), hostileSender);
        assert.equal(await page.locator('.username img').count(), 0);
        assert.equal(await page.evaluate(() => typeof window.require), 'undefined');
        assert.equal(await page.evaluate(() => typeof window.electronAPI), 'undefined');
        assert.equal((await page.evaluate(() => window.archivesAPI.open('../escape'))).ok, false);
        await page.screenshot({ path: path.join(artifacts, 'first-page.png') });
        await page.getByRole('button', { name: 'View full message' }).click();
        await page.waitForFunction(() => document.getElementById('bodyLabel').textContent === 'Part 1');
        await page.screenshot({ path: path.join(artifacts, 'body.png') });
        assert.equal(await page.locator('#bodyText').evaluate(element => element.scrollWidth <= element.clientWidth), true);
        const parts = [];
        for (let number = 1; number <= 10; number++) {
            parts.push(await page.locator('#bodyText').textContent());
            if (await page.locator('#bodyNext').isDisabled()) break;
            await page.locator('#bodyNext').click();
            await page.waitForFunction(n => document.getElementById('bodyLabel').textContent === `Part ${n}`, number + 1);
        }
        assert.equal(parts.join(''), longBody);
        await page.getByRole('button', { name: 'Close message', exact: true }).click();
        // Delay a real IPC reply, then close the viewer before it arrives.
        await app.evaluate(({ ipcMain }) => {
            ipcMain.removeHandler('archives:body');
            ipcMain.handle('archives:body', () => new Promise(resolve => { global.__smokeBodyReply = resolve; }));
        });
        await page.getByRole('button', { name: 'View full message' }).click();
        await page.waitForFunction(() => document.getElementById('bodyStatus').textContent === 'Loading…');
        await page.getByRole('button', { name: 'Close message', exact: true }).click();
        await app.evaluate(() => global.__smokeBodyReply({ ok: true, value: { content: 'STALE_BODY', complete: true, nextCursor: null } }));
        await page.waitForFunction(() => !document.getElementById('bodyDialog').open && document.getElementById('bodyText').textContent === '');
        await page.getByRole('button', { name: 'Next page', exact: true }).click();
        await page.waitForFunction(() => document.getElementById('pageLabel').textContent.startsWith('Page 2'));
        assert.equal(await page.locator('.message').count(), 100);
        const pageTwoScroll = await page.locator('.chat-box').evaluate(element => { element.scrollTop = 240; return element.scrollTop; });
        await page.getByRole('button', { name: 'Next page', exact: true }).click();
        await page.waitForFunction(() => document.querySelectorAll('.message').length === 5);
        assert.equal(await page.getByRole('button', { name: 'Next page', exact: true }).isDisabled(), true);
        await page.getByRole('button', { name: 'Previous page', exact: true }).click();
        await page.waitForFunction(() => document.getElementById('pageLabel').textContent.startsWith('Page 2'));
        assert.equal(await page.locator('.chat-box').evaluate(element => element.scrollTop), pageTwoScroll);
        await page.screenshot({ path: path.join(artifacts, 'desktop.png') });
        await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(420, 760));
        await page.screenshot({ path: path.join(artifacts, 'narrow.png') });
        assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true);
        assert.equal(await page.locator('.message').count(), 100);
        assert.deepEqual(fs.readFileSync(path.join(source, 'chat.txt')), before);
        const data = JSON.parse(fs.readFileSync(path.join(userData, 'archive-registry.json'), 'utf8'));
        assert.equal(data.archives.length, 1); assert.equal(data.pending.length, 0);
        assert.equal(data.archives[0].messageCount, 205);
        const saved = data.archives[0];
        await app.close(); app = null;
        fs.rmSync(source, { recursive: true });
        page = await launch();
        await page.waitForFunction(() => document.querySelectorAll('.message').length === 100);
        assert.equal(await page.locator('#archiveTitle').textContent(), 'Synthetic export');
        assert.equal(fs.readFileSync(path.join(userData, 'config.json'), 'utf8'), legacy);
        // A delayed page from the old archive must not overwrite a new selection.
        await app.evaluate(({ ipcMain }) => {
            ipcMain.removeHandler('archives:messages');
            ipcMain.handle('archives:messages', () => new Promise(resolve => { global.__smokePageReply = resolve; }));
        });
        await page.getByRole('button', { name: 'Next page', exact: true }).click();
        await page.waitForFunction(() => document.querySelector('.chat-box').getAttribute('aria-busy') === 'true');
        await page.getByRole('button', { name: 'Old cache Reimport required' }).click();
        await page.waitForFunction(() => document.getElementById('status').textContent === 'Reimport required');
        await app.evaluate(() => global.__smokePageReply({ ok: true, value: { messages: [{ id: 999, sender: 'STALE_PAGE',
            timestamp: null, type: 'text', content: 'STALE_PAGE', contentTruncated: false }], nextCursor: null } }));
        assert.equal(await page.locator('.message').count(), 0);
        assert.equal(fs.existsSync(path.join(saved.destination, 'archive.sqlite')), true);
        // Startup on a disconnected location must preserve the association and
        // block the chat. Restoring it is not relocation: recheck the saved path.
        await app.close(); app = null;
        const registryPath = path.join(userData, 'archive-registry.json');
        const registryBefore = fs.readFileSync(registryPath);
        const parked = path.join(parent, 'temporarily-offline');
        fs.renameSync(saved.destination, parked);
        page = await launch();
        await page.waitForFunction(() => document.querySelector('.archive-entry[data-state="location_unavailable"]'));
        assert.equal(await page.locator('.message').count(), 0);
        assert.equal(await page.locator('#nextPage').isDisabled(), true);
        assert.equal(await page.locator('#forgetArchive').isEnabled(), true);
        assert.equal(await page.locator('#checkArchive').isEnabled(), true);
        assert.ok((await page.locator('#status').textContent()).includes('Location unavailable'));
        await page.screenshot({ path: path.join(artifacts, 'unavailable-desktop.png') });
        await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(420, 760));
        await page.screenshot({ path: path.join(artifacts, 'unavailable-narrow.png') });
        assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true);
        assert.deepEqual(fs.readFileSync(registryPath), registryBefore);
        fs.renameSync(parked, saved.destination);
        await page.getByRole('button', { name: 'Check archive status' }).click();
        await page.waitForFunction(() => document.querySelectorAll('.message').length === 100);
        assert.equal(await page.locator('.archive-entry[data-state="ready"]').count(), 1);
        assert.deepEqual(fs.readFileSync(registryPath), registryBefore);
        // A drive disappearing after a successful check is found by the existing
        // backend page validation; stale content must be cleared, not cached.
        fs.renameSync(saved.destination, parked);
        await page.getByRole('button', { name: 'Next page', exact: true }).click();
        await page.waitForFunction(() => document.querySelector('.archive-entry[data-state="location_unavailable"]'));
        assert.equal(await page.locator('.message').count(), 0);
        fs.renameSync(parked, saved.destination);
        await page.getByRole('button', { name: 'Check archive status' }).click();
        await page.waitForFunction(() => document.querySelectorAll('.message').length === 100);
        assert.deepEqual(fs.readFileSync(registryPath), registryBefore);
        // Deliberately reverse startup list replies. A stale unchecked snapshot
        // cannot replace ready or prevent startup from selecting the latest chat.
        const snapshot = (await page.evaluate(() => window.archivesAPI.list())).value;
        await app.evaluate(({ ipcMain }, snapshot) => {
            global.__smokeList = { ...snapshot, revision: snapshot.revision + 1 };
            let calls = 0;
            ipcMain.removeHandler('archives:list');
            ipcMain.handle('archives:list', () => {
                if (++calls === 2) return new Promise(resolve => { global.__smokeListReply = resolve; });
                return { ok: true, value: global.__smokeList };
            });
        }, snapshot);
        await page.reload();
        await page.waitForFunction(() => document.querySelector('.archive-entry[data-state="ready"]'));
        assert.equal(await app.evaluate(() => typeof global.__smokeListReply), 'function');
        await app.evaluate((_electron, snapshot) => global.__smokeListReply({ ok: true,
            value: { ...snapshot, archives: snapshot.archives.map(entry => entry.kind === 'managed' ?
                { ...entry, state: 'unchecked', reason: null } : entry) } }), snapshot);
        await page.waitForFunction(() => document.querySelectorAll('.message').length === 100);
        // These injected observations exercise every blocked UI state without
        // damaging even synthetic archives. Backend classification has own tests.
        for (const state of ['checking', 'identity_mismatch', 'unsupported', 'incomplete', 'integrity_issue', 'check_failed']) {
            await app.evaluate(({ BrowserWindow }, state) => {
                global.__smokeList.revision++;
                global.__smokeList.archives = global.__smokeList.archives.map(entry => entry.kind === 'managed' ?
                    { ...entry, state, reason: null } : entry);
                BrowserWindow.getAllWindows()[0].webContents.send('archives:availability', { revision: global.__smokeList.revision });
            }, state);
            await page.waitForFunction(state => document.querySelector(`.archive-entry[data-state="${state}"]`), state);
            assert.equal(await page.locator('.message').count(), 0);
            assert.equal(await page.locator('#nextPage').isDisabled(), true);
            assert.equal(await page.locator('#checkArchive').isDisabled(), state === 'checking');
        }
        await app.evaluate(({ BrowserWindow }) => {
            global.__smokeList.revision++;
            global.__smokeList.archives = global.__smokeList.archives.filter(entry => entry.kind !== 'managed');
            BrowserWindow.getAllWindows()[0].webContents.send('archives:availability', { revision: global.__smokeList.revision });
        });
        await page.waitForFunction(() => document.getElementById('archiveTitle').textContent === 'Chat');
        assert.equal(await page.locator('#checkArchive').isDisabled(), true);
        assert.equal(await page.locator('.message').count(), 0);
        assert.deepEqual(rendererErrors, []);
        console.log(JSON.stringify({ result: 'passed', messages: 205, screenshots: artifacts }));
    } finally {
        if (app) await app.close();
        fs.rmSync(root, { recursive: true, force: true });
    }
})().catch(error => { console.error(error); process.exitCode = 1; });
