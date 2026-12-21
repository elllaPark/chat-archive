'use strict';

// Only local associations live here. Forgetting an entry must never delete data.
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { ArchiveServiceError } = require('./archiveService');
const validId = id => typeof id === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(id);
const validPath = value => typeof value === 'string' && path.isAbsolute(value) && !value.includes('\0');

function createArchiveRegistry(userData, io = fs) {
    const filename = path.join(userData, 'archive-registry.json');
    function load() {
        try {
            if (!io.existsSync(filename)) return { version: 1, archives: [], pending: [] };
            if (io.statSync(filename).size > 2 * 1024 * 1024) throw new Error();
            const data = JSON.parse(io.readFileSync(filename, 'utf8'));
            if (data.version !== 1 || !Array.isArray(data.archives) || !Array.isArray(data.pending)) throw new Error();
            const ids = new Set();
            for (const item of [...data.archives, ...data.pending]) {
                const id = item.archiveId || item.id;
                if (!validId(id) || ids.has(id) || !validPath(item.destination) ||
                    typeof item.label !== 'string' || item.label.length > 512) throw new Error();
                ids.add(id);
            }
            for (const item of data.pending) {
                if (!validId(item.id) || !validPath(item.source) || !['pending', 'failed'].includes(item.state)) throw new Error();
            }
            for (const item of data.archives) {
                if (!validId(item.archiveId) || !['messageCount', 'assetCount', 'fileCount'].every(key =>
                    Number.isSafeInteger(item[key]) && item[key] >= 0)) throw new Error();
            }
            return data;
        } catch { throw new ArchiveServiceError('registry_unavailable'); }
    }
    function save(data) {
        const temporary = path.join(userData, `.archive-registry-${randomUUID()}.tmp`);
        let fd;
        try {
            const bytes = JSON.stringify(data);
            if (Buffer.byteLength(bytes) > 2 * 1024 * 1024) throw new Error();
            io.mkdirSync(userData, { recursive: true });
            fd = io.openSync(temporary, 'wx', 0o600);
            io.writeFileSync(fd, bytes, 'utf8');
            io.fsyncSync(fd);
            io.closeSync(fd); fd = undefined;
            io.renameSync(temporary, filename);
        } catch { throw new ArchiveServiceError('registry_save_failed'); }
        finally {
            if (fd !== undefined) io.closeSync(fd);
            // Only this call's owned temporary is eligible for cleanup.
            try { io.unlinkSync(temporary); } catch (error) { if (error.code !== 'ENOENT') { /* Retain on I/O failure. */ } }
        }
    }
    return {
        load,
        update(change) { const data = load(); change(data); save(data); return data; },
        legacy() {
            // Read old associations only; never rewrite config or remove caches.
            try {
                const file = path.join(userData, 'config.json');
                if (!io.existsSync(file)) return [];
                if (io.statSync(file).size > 2 * 1024 * 1024) throw new Error();
                const data = JSON.parse(io.readFileSync(file, 'utf8'));
                if (!Array.isArray(data.archives)) throw new Error();
                return data.archives.slice(0, 1000).map((item, index) => ({
                    archiveId: `legacy_${index}`, label: String(item.label || 'Legacy archive').slice(0, 512),
                    kind: 'legacy', state: 'reimport_required',
                }));
            } catch { return [{ archiveId: 'legacy_unavailable', label: 'Legacy archives unavailable',
                kind: 'legacy', state: 'reimport_required' }]; }
        },
    };
}

module.exports = { createArchiveRegistry, validId };
