'use strict';

// Sandboxed preload exposes named operations, never paths, require(), or raw IPC.
const { contextBridge, ipcRenderer } = require('electron');
const invoke = (channel, ...args) => ipcRenderer.invoke(channel, ...args);
contextBridge.exposeInMainWorld('archivesAPI', {
    list: () => invoke('archives:list'),
    add: () => invoke('archives:add'),
    status: () => invoke('archives:status'),
    check: id => invoke('archives:check', id),
    resume: id => invoke('archives:resume', id),
    open: id => invoke('archives:open', id),
    messages: (id, cursor = null) => invoke('archives:messages', id, cursor),
    messageBody: (id, messageId, cursor = null) => invoke('archives:body', id, messageId, cursor),
    forget: id => invoke('archives:forget', id),
    onImportStatus(callback) {
        const listener = (_event, status) => callback(status);
        ipcRenderer.on('archives:import-status', listener);
        return () => ipcRenderer.removeListener('archives:import-status', listener);
    },
    onAvailability(callback) {
        const listener = (_event, change) => callback(change);
        ipcRenderer.on('archives:availability', listener);
        return () => ipcRenderer.removeListener('archives:availability', listener);
    },
});
