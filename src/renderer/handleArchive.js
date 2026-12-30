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
        archive_not_ready: 'This archive is not ready to open.',
    };
    const states = {
        unchecked: 'Waiting to check', checking: 'Checking archive', ready: 'Ready',
        location_unavailable: 'Location unavailable', identity_mismatch: 'Archive identity mismatch',
        unsupported: 'Unsupported archive', incomplete: 'Import incomplete',
        integrity_issue: 'Archive integrity issue', check_failed: 'Could not check archive',
        reimport_required: 'Reimport required',
    };
    const reasons = {
        location_missing: 'The saved folder was not found.', location_inaccessible: 'The saved folder cannot be accessed.',
        location_not_directory: 'The saved location is not a folder.',
        archive_busy: 'The archive is in use or has an active journal.',
        assessment_unavailable: 'The check could not complete.',
    };
    let current = null, page = null, epoch = 0, loading = false;
    let body = null, bodyEpoch = 0, bodyLoading = false;
    let importStatus = { busy: false, phase: 'idle' }, awaitingImport = false;
    let entries = new Map(), lastList = null, revision = -1, refreshRequest = 0, appliedRequest = 0;
    let selectedState = null, waitingForReady = false;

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
        const entry = entries.get(current), managed = entry?.kind === 'managed';
        $('forgetArchive').disabled = !managed || importStatus.busy || awaitingImport;
        $('checkArchive').disabled = !managed || importStatus.busy || awaitingImport ||
            entry.state === 'checking' || entry.state === 'unchecked';
        $('filePick').disabled = importStatus.busy || awaitingImport;
        $('activity').hidden = !importStatus.busy && !loading && !['checking', 'unchecked'].includes(entry?.state);
        chat.setAttribute('aria-busy', String(loading));
    }
    function closeBody() {
        bodyEpoch++; body = null;
        if (dialog.open) dialog.close();
        $('bodyText').textContent = '';
    }
    function clearChat() {
        epoch++; loading = false; page = null; closeBody(); chat.replaceChildren();
        $('pageLabel').textContent = '0 messages';
    }
    function showAvailability(entry) {
        if (importStatus.busy) return;
        const state = entry.kind === 'legacy' ? 'reimport_required' : entry.state;
        const reason = reasons[entry.reason];
        status((states[state] || states.check_failed) + (reason ? `. ${reason}` : ''),
            !['ready', 'checking', 'unchecked'].includes(state));
    }
    async function selectArchive(entry) {
        clearChat(); current = entry.archiveId; selectedState = null; waitingForReady = true;
        $('archiveTitle').textContent = entry.label;
        for (const button of $('archiveList').children) button.setAttribute('aria-current', String(button.dataset.id === current));
        await applyAvailability();
        // Selecting an unchecked/queued archive moves it ahead of background work.
        if (['unchecked', 'checking'].includes(entries.get(current)?.state)) {
            try { unwrap(await api.check(current)); await refresh(); } catch (error) { report(error); }
        }
    }
    async function applyAvailability() {
        const entry = entries.get(current);
        if (!entry) {
            if (current) {
                clearChat(); current = null; waitingForReady = false; selectedState = null;
                $('archiveTitle').textContent = 'Chat';
                if (!importStatus.busy) status('Archive no longer registered');
            }
            controls(); return;
        }
        const state = entry.kind === 'legacy' ? 'reimport_required' : entry.state;
        if (state !== selectedState) {
            if (state !== 'ready') clearChat();
            selectedState = state;
        }
        if (state !== 'ready') showAvailability(entry);
        controls();
        if (state === 'ready' && waitingForReady) {
            waitingForReady = false;
            await openArchive(entry);
        }
    }
    async function recheck(reopen = true) {
        const id = current;
        clearChat(); waitingForReady = reopen;
        if (!importStatus.busy) status('Checking archive');
        try { unwrap(await api.check(id)); if (current === id) await refresh(); }
        catch (error) { if (current === id) report(error); }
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
        } catch (error) {
            if (request === epoch) {
                // A disconnected drive must not leave an old page looking current.
                await recheck(false); if (current === id) report(error);
            }
        }
        finally { if (request === epoch) { loading = false; controls(); } }
    }
    async function openArchive(entry) {
        const request = ++epoch;
        closeBody(); current = entry.archiveId; page = null; loading = true;
        $('archiveTitle').textContent = entry.label; chat.replaceChildren(); controls();
        for (const button of $('archiveList').children) button.setAttribute('aria-current', String(button.dataset.id === current));
        status('Opening archive…');
        try {
            unwrap(await api.open(current));
            if (request !== epoch) return;
            await loadPage({ cursor: null, previous: [], number: 1 });
        } catch (error) { if (request === epoch) {
            await recheck(false); if (current === entry.archiveId) report(error); controls();
        } }
    }
    async function refresh(autoOpen = false) {
        const request = ++refreshRequest;
        const result = unwrap(await api.list());
        // A slower old list response must not undo a newer availability event.
        if (request < appliedRequest || result.revision < revision) {
            // Startup's auto-selection still applies when its list reply loses
            // a race to a newer observation; select from the accepted snapshot.
            if (autoOpen && !current) {
                const latest = [...entries.values()].filter(entry => entry.kind === 'managed').at(-1);
                if (latest) await selectArchive(latest);
            }
            return lastList;
        }
        appliedRequest = request; revision = result.revision; lastList = result;
        entries = new Map(result.archives.map(entry => [entry.archiveId, entry]));
        const list = document.createDocumentFragment();
        for (const entry of result.archives) {
            const button = document.createElement('button'); button.className = 'archive-entry'; button.dataset.id = entry.archiveId;
            button.setAttribute('aria-current', String(entry.archiveId === current));
            button.dataset.state = entry.state;
            const label = document.createElement('span'); label.textContent = entry.label;
            const meta = document.createElement('small'); meta.textContent = entry.kind === 'legacy' ? 'Reimport required' :
                `${states[entry.state] || states.check_failed} · ${entry.messageCount} messages`;
            button.append(label, meta); button.addEventListener('click', () => selectArchive(entries.get(entry.archiveId)).catch(report)); list.append(button);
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
            if (latest) await selectArchive(latest);
        }
        await applyAvailability();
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
                if (entry) await selectArchive(entry);
            }
        } catch (error) { report(error); }
        finally { awaitingImport = false; controls(); refresh().catch(report); }
    }
    function importUpdate(next) {
        importStatus = next;
        if (next.phase === 'selecting') status('Selecting folders…');
        if (next.phase === 'importing') status('Importing and verifying…');
        if (next.phase === 'failed') status(errors[next.error] || 'Import failed. Retry the pending import.', true);
        if (next.phase === 'idle') status(current ? 'Archive selected' : 'No archive selected');
        if (next.phase === 'completed') status('Import complete');
        controls();
        refresh().then(result => {
            if (!awaitingImport && next.phase === 'completed' && !next.busy) {
                const entry = result.archives.find(item => item.archiveId === next.archiveId);
                if (entry && current !== entry.archiveId) return selectArchive(entry);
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
        } catch (error) { if (request === bodyEpoch) {
            await recheck(false); if (current === id) report(error);
        } }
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
    $('checkArchive').addEventListener('click', () => recheck());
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
            unwrap(await api.forget(current)); clearChat(); current = null; waitingForReady = false; selectedState = null;
            chat.replaceChildren(); $('archiveTitle').textContent = 'Chat'; $('pageLabel').textContent = '0 messages';
            status('Archive forgotten'); controls(); await refresh();
        } catch (error) { report(error); }
    });
    // Dropping files must not navigate the window; shared drop import comes later.
    document.addEventListener('dragover', event => event.preventDefault());
    document.addEventListener('drop', event => event.preventDefault());
    const unsubscribe = api.onImportStatus(importUpdate);
    const unsubscribeAvailability = api.onAvailability(() => { refresh().catch(report); });
    window.addEventListener('beforeunload', () => { unsubscribe(); unsubscribeAvailability(); }, { once: true });
    (async () => {
        try { importUpdate(unwrap(await api.status())); await refresh(true); }
        catch (error) { report(error); }
    })();
});
