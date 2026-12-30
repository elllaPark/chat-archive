'use strict';

// Availability is a session observation, not a saved change to an association.
const { ArchiveServiceError } = require('./archiveService');

function createArchiveAvailability({ service, registry, notify = () => {}, isBusy }) {
    const records = new Map();
    const queue = [];
    let revision = 0, scheduled = false, active = null;

    function changed() { revision++; notify({ revision }); }
    function settle(record) {
        record.resolve?.();
        record.resolve = null; record.promise = null;
    }
    function sync(items) {
        const destinations = new Map(items.map(item => [item.archiveId, item.destination]));
        for (const [id, record] of records) {
            if (destinations.get(id) !== record.destination) {
                records.delete(id); settle(record); changed();
            }
        }
        for (const item of items) {
            if (!records.has(item.archiveId)) {
                records.set(item.archiveId, { destination: item.destination, state: 'unchecked', reason: null });
                changed();
            }
        }
    }
    function schedule() {
        if (scheduled) return;
        scheduled = true;
        // Reply to the initial list before doing disk work, so unchecked is real.
        setImmediate(() => { scheduled = false; void pump(); });
    }
    async function pump() {
        if (active || isBusy()) return;
        const task = queue.shift();
        if (!task) return;
        const { id, record } = task;
        if (records.get(id) !== record) { schedule(); return; }
        active = record;
        let finish;
        record.done = new Promise(resolve => { finish = resolve; });
        record.state = 'checking'; changed();
        try {
            const result = await service.assess(record.destination, { expectedArchiveId: id });
            // A forgotten/replaced association must never be resurrected by late I/O.
            sync(registry.load().archives);
            if (records.get(id) === record) {
                record.state = result.state; record.reason = result.reason;
                record.summary = result.summary; changed();
            }
        } catch {
            if (records.get(id) === record) {
                // Runtime/permission/transport problems do not prove corruption.
                record.state = 'check_failed'; record.reason = 'assessment_unavailable';
                record.summary = null; changed();
            }
        } finally {
            settle(record); finish(); active = null; schedule();
        }
    }
    function enqueue(id, { force = false, priority = false } = {}) {
        const record = records.get(id);
        if (!record) throw new ArchiveServiceError('archive_not_found');
        if (!record.promise && (force || record.state === 'unchecked')) {
            record.state = 'unchecked'; record.reason = null; record.summary = null;
            record.promise = new Promise(resolve => { record.resolve = resolve; });
            queue.push({ id, record }); changed();
        }
        if (priority && record !== active) {
            const index = queue.findIndex(task => task.record === record);
            if (index > 0) queue.unshift(queue.splice(index, 1)[0]);
        }
        schedule();
        return record;
    }
    return {
        sync,
        revision: () => revision,
        observe(item) {
            const record = records.get(item.archiveId);
            return { state: record?.state || 'unchecked', reason: record?.reason || null };
        },
        start(items) { sync(items); for (const item of items) enqueue(item.archiveId); },
        check(id) {
            sync(registry.load().archives);
            enqueue(id, { force: true, priority: true });
            return { queued: true };
        },
        async ready(id) {
            sync(registry.load().archives);
            const record = enqueue(id, { priority: true });
            if (record.promise) await record.promise;
            if (records.get(id) !== record) throw new ArchiveServiceError('archive_not_found');
            if (record.state !== 'ready') throw new ArchiveServiceError('archive_not_ready');
            return record.summary;
        },
        // Imports hold isBusy=true before waiting, so no queued check can start.
        async idle() { if (active) await active.done; },
        resume: schedule,
    };
}

module.exports = { createArchiveAvailability };
