'use strict';

const { app, BrowserWindow, ipcMain, dialog } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { createArchiveService } = require('./archiveService');
const { createArchiveRegistry } = require('./archiveRegistry');
const { createArchiveController, installArchiveIPC } = require('./archiveController');

// Development/smoke tests isolate registrations without touching real userData.
if (process.env.CHAT_ARCHIVE_USER_DATA) {
    const folder = path.resolve(process.env.CHAT_ARCHIVE_USER_DATA);
    fs.mkdirSync(folder, { recursive: true });
    app.setPath('userData', folder);
}
const indexPath = path.join(__dirname, '..', 'renderer', 'index.html');
const indexURL = pathToFileURL(indexPath).href;
let mainWindow;
let controller;
let closeNotice = false;

function guardClose(event) {
    if (!controller?.isBusy()) return;
    event.preventDefault();
    if (closeNotice) return;
    closeNotice = true;
    dialog.showMessageBox(mainWindow, { type: 'info', buttons: ['Keep Open'],
        message: 'An import is in progress.', detail: 'The window will remain open until this operation finishes.' })
        .finally(() => { closeNotice = false; });
}

function createMainWindow() {
    mainWindow = new BrowserWindow({
        title: 'Chat archive', width: 1000, height: 800, minWidth: 400, minHeight: 480,
        webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true,
            preload: path.join(__dirname, 'preload.js') },
    });
    mainWindow.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    mainWindow.webContents.on('will-navigate', (event, url) => { if (url !== indexURL) event.preventDefault(); });
    mainWindow.on('close', guardClose);
    mainWindow.on('closed', () => { mainWindow = null; });
    mainWindow.loadFile(indexPath);
}

if (!app.requestSingleInstanceLock()) app.quit();
else {
    app.whenReady().then(() => {
        const registry = createArchiveRegistry(app.getPath('userData'));
        controller = createArchiveController({ service: createArchiveService(), registry, dialog,
            notify: status => {
                if (mainWindow && !mainWindow.webContents.isDestroyed()) {
                    mainWindow.webContents.send('archives:import-status', status);
                }
            },
            notifyAvailability: change => {
                if (mainWindow && !mainWindow.webContents.isDestroyed()) {
                    mainWindow.webContents.send('archives:availability', change);
                }
            } });
        installArchiveIPC({ ipcMain, controller, getWindow: () => mainWindow, indexURL });
        createMainWindow();
        app.on('activate', () => { if (!mainWindow) createMainWindow(); });
    });
    app.on('second-instance', () => {
        if (mainWindow) { if (mainWindow.isMinimized()) mainWindow.restore(); mainWindow.focus(); }
    });
    app.on('before-quit', guardClose);
    app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit(); });
}
