'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createArchiveService } = require('../../src/electron/archiveService');

const summary = { archiveId: 'test-archive', messageCount: 1, assetCount: 0, fileCount: 1 };
const runtime = { pythonVersion: [3, 12, 0] };
const wire = (command, result, extra = {}) => JSON.stringify({
    protocolVersion: 1, command, status: 'completed', result, ...extra,
}) + '\n';

function fakeSpawn(handler) {
    return (executable, args, options) => {
        const child = new EventEmitter();
        child.stdout = new PassThrough();
        child.stderr = new PassThrough();
        child.kill = () => { process.nextTick(() => child.emit('close', null, 'SIGKILL')); };
        process.nextTick(() => handler(child, args, options, executable));
        return child;
    };
}

function serviceWithReply(reply, code = 0) {
    return createArchiveService({ spawnProcess: fakeSpawn((child, args) => {
        const command = args[3];
        child.stdout.write(command === 'runtime' ? wire(command, runtime) : reply);
        child.emit('close', command === 'runtime' ? 0 : code, null);
    }) });
}

test('trusted runtime probe and no-shell arguments are shared across callers', async () => {
    const calls = [];
    const service = createArchiveService({ pythonExecutable: '/trusted/python', spawnProcess: fakeSpawn((child, args, opts, exe) => {
        calls.push(args[3]);
        assert.equal(exe, '/trusted/python');
        assert.equal(opts.shell, false);
        assert.equal(opts.env.PYTHONPATH, path.resolve(__dirname, '../../src'));
        assert.equal(opts.cwd, opts.env.PYTHONPATH);
        child.stdout.write(wire(args[3], args[3] === 'runtime' ? runtime : summary));
        child.emit('close', 0, null);
    }) });
    await Promise.all([service.inspect(path.resolve('a')), service.inspect(path.resolve('b'))]);
    assert.deepEqual(calls.sort(), ['inspect', 'inspect', 'runtime']);
});

test('missing runtime reports a safe error and can be retried', async () => {
    let attempts = 0;
    const service = createArchiveService({ spawnProcess: fakeSpawn(child => {
        attempts++;
        child.emit('error', new Error('private runtime path'));
    }) });
    await assert.rejects(service.ready(), { code: 'runtime_unavailable' });
    await assert.rejects(service.ready(), { code: 'runtime_unavailable' });
    assert.equal(attempts, 2);
});

test('unsupported runtime is rejected before any import', async () => {
    const service = createArchiveService({ spawnProcess: fakeSpawn((child, args) => {
        assert.equal(args[3], 'runtime');
        child.stdout.write(wire('runtime', { pythonVersion: [3, 9, 0] }));
        child.emit('close', 0, null);
    }) });
    await assert.rejects(service.importArchive(path.resolve('a'), path.resolve('b')), { code: 'invalid_backend_response' });
});

test('reject malformed, truncated, duplicate, wrong-version and contradictory replies', async () => {
    const replies = [
        ['no json\n', 0], ['', 0], [wire('inspect', summary).trim(), 0],
        [wire('inspect', summary).repeat(2), 0], [wire('inspect', summary, { protocolVersion: 2 }), 0],
        [wire('body', summary), 0], [wire('inspect', summary), 1],
        [wire('inspect', { ...summary, messageCount: -1 }), 0],
        [wire('inspect', { ...summary, rawPrivateData: 'not allowed' }), 0],
        [wire('inspect', summary, { error: { code: 'contradiction' } }), 0],
        [Buffer.from([0xff, 10]), 0],
    ];
    for (const [reply, code] of replies) {
        await assert.rejects(serviceWithReply(reply, code).inspect(path.resolve('a')), { code: 'invalid_backend_response' });
    }
});

test('structured backend failure is not confused with successful completion', async () => {
    const reply = JSON.stringify({ protocolVersion: 1, command: 'inspect', status: 'failed', error: { code: 'archive_operation_failed' } }) + '\n';
    await assert.rejects(serviceWithReply(reply, 1).inspect(path.resolve('a')), { code: 'archive_operation_failed' });
    await assert.rejects(serviceWithReply(reply, 0).inspect(path.resolve('a')), { code: 'invalid_backend_response' });
    const missingCode = JSON.stringify({ protocolVersion: 1, command: 'inspect', status: 'failed', error: {} }) + '\n';
    await assert.rejects(serviceWithReply(missingCode, 1).inspect(path.resolve('a')), { code: 'invalid_backend_response' });
});

test('bound stdout/stderr and read timeouts terminate the child', async () => {
    for (const [stream, data, code] of [
        ['stdout', Buffer.alloc(1024 * 1024 + 1), 'response_too_large'],
        ['stderr', Buffer.alloc(16385), 'diagnostics_too_large'],
    ]) {
        const service = createArchiveService({ spawnProcess: fakeSpawn((child, args) => {
            if (args[3] === 'runtime') {
                child.stdout.write(wire('runtime', runtime)); child.emit('close', 0, null);
            } else child[stream].write(data);
        }) });
        await assert.rejects(service.inspect(path.resolve('a')), { code });
    }
    const service = createArchiveService({ readTimeoutMs: 10, spawnProcess: fakeSpawn(() => {}) });
    await assert.rejects(service.ready(), { code: 'backend_timeout' });
});

test('validate caller limits and response identities', async () => {
    const page = { archiveId: summary.archiveId, messages: [], nextCursor: null };
    const service = serviceWithReply(wire('messages', page));
    await assert.rejects(service.messages(path.resolve('a'), 'wrong'), { code: 'archive_identity_mismatch' });
    await assert.rejects(service.messages(path.resolve('a'), summary.archiveId, { limit: 501 }), { code: 'invalid_limit' });
    await assert.rejects(service.messages(path.resolve('a'), summary.archiveId, { cursor: '--bad' }), { code: 'invalid_cursor' });
    assert.throws(() => service.inspect('relative'), { code: 'invalid_path' });
});

test('chunked UTF-8 stdout is decoded only after a complete response', async () => {
    const service = createArchiveService({ spawnProcess: fakeSpawn((child, args) => {
        const payload = Buffer.from(wire(args[3], args[3] === 'runtime' ? runtime : { ...summary, archiveId: '한글😀' }));
        for (const byte of payload) child.stdout.write(Buffer.from([byte]));
        child.emit('close', 0, null);
    }) });
    assert.equal((await service.inspect(path.resolve('a'))).archiveId, '한글😀');
});

test('import is not ready until independent inspection agrees', async () => {
    const service = createArchiveService({ spawnProcess: fakeSpawn((child, args) => {
        const command = args[3];
        child.stdout.write(wire(command, command === 'runtime' ? runtime :
            { ...summary, archiveId: command === 'inspect' ? 'different-archive' : summary.archiveId }));
        child.emit('close', 0, null);
    }) });
    await assert.rejects(service.importArchive(path.resolve('a'), path.resolve('b')),
        { code: 'archive_identity_mismatch' });
});

test('real Python import/inspect/pages/body/resume round trip', async t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'chat-bridge-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const source = path.join(root, 'source with spaces');
    const destination = path.join(root, 'archive');
    fs.mkdirSync(source);
    fs.copyFileSync(path.resolve(__dirname, '../fixtures/parser/kakao_mobile_txt_ko_sample.txt'), path.join(source, 'chat.txt'));
    const longBody = '한글😀e\u0301'.repeat(40000);
    fs.appendFileSync(path.join(source, 'chat.txt'), `2026-05-26 오전 9:05, Alice : ${longBody}\n`);
    const service = createArchiveService();
    const created = await service.importArchive(source, destination);
    assert.equal(created.messageCount, 4);
    assert.deepEqual(await service.inspect(destination), created);
    const first = await service.messages(destination, created.archiveId, { limit: 2 });
    assert.equal(first.messages.length, 2);
    const second = await service.messages(destination, created.archiveId, { cursor: first.nextCursor });
    assert.equal(second.messages.length, 2);
    assert.equal(second.nextCursor, null);
    const body = await service.messageBody(destination, created.archiveId, first.messages[0].id);
    assert.equal(body.content, first.messages[0].content);
    assert.equal(body.complete, true);
    const longMessage = second.messages.at(-1);
    assert.equal(longMessage.contentTruncated, true);
    let cursor = null;
    const fragments = [];
    do {
        const part = await service.messageBody(destination, created.archiveId, longMessage.id, { cursor });
        fragments.push(part.content);
        cursor = part.nextCursor;
    } while (cursor !== null);
    assert.equal(fragments.join(''), longBody);
    assert.deepEqual(await service.resume(destination), created);
});
