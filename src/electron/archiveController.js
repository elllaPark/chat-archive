'use strict';

// Testable orchestration: dialogs authorize paths, registry resolves them later.
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { ArchiveServiceError } = require('./archiveService');
const { validId } = require('./archiveRegistry');
const { createArchiveAvailability } = require('./archiveAvailability');
const safeCodes = new Set(['runtime_unavailable', 'unsupported_python', 'backend_timeout',
    'invalid_backend_response', 'archive_operation_failed', 'archive_identity_mismatch',
    'invalid_cursor', 'invalid_limit', 'message_not_found', 'response_too_large',
    'diagnostics_too_large', 'registry_unavailable', 'registry_save_failed',
    'invalid_request', 'archive_not_found', 'legacy_reimport_required', 'import_busy',
    'source_destination_overlap', 'folder_unavailable', 'archive_not_ready']);
const safeCode = error => safeCodes.has(error?.code) ? error.code : 'archive_operation_failed';

function createArchiveController({ service, registry, dialog, notify = () => {}, notifyAvailability = () => {} }) {
    let busy = false;
    let status = { phase: 'idle', busy: false };
    const availability = createArchiveAvailability({ service, registry,
        notify: notifyAvailability, isBusy: () => busy });
    function publish(phase, details = {}) {
        status = { phase, busy, ...details };
        notify(status);
    }
    function managed(id) {
        if (!validId(id)) throw new ArchiveServiceError('invalid_request');
        if (id.startsWith('legacy_')) throw new ArchiveServiceError('legacy_reimport_required');
        const item = registry.load().archives.find(entry => entry.archiveId === id);
        if (!item) throw new ArchiveServiceError('archive_not_found');
        return item;
    }
    function publicEntry(item) {
        return { archiveId: item.archiveId, label: item.label, kind: 'managed',
            messageCount: item.messageCount, ...availability.observe(item) };
    }
    async function operation(work) {
        if (busy) throw new ArchiveServiceError('import_busy');
        busy = true;
        try { await availability.idle(); return await work(); }
        catch (error) { publish('failed', { error: safeCode(error) }); throw error; }
        finally { busy = false; status = { ...status, busy: false }; notify(status); availability.resume(); }
    }
    async function executeAttempt(attempt) {
        publish('importing', { jobId: attempt.id });
        try {
            const summary = fs.existsSync(path.join(attempt.destination, 'archive.sqlite')) ?
                await service.resume(attempt.destination) :
                await service.importArchive(attempt.source, attempt.destination);
            // The adapter independently inspected readiness before returning.
            registry.update(data => {
                const existing = data.archives.find(item => item.archiveId === summary.archiveId);
                if (existing && existing.destination !== attempt.destination) throw new ArchiveServiceError('archive_identity_mismatch');
                if (!existing) data.archives.push({ ...summary, destination: attempt.destination,
                    label: attempt.label, addedAt: new Date().toISOString() });
                data.pending = data.pending.filter(item => item.id !== attempt.id);
            });
            publish('completed', { archiveId: summary.archiveId });
            return { archiveId: summary.archiveId };
        } catch (error) {
            // Failed promotion leaves its original pending record for a safe retry.
            try { registry.update(data => {
                const item = data.pending.find(entry => entry.id === attempt.id);
                if (item) item.state = 'failed';
            }); } catch { /* Do not hide the original failure or delete the archive. */ }
            throw error;
        }
    }
    return {
        isBusy: () => busy,
        getStatus: () => ({ ...status, busy }),
        list() {
            const data = registry.load();
            availability.start(data.archives);
            return { revision: availability.revision(), archives: [...data.archives.map(publicEntry), ...registry.legacy()],
                pending: data.pending.map(item => ({ id: item.id, label: item.label,
                    state: busy && status.jobId === item.id ? 'running' : item.state })) };
        },
        check(id) { managed(id); return availability.check(id); },
        add(owner) {
            return operation(async () => {
                publish('selecting');
                await service.ready();
                const sourceChoice = await dialog.showOpenDialog(owner, { properties: ['openDirectory'], title: 'Select KakaoTalk export folder' });
                if (sourceChoice.canceled || !sourceChoice.filePaths.length) { publish('idle'); return { canceled: true }; }
                const parentChoice = await dialog.showOpenDialog(owner, { properties: ['openDirectory'], title: 'Select archive storage location' });
                if (parentChoice.canceled || !parentChoice.filePaths.length) { publish('idle'); return { canceled: true }; }
                let source, parent;
                try {
                    source = fs.realpathSync(sourceChoice.filePaths[0]);
                    parent = fs.realpathSync(parentChoice.filePaths[0]);
                    if (!fs.statSync(source).isDirectory() || !fs.statSync(parent).isDirectory()) throw new Error();
                } catch { throw new ArchiveServiceError('folder_unavailable'); }
                const destination = path.join(parent, `chat-archive-${randomUUID()}`);
                const inside = (a, b) => { const relative = path.relative(a, b); return relative === '' ||
                    (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative)); };
                if (inside(source, destination) || inside(destination, source)) throw new ArchiveServiceError('source_destination_overlap');
                const confirmation = await dialog.showMessageBox(owner, { type: 'question',
                    buttons: ['Import', 'Cancel'], defaultId: 0, cancelId: 1,
                    message: 'Create a separate archive?', detail: `Source: ${source}\nDestination: ${destination}` });
                if (confirmation.response !== 0) { publish('idle'); return { canceled: true }; }
                const attempt = { id: randomUUID(), source, destination,
                    label: path.basename(source).slice(0, 512), state: 'pending' };
                registry.update(data => data.pending.push(attempt));
                return executeAttempt(attempt);
            });
        },
        resume(id) {
            return operation(async () => {
                if (!validId(id)) throw new ArchiveServiceError('invalid_request');
                const attempt = registry.load().pending.find(item => item.id === id);
                if (!attempt) throw new ArchiveServiceError('archive_not_found');
                await service.ready();
                return executeAttempt(attempt);
            });
        },
        async open(id) {
            const item = managed(id);
            const summary = await availability.ready(id);
            if (managed(id).destination !== item.destination) throw new ArchiveServiceError('archive_not_ready');
            return { ...publicEntry(item), ...summary };
        },
        async messages(id, cursor) { const item = managed(id); await availability.ready(id);
            if (managed(id).destination !== item.destination) throw new ArchiveServiceError('archive_not_ready');
            return service.messages(item.destination, id, { cursor, limit: 100 }); },
        async body(id, messageId, cursor) { const item = managed(id); await availability.ready(id);
            if (managed(id).destination !== item.destination) throw new ArchiveServiceError('archive_not_ready');
            return service.messageBody(item.destination, id, messageId, { cursor }); },
        forget(id) {
            managed(id);
            registry.update(data => { data.archives = data.archives.filter(item => item.archiveId !== id); });
            availability.sync(registry.load().archives);
            return { forgotten: true };
        },
    };
}

function installArchiveIPC({ ipcMain, controller, getWindow, indexURL }) {
    const channels = {
        'archives:list': [0, () => controller.list()],
        'archives:add': [0, () => controller.add(getWindow())],
        'archives:status': [0, () => controller.getStatus()],
        'archives:check': [1, id => controller.check(id)],
        'archives:resume': [1, id => controller.resume(id)],
        'archives:open': [1, id => controller.open(id)],
        'archives:forget': [1, id => controller.forget(id)],
        'archives:messages': [2, (id, cursor) => controller.messages(id, cursor)],
        'archives:body': [3, (id, message, cursor) => controller.body(id, message, cursor)],
    };
    for (const [channel, [count, handler]] of Object.entries(channels)) {
        ipcMain.handle(channel, async (event, ...args) => {
            const window = getWindow();
            // Child frames and other windows cannot acquire this window's authority.
            if (!window || event.sender !== window.webContents || event.senderFrame !== event.sender.mainFrame ||
                event.senderFrame.url !== indexURL || args.length !== count) {
                return { ok: false, error: { code: 'invalid_request' } };
            }
            if ((channel === 'archives:messages' || channel === 'archives:body') &&
                !(args.at(-1) === null || (typeof args.at(-1) === 'string' && args.at(-1).length <= 2048))) {
                return { ok: false, error: { code: 'invalid_request' } };
            }
            if (channel === 'archives:body' && (!Number.isSafeInteger(args[1]) || args[1] <= 0)) {
                return { ok: false, error: { code: 'invalid_request' } };
            }
            try { return { ok: true, value: await handler(...args) }; }
            catch (error) { return { ok: false, error: { code: safeCode(error) } }; }
        });
    }
}

module.exports = { createArchiveController, installArchiveIPC };
