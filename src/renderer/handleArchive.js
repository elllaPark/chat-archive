'use strict';

document.addEventListener('DOMContentLoaded', () => {
    const api = window.archivesAPI;
    const $ = id => document.getElementById(id);
    const chat = document.querySelector('.chat-box');
    const dialog = $('bodyDialog');
    const errors = {
        runtime_unavailable: 'Python is unavailable.', unsupported_python: 'Python 3.12 or newer is required.',
        import_busy: 'An import is already running.', folder_unavailable: 'The selected folder is unavailable.',
        source_destination_overlap: 'Choose storage outside the export folder.',
        registry_unavailable: 'The archive list could not be read.', registry_save_failed: 'The archive list could not be saved. Retry the pending import.',
        archive_identity_mismatch: 'The archive identity does not match.', archive_not_found: 'Archive not found.',
        legacy_reimport_required: 'This legacy cache requires reimport.', backend_timeout: 'The archive took too long to respond. Try again.',
    };
    let current = null, page = null, epoch = 0, loading = false;
    let body = null, bodyEpoch = 0, bodyLoading = false;
    let importStatus = { busy: false, phase: 'idle' }, awaitingImport = false;

    function unwrap(reply) {
        if (!reply?.ok) throw new Error(errors[reply?.error?.code] || 'The archive operation failed. Its files were retained.');
        return reply.value;
    }
    function status(text, error = false) { $('status').textContent = text; $('status').classList.toggle('error', error); }
    function report(error) { status(error.message || 'The archive operation failed.', true); }
    function controls() {
        $('firstPage').disabled = loading || !page || page.number === 1;
        $('previousPage').disabled = loading || !page?.previous.length;
        $('nextPage').disabled = loading || !page?.next;
        $('forgetArchive').disabled = loading || !current || !page || importStatus.busy;
        $('filePick').disabled = importStatus.busy || awaitingImport;
        chat.setAttribute('aria-busy', String(loading));
    }
    function closeBody() {
        bodyEpoch++; body = null;
        if (dialog.open) dialog.close();
        $('bodyText').textContent = '';
    }
    function labelTimestamp(timestamp) {
        if (timestamp === null) return { date: 'Time unknown', time: '' };
        // Export times have no timezone. Do not silently reinterpret them as UTC.
        const match = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2})/.exec(timestamp);
        return match ? { date: match[1], time: match[2] } : { date: timestamp, time: '' };
    }
    function renderMessages(messages) {
        const fragment = document.createDocumentFragment();
        let lastDate;
        for (const message of messages) {
            const when = labelTimestamp(message.timestamp);
            if (when.date !== lastDate) {
                const date = document.createElement('div'); date.className = 'date-divider';
                date.textContent = when.date; fragment.append(date); lastDate = when.date;
            }
            const wrap = document.createElement('article');
            wrap.className = 'message' + (message.type === 'system' ? ' system' : '');
            const header = document.createElement('div'); header.className = 'message-header';
            const avatar = document.createElement('img'); avatar.src = './img/profile-circle.png'; avatar.alt = '';
            const sender = document.createElement('span'); sender.className = 'username';
            sender.textContent = message.sender ?? (message.type === 'system' ? 'System' : 'Unknown sender');
            header.append(avatar, sender);
            const textWrap = document.createElement('div'); textWrap.className = 'text-wrap';
            const text = document.createElement('p'); text.className = 'message-text'; text.textContent = message.content;
            text.classList.toggle('preview', message.contentTruncated);
            const timestamp = document.createElement('span'); timestamp.className = 'timestamp'; timestamp.textContent = when.time;
            textWrap.append(text, timestamp); wrap.append(header, textWrap);
            if (message.contentTruncated) {
                const full = document.createElement('button'); full.className = 'command full-message';
                full.textContent = 'View full message';
                full.addEventListener('click', () => openBody(message.id)); wrap.append(full);
            }
            fragment.append(wrap);
        }
        if (!messages.length) {
            const empty = document.createElement('p'); empty.className = 'empty-chat'; empty.textContent = 'No messages'; fragment.append(empty);
        }
        // Replace one bounded page; never retain a whole chat history in the DOM.
        chat.replaceChildren(fragment);
    }
    async function loadPage(model) {
        const request = ++epoch, id = current;
        loading = true; controls(); closeBody();
        try {
            const result = unwrap(await api.messages(id, model.cursor));
            if (request !== epoch || current !== id) return;
            page = { ...model, next: result.nextCursor };
            renderMessages(result.messages);
            $('pageLabel').textContent = `Page ${model.number} · ${result.messages.length}`;
            chat.scrollTop = model.scroll || 0;
            if (!importStatus.busy) status('Archive ready');
        } catch (error) { if (request === epoch) report(error); }
        finally { if (request === epoch) { loading = false; controls(); } }
    }
    async function openArchive(entry) {
        const request = ++epoch;
        closeBody(); current = entry.archiveId; page = null; loading = true;
        $('archiveTitle').textContent = entry.label; chat.replaceChildren(); controls();
        for (const button of $('archiveList').children) button.setAttribute('aria-current', String(button.dataset.id === current));
        if (entry.kind === 'legacy') { loading = false; status(errors.legacy_reimport_required, true); controls(); return; }
        status('Opening archive…');
        try {
            unwrap(await api.open(current));
            if (request !== epoch) return;
            await loadPage({ cursor: null, previous: [], number: 1 });
        } catch (error) { if (request === epoch) { loading = false; report(error); controls(); } }
    }
    async function refresh(autoOpen = false) {
        const result = unwrap(await api.list());
        const list = document.createDocumentFragment();
        for (const entry of result.archives) {
            const button = document.createElement('button'); button.className = 'archive-entry'; button.dataset.id = entry.archiveId;
            button.setAttribute('aria-current', String(entry.archiveId === current));
            const label = document.createElement('span'); label.textContent = entry.label;
            const meta = document.createElement('small'); meta.textContent = entry.kind === 'legacy' ? 'Reimport required' : `${entry.messageCount} messages`;
            button.append(label, meta); button.addEventListener('click', () => openArchive(entry)); list.append(button);
        }
        $('archiveList').replaceChildren(list);
        const pending = document.createDocumentFragment();
        for (const entry of result.pending) {
            const row = document.createElement('div'); row.className = 'pending-entry';
            const label = document.createElement('span'); label.textContent = entry.label;
            const retry = document.createElement('button'); retry.className = 'command'; retry.textContent = 'Retry';
            retry.disabled = importStatus.busy || awaitingImport;
            retry.addEventListener('click', () => runImport(() => api.resume(entry.id)));
            row.append(label, retry); pending.append(row);
        }
        $('pendingList').replaceChildren(pending);
        if (autoOpen && !current) {
            const latest = result.archives.filter(entry => entry.kind === 'managed').at(-1);
            if (latest) await openArchive(latest);
        }
        return result;
    }
    async function runImport(action) {
        if (awaitingImport || importStatus.busy) return;
        awaitingImport = true; controls();
        try {
            const result = unwrap(await action());
            const list = await refresh();
            if (result.archiveId) {
                const entry = list.archives.find(item => item.archiveId === result.archiveId);
                if (entry) await openArchive(entry);
            }
        } catch (error) { report(error); }
        finally { awaitingImport = false; controls(); refresh().catch(report); }
    }
    function importUpdate(next) {
        importStatus = next;
        $('activity').hidden = !next.busy;
        if (next.phase === 'selecting') status('Selecting folders…');
        if (next.phase === 'importing') status('Importing and verifying…');
        if (next.phase === 'failed') status(errors[next.error] || 'Import failed. Retry the pending import.', true);
        if (next.phase === 'idle') status(current ? 'Archive selected' : 'No archive selected');
        if (next.phase === 'completed') status('Import complete');
        controls();
        refresh().then(result => {
            if (!awaitingImport && next.phase === 'completed' && !next.busy) {
                const entry = result.archives.find(item => item.archiveId === next.archiveId);
                if (entry && current !== entry.archiveId) return openArchive(entry);
            }
        }).catch(report);
    }

    function bodyControls() {
        $('bodyFirst').disabled = bodyLoading || !body || body.number === 1;
        $('bodyPrevious').disabled = bodyLoading || !body?.previous.length;
        $('bodyNext').disabled = bodyLoading || !body?.next;
    }
    async function loadBody(model) {
        const request = ++bodyEpoch, id = current;
        bodyLoading = true; bodyControls(); $('bodyStatus').textContent = 'Loading…';
        try {
            const result = unwrap(await api.messageBody(id, model.message, model.cursor));
            if (request !== bodyEpoch || id !== current || !dialog.open) return;
            body = { ...model, next: result.nextCursor };
            $('bodyText').textContent = result.content;
            $('bodyText').scrollTop = model.scroll || 0;
            $('bodyStatus').textContent = result.complete ? 'End of message' : 'Message continues';
            $('bodyLabel').textContent = `Part ${model.number}`;
        } catch (error) { if (request === bodyEpoch) $('bodyStatus').textContent = error.message; }
        finally { if (request === bodyEpoch) { bodyLoading = false; bodyControls(); } }
    }
    function openBody(message) {
        closeBody(); body = { message, cursor: null, previous: [], number: 1 };
        $('bodyLabel').textContent = ''; dialog.showModal(); loadBody(body);
    }
    function nextModel(model, scroll) {
        const previous = [...model.previous, { cursor: model.cursor, scroll, number: model.number }].slice(-128);
        return { ...model, cursor: model.next, previous, number: model.number + 1, scroll: 0 };
    }
    function previousModel(model) {
        const previous = model.previous.slice(), item = previous.pop();
        return { ...model, ...item, previous };
    }
    $('filePick').addEventListener('click', () => runImport(() => api.add()));
    $('firstPage').addEventListener('click', () => loadPage({ cursor: null, previous: [], number: 1 }));
    $('nextPage').addEventListener('click', () => loadPage(nextModel(page, chat.scrollTop)));
    $('previousPage').addEventListener('click', () => loadPage(previousModel(page)));
    $('closeBody').addEventListener('click', closeBody);
    dialog.addEventListener('close', () => { bodyEpoch++; body = null; $('bodyText').textContent = ''; });
    $('bodyFirst').addEventListener('click', () => loadBody({ message: body.message, cursor: null, previous: [], number: 1 }));
    $('bodyNext').addEventListener('click', () => loadBody(nextModel(body, $('bodyText').scrollTop)));
    $('bodyPrevious').addEventListener('click', () => loadBody(previousModel(body)));
    $('forgetArchive').addEventListener('click', async () => {
        if (!window.confirm('Remove this archive from the list? Its files will not be deleted.')) return;
        try {
            unwrap(await api.forget(current)); epoch++; closeBody(); current = null; page = null;
            chat.replaceChildren(); $('archiveTitle').textContent = 'Chat'; $('pageLabel').textContent = '0 messages';
            status('Archive forgotten'); controls(); await refresh();
        } catch (error) { report(error); }
    });
    // Dropping files must not navigate the window; shared drop import comes later.
    document.addEventListener('dragover', event => event.preventDefault());
    document.addEventListener('drop', event => event.preventDefault());
    const unsubscribe = api.onImportStatus(importUpdate);
    window.addEventListener('beforeunload', unsubscribe, { once: true });
    (async () => {
        try { importUpdate(unwrap(await api.status())); await refresh(true); }
        catch (error) { report(error); }
    })();
});
