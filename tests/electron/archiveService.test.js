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
const assessed = { state: 'ready', reason: 'inspection_passed', archiveId: summary.archiveId,
    summary, provenance: null };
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
    // Exercise the controller's non-native realpath spelling: Windows may retain
    // 8.3 names here that Python expanded; macOS /var still needs canonical input.
    assert.deepEqual(await service.assess(destination, { expectedArchiveId: created.archiveId,
        expectedSource: fs.realpathSync(source) }), {
        state: 'ready', reason: 'inspection_passed', archiveId: created.archiveId,
        summary: created, provenance: { sourceMatches: true, destinationMatches: true },
    });
    assert.equal((await service.assess(destination, { expectedArchiveId: 'different' })).state, 'identity_mismatch');
    assert.equal((await service.assess(path.join(root, 'missing'))).state, 'location_unavailable');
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

test('assessment uses trusted no-shell paths and returns observations, not resume instructions', async () => {
    const destination = path.resolve('archive with spaces');
    const source = path.resolve('source with spaces');
    const service = createArchiveService({ spawnProcess: fakeSpawn((child, args, options) => {
        assert.equal(options.shell, false);
        if (args[3] === 'assess') {
            assert.deepEqual(args.slice(4), [destination, `--expected-archive-id=${summary.archiveId}`,
                '--expected-source', source]);
        }
        child.stdout.write(wire(args[3], args[3] === 'runtime' ? runtime : {
            ...assessed, provenance: { sourceMatches: true, destinationMatches: false },
        }));
        child.emit('close', 0, null);
    }) });
    const result = await service.assess(destination, { expectedArchiveId: summary.archiveId, expectedSource: source });
    assert.equal(result.state, 'ready');
    assert.equal(result.provenance.destinationMatches, false);
    for (const [state, reason] of [
        ['location_unavailable', 'location_missing'], ['unsupported', 'unsupported_schema'],
        ['integrity_issue', 'manifest_missing'], ['check_failed', 'archive_busy'],
    ]) {
        const observation = { state, reason, archiveId: null, summary: null, provenance: null };
        assert.deepEqual(await serviceWithReply(wire('assess', observation)).assess(destination), observation);
    }
    const incomplete = { ...assessed, state: 'incomplete', reason: 'import_incomplete', summary: null };
    assert.deepEqual(await serviceWithReply(wire('assess', incomplete)).assess(destination), incomplete);
});

test('assessment rejects invalid request options before launching Python', async () => {
    const service = createArchiveService({ spawnProcess: () => { throw new Error('must not launch'); } });
    await assert.rejects(service.assess('relative'), { code: 'invalid_path' });
    await assert.rejects(service.assess(path.resolve('a'), { expectedSource: 'relative' }), { code: 'invalid_path' });
    for (const expectedArchiveId of ['', 123, 'bad id', 'id\n', 'x'.repeat(129)]) {
        await assert.rejects(service.assess(path.resolve('a'), { expectedArchiveId }), { code: 'invalid_archive_id' });
    }
});

test('assessment rejects malformed and contradictory state, identity, counts and provenance', async () => {
    const invalid = [
        { ...assessed, state: 'unknown' }, { ...assessed, reason: 'manifest_missing' },
        { ...assessed, archiveId: null }, { ...assessed, archiveId: 'bad id' },
        { ...assessed, summary: null }, { ...assessed, summary: { ...summary, messageCount: -1 } },
        { ...assessed, summary: { ...summary, archiveId: 'different' } },
        { ...assessed, privatePath: '/private' },
        { ...assessed, provenance: { sourceMatches: 1, destinationMatches: true } },
        { ...assessed, provenance: { sourceMatches: true, destinationMatches: true, path: '/private' } },
        { ...assessed, state: 'incomplete', reason: 'import_incomplete' },
        { state: 'check_failed', reason: 'io_error', archiveId: 'unexpected', summary: null, provenance: null },
    ];
    for (const result of invalid) {
        await assert.rejects(serviceWithReply(wire('assess', result)).assess(path.resolve('a')),
            { code: 'invalid_backend_response' });
    }
    await assert.rejects(serviceWithReply(wire('assess', assessed)).assess(path.resolve('a'), {
        expectedArchiveId: 'different',
    }), { code: 'invalid_backend_response' });
    await assert.rejects(serviceWithReply(wire('assess', assessed)).assess(path.resolve('a'), {
        expectedSource: path.resolve('source'),
    }), { code: 'invalid_backend_response' });
    const unsolicited = { ...assessed, provenance: { sourceMatches: true, destinationMatches: true } };
    await assert.rejects(serviceWithReply(wire('assess', unsolicited)).assess(path.resolve('a')),
        { code: 'invalid_backend_response' });
    const mismatch = { ...assessed, state: 'identity_mismatch', reason: 'archive_id_mismatch', summary: null };
    await assert.rejects(serviceWithReply(wire('assess', mismatch)).assess(path.resolve('a')),
        { code: 'invalid_backend_response' });
    await assert.rejects(serviceWithReply(wire('assess', mismatch)).assess(path.resolve('a'), {
        expectedArchiveId: summary.archiveId,
    }), { code: 'invalid_backend_response' });
});

test('assessment enforces its own byte cap and read timeout', async () => {
    const overflowing = createArchiveService({ spawnProcess: fakeSpawn((child, args) => {
        if (args[3] === 'runtime') {
            child.stdout.write(wire('runtime', runtime)); child.emit('close', 0, null);
        } else child.stdout.write(Buffer.alloc(4097));
    }) });
    await assert.rejects(overflowing.assess(path.resolve('a')), { code: 'response_too_large' });
    const hanging = createArchiveService({ readTimeoutMs: 15, spawnProcess: fakeSpawn((child, args) => {
        if (args[3] === 'runtime') {
            child.stdout.write(wire('runtime', runtime)); child.emit('close', 0, null);
        }
    }) });
    await assert.rejects(hanging.assess(path.resolve('a')), { code: 'backend_timeout' });
    await assert.rejects(serviceWithReply(wire('inspect', summary)).assess(path.resolve('a')),
        { code: 'invalid_backend_response' });
    await assert.rejects(serviceWithReply(wire('assess', assessed).repeat(2)).assess(path.resolve('a')),
        { code: 'invalid_backend_response' });
});
