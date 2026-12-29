'use strict';

// Main-process only. Dialog/registry code must approve paths before calling this
// adapter; never expose its executable or path parameters directly through IPC.
const { spawn } = require('node:child_process');
const path = require('node:path');
const { TextDecoder } = require('node:util');

const PAGE_BYTES = 1024 * 1024;
const BODY_BYTES = 512 * 1024;
const ASSESSMENT_BYTES = 4096;
const archiveIdOK = value => typeof value === 'string' && value.length >= 1 && value.length <= 128 &&
    !/[^A-Za-z0-9_-]/.test(value);
const assessmentReasons = {
    ready: ['inspection_passed'],
    location_unavailable: ['location_missing', 'location_inaccessible', 'location_not_directory'],
    unsupported: ['unsupported_schema', 'not_managed'],
    incomplete: ['import_incomplete'],
    identity_mismatch: ['archive_id_mismatch'],
    integrity_issue: ['invalid_database', 'invalid_metadata', 'manifest_mismatch',
        'manifest_missing', 'original_missing', 'original_size_mismatch', 'unsafe_archive_path'],
    check_failed: ['io_error', 'database_unavailable', 'archive_busy', 'unexpected_error'],
};
const validId = value => Number.isSafeInteger(value) && value > 0;
function cursorOK(value) {
    if (value === null) return true;
    if (typeof value !== 'string' || !value.length || value.length > 2048 || !/^[A-Za-z0-9_-]+$/.test(value)) return false;
    try {
        const bytes = Buffer.from(value, 'base64url');
        const data = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
        return bytes.toString('base64url') === value && data.v === 1 &&
            ['page', 'body'].includes(data.kind) && typeof data.archive === 'string' &&
            validId(data.index) && validId(data.id) &&
            (data.kind !== 'body' || (Number.isSafeInteger(data.offset) && data.offset >= 0));
    } catch { return false; }
}
const textBytes = value => Buffer.byteLength(value, 'utf8');
const keysMatch = (value, keys) => value && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).sort().join(',') === keys.slice().sort().join(',');

class ArchiveServiceError extends Error {
    constructor(code) {
        super(code); // Never attach Python stderr or user paths to display errors.
        this.code = code;
    }
}

function validAssessment(result) {
    if (!keysMatch(result, ['state', 'reason', 'archiveId', 'summary', 'provenance']) ||
        !Object.hasOwn(assessmentReasons, result.state) ||
        !assessmentReasons[result.state].includes(result.reason)) return false;
    const identified = ['ready', 'incomplete', 'identity_mismatch'].includes(result.state);
    if (identified ? !archiveIdOK(result.archiveId) : result.archiveId !== null) return false;
    if (result.state === 'ready') {
        if (!validResult('inspect', result.summary) || result.summary.archiveId !== result.archiveId) return false;
    } else if (result.summary !== null) return false;
    // Provenance is path-match evidence only, never authority to promote a job.
    return result.provenance === null || (['ready', 'incomplete'].includes(result.state) &&
        keysMatch(result.provenance, ['sourceMatches', 'destinationMatches']) &&
        typeof result.provenance.sourceMatches === 'boolean' &&
        typeof result.provenance.destinationMatches === 'boolean');
}

function validResult(command, result) {
    if (!result || typeof result !== 'object' || Array.isArray(result)) return false;
    if (command === 'assess') return validAssessment(result);
    if (command === 'runtime') {
        const v = result.pythonVersion;
        return keysMatch(result, ['pythonVersion']) && Array.isArray(v) && v.length === 3 && v.every(Number.isInteger) &&
            (v[0] > 3 || (v[0] === 3 && v[1] >= 12));
    }
    if (typeof result.archiveId !== 'string' || !result.archiveId || result.archiveId.length > 128) return false;
    if (['import', 'resume', 'inspect'].includes(command)) {
        return keysMatch(result, ['archiveId', 'messageCount', 'assetCount', 'fileCount']) &&
            ['messageCount', 'assetCount', 'fileCount'].every(k =>
            Number.isSafeInteger(result[k]) && result[k] >= 0);
    }
    if (!cursorOK(result.nextCursor)) return false;
    if (command === 'messages') {
        return keysMatch(result, ['archiveId', 'messages', 'nextCursor']) &&
            Array.isArray(result.messages) && result.messages.length <= 500 &&
            !(result.messages.length === 0 && result.nextCursor !== null) &&
            result.messages.every(m => keysMatch(m, ['id', 'timestamp', 'sender', 'type', 'content',
                'contentTruncated', 'contentByteLength']) && validId(m.id) &&
                (m.timestamp === null || (typeof m.timestamp === 'string' && textBytes(m.timestamp) <= 128)) &&
                (m.sender === null || (typeof m.sender === 'string' && textBytes(m.sender) <= 4096)) &&
                typeof m.type === 'string' && textBytes(m.type) <= 64 &&
                typeof m.content === 'string' && textBytes(m.content) <= 16384 &&
                Number.isSafeInteger(m.contentByteLength) && m.contentByteLength >= textBytes(m.content) &&
                m.contentTruncated === (m.contentByteLength > textBytes(m.content)));
    }
    return command === 'body' && keysMatch(result, ['archiveId', 'messageId', 'content',
        'contentByteLength', 'complete', 'nextCursor']) && validId(result.messageId) && typeof result.content === 'string' &&
        textBytes(result.content) <= 65536 && Number.isSafeInteger(result.contentByteLength) &&
        result.contentByteLength >= textBytes(result.content) && typeof result.complete === 'boolean' &&
        result.complete === (result.nextCursor === null) && (result.complete || result.content.length > 0);
}

function createArchiveService({ pythonExecutable, spawnProcess = spawn, readTimeoutMs = 30000 } = {}) {
    // Explicit executable comes from trusted development config. No shell/launcher
    // string parsing; the default is platform-specific and checked before use.
    const executable = pythonExecutable || process.env.CHAT_ARCHIVE_PYTHON ||
        (process.platform === 'win32' ? 'python' : 'python3');
    const moduleRoot = path.resolve(__dirname, '..');
    if (typeof executable !== 'string' || !executable || executable.includes('\0')) {
        throw new ArchiveServiceError('invalid_runtime');
    }
    if (!Number.isFinite(readTimeoutMs) || readTimeoutMs <= 0) throw new ArchiveServiceError('invalid_timeout');
    let runtime;

    function execute(command, args) {
        return new Promise((resolve, reject) => {
            let child;
            let chunks = [], size = 0, stderrBytes = 0, failure = null, timer;
            // Import/resume may legitimately take hours; cancellation is a later
            // cooperative protocol, not a short request timeout or pretend pause.
            const timed = !['import', 'resume'].includes(command);
            const cap = command === 'assess' ? ASSESSMENT_BYTES : command === 'body' ? BODY_BYTES : PAGE_BYTES;
            const stop = code => {
                if (!failure) {
                    failure = code;
                    child.kill('SIGKILL');
                }
            };
            try {
                child = spawnProcess(executable, ['-m', 'archive', '--machine', command, ...args], {
                    cwd: moduleRoot,
                    env: { ...process.env, PYTHONPATH: moduleRoot, PYTHONIOENCODING: 'utf-8',
                        PYTHONUTF8: '1', PYTHONUNBUFFERED: '1' },
                    shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
                });
            } catch {
                reject(new ArchiveServiceError('runtime_unavailable'));
                return;
            }
            child.on('error', () => {
                clearTimeout(timer);
                reject(new ArchiveServiceError('runtime_unavailable'));
            });
            child.stdout.on('data', data => {
                if (failure) return;
                const bytes = Buffer.from(data);
                size += bytes.length;
                if (size > cap) { chunks = []; stop('response_too_large'); return; }
                chunks.push(bytes);
            });
            // Count and drain diagnostics without retaining or forwarding private text.
            child.stderr.on('data', data => {
                stderrBytes += Buffer.byteLength(data);
                if (stderrBytes > 16384) stop('diagnostics_too_large');
            });
            child.on('close', (code, signal) => {
                clearTimeout(timer);
                if (failure) { reject(new ArchiveServiceError(failure)); return; }
                let reply;
                try {
                    const text = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks));
                    if (!text.endsWith('\n') || text.slice(0, -1).includes('\n')) throw new Error();
                    reply = JSON.parse(text);
                    if (!reply || reply.protocolVersion !== 1 || reply.command !== command) throw new Error();
                    const keys = Object.keys(reply).sort().join(',');
                    if (keys !== (reply.status === 'failed' ? 'command,error,protocolVersion,status' :
                        'command,protocolVersion,result,status')) throw new Error();
                    if (reply.status === 'failed') {
                        if (code !== 1 || signal || !keysMatch(reply.error, ['code']) ||
                            typeof reply.error.code !== 'string' ||
                            !/^[a-z_]{1,64}$/.test(reply.error.code)) throw new Error();
                        reject(new ArchiveServiceError(reply.error.code));
                        return;
                    }
                    if (code !== 0 || signal || reply.status !== 'completed' ||
                        !validResult(command, reply.result)) throw new Error();
                } catch {
                    reject(new ArchiveServiceError('invalid_backend_response'));
                    return;
                }
                resolve(reply.result);
            });
            if (timed) timer = setTimeout(() => stop('backend_timeout'), readTimeoutMs);
        });
    }

    async function ready() {
        // Share one probe across concurrent callers, but allow retry after failure.
        if (!runtime) runtime = execute('runtime', []).catch(error => { runtime = null; throw error; });
        return runtime;
    }
    function approvedPath(value) {
        if (typeof value !== 'string' || !path.isAbsolute(value) || value.includes('\0')) {
            throw new ArchiveServiceError('invalid_path');
        }
        return value;
    }
    async function request(command, args) {
        await ready();
        return execute(command, args);
    }
    function cursorArgs(cursor) {
        if (!cursorOK(cursor)) throw new ArchiveServiceError('invalid_cursor');
        return cursor === null ? [] : ['--cursor', cursor];
    }
    function identity(result, archiveId) {
        if (typeof archiveId !== 'string' || result.archiveId !== archiveId) {
            throw new ArchiveServiceError('archive_identity_mismatch');
        }
        return result;
    }
    async function importAndInspect(command, args, destination) {
        const result = await request(command, args);
        // A successful subprocess exit alone is not permission to register ready.
        const inspected = await request('inspect', [destination]);
        if (['archiveId', 'messageCount', 'assetCount', 'fileCount'].some(k => result[k] !== inspected[k])) {
            throw new ArchiveServiceError('archive_identity_mismatch');
        }
        return inspected;
    }
    return {
        ready,
        importArchive: (source, destination) => importAndInspect('import',
            [approvedPath(source), approvedPath(destination)], destination),
        resume: destination => importAndInspect('resume', [approvedPath(destination)], destination),
        inspect: (destination, { verifyFiles = false } = {}) => request('inspect',
            [approvedPath(destination), ...(verifyFiles ? ['--verify-files'] : [])]),
        async assess(destination, { expectedArchiveId = null, expectedSource = null } = {}) {
            const args = [approvedPath(destination)];
            if (expectedArchiveId !== null) {
                if (!archiveIdOK(expectedArchiveId)) throw new ArchiveServiceError('invalid_archive_id');
                args.push(`--expected-archive-id=${expectedArchiveId}`);
            }
            if (expectedSource !== null) args.push('--expected-source', approvedPath(expectedSource));
            const result = await request('assess', args);
            const identified = ['ready', 'incomplete'].includes(result.state);
            // Check response against this request, not just the generic wire shape.
            if ((identified && expectedArchiveId !== null && result.archiveId !== expectedArchiveId) ||
                (result.state === 'identity_mismatch' &&
                    (expectedArchiveId === null || result.archiveId === expectedArchiveId)) ||
                ((result.provenance !== null) !== (identified && expectedSource !== null))) {
                throw new ArchiveServiceError('invalid_backend_response');
            }
            return result;
        },
        async messages(destination, archiveId, { cursor = null, limit = 100 } = {}) {
            if (!Number.isInteger(limit) || limit < 1 || limit > 500) throw new ArchiveServiceError('invalid_limit');
            const result = identity(await request('messages', [approvedPath(destination), '--limit', String(limit),
                ...cursorArgs(cursor)]), archiveId);
            if (result.messages.length > limit || (cursor !== null && result.nextCursor === cursor)) {
                throw new ArchiveServiceError('invalid_backend_response');
            }
            return result;
        },
        async messageBody(destination, archiveId, messageId, { cursor = null } = {}) {
            if (!validId(messageId)) throw new ArchiveServiceError('invalid_message_id');
            const result = identity(await request('body', [approvedPath(destination), String(messageId),
                ...cursorArgs(cursor)]), archiveId);
            if (result.messageId !== messageId || (cursor !== null && result.nextCursor === cursor)) {
                throw new ArchiveServiceError('invalid_backend_response');
            }
            return result;
        },
    };
}

module.exports = { createArchiveService, ArchiveServiceError };
