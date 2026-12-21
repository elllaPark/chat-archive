'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { createArchiveRegistry } = require('../../src/electron/archiveRegistry');
const { createArchiveController, installArchiveIPC } = require('../../src/electron/archiveController');

function setup(t, options = {}) {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'archive-controller-')));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const source = path.join(root, 'source'), parent = path.join(root, 'storage'), userData = path.join(root, 'app');
    fs.mkdirSync(source); fs.mkdirSync(parent);
    const registry = createArchiveRegistry(userData);
    const summary = { archiveId: 'archive-one', messageCount: 2, assetCount: 1, fileCount: 2 };
    let picks = 0;
    const calls = [];
    const service = { ready: async () => {},
        importArchive: async (src, dest) => { calls.push(['import', src, dest]); return summary; },
        resume: async dest => { calls.push(['resume', dest]); return summary; },
        inspect: async dest => { calls.push(['inspect', dest]); return summary; },
        messages: async (...args) => { calls.push(['messages', ...args]); return { messages: [] }; },
        messageBody: async (...args) => { calls.push(['body', ...args]); return {}; },
        ...options.service };
    const dialog = { showOpenDialog: async () => ({ canceled: false, filePaths: [picks++ === 0 ? source : parent] }),
        showMessageBox: async () => ({ response: 0 }), ...options.dialog };
    const controller = createArchiveController({ service, registry, dialog });
    return { root, source, parent, userData, registry, service, dialog, controller, summary, calls };
}

test('picker import promotes inspected identity and only resolves registered paths', async t => {
    const env = setup(t);
    const result = await env.controller.add({});
    assert.equal(result.archiveId, env.summary.archiveId);
    const data = env.registry.load();
    assert.equal(data.pending.length, 0);
    assert.ok(data.archives[0].destination.startsWith(env.parent + path.sep));
    assert.ok(!JSON.stringify(env.controller.list()).includes(env.root));
    await env.controller.open(result.archiveId);
    await env.controller.messages(result.archiveId, null);
    assert.equal(env.calls.at(-1)[1], data.archives[0].destination);
    assert.equal(env.controller.getStatus().busy, false);
});

test('cancelling either picker or confirmation writes no registry or archive', async t => {
    for (const stage of [0, 1, 2]) {
        const env = setup(t);
        let picks = 0;
        env.dialog.showOpenDialog = async () => ({ canceled: picks === stage,
            filePaths: [picks++ === 0 ? env.source : env.parent] });
        if (stage === 2) env.dialog.showMessageBox = async () => ({ response: 1 });
        assert.equal((await env.controller.add({})).canceled, true);
        assert.equal(env.calls.length, 0);
        assert.equal(fs.existsSync(env.userData), false);
    }
});

test('overlapping source and storage is rejected without writes', async t => {
    const env = setup(t, { dialog: { showOpenDialog: async () => ({ canceled: false, filePaths: [] }) } });
    env.dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [env.source] });
    await assert.rejects(env.controller.add({}), { code: 'source_destination_overlap' });
    assert.equal(env.registry.load().pending.length, 0);
    assert.equal(env.controller.isBusy(), false);
});

test('duplicate starts are blocked across dialogs and running imports', async t => {
    let release;
    const env = setup(t, { service: { ready: () => new Promise(resolve => { release = resolve; }) } });
    const first = env.controller.add({});
    await assert.rejects(env.controller.add({}), { code: 'import_busy' });
    release(); await first;
});

test('failed import persists a pending attempt that survives restart and retry', async t => {
    const env = setup(t, { service: { importArchive: async () => { throw new Error('private source path'); } } });
    await assert.rejects(env.controller.add({}));
    assert.equal(env.controller.getStatus().error, 'archive_operation_failed');
    const attempt = env.registry.load().pending[0];
    assert.equal(attempt.state, 'failed');
    env.service.importArchive = async () => env.summary;
    const restarted = createArchiveController({ service: env.service, registry: createArchiveRegistry(env.userData), dialog: env.dialog });
    await restarted.resume(attempt.id);
    assert.equal(restarted.list().pending.length, 0);
    assert.equal(restarted.list().archives.length, 1);
});

test('completed backend with registration failure remains retryable without reimport', async t => {
    const env = setup(t);
    const original = env.registry.update;
    let writes = 0;
    env.registry.update = change => {
        if (++writes === 2) throw Object.assign(new Error(), { code: 'registry_save_failed' });
        return original(change);
    };
    await assert.rejects(env.controller.add({}), { code: 'registry_save_failed' });
    const attempt = env.registry.load().pending[0];
    fs.mkdirSync(attempt.destination);
    fs.writeFileSync(path.join(attempt.destination, 'archive.sqlite'), 'synthetic completion');
    env.registry.update = original;
    await env.controller.resume(attempt.id);
    assert.equal(env.calls.filter(item => item[0] === 'import').length, 1);
    assert.equal(env.calls.at(-1)[0], 'resume');
});

test('forget preserves archive files and legacy config/cache byte for byte', async t => {
    const env = setup(t);
    await env.controller.add({});
    const dest = env.registry.load().archives[0].destination;
    fs.mkdirSync(dest); fs.writeFileSync(path.join(dest, 'keep.txt'), 'keep');
    const legacy = JSON.stringify({ archives: [{ archiveId: 'old', path: '/private/source', label: '<img src=x>' }] });
    fs.writeFileSync(path.join(env.userData, 'config.json'), legacy);
    const list = env.controller.list();
    assert.equal(list.archives.at(-1).kind, 'legacy');
    await assert.rejects(env.controller.open('legacy_0'), { code: 'legacy_reimport_required' });
    env.controller.forget(env.summary.archiveId);
    assert.equal(fs.readFileSync(path.join(dest, 'keep.txt'), 'utf8'), 'keep');
    assert.equal(fs.readFileSync(path.join(env.userData, 'config.json'), 'utf8'), legacy);
});

test('corrupt registry fails closed; atomic rename failure preserves old data', t => {
    const env = setup(t);
    fs.mkdirSync(env.userData);
    const filename = path.join(env.userData, 'archive-registry.json');
    fs.writeFileSync(filename, 'not json');
    assert.throws(() => env.registry.update(() => {}), { code: 'registry_unavailable' });
    assert.equal(fs.readFileSync(filename, 'utf8'), 'not json');
    const valid = JSON.stringify({ version: 1, archives: [], pending: [] });
    fs.writeFileSync(filename, valid);
    const broken = createArchiveRegistry(env.userData, { ...fs, renameSync: () => { throw new Error('disk full'); } });
    assert.throws(() => broken.update(() => {}), { code: 'registry_save_failed' });
    assert.equal(fs.readFileSync(filename, 'utf8'), valid);
    assert.deepEqual(fs.readdirSync(env.userData), ['archive-registry.json']);
});

test('IPC rejects other windows, child frames, URLs, malformed arguments and path injection', async t => {
    const env = setup(t);
    const handlers = new Map();
    const frame = { url: 'file:///trusted/index.html' }, sender = { mainFrame: frame };
    const window = { webContents: sender }, event = { sender, senderFrame: frame };
    installArchiveIPC({ ipcMain: { handle: (name, handler) => handlers.set(name, handler) },
        controller: env.controller, getWindow: () => window, indexURL: frame.url });
    for (const bad of [{ ...event, sender: {} }, { ...event, senderFrame: { url: frame.url } },
        { ...event, senderFrame: null }]) {
        assert.equal((await handlers.get('archives:list')(bad)).error.code, 'invalid_request');
    }
    frame.url = 'https://attacker.invalid';
    assert.equal((await handlers.get('archives:list')(event)).ok, false);
    frame.url = 'file:///trusted/index.html';
    assert.equal((await handlers.get('archives:add')(event, '/arbitrary')).ok, false);
    assert.equal((await handlers.get('archives:body')(event, 'x', -1, null)).ok, false);
    assert.equal((await handlers.get('archives:messages')(event, 'x', {})).ok, false);
    assert.equal((await handlers.get('archives:open')(event, '../escape')).ok, false);
    assert.equal(handlers.has('archives:addByPath'), false);
    assert.equal((await handlers.get('archives:list')(event)).ok, true);
});

test('sandbox preload exposes no fs/raw IPC and removes its exact subscription', () => {
    let api, listener, removed;
    const ipc = { invoke: (name, ...args) => ({ name, args }), on: (_name, callback) => { listener = callback; },
        removeListener: (_name, callback) => { removed = callback; } };
    const code = fs.readFileSync(path.resolve(__dirname, '../../src/electron/preload.js'), 'utf8');
    vm.runInNewContext(code, { require: name => {
        assert.equal(name, 'electron');
        return { contextBridge: { exposeInMainWorld: (name, value) => { assert.equal(name, 'archivesAPI'); api = value; } }, ipcRenderer: ipc };
    } });
    assert.equal(api.readJson, undefined); assert.equal(api.addByPath, undefined);
    assert.equal(api.add('/ignored').args.length, 0);
    let received;
    const unsubscribe = api.onImportStatus(value => { received = value; });
    listener({ privateEvent: true }, { phase: 'idle' });
    assert.equal(received.phase, 'idle'); unsubscribe(); assert.equal(removed, listener);
});
