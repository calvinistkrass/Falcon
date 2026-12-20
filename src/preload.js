'use strict';
// Sichere Brücke zwischen Hauptprozess und Falcon-Oberfläche

const { contextBridge, ipcRenderer } = require('electron');
const path = require('path');
const { pathToFileURL } = require('url');
const pkg = require('../package.json');

const fileUrl = (...p) => pathToFileURL(path.join(__dirname, ...p)).href;
const CHANNELS = ['extensions-changed', 'account-changed', 'history-replace', 'open-tab', 'search-tab', 'shortcut', 'win-state', 'blocked-count', 'download', 'pw-offer', 'page-context-menu', 'update-status', 'passkey-prompt', 'adblock-stats', 'settings-changed', 'wishlist-hit', 'game-detected', 'bg-freeze', 'strip-menu'];

contextBridge.exposeInMainWorld('falcon', {
  incognito: new URLSearchParams(location.search).has('incognito'),
  detached: new URLSearchParams(location.search).has('detached'),
  initialUrl: (() => { const u = new URLSearchParams(location.search).get('open') || ''; return /^https?:\/\//i.test(u) ? u : ''; })(),
  platform: process.platform,
  version: pkg.version,
  versions: { electron: process.versions.electron, chrome: process.versions.chrome, node: process.versions.node },
  newTabUrl: fileUrl('ui', 'newtab.html'),
  webviewPreloadUrl: fileUrl('webview-preload.js'),
  logoUrl: fileUrl('..', 'assets', 'falcon.png'),

  win: (action) => ipcRenderer.send('win', action),
  edit: (cmd) => ipcRenderer.invoke('edit', cmd),
  readClipboard: () => ipcRenderer.invoke('clipboard:read'),
  overlayDim: (dim) => ipcRenderer.send('overlay-dim', !!dim),
  newIncognitoWindow: (url) => ipcRenderer.send('win:new-incognito', url),
  detachTab: (url, x, y) => ipcRenderer.send('win:detach-tab', { url, x, y }),
  openOverlay: (url) => ipcRenderer.send('overlay:open', url),
  setTabFrozen: (webContentsId, frozen) => ipcRenderer.invoke('tab:set-frozen', webContentsId, frozen),
  tabMetrics: () => ipcRenderer.invoke('metrics:tabs'),
  preconnect: (url) => ipcRenderer.send('net:preconnect', url),
  webapp: {
    preview: (info) => ipcRenderer.invoke('webapp:preview', info),
    install: (a) => ipcRenderer.invoke('webapp:install', a)
  },
  uiHidden: (hidden, ms) => ipcRenderer.send('ui:hidden', hidden, ms),
  prioritizeTab: (webContentsId) => ipcRenderer.invoke('tab:prioritize', webContentsId),
  getSettings: () => ipcRenderer.invoke('settings:get'),
  setSettings: (patch) => ipcRenderer.invoke('settings:set', patch),
  metrics: () => ipcRenderer.invoke('metrics'),
  openPath: (p) => ipcRenderer.invoke('open-external', p),
  showInFolder: (p) => ipcRenderer.invoke('show-in-folder', p),
  cancelDownload: (id) => ipcRenderer.invoke('download:cancel', id),
  downloadControl: (id, action, value) => ipcRenderer.invoke('download:control', id, action, value),
  translateBatch: (texts, target, format) => ipcRenderer.invoke('translate:batch', texts, target, format),
  downloads: {
    dir: () => ipcRenderer.invoke('downloads:dir'),
    chooseDir: () => ipcRenderer.invoke('downloads:choose-dir'),
    openDir: () => ipcRenderer.invoke('downloads:open-dir')
  },
  clearData: () => ipcRenderer.invoke('clear-data'),
  account: Object.fromEntries(['state', 'signUp', 'signIn', 'signOut', 'resetPassword', 'resendVerification', 'refreshProfile', 'updateProfile', 'unlockKey', 'resetSyncData', 'changePassword', 'deleteAccount', 'syncNow', 'setKinds', 'dirty', 'remoteTabs', 'submitReport', 'listNotices', 'markNoticeSeen', 'adminNotices', 'sendNotice', 'deleteNotice']
    .map((action) => [action, (arg) => ipcRenderer.invoke('account', action, arg)])),
  extensions: {
    list: () => ipcRenderer.invoke('ext:list'),
    installStore: (input) => ipcRenderer.invoke('ext:install-store', input),
    installFolder: () => ipcRenderer.invoke('ext:install-folder'),
    remove: (key) => ipcRenderer.invoke('ext:remove', key),
    enable: (key, on) => ipcRenderer.invoke('ext:enable', key, on),
    popup: (key, anchor) => ipcRenderer.invoke('ext:popup', key, anchor),
    options: (key) => ipcRenderer.invoke('ext:options', key)
  },
  reportScreenshot: (webContentsId) => ipcRenderer.invoke('report:screenshot', webContentsId),
  tabThumb: (webContentsId) => ipcRenderer.invoke('tab:thumb', webContentsId),
  screenshot: {
    capture: (webContentsId, mode) => ipcRenderer.invoke('screenshot:capture', webContentsId, mode),
    save: (dataUrl) => ipcRenderer.invoke('screenshot:save', dataUrl)
  },
  lastExitClean: () => ipcRenderer.invoke('app:last-exit-clean'),
  defaultBrowser: {
    status: () => ipcRenderer.invoke('default-browser:status'),
    set: () => ipcRenderer.invoke('default-browser:set')
  },
  copy: (text) => ipcRenderer.invoke('copy', text),
  fetchImage: (url) => ipcRenderer.invoke('image:fetch', url),
  writeImage: (png) => ipcRenderer.invoke('image:write', png),
  authAvailable: () => ipcRenderer.invoke('auth:available'),
  reader: {
    check: (webContentsId) => ipcRenderer.invoke('reader:check', webContentsId),
    extract: (webContentsId) => ipcRenderer.invoke('reader:extract', webContentsId)
  },
  newtab: {
    chooseImage: () => ipcRenderer.invoke('newtab:choose-image'),
    clearImage: () => ipcRenderer.invoke('newtab:clear-image')
  },
  wishlist: {
    check: () => ipcRenderer.invoke('wishlist:check')
  },
  adblock: {
    stats: (webContentsId) => ipcRenderer.invoke('adblock:stats', webContentsId),
    info: () => ipcRenderer.invoke('adblock:info'),
    update: () => ipcRenderer.invoke('adblock:update')
  },
  answerPasskeyPrompt: (id, ok) => ipcRenderer.send('passkey-prompt:answer', id, !!ok),
  updates: {
    status: () => ipcRenderer.invoke('update:status'),
    check: () => ipcRenderer.invoke('update:check'),
    download: () => ipcRenderer.send('update:download'),
    install: () => ipcRenderer.send('update:install')
  },
  passkeys: {
    list: () => ipcRenderer.invoke('passkey:list'),
    register: () => ipcRenderer.invoke('passkey:register'),
    remove: (id) => ipcRenderer.invoke('passkey:remove', id)
  },
  replaceMisspelling: (id, word) => ipcRenderer.invoke('webview:replace-misspelling', id, word),
  addToDictionary: (word) => ipcRenderer.invoke('webview:add-to-dictionary', word),

  bookmarks: {
    import: () => ipcRenderer.invoke('bookmarks:import'),
    export: () => ipcRenderer.invoke('bookmarks:export')
  },
  passwords: {
    list: () => ipcRenderer.invoke('pw:list'),
    reveal: (id) => ipcRenderer.invoke('pw:reveal', id),
    fill: (webContentsId, id) => ipcRenderer.invoke('pw:fill', webContentsId, id),
    remove: (id) => ipcRenderer.invoke('pw:delete', id),
    update: (id, patch) => ipcRenderer.invoke('pw:update', id, patch),
    add: (entry) => ipcRenderer.invoke('pw:add', entry),
    answer: (id, answer) => ipcRenderer.invoke('pw:offer-answer', id, answer),
    removeNever: (origin) => ipcRenderer.invoke('pw:never-remove', origin),
    import: () => ipcRenderer.invoke('pw:import'),
    check: () => ipcRenderer.invoke('pw:check'),
    export: () => ipcRenderer.invoke('pw:export')
  },

  on: (channel, fn) => {
    if (CHANNELS.includes(channel)) ipcRenderer.on(channel, (_e, data) => fn(data));
  }
});
