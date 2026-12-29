'use strict';
// Falcon – Hauptprozess

const { app, BrowserWindow, ipcMain, session, Menu, clipboard, shell, nativeImage, dialog, screen, protocol, net, webContents, Notification, powerMonitor, ClipboardItem } = require('electron');
const { pathToFileURL } = require('url');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const adblock = require('./adblock');
const bookmarksIO = require('./bookmarks-io');
const pw = require('./passwords');
const { verifyUser, isAvailable } = require('./auth');
const passkeys = require('./passkeys');
const winAuthn = require('./win-webauthn');
const tldts = require('tldts');
const googleSignin = require('./google-signin');
const authFlow = require('./auth-flow');
const updater = require('./updater');
const { translator } = require('./i18n-main');
const defaultBrowser = require('./default-browser');
const gameDetect = require('./game-detect');
const webapps = require('./webapps');
const os = require('os');
const account = require('./account');
const extensions = require('./extensions');

const IS_MAC = process.platform === 'darwin';
const ICON = path.join(__dirname, '..', 'assets', process.platform === 'win32' ? 'falcon.ico' : 'falcon.png');
const CHROME_BG = '#0e0f11';
const INCOGNITO_BG = '#14101c';

// Viele Seiten (Discord, Twitch, Google) behandeln unbekannte Browser schlechter – daher Chrome-UA ohne Electron-Token.
app.userAgentFallback = app.userAgentFallback
  .replace(/\sElectron\/\S+/, '')
  .replace(/\sfalcon-browser\/\S+/i, '')
  .replace(/\sFalcon\/\S+/i, '');

if (process.platform === 'win32') app.setAppUserModelId('com.falcon.browser');

// Interne Seiten wie falcon://downloads
protocol.registerSchemesAsPrivileged([{ scheme: 'falcon', privileges: { standard: true, secure: true, supportFetchAPI: true } }]);

// Grafik: Chromium wählt selbst, was zur Grafikkarte passt. Früher erzwungene Schalter (ignore-gpu-blocklist, enable-zero-copy)
// ließen auf manchen Treibern den GPU-Prozess beim Abspielen von Videos abstürzen – nach mehreren Abstürzen beendete Chromium Falcon ganz.
app.commandLine.appendSwitch('disable-gpu-process-crash-limit'); // GPU-Prozess darf neu starten, Falcon läuft weiter
let gpuSafeMode = false;
try { gpuSafeMode = !!JSON.parse(fs.readFileSync(path.join(app.getPath('userData'), 'settings.json'), 'utf8')).gpuSafeMode; } catch { /* erster Start */ }
if (gpuSafeMode) app.commandLine.appendSwitch('disable-accelerated-video-decode'); // sicherer Videomodus nach wiederholten GPU-Abstürzen
let gpuCrashes = 0;
app.on('child-process-gone', (_e, d) => {
  if (d.type !== 'GPU' || d.reason === 'clean-exit' || d.reason === 'killed') return;
  gpuCrashes++;
  console.warn(`GPU-Prozess beendet (${d.reason}, ${d.exitCode}) – ${gpuCrashes}. Mal`);
  if (gpuCrashes >= 2 && !gpuSafeMode && !settings.gpuSafeMode) { settings = { ...settings, gpuSafeMode: true }; saveSettings(); }
});

// ---------------------------------------------------------------------------
// Einstellungen
// ---------------------------------------------------------------------------
const SETTINGS_FILE = () => path.join(app.getPath('userData'), 'settings.json');
const DEFAULT_ACCENT = '#7c6cff';
const DEFAULTS = {
  accent: DEFAULT_ACCENT,
  language: 'auto',
  searchEngine: 'google',
  adblock: true,
  gameMode: false,
  memorySaver: 60,      // seit 2.8.0: unbenutzte Tabs nach so vielen Minuten schlafen legen (0 = aus), auch ohne Game Mode
  autoGameMode: true,   // seit 2.7.0: Game Mode an, solange ein Spiel im Vollbild läuft (Windows)
  bgFreeze: true,       // seit 2.7.0: Tabs einfrieren, solange Falcon minimiert/verdeckt ist
  sleepMinutes: 10,
  showHud: true,
  showBookmarksBar: true,
  showSidebar: true,
  restoreSession: true,
  startPage: 'falcon',   // nach dem Start (ohne letzte Sitzung): 'falcon' | 'custom'
  startUrl: '',          // eigene Startseite (http/https)
  mouseButtons: 'history',
  ramLimit: 0,
  netLimit: 0,           // Mbit/s, 0 = aus
  netLimitGameOnly: true,
  rgbMode: false,       // Akzentfarbe läuft durch den Regenbogen
  wishlist: [],         // Angebots-Wunschliste [{ name, added }]
  wishlistSeen: {},     // schon gemeldete Angebote (Schlüssel → Zeit)
  downloadDir: '',
  downloadAsk: false,
  sidePanelWidth: 380,
  pwNever: [],
  pwRequireAuth: true,
  adblockAnnoyances: false,
  adblockAllow: [],
  newtab: { image: '', showShortcuts: true, showClock: true, showDeals: true },
  profileColor: '',
  window: null,
  bookmarks: [
    { title: 'Twitch', url: 'https://www.twitch.tv' },
    { title: 'YouTube', url: 'https://www.youtube.com' },
    { title: 'Steam', url: 'https://store.steampowered.com' },
    { title: 'Discord', url: 'https://discord.com/app' }
  ]
};
// Farben aus Version 1.0, die es nicht mehr gibt
const LEGACY_ACCENTS = { '#ff2e4d': DEFAULT_ACCENT, '#00e5ff': '#3b9eff', '#39ff14': '#3dd68c', '#b14cff': '#a26bff', '#ff9f1c': '#ff8b3e', '#ff3ec8': '#f2559b' };

let settings = { ...DEFAULTS };
const tr = (src) => translator(settings.language)(src);

const AUTH_GRACE_MS = 60_000;
let lastConfirmed = 0;

function passkeyStrings() {
  return {
    lang: settings.language,
    titleRegister: tr('Passkey hinzufügen'),
    titleVerify: tr('Mit Passkey bestätigen'),
    hint: tr('Wähle im folgenden Windows-Fenster dein iPhone oder Android-Gerät (QR-Code mit der Handykamera scannen), einen Sicherheitsschlüssel oder diesen PC.'),
    phone: tr('iPhone / Android'),
    key: tr('Sicherheitsschlüssel'),
    device: tr('Dieser PC'),
    waiting: tr('Warte auf deinen Passkey …'),
    cancelled: tr('Abgebrochen oder Zeit abgelaufen.'),
    failed: tr('Das hat nicht geklappt: {error}'),
    success: tr('Bestätigt'),
    cancel: tr('Abbrechen'),
    retry: tr('Erneut versuchen')
  };
}

/**
 * Bestätigung vor heiklen Aktionen: mit einem eingerichteten Passkey (iPhone, Android,
 * Sicherheitsschlüssel), sonst mit Windows Hello bzw. Touch ID.
 */
// Erst ein kleiner Hinweis in Falcon; der Windows-Passkey-Dialog kommt nur nach einem Klick
const pendingPrompts = new Map();
ipcMain.on('passkey-prompt:answer', (e, id, ok) => {
  if (!isUi(e)) return;
  pendingPrompts.get(id)?.(!!ok);
  pendingPrompts.delete(id);
});
function askPasskeyPrompt(reason) {
  const target = focusedUi();
  if (!alive(target)) return Promise.resolve(false);
  const id = crypto.randomUUID();
  return new Promise((resolve) => {
    pendingPrompts.set(id, resolve);
    target.webContents.send('passkey-prompt', { id, reason });
  });
}

async function confirmUser(reason, { force = false } = {}) {
  if (!force && !settings.pwRequireAuth) return true;
  if (Date.now() - lastConfirmed < AUTH_GRACE_MS) return true;
  let r;
  if (passkeys.count()) {
    if (!(await askPasskeyPrompt(tr(reason)))) return false;
    r = await passkeys.verify({ parent: focusedUi(), strings: passkeyStrings(), reason: tr(reason) });
  } else {
    r = await verifyUser(tr(reason));
  }
  if (r.ok) lastConfirmed = Date.now();
  return r.ok;
}
function loadSettings() {
  try { settings = { ...DEFAULTS, ...JSON.parse(fs.readFileSync(SETTINGS_FILE(), 'utf8')) }; }
  catch { settings = { ...DEFAULTS }; }
  if (LEGACY_ACCENTS[settings.accent]) settings.accent = LEGACY_ACCENTS[settings.accent];
}
// Pflicht-Update: ab zwei Versionen Rückstand ruhen Konto und Zusatzfunktionen (gespeicherte Einstellungen bleiben)
let updateLock = false;
function setUpdateLock(on) {
  if (updateLock === !!on) return;
  updateLock = !!on;
  account.setLocked(updateLock);
  adblock.setOffline(updateLock);
  applyGameBoost();
  lastAccent = accentNow();
  applyNetLimit();
  broadcast('settings-changed', uiSettings());
}
const accentNow = () => (!updateLock && /^#[0-9a-f]{6}$/i.test(settings.accent) ? settings.accent : DEFAULT_ACCENT);
/** Einstellungen für die Oberfläche (mit der tatsächlich geltenden Akzentfarbe) */
const uiSettings = () => ({ ...settings, accent: accentNow(), ...(updateLock ? { gameMode: false, rgbMode: false } : {}) });
let lastAccent = '';
function refreshAccent() {
  const a = accentNow();
  if (a === lastAccent) return;
  const first = !lastAccent;
  lastAccent = a;
  if (!first) broadcast('settings-changed', uiSettings());
}
let saveTimer;
function saveSettings() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(writeSettingsNow, 150);
}
function writeSettingsNow() {
  clearTimeout(saveTimer);
  try { fs.writeFileSync(SETTINGS_FILE(), JSON.stringify(settings, null, 2)); }
  catch (e) { console.error('Einstellungen konnten nicht gespeichert werden:', e); }
}

// ---------------------------------------------------------------------------
// Fenster
// ---------------------------------------------------------------------------
let win;                       // Hauptfenster (für Dialoge ohne eigenes Fenster)
const uiWindows = new Set();   // alle Falcon-Fenster, auch Inkognito
const INCOGNITO_PARTITION = 'incognito'; // ohne „persist:“ → nur im Arbeitsspeicher
const incognitoSession = () => session.fromPartition(INCOGNITO_PARTITION);

const alive = (w) => w && !w.isDestroyed();
const isUi = (e) => uiWindows.has(BrowserWindow.fromWebContents(e.sender));
const parentFor = (e) => (e && BrowserWindow.fromWebContents(e.sender)) || win;
const focusedUi = () => { const f = BrowserWindow.getFocusedWindow(); return uiWindows.has(f) ? f : win; };
/** An alle Falcon-Fenster (optional nur normale oder nur Inkognito) */
function broadcast(channel, data, { incognito } = {}) {
  for (const w of uiWindows) {
    if (!alive(w) || (incognito !== undefined && !!w.falconIncognito !== incognito)) continue;
    w.webContents.send(channel, data);
  }
}
const send = (channel, data) => { if (alive(win)) win.webContents.send(channel, data); };
/** Nachricht an das Fenster, in dem ein Webview liegt */
function toHost(contents, channel, data) {
  const host = contents.hostWebContents;
  if (host && !host.isDestroyed()) host.send(channel, data);
}

function restoredBounds() {
  const w = settings.window;
  if (!w || !w.width || !w.height) return { width: 1400, height: 880 };
  // Nur übernehmen, wenn das Fenster noch auf einem vorhandenen Bildschirm liegt
  const area = screen.getDisplayMatching({ x: w.x ?? 0, y: w.y ?? 0, width: w.width, height: w.height }).workArea;
  const visible = w.x != null && w.x < area.x + area.width - 100 && w.x + w.width > area.x + 100 && w.y >= area.y - 10 && w.y < area.y + area.height - 100;
  return visible ? { x: w.x, y: w.y, width: w.width, height: w.height } : { width: Math.min(w.width, area.width), height: Math.min(w.height, area.height) };
}

function createWindow({ incognito = false, detached = false, at = null, open = '' } = {}) {
  const bounds = restoredBounds();
  if (incognito && alive(win)) {
    const b = win.getBounds();
    Object.assign(bounds, { x: b.x + 40, y: b.y + 40, width: Math.min(b.width, 1280), height: Math.min(b.height, 820) });
  }
  if (at) {
    // Herausgezogener Tab: neues Fenster dort, wo der Tab losgelassen wurde (auf dem Bildschirm gehalten)
    const area = screen.getDisplayNearestPoint({ x: Math.round(at.x), y: Math.round(at.y) }).workArea;
    const width = Math.min(bounds.width || 1280, 1280, area.width), height = Math.min(bounds.height || 820, 820, area.height);
    Object.assign(bounds, {
      width, height,
      x: Math.max(area.x, Math.min(Math.round(at.x) - 120, area.x + area.width - width)),
      y: Math.max(area.y, Math.min(Math.round(at.y) - 20, area.y + area.height - height))
    });
  }
  const w = new BrowserWindow({
    ...bounds,
    minWidth: 640,
    minHeight: 420,
    title: incognito ? 'Falcon – Inkognito' : 'Falcon',
    icon: nativeImage.createFromPath(ICON),
    backgroundColor: incognito ? INCOGNITO_BG : CHROME_BG,
    show: false,
    titleBarStyle: 'hidden',
    ...(IS_MAC
      ? { trafficLightPosition: { x: 14, y: 13 } }
      : { titleBarOverlay: { color: incognito ? INCOGNITO_BG : CHROME_BG, symbolColor: '#9a9aa3', height: 40 } }),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      webviewTag: true,
      sandbox: false,
      spellcheck: true
    }
  });

  w.falconIncognito = incognito;
  uiWindows.add(w);
  w.webContents.on('did-finish-load', () => setTimeout(() => {
    if (!alive(w)) return;
    w.falconUiReady = true;
    for (const url of (w.falconOpenQueue || []).splice(0)) w.webContents.send('open-tab', url);
  }, 300));
  if (!incognito && !alive(win)) win = w;

  if (!incognito && settings.window && settings.window.maximized) w.maximize();
  const query = { ...(incognito ? { incognito: '1' } : {}), ...(detached ? { detached: '1' } : {}), ...(open ? { open } : {}) };
  w.loadFile(path.join(__dirname, 'ui', 'index.html'), Object.keys(query).length ? { query } : undefined);
  w.once('ready-to-show', () => w.show());

  const sendHere = (channel, data) => { if (alive(w)) w.webContents.send(channel, data); };
  const state = () => (w.isFullScreen() ? 'fullscreen' : w.isMaximized() ? 'max' : 'normal');
  for (const ev of ['maximize', 'unmaximize', 'enter-full-screen', 'leave-full-screen']) w.on(ev, () => sendHere('win-state', state()));
  // Rechtsklick auf die leere Tableiste: Windows würde das Fenstermenü zeigen – Falcon zeigt sein eigenes Tableisten-Menü
  // (Fensterbefehle stehen dort auch). Alt+Leertaste öffnet weiterhin das Fenstermenü von Windows.
  w.on('system-context-menu', (e, point) => {
    e.preventDefault();
    const b = w.getContentBounds();
    sendHere('strip-menu', { x: Math.round(point.x - b.x), y: Math.round(point.y - b.y) });
  });

  // Seitentasten der Maus (Windows meldet sie als App-Befehl – auch wenn eine Webseite den Fokus hat)
  w.on('app-command', (_e, cmd) => {
    if (cmd === 'browser-backward') sendHere('shortcut', { key: 'mouse-back' });
    if (cmd === 'browser-forward') sendHere('shortcut', { key: 'mouse-forward' });
  });

  w.on('close', (e) => {
    // Laufende Downloads: nur warnen, wenn dieses Fenster das letzte ist (sonst laufen die Downloads weiter)
    if (!w.falconCloseOk && confirmQuitWithDownloads(w, () => { w.falconCloseOk = true; w.close(); })) { e.preventDefault(); return; }
    if (incognito) return;
    const b = w.getNormalBounds();
    settings.window = { ...b, maximized: w.isMaximized() };
    writeSettingsNow();
  });
  // Windows wird heruntergefahren oder der Benutzer meldet sich ab: kein Absturz
  w.on('session-end', markClosed);
  w.on('closed', () => {
    uiWindows.delete(w);
    if (win === w) win = [...uiWindows].find((x) => alive(x) && !x.falconIncognito) || [...uiWindows].find(alive) || null;
    // Letztes Inkognito-Fenster zu → alle Inkognito-Daten verwerfen
    if (incognito && ![...uiWindows].some((x) => x.falconIncognito)) incognitoSession().clearStorageData().catch(() => {});
  });
  return w;
}
// Tab aus dem Fenster gezogen → neues Browser-Fenster mit diesem Tab (Inkognito bleibt Inkognito)
ipcMain.on('win:detach-tab', (e, d) => {
  const from = BrowserWindow.fromWebContents(e.sender);
  if (!uiWindows.has(from) || !d) return;
  createWindow({
    incognito: !!from.falconIncognito, detached: true,
    at: Number.isFinite(d.x) && Number.isFinite(d.y) ? { x: d.x, y: d.y } : null,
    open: typeof d.url === 'string' && /^https?:/i.test(d.url) ? d.url : ''
  });
});
ipcMain.on('win:new-incognito', (_e, url) => {
  const w = createWindow({ incognito: true });
  if (typeof url === 'string' && /^https?:/i.test(url)) w.webContents.once('did-finish-load', () => w.webContents.send('open-tab', { url }));
});

// ---------------------------------------------------------------------------
// Overlay: kleines Fenster, das immer im Vordergrund bleibt (z. B. Stream oder Guide neben dem Spiel)
// ---------------------------------------------------------------------------
const overlays = new Map(); // webContents.id → { url }
ipcMain.on('overlay:open', (e, url) => {
  if (!isUi(e) || !/^https?:/i.test(String(url))) return;
  const area = screen.getDisplayNearestPoint(screen.getCursorScreenPoint()).workArea;
  const o = new BrowserWindow({
    width: 480, height: 300, minWidth: 240, minHeight: 150,
    x: area.x + area.width - 500, y: area.y + area.height - 320,
    frame: false, alwaysOnTop: true, backgroundColor: '#000000', title: 'Falcon Overlay',
    icon: nativeImage.createFromPath(ICON), show: false,
    webPreferences: { preload: path.join(__dirname, 'overlay', 'preload.js'), contextIsolation: true, nodeIntegration: false, webviewTag: true, sandbox: false }
  });
  // Ebene über Vollbild-Fenstern (randlose Spiele); exklusiver Vollbildmodus lässt sich nicht überlagern
  o.setAlwaysOnTop(true, 'screen-saver');
  o.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
  overlays.set(o.webContents.id, { url });
  o.on('closed', () => overlays.delete(o.webContents?.id));
  o.loadFile(path.join(__dirname, 'overlay', 'overlay.html'));
  o.once('ready-to-show', () => o.showInactive());
});
const overlayOf = (e) => (overlays.has(e.sender.id) ? BrowserWindow.fromWebContents(e.sender) : null);
ipcMain.on('overlay:info', (e) => {
  e.returnValue = {
    url: overlays.get(e.sender.id)?.url || 'about:blank',
    logo: require('url').pathToFileURL(path.join(__dirname, '..', 'assets', 'falcon.png')).href,
    strings: { opacity: tr('Deckkraft'), toTab: tr('In Tab öffnen'), close: tr('Schließen') }
  };
});
ipcMain.on('overlay:opacity', (e, v) => overlayOf(e)?.setOpacity(Math.max(0.3, Math.min(1, Number(v) || 1))));
ipcMain.on('overlay:close', (e) => overlayOf(e)?.close());
ipcMain.on('overlay:to-tab', (e, url) => {
  const o = overlayOf(e);
  if (!o) return;
  if (alive(win) && /^https?:/i.test(String(url))) { win.webContents.send('open-tab', { url }); win.focus(); }
  o.close();
});

// ---------------------------------------------------------------------------
// Game Mode: Hintergrund-Tabs einfrieren (Seite bleibt geladen, verbraucht aber keine CPU)
// ---------------------------------------------------------------------------
ipcMain.handle('tab:set-frozen', async (e, id, frozen) => {
  if (!isUi(e)) return false;
  const wc = require('electron').webContents.fromId(id);
  if (!wc || wc.isDestroyed() || wc.getType() !== 'webview') return false;
  try {
    if (frozen) {
      if (!wc.debugger.isAttached()) wc.debugger.attach('1.3');
      await wc.debugger.sendCommand('Page.setWebLifecycleState', { state: 'frozen' });
      wc.falconFrozen = true;
    } else if (wc.debugger.isAttached()) {
      await wc.debugger.sendCommand('Page.setWebLifecycleState', { state: 'active' });
      wc.falconFrozen = false;
      cdpRelease(wc);
    }
    return true;
  } catch {
    return false; // z. B. wenn die Entwicklertools offen sind
  }
});

// ---------------------------------------------------------------------------
// Werbeblocker
// ---------------------------------------------------------------------------
function setupAdblock(ses) {
  adblock.setup(ses, {
    settings,
    // Zähler gehen an das Fenster, in dem der Tab liegt
    notify: (webContentsId, stats) => {
      const host = require('electron').webContents.fromId(webContentsId)?.hostWebContents;
      if (host && !host.isDestroyed()) host.send('adblock-stats', { webContentsId, ...stats });
      broadcast('blocked-count', stats.total);
    }
  });
}
ipcMain.handle('adblock:stats', (_e, id) => adblock.stats(id));
ipcMain.handle('adblock:info', () => adblock.info());
ipcMain.handle('adblock:update', async () => { if (!updateLock) await adblock.update(); return adblock.info(); });

// ---------------------------------------------------------------------------
// Downloads
// ---------------------------------------------------------------------------
const downloadItems = new Map();
const activeDownloads = () => [...downloadItems.values()].filter((it) => it.getState() === 'progressing');
/**
 * Falcon würde jetzt beendet, aber Downloads laufen noch → Rückfrage „Warten“ / „Trotzdem schließen“.
 * Gibt true zurück, wenn das Schließen erst einmal aufgehalten werden soll; onClose wird nach „Trotzdem schließen“ aufgerufen.
 */
let quitAsking = false;
function confirmQuitWithDownloads(w, onClose) {
  if (global.falconQuitForUpdate || quitAsking) return quitAsking;
  const n = activeDownloads().length;
  const lastWindow = [...uiWindows].filter((x) => alive(x) && x !== w).length === 0;
  if (!n || (w && !lastWindow)) return false;
  quitAsking = true;
  const opts = {
    type: 'warning', buttons: [tr('Warten'), tr('Trotzdem schließen')], defaultId: 0, cancelId: 0, noLink: true,
    title: tr('Download läuft noch'),
    message: n === 1 ? tr('Ein Download läuft noch.') : tr('{n} Downloads laufen noch.').replace('{n}', n),
    detail: tr('Wenn du Falcon jetzt schließt, wird der Download abgebrochen. Möchtest du warten, bis er fertig ist?')
  };
  (alive(w) ? dialog.showMessageBox(w, opts) : dialog.showMessageBox(opts)).then(({ response }) => {
    quitAsking = false;
    if (response === 1) onClose();
  }).catch(() => { quitAsking = false; });
  return true;
}
// Fertige Downloads aus dieser Sitzung (für „Erneut herunterladen“ im Download-Fenster, auch in Inkognito)
const finishedDownloads = new Map();
const downloadDir = () => {
  const dir = settings.downloadDir;
  return dir && fs.existsSync(dir) ? dir : app.getPath('downloads');
};
/** Freier Dateiname im Zielordner: „Datei.zip“ → „Datei (1).zip“ */
function uniquePath(dir, name) {
  const safe = name.replace(/[<>:"/\\|?*\x00-\x1f]/g, '_') || 'download';
  const ext = path.extname(safe);
  const base = safe.slice(0, safe.length - ext.length);
  let candidate = path.join(dir, safe);
  for (let i = 1; fs.existsSync(candidate); i++) candidate = path.join(dir, `${base} (${i})${ext}`);
  return candidate;
}

// Download-Liste für falcon://downloads (Inkognito-Downloads werden nicht gespeichert)
const DL_FILE = () => path.join(app.getPath('userData'), 'downloads.json');
const DL_MAX = 500;
let dlLog = null;
let dlSaveTimer = null;
function dlEntries() {
  if (!dlLog) {
    try { dlLog = JSON.parse(fs.readFileSync(DL_FILE(), 'utf8')); } catch { dlLog = []; }
    if (!Array.isArray(dlLog)) dlLog = [];
    // Nach einem Absturz gibt es keine laufenden Downloads mehr
    for (const d of dlLog) if (d.state === 'progressing' || d.state === 'started') { d.state = 'interrupted'; d.paused = false; }
  }
  return dlLog;
}
function saveDlLog(now = false) {
  clearTimeout(dlSaveTimer);
  const write = () => { try { fs.writeFileSync(DL_FILE(), JSON.stringify(dlEntries().slice(0, DL_MAX))); } catch { /* egal */ } };
  if (now) write(); else dlSaveTimer = setTimeout(write, 1500);
}
const dlView = (d) => ({ ...d, exists: d.state === 'completed' && !!d.path && fs.existsSync(d.path) });
function pushToDownloadPages(data) {
  for (const wc of webContents.getAllWebContents()) {
    if (!wc.isDestroyed() && wc.getURL().startsWith('falcon://downloads')) wc.send('dlpage:changed', data);
  }
}

function setupDownloads(ses) {
  ses.on('will-download', (_e, item) => {
    if (settings.downloadAsk) item.setSaveDialogOptions({ defaultPath: path.join(downloadDir(), item.getFilename()) });
    else item.setSavePath(uniquePath(downloadDir(), item.getFilename()));
    const id = crypto.randomUUID();
    downloadItems.set(id, item);
    const incognito = ses === incognitoSession();
    const entry = incognito ? null : { id, name: item.getFilename(), url: item.getURL(), path: '', state: 'started', received: 0, total: item.getTotalBytes(), paused: false, start: Date.now() };
    if (entry) { dlEntries().unshift(entry); if (dlLog.length > DL_MAX) dlLog.length = DL_MAX; }
    const report = (state, extra = {}) => {
      const data = {
        id, state, name: item.getFilename(), url: item.getURL(),
        received: item.getReceivedBytes(), total: item.getTotalBytes(), paused: item.isPaused(), ...extra
      };
      data.openWhenDone = !!item.falconOpenWhenDone;
      broadcast('download', data, { incognito });
      if (entry) {
        Object.assign(entry, { state, name: data.name, received: data.received, total: data.total, paused: data.paused, path: item.getSavePath() || entry.path });
        if (extra.path) entry.end = Date.now();
        saveDlLog(state !== 'progressing');
        pushToDownloadPages(dlView(entry));
      }
    };
    report('started');
    // Netzwerk-Limiter für Downloads: kurz pausieren, sobald der Download schneller als erlaubt ist
    let windowStart = Date.now(), windowBytes = item.getReceivedBytes(), throttled = false;
    item.on('updated', () => {
      if (!netLimitBytes || throttled || item.isPaused()) return;
      const elapsed = (Date.now() - windowStart) / 1000;
      const got = item.getReceivedBytes() - windowBytes;
      const allowed = (netLimitBytes / 1.5) * elapsed;
      if (got > allowed) {
        throttled = true;
        item.pause();
        setTimeout(() => { throttled = false; if (item.getState() === 'progressing' && item.isPaused() && !item.userPaused && !item.falconBoostPaused) item.resume(); }, Math.min(2000, ((got - allowed) / netLimitBytes) * 1000));
      }
      if (elapsed > 3) { windowStart = Date.now(); windowBytes = item.getReceivedBytes(); }
    });
    item.on('updated', (_ev, state) => report(state));
    item.once('done', (_ev, state) => {
      downloadItems.delete(id);
      finishedDownloads.set(id, { url: item.getURL(), ses });
      report(state, { path: item.getSavePath() });
      // „Nach dem Download öffnen“ (Linksklick oder Rechtsklick-Menü im Download-Fenster)
      if (state === 'completed' && item.falconOpenWhenDone && item.getSavePath()) shell.openPath(item.getSavePath());
    });
  });
}
ipcMain.handle('download:cancel', (_e, id) => { downloadItems.get(id)?.cancel(); return true; });
// Aktionen aus dem Download-Fenster in der Symbolleiste
ipcMain.handle('download:control', (_e, id, action, value) => {
  const item = downloadItems.get(id);
  const entry = () => dlEntries().find((x) => x.id === id);
  switch (action) {
    case 'open-when-done':
      if (!item) return false;
      item.falconOpenWhenDone = !!value;
      item.emit('updated', {}, item.getState()); // Status sofort an die Fenster schicken
      return true;
    case 'pause':
      if (!item) return false;
      item.userPaused = true; item.pause();
      if (entry()) { entry().paused = true; pushToDownloadPages(dlView(entry())); }
      item.emit('updated', {}, item.getState());
      return true;
    case 'resume':
      if (!item) return false;
      item.userPaused = false; if (item.canResume()) item.resume();
      if (entry()) { entry().paused = false; pushToDownloadPages(dlView(entry())); }
      item.emit('updated', {}, item.getState());
      return true;
    case 'retry': {
      const f = finishedDownloads.get(id);
      if (!f || !/^(https?|data|blob):/i.test(f.url)) return false;
      f.ses.downloadURL(f.url);
      return true;
    }
  }
  return false;
});

// Aktionen der Seite falcon://downloads – nur von dieser Seite aus erlaubt
const fromFalconPage = (e, page) => { try { const u = new URL(e.senderFrame.url); return u.protocol === 'falcon:' && u.hostname === page; } catch { return false; } };
function pageLanguage() {
  const supported = ['de', 'en', 'fr', 'es', 'tr'];
  const lang = settings.language && settings.language !== 'auto' ? settings.language : app.getLocale().slice(0, 2);
  return supported.includes(lang) ? lang : 'en';
}
ipcMain.handle('dlpage', async (e, action, id) => {
  if (!fromFalconPage(e, 'downloads')) return null;
  const d = typeof id === 'string' ? dlEntries().find((x) => x.id === id) : null;
  const item = typeof id === 'string' ? downloadItems.get(id) : null;
  switch (action) {
    case 'info': return { lang: pageLanguage(), accent: accentNow() };
    case 'list': return dlEntries().map(dlView);
    case 'open': if (d?.path && fs.existsSync(d.path)) shell.openPath(d.path); return true;
    case 'show': if (d?.path) shell.showItemInFolder(d.path); return true;
    case 'pause': if (item) item.userPaused = true; item?.pause(); if (item && d) { d.paused = true; pushToDownloadPages(dlView(d)); } return true;
    case 'resume': if (item) item.userPaused = false; if (item?.canResume()) item.resume(); if (item && d) { d.paused = false; pushToDownloadPages(dlView(d)); } return true;
    case 'cancel': item?.cancel(); return true;
    case 'retry': if (d && /^(https?|data|blob):/i.test(d.url)) session.defaultSession.downloadURL(d.url); return true;
    case 'source': if (d && /^https?:/i.test(d.url)) toHost(e.sender, 'open-tab', { url: d.url, background: false }); return true;
    case 'remove':
      if (!d || downloadItems.has(d.id)) return false;
      dlLog = dlEntries().filter((x) => x !== d);
      saveDlLog(true);
      pushToDownloadPages({ id: d.id, removed: true });
      return true;
    case 'clear':
      dlLog = dlEntries().filter((x) => downloadItems.has(x.id));
      saveDlLog(true);
      pushToDownloadPages({ reset: true, items: dlLog.map(dlView) });
      return true;
    case 'open-dir': shell.openPath(downloadDir()); return true;
  }
  return null;
});

// Netzwerk-Limiter: begrenzt Downloads und Seiten, damit der Ping im Spiel stabil bleibt.
// Seiten werden pro Tab über das DevTools-Protokoll gedrosselt, Downloads über kurzes Pausieren.
let netLimitBytes = 0;
function cdpRelease(wc) {
  if (!wc.falconFrozen && !wc.falconThrottled && wc.debugger.isAttached()) { try { wc.debugger.detach(); } catch { /* egal */ } }
}
async function throttleWebview(wc, bytes) {
  if (!wc || wc.isDestroyed() || wc.getType() !== 'webview') return;
  try {
    if (bytes) {
      if (!wc.debugger.isAttached()) wc.debugger.attach('1.3');
      await wc.debugger.sendCommand('Network.enable');
      await wc.debugger.sendCommand('Network.emulateNetworkConditions', { offline: false, latency: 0, downloadThroughput: bytes, uploadThroughput: bytes });
      wc.falconThrottled = true;
    } else if (wc.falconThrottled) {
      wc.falconThrottled = false;
      if (wc.debugger.isAttached()) {
        await wc.debugger.sendCommand('Network.emulateNetworkConditions', { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1 });
        await wc.debugger.sendCommand('Network.disable');
      }
      cdpRelease(wc);
    }
  } catch { /* z. B. wenn die Entwicklertools offen sind */ }
}
// ---------------------------------------------------------------------------
// Game Mode (seit 2.8.0): Falcon tritt zurück – niedrigere Prozess-Priorität (Windows) und Animationen in Seiten
// mit höchstens 30 Bildern pro Sekunde. Videos laufen weiter flüssig (die zeichnet der Compositor, nicht die Seite).
// ---------------------------------------------------------------------------
let gameBoostTimer = null;
let gameBoostOn = false;
const origPriority = new Map(); // pid → Priorität vor dem Game Mode (der GPU-Prozess läuft z. B. erhöht)
function setFalconPriority(low) {
  if (process.platform !== 'win32') return; // Linux/macOS: Priorität ließe sich ohne Adminrechte nicht zurücksetzen
  const P = os.constants.priority;
  for (const m of app.getAppMetrics()) {
    // Tab-Prozesse steuert Chromium selbst (minimiert/verdeckt → niedrigste Stufe, sichtbar → normal). Fasst Falcon sie
    // an, merkt es sich ggf. die niedrigste Stufe und setzt sie später zurück – dann hängt Falcon auch im Vordergrund.
    if (m.type === 'Tab') continue;
    try {
      if (low) {
        if (!origPriority.has(m.pid)) origPriority.set(m.pid, os.getPriority(m.pid));
        os.setPriority(m.pid, P.PRIORITY_BELOW_NORMAL);
      } else if (origPriority.has(m.pid)) {
        os.setPriority(m.pid, origPriority.get(m.pid));
      }
    } catch { /* Prozess schon weg */ }
  }
  if (!low) origPriority.clear();
}
const RAF_LIMIT = (on) => `(() => {
  if (window.__falconRaf) { window.__falconRaf.set(${on}); return; }
  const orig = window.requestAnimationFrame.bind(window), cancel = window.cancelAnimationFrame.bind(window);
  const pending = new Map(); let on = ${on}, seq = 0, frameT = -1, allowed = true, next = 0;
  const ok = (t) => { if (t !== frameT) { frameT = t; allowed = t >= next; if (allowed) next = t + 33; } return allowed; };
  window.requestAnimationFrame = (cb) => {
    if (!on) return orig(cb);
    const id = ++seq;
    const tick = (t) => { if (!on || ok(t)) { pending.delete(id); cb(t); } else pending.set(id, orig(tick)); };
    pending.set(id, orig(tick));
    return -id;
  };
  window.cancelAnimationFrame = (h) => { if (h < 0) { const r = pending.get(-h); if (r) cancel(r); pending.delete(-h); } else cancel(h); };
  window.__falconRaf = { set: (v) => { on = v; } };
})(); 0`;
function limitAnimations(wc, on) {
  if (wc.isDestroyed() || wc.getType() !== 'webview' || !/^https?:/i.test(wc.getURL())) return;
  wc.executeJavaScript(RAF_LIMIT(on)).catch(() => {});
}
// Solange ein Falcon-Fenster im Vordergrund ist, ruht der Vorrang fürs Spiel. Sonst hängt Falcon nach Alt+Tab
// aus einem Spiel bis zu ~15 s (niedrige Priorität gegen das weiterlaufende Spiel, bis der automatische
// Game Mode endet) – fühlt sich an wie eingefroren.
let falconFocused = false;
function trackFalconFocus() {
  let t = null;
  const update = () => {
    clearTimeout(t);
    const apply = () => {
      const focused = !!BrowserWindow.getFocusedWindow();
      if (focused === falconFocused) return;
      falconFocused = focused;
      applyGameBoost();
    };
    // Zurück in Falcon: sofort. Weg von Falcon: kurz warten (Wechsel zwischen zwei Falcon-Fenstern)
    if (BrowserWindow.getFocusedWindow()) apply(); else t = setTimeout(apply, 150);
  };
  app.on('browser-window-focus', update);
  app.on('browser-window-blur', update);
}
function applyGameBoost() {
  const on = !!settings.gameMode && !updateLock && !falconFocused;
  if (on === gameBoostOn) return;
  gameBoostOn = on;
  clearInterval(gameBoostTimer);
  setFalconPriority(on);
  // Neue Prozesse (neue Tabs) bekommen die Priorität beim nächsten Durchlauf
  if (on) gameBoostTimer = setInterval(() => setFalconPriority(true), 15_000);
  for (const wc of webContents.getAllWebContents()) limitAnimations(wc, on);
}

function applyNetLimit() {
  const mbps = Number(settings.netLimit) || 0;
  const active = mbps > 0 && (!settings.netLimitGameOnly || (settings.gameMode && !updateLock));
  // Chromiums Drosselung erreicht nur ~65 % des Werts (Protokoll-Overhead) – daher ausgleichen
  netLimitBytes = active ? Math.round(mbps * 125000 * 1.5) : 0;
  for (const wc of webContents.getAllWebContents()) throttleWebview(wc, netLimitBytes);
}

// Neuer Tab lädt zuerst: Solange ein frisch geöffneter Tab lädt, werden alle anderen Tabs und
// Seitenleisten-Apps stark gedrosselt und laufende Downloads kurz pausiert. Sobald der Tab fertig
// geladen hat (spätestens nach 8 Sekunden), läuft alles wieder normal bzw. mit dem Netzwerk-Limiter.
const BOOST_MAX_MS = 8000;
const BOOST_BG_BYTES = 48 * 1024;        // ~0,4 Mbit/s für Hintergrund-Tabs
const BOOST_AUDIO_BYTES = 256 * 1024;    // ~2 Mbit/s für Tabs, die gerade Ton abspielen (Musik/Stream läuft weiter)
let boost = null; // { id, timer, paused: DownloadItem[] }
function endTabBoost() {
  if (!boost) return;
  const b = boost; boost = null;
  clearTimeout(b.timer);
  for (const item of b.paused) {
    item.falconBoostPaused = false;
    if (item.getState() === 'progressing' && item.isPaused() && !item.userPaused) item.resume();
  }
  // Zurück auf „keine Drosselung“ bzw. den eingestellten Netzwerk-Limiter
  for (const wc of webContents.getAllWebContents()) {
    if (wc.falconBoosted) { wc.falconBoosted = false; throttleWebview(wc, netLimitBytes).catch(() => {}); }
  }
}
function startTabBoost(id) {
  endTabBoost();
  const target = webContents.fromId(id);
  if (!target || target.isDestroyed() || target.getType() !== 'webview') return false;
  const cap = (n) => (netLimitBytes ? Math.min(n, netLimitBytes) : n);
  for (const wc of webContents.getAllWebContents()) {
    if (wc.id === id || wc.isDestroyed() || wc.getType() !== 'webview' || wc.falconFrozen) continue;
    wc.falconBoosted = true;
    throttleWebview(wc, cap(wc.isCurrentlyAudible() ? BOOST_AUDIO_BYTES : BOOST_BG_BYTES)).catch(() => {});
  }
  const paused = [];
  for (const item of downloadItems.values()) {
    if (item.getState() === 'progressing' && !item.isPaused()) { item.falconBoostPaused = true; item.pause(); paused.push(item); }
  }
  boost = { id, paused, timer: setTimeout(endTabBoost, BOOST_MAX_MS) };
  const done = () => { if (boost?.id === id) endTabBoost(); };
  target.once('did-stop-loading', done);
  target.once('destroyed', done);
  return true;
}
ipcMain.handle('tab:prioritize', (e, id) => (isUi(e) ? startTabBoost(Number(id)) : false));

// falcon://<seite>/ liefert Dateien aus src/ui (Seite selbst aus src/ui/pages)
const UI_DIR = path.join(__dirname, 'ui');
const FALCON_PAGES = { downloads: 'pages/downloads.html', reports: 'pages/reports.html' };
function setupFalconProtocol(ses) {
  if (ses.protocol.isProtocolHandled('falcon')) return;
  ses.protocol.handle('falcon', (req) => {
    let u;
    try { u = new URL(req.url); } catch { return new Response('Bad request', { status: 400 }); }
    const page = FALCON_PAGES[u.hostname];
    if (!page) {
      return new Response(`<!doctype html><meta charset="utf-8"><title>falcon://${u.hostname}</title><body style="margin:0;display:grid;place-items:center;height:100vh;background:#101113;color:#6e6e77;font:14px 'Segoe UI',sans-serif">${tr('Diese Seite gibt es nicht.')}</body>`,
        { status: 404, headers: { 'content-type': 'text/html; charset=utf-8' } });
    }
    const rel = u.pathname === '/' ? page : decodeURIComponent(u.pathname).replace(/^\/+/, '');
    const file = rel === 'falcon.png' ? path.join(__dirname, '..', 'assets', 'falcon.png') : path.resolve(UI_DIR, rel);
    if (rel !== 'falcon.png' && !file.startsWith(UI_DIR + path.sep)) return new Response('Forbidden', { status: 403 });
    return net.fetch(pathToFileURL(file).href);
  });
}
ipcMain.handle('downloads:dir', () => downloadDir());
ipcMain.handle('downloads:choose-dir', async (e) => {
  const { canceled, filePaths } = await dialog.showOpenDialog(parentFor(e), { defaultPath: downloadDir(), properties: ['openDirectory', 'createDirectory'] });
  if (canceled || !filePaths[0]) return null;
  settings.downloadDir = filePaths[0];
  saveSettings();
  return filePaths[0];
});
// ---------------------------------------------------------------------------
// Falcon-Konto & Sync
// ---------------------------------------------------------------------------
const SYNC_SETTINGS = ['accent', 'language', 'searchEngine', 'adblock', 'adblockAnnoyances', 'adblockAllow', 'showBookmarksBar', 'showSidebar',
  'showHud', 'sleepMinutes', 'ramLimit', 'mouseButtons', 'sidebarApps', 'pwNever', 'restoreSession', 'startPage', 'startUrl', 'newtab', 'profileColor', 'wishlist'];
function applySyncedSettings(patch) {
  settings = { ...settings, ...patch };
  adblock.configure({ enabled: settings.adblock !== false, annoyances: !!settings.adblockAnnoyances, allow: settings.adblockAllow || [] });
  saveSettings();
  lastAccent = accentNow();
  broadcast('settings-changed', uiSettings());
}
const syncProviders = {
  bookmarks: {
    get: () => settings.bookmarks || [],
    set: (tree) => { if (Array.isArray(tree)) applySyncedSettings({ bookmarks: tree }); }
  },
  settings: {
    get: () => {
      const out = {};
      for (const k of SYNC_SETTINGS) if (settings[k] !== undefined) out[k] = settings[k];
      if (out.newtab) { const { image: _local, ...rest } = out.newtab; out.newtab = rest; } // Hintergrundbild ist ein lokaler Pfad
      return out;
    },
    set: (remote) => {
      const patch = {};
      for (const k of SYNC_SETTINGS) if (remote && remote[k] !== undefined) patch[k] = remote[k];
      if (patch.newtab) patch.newtab = { ...settings.newtab, ...patch.newtab, image: settings.newtab?.image || '' };
      applySyncedSettings(patch);
    }
  },
  passwords: { get: () => pw.all(), set: (list) => pw.replaceAll(list) },
  openTabs: {
    get: async () => {
      const out = [];
      for (const w of uiWindows) {
        if (!alive(w) || w.falconIncognito) continue;
        const list = await w.webContents.executeJavaScript(
          `state.tabs.filter((t) => /^https?:/.test(t.url)).map((t) => ({ url: t.url, title: Tabs.displayTitle(t) }))`).catch(() => []);
        if (Array.isArray(list)) out.push(...list);
      }
      return out;
    }
  },
  history: {
    get: async () => {
      const w = [...uiWindows].find((x) => alive(x) && !x.falconIncognito);
      if (!w) return [];
      const list = await w.webContents.executeJavaScript('History.all()').catch(() => []);
      return (Array.isArray(list) ? list : []).slice(0, 2000);
    },
    set: (list) => { if (Array.isArray(list)) broadcast('history-replace', list, { incognito: false }); }
  }
};
pw.setOnChange(() => account.markDirty('passwords'));

const accountHandlers = {
  state: () => account.state(),
  signUp: (a) => account.signUp(a),
  signIn: (a) => account.signIn(a),
  signOut: () => account.signOut(),
  resetPassword: (a) => account.resetPassword(a),
  resendVerification: () => account.resendVerification(),
  refreshProfile: () => account.refreshProfile(),
  updateProfile: (a) => account.updateProfile(a),
  unlockKey: (a) => account.unlockKey(a),
  resetSyncData: () => account.resetSyncData(),
  changePassword: (a) => account.changePassword(a),
  deleteAccount: (a) => account.deleteAccount(a),
  syncNow: () => account.syncNow(),
  setKinds: (a) => account.setKinds(a),
  dirty: (kind) => { if (kind === 'history' || kind === 'tabs') account.markDirty(kind); return true; },
  remoteTabs: () => account.remoteTabs(),
  submitReport: (a) => account.submitReport(a),
  listNotices: () => account.listNotices(),
  markNoticeSeen: (id) => account.markNoticeSeen(id),
  adminNotices: () => (account.state().admin ? account.listNotices({ all: true }) : { ok: false, error: 'FORBIDDEN' }),
  sendNotice: (a) => (account.state().admin ? account.sendNotice(a) : { ok: false, error: 'FORBIDDEN' }),
  deleteNotice: (a) => (account.state().admin ? account.deleteNotice(a) : { ok: false, error: 'FORBIDDEN' }),
  // Nur für das Admin-Konto (zusätzlich durch die Firestore-Regeln geschützt)
};
ipcMain.handle('account', async (e, action, arg) => {
  const w = BrowserWindow.fromWebContents(e.sender);
  // Fehler melden geht auch aus Inkognito-Fenstern
  if (!uiWindows.has(w) || (w.falconIncognito && action !== 'submitReport')) return { ok: false, error: 'FORBIDDEN' };
  const fn = accountHandlers[action];
  return fn ? fn(arg && typeof arg === 'object' ? { ...arg } : arg) : { ok: false, error: 'UNKNOWN_ACTION' };
});

// ---------------------------------------------------------------------------
// Startseite: kostenlose Spiele und Angebote (öffentliche APIs, ohne Konto)
// ---------------------------------------------------------------------------
let dealsCache = null;
async function fetchJson(url) {
  const res = await session.defaultSession.fetch(url, { headers: { accept: 'application/json' } });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}
// Schneller Start (seit 2.7.0): die letzte Liste liegt auf der Platte und erscheint sofort; ist sie älter als
// eine Stunde, wird im Hintergrund neu geladen und beim nächsten Öffnen der Startseite gezeigt.
const DEALS_FILE = () => path.join(app.getPath('userData'), 'deals-cache.json');
let dealsLoading = null;
async function loadDeals() {
  if (!dealsCache) { try { dealsCache = JSON.parse(fs.readFileSync(DEALS_FILE(), 'utf8')); } catch { /* noch keine */ } }
  const fresh = dealsCache && Date.now() - dealsCache.at < 60 * 60_000;
  if (fresh) return dealsCache.data;
  if (!dealsLoading) dealsLoading = fetchDeals().finally(() => { dealsLoading = null; });
  return dealsCache ? dealsCache.data : dealsLoading;
}
async function fetchDeals() {
  const [free, deals] = await Promise.allSettled([
    fetchJson('https://www.gamerpower.com/api/giveaways?platform=pc&type=game&sort-by=popularity'),
    fetchJson('https://www.cheapshark.com/api/1.0/deals?storeID=1,25,7&onSale=1&sortBy=Deal%20Rating&pageSize=12&AAA=1')
  ]);
  const https = (u) => (typeof u === 'string' && /^https:\/\//.test(u) ? u : '');
  const STORES = { 1: 'Steam', 7: 'GOG', 25: 'Epic Games' };
  const data = {
    free: free.status === 'fulfilled' && Array.isArray(free.value) ? free.value.slice(0, 8).map((g) => ({
      title: String(g.title || '').replace(/\s*\((Steam|Epic Games|GOG|Itch\.io|PC)\)\s*Giveaway$/i, '').replace(/\s*Giveaway$/i, ''),
      image: https(g.thumbnail), url: https(g.open_giveaway_url) || https(g.gamerpower_url),
      platform: String(g.platforms || '').split(',').map((s) => s.trim()).filter((s) => s && s !== 'PC').join(', ') || 'PC',
      worth: g.worth && g.worth !== 'N/A' ? String(g.worth) : '', ends: g.end_date && g.end_date !== 'N/A' ? String(g.end_date) : ''
    })).filter((g) => g.url) : [],
    deals: deals.status === 'fulfilled' && Array.isArray(deals.value) ? deals.value.filter((d) => Number(d.savings) >= 30).slice(0, 8).map((d) => ({
      title: String(d.title || ''), image: https(d.thumb),
      url: d.steamAppID ? `https://store.steampowered.com/app/${encodeURIComponent(d.steamAppID)}` : `https://www.cheapshark.com/redirect?dealID=${encodeURIComponent(d.dealID)}`,
      price: Number(d.salePrice), normal: Number(d.normalPrice), savings: Math.round(Number(d.savings)), store: STORES[d.storeID] || ''
    })) : []
  };
  if (data.free.length || data.deals.length) {
    dealsCache = { at: Date.now(), data };
    fs.promises.writeFile(DEALS_FILE(), JSON.stringify(dealsCache)).catch(() => {});
  }
  return data;
}
ipcMain.handle('newtab:deals', async (e) => {
  if (!/^file:.*\/ui\/newtab\.html/.test(e.senderFrame?.url || '')) return null;
  if (settings.newtab?.showDeals === false) return null;
  if (updateLock) return { free: [], deals: [], locked: true };
  try { return await loadDeals(); } catch { return { free: [], deals: [] }; }
});

// ---------------------------------------------------------------------------
// Angebots-Wunschliste: gemerkte Spiele alle 3 Stunden mit CheapShark (Rabatte) und GamerPower (gratis) abgleichen
// ---------------------------------------------------------------------------
const WISH_MAX = 30;
const norm = (s) => String(s || '').toLowerCase().replace(/[™®©:'’\-–—.,!?]/g, ' ').replace(/\s+/g, ' ').trim();
const sameGame = (a, b) => { const x = norm(a), y = norm(b); return !!x && !!y && (x === y || y.startsWith(x + ' ') || x.startsWith(y + ' ')); };
async function checkWishlist() {
  const list = (settings.wishlist || []).slice(0, WISH_MAX);
  if (!list.length) return [];
  const https = (u) => (typeof u === 'string' && /^https:\/\//.test(u) ? u : '');
  const STORES = { 1: 'Steam', 7: 'GOG', 25: 'Epic Games', 3: 'GreenManGaming', 11: 'Humble Store', 8: 'Origin', 13: 'Ubisoft', 15: 'Fanatical' };
  const free = await loadDeals().then((d) => d.free).catch(() => []);
  const out = [];
  for (const w of list) {
    const gift = free.find((g) => sameGame(w.name, g.title));
    if (gift) { out.push({ name: w.name, kind: 'free', title: gift.title, url: gift.url, image: gift.image, store: gift.platform, key: `free:${norm(gift.title)}:${gift.ends || ''}` }); continue; }
    try {
      const deals = await fetchJson(`https://www.cheapshark.com/api/1.0/deals?title=${encodeURIComponent(w.name)}&onSale=1&sortBy=Price&pageSize=10`);
      const best = (Array.isArray(deals) ? deals : []).filter((d) => sameGame(w.name, d.title) && Number(d.savings) >= 20)
        .sort((a, b) => Number(a.salePrice) - Number(b.salePrice))[0];
      if (best) {
        out.push({
          name: w.name, kind: Number(best.salePrice) === 0 ? 'free' : 'sale', title: String(best.title), image: https(best.thumb),
          url: `https://www.cheapshark.com/redirect?dealID=${encodeURIComponent(best.dealID)}`,
          price: Number(best.salePrice), normal: Number(best.normalPrice), savings: Math.round(Number(best.savings)), store: STORES[best.storeID] || '',
          key: `sale:${best.dealID}:${best.salePrice}`
        });
      }
    } catch { /* offline oder API nicht erreichbar */ }
  }
  return out;
}
async function wishlistTick() {
  if (updateLock || !(settings.wishlist || []).length) return;
  const hits = await checkWishlist().catch(() => []);
  const seen = { ...(settings.wishlistSeen || {}) };
  const now = Date.now();
  for (const [k, at] of Object.entries(seen)) if (now - at > 45 * 86400_000) delete seen[k];
  const fresh = hits.filter((h) => !seen[h.key]);
  if (!fresh.length) { settings.wishlistSeen = seen; return; }
  for (const h of fresh) seen[h.key] = now;
  settings = { ...settings, wishlistSeen: seen };
  saveSettings();
  for (const h of fresh.slice(0, 3)) {
    const body = h.kind === 'free'
      ? tr('{title} ist gerade kostenlos ({store}).').replace('{title}', h.title).replace('{store}', h.store || 'PC')
      : tr('{title} kostet gerade {price} $ statt {normal} $ (−{savings} %) bei {store}.').replace('{title}', h.title).replace('{price}', h.price.toFixed(2)).replace('{normal}', h.normal.toFixed(2)).replace('{savings}', h.savings).replace('{store}', h.store || 'CheapShark');
    broadcast('wishlist-hit', { ...h, body }, { incognito: false });
    if (Notification.isSupported()) {
      const n = new Notification({ title: tr('Spiel von deiner Wunschliste im Angebot'), body, icon: nativeImage.createFromPath(ICON), silent: false });
      n.on('click', () => { if (alive(win)) { if (win.isMinimized()) win.restore(); win.focus(); win.webContents.send('open-tab', { url: h.url }); } });
      n.show();
    }
  }
}
ipcMain.handle('wishlist:check', () => (updateLock ? [] : checkWishlist().catch(() => [])));

// ---------------------------------------------------------------------------
// Seite übersetzen (seit 2.3.9, seit 2.6.0 für alle): Die Oberfläche sammelt die Texte der Seite, hier werden sie
// stapelweise übersetzt und wieder in die Seite geschrieben – ohne Umleitung auf translate.google.com.
// ---------------------------------------------------------------------------
const TRANSLATE_LANG = /^[a-z]{2,3}(-[A-Za-z]{2,4})?$/;
ipcMain.handle('translate:batch', async (_e, texts, target, format) => {
  if (updateLock) return { error: 'update' };
  if (!Array.isArray(texts) || !texts.length || texts.length > 150 || !TRANSLATE_LANG.test(String(target))) return { error: 'invalid' };
  const list = texts.map((t) => String(t ?? '').slice(0, 5000));
  if (list.reduce((n, t) => n + t.length, 0) > 12000) return { error: 'invalid' };
  const body = new URLSearchParams();
  for (const t of list) body.append('q', t);
  try {
    const res = await net.fetch(`https://translate.googleapis.com/translate_a/t?client=gtx&sl=auto&tl=${encodeURIComponent(target)}${format === 'html' ? '&format=html' : ''}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8' },
      body: body.toString()
    });
    if (!res.ok) return { error: `http ${res.status}` };
    const data = await res.json();
    // Antwort: [[Übersetzung, erkannte Sprache], …] – bei nur einem Text manchmal auch nur „Übersetzung“
    const rows = (Array.isArray(data) ? data : [data]).map((r) => (Array.isArray(r) ? r : [r, '']));
    if (rows.length !== list.length) return { error: 'mismatch' };
    return { translations: rows.map((r) => String(r[0] ?? '')), langs: rows.map((r) => String(r[1] || '')) };
  } catch (err) {
    return { error: String(err?.message || err).slice(0, 200) };
  }
});
setTimeout(() => { wishlistTick(); setInterval(wishlistTick, 3 * 60 * 60_000); }, 45_000);

// ---------------------------------------------------------------------------
// Passwort-Check: Datenlecks (Have I Been Pwned, k-Anonymität), doppelte und schwache Passwörter
// Nur die ersten 5 Zeichen des SHA-1-Hashs verlassen den PC – nie das Passwort selbst.
// ---------------------------------------------------------------------------
const PWNED_API = process.env.FALCON_PWNED_API && !app.isPackaged ? process.env.FALCON_PWNED_API : 'https://api.pwnedpasswords.com';
function passwordStrength(p) {
  const classes = [/[a-z]/, /[A-Z]/, /\d/, /[^a-zA-Z0-9]/].filter((r) => r.test(p)).length;
  const common = /^(password|passwort|123456|qwertz|qwerty|111111|abc123|letmein|iloveyou|admin|welcome|hallo)/i.test(p);
  return !common && (p.length >= 12 || (p.length >= 8 && classes >= 3));
}
ipcMain.handle('pw:check', async (e) => {
  if (updateLock) return { ok: false, error: 'UPDATE_REQUIRED' };
  if (!isUi(e)) return null;
  const list = pw.all();
  const hashes = new Map(); // SHA-1 → ids
  const counts = new Map(); // Passwort-Hash → Anzahl (für Wiederverwendung)
  for (const entry of list) {
    const h = crypto.createHash('sha1').update(entry.password, 'utf8').digest('hex').toUpperCase();
    if (!hashes.has(h)) hashes.set(h, []);
    hashes.get(h).push(entry.id);
    counts.set(h, (counts.get(h) || 0) + 1);
  }
  const breached = new Map();
  let failed = false;
  const prefixes = [...new Set([...hashes.keys()].map((h) => h.slice(0, 5)))];
  for (let i = 0; i < prefixes.length; i += 6) {
    await Promise.all(prefixes.slice(i, i + 6).map(async (prefix) => {
      try {
        const res = await net.fetch(`${PWNED_API}/range/${prefix}`, { headers: { 'Add-Padding': 'true', 'User-Agent': 'Falcon-Browser' } });
        if (!res.ok) throw new Error(String(res.status));
        for (const line of (await res.text()).split('\n')) {
          const [suffix, n] = line.trim().split(':');
          const count = Number(n);
          if (count > 0 && hashes.has(prefix + suffix)) breached.set(prefix + suffix, count);
        }
      } catch { failed = true; }
    }));
  }
  const results = [];
  for (const [h, ids] of hashes) {
    for (const id of ids) {
      const entry = list.find((x) => x.id === id);
      results.push({ id, breached: breached.get(h) || 0, reused: counts.get(h) > 1 ? counts.get(h) : 0, weak: !passwordStrength(entry.password) });
    }
  }
  return { checked: list.length, at: Date.now(), failed, results };
});

// ---------------------------------------------------------------------------
// Chrome-Erweiterungen
// ---------------------------------------------------------------------------
const fromNormalUi = (e) => { const w = BrowserWindow.fromWebContents(e.sender); return uiWindows.has(w) && !w.falconIncognito; };
const extChanged = () => broadcast('extensions-changed', extensions.list());
ipcMain.handle('ext:list', (e) => (isUi(e) ? extensions.list() : []));
ipcMain.handle('ext:install-store', async (e, input) => {
  if (updateLock) return { ok: false, error: 'UPDATE_REQUIRED' };
  if (!fromNormalUi(e)) return { ok: false, error: 'FORBIDDEN' };
  const r = await extensions.installFromStore(input);
  extChanged();
  return r;
});
ipcMain.handle('ext:install-folder', async (e) => {
  if (!fromNormalUi(e)) return { ok: false, error: 'FORBIDDEN' };
  const { canceled, filePaths } = await dialog.showOpenDialog(parentFor(e), { title: tr('Entpackte Erweiterung laden'), properties: ['openDirectory'] });
  if (canceled || !filePaths[0]) return { ok: false, error: 'CANCELLED' };
  const r = await extensions.installFolder(filePaths[0]);
  extChanged();
  return r;
});
ipcMain.handle('ext:remove', async (e, key) => { if (!fromNormalUi(e)) return false; const r = await extensions.remove(String(key)); extChanged(); return r; });
ipcMain.handle('ext:enable', async (e, key, on) => { if (!fromNormalUi(e)) return null; const r = await extensions.setEnabled(String(key), !!on); extChanged(); return r; });
ipcMain.handle('ext:popup', (e, key, anchor) => {
  const w = BrowserWindow.fromWebContents(e.sender);
  if (!uiWindows.has(w) || w.falconIncognito || !anchor) return false;
  return extensions.openPopup(String(key), w, { right: Number(anchor.right) || 0, bottom: Number(anchor.bottom) || 0 });
});
ipcMain.handle('ext:options', (e, key) => (fromNormalUi(e) ? extensions.optionsUrl(String(key)) : null));

// Tab-Vorschau: kleines JPEG des sichtbaren Bereichs (nur im Speicher der Oberfläche)
ipcMain.handle('tab:thumb', async (e, id) => {
  if (!isUi(e)) return null;
  const wc = webContents.fromId(Number(id));
  if (!wc || wc.isDestroyed() || wc.getType() !== 'webview') return null;
  try {
    const img = await wc.capturePage();
    if (img.isEmpty()) return null;
    return `data:image/jpeg;base64,${img.resize({ width: 320, quality: 'good' }).toJPEG(72).toString('base64')}`;
  } catch { return null; }
});

// Screenshot-Werkzeug: sichtbarer Bereich oder ganze Seite als PNG
ipcMain.handle('screenshot:capture', async (e, id, mode) => {
  if (!isUi(e)) return null;
  const wc = webContents.fromId(Number(id));
  if (!wc || wc.isDestroyed() || wc.getType() !== 'webview') return null;
  try {
    if (mode !== 'full') return `data:image/png;base64,${(await wc.capturePage()).toPNG().toString('base64')}`;
    const wasAttached = wc.debugger.isAttached();
    if (!wasAttached) wc.debugger.attach('1.3');
    try {
      const m = await wc.debugger.sendCommand('Page.getLayoutMetrics');
      const size = m.cssContentSize || m.contentSize;
      const width = Math.ceil(size.width), height = Math.min(Math.ceil(size.height), 16000);
      const shot = await wc.debugger.sendCommand('Page.captureScreenshot', { format: 'png', captureBeyondViewport: true, clip: { x: 0, y: 0, width, height, scale: 1 } });
      return `data:image/png;base64,${shot.data}`;
    } finally {
      if (!wasAttached) cdpRelease(wc);
    }
  } catch { return null; }
});
ipcMain.handle('screenshot:save', async (e, dataUrl) => {
  if (!isUi(e) || !/^data:image\/png;base64,/.test(String(dataUrl))) return false;
  const d = new Date();
  const stamp = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')} ${String(d.getHours()).padStart(2, '0')}${String(d.getMinutes()).padStart(2, '0')}${String(d.getSeconds()).padStart(2, '0')}`;
  const { canceled, filePath } = await dialog.showSaveDialog(parentFor(e), {
    defaultPath: path.join(app.getPath('pictures'), `Falcon-Screenshot ${stamp}.png`),
    filters: [{ name: 'PNG', extensions: ['png'] }]
  });
  if (canceled || !filePath) return false;
  fs.writeFileSync(filePath, Buffer.from(String(dataUrl).split(',')[1], 'base64'));
  return true;
});

// Screenshot der aktuellen Seite für eine Fehlermeldung (verkleinert, JPEG)
ipcMain.handle('report:screenshot', async (e, id) => {
  if (!isUi(e)) return null;
  const wc = webContents.fromId(Number(id));
  if (!wc || wc.isDestroyed() || wc.getType() !== 'webview') return null;
  try {
    let img = await wc.capturePage();
    const { width } = img.getSize();
    if (width > 1280) img = img.resize({ width: 1280, quality: 'good' });
    for (const q of [60, 45, 30]) {
      const url = `data:image/jpeg;base64,${img.toJPEG(q).toString('base64')}`;
      if (url.length <= 880000) return url;
    }
    return null;
  } catch { return null; }
});

// Übersicht der Meldungen (falcon://reports) – nur von dieser Seite aus
ipcMain.handle('reports', async (e, action, arg) => {
  if (!fromFalconPage(e, 'reports')) return null;
  const admin = !!account.state().admin;
  if (action === 'info') return { lang: pageLanguage(), accent: accentNow(), signedIn: account.state().signedIn, admin };
  // Alle sehen die öffentliche Liste (ohne E-Mail, Adresse, Screenshot) – der Admin die vollständige
  if (action === 'list') return admin ? account.listReports() : account.listPublicReports();
  if (action === 'status') return admin ? account.updateReport(arg || {}) : { ok: false, error: 'FORBIDDEN' };
  if (action === 'delete') return admin ? account.deleteReport(arg || {}) : { ok: false, error: 'FORBIDDEN' };
  if (action === 'open' && /^https?:\/\//i.test(String(arg))) { toHost(e.sender, 'open-tab', { url: String(arg), background: false }); return true; }
  return null;
});

ipcMain.handle('default-browser:status', async () => ({ supported: defaultBrowser.supported(), isDefault: await defaultBrowser.isDefault() }));
ipcMain.handle('default-browser:set', () => defaultBrowser.makeDefault());
ipcMain.handle('downloads:open-dir', () => shell.openPath(downloadDir()));

// ---------------------------------------------------------------------------
// Webviews
// ---------------------------------------------------------------------------
const SHORTCUT_KEYS_CTRL = ['k', 't', 'w', 'l', 'r', 'd', 'h', 'j', 'tab', '+', '=', '-', '0', 'f', 'p', ',', '1', '2', '3', '4', '5', '6', '7', '8', '9'];

// ---------------------------------------------------------------------------
// Popup-Fenster (Zahlung, Anmeldung): die echte Adresse steht immer vorn in der Titelzeile
// ---------------------------------------------------------------------------
// Mit Größe geöffnet, oder ein Anmeldefenster ohne Größe (braucht window.opener für den Callback → auth-flow.js)
const isPopup = (url, disposition) => (disposition === 'new-window' && /^https?:|^about:blank/i.test(url)) || authFlow.isLoginPopup(url, disposition);
/** Antwort für setWindowOpenHandler; Anmeldefenster ohne Größe erscheinen erst, wenn feststeht, dass sie einen Opener haben */
const allowPopup = (features, disposition) => ({
  action: 'allow',
  overrideBrowserWindowOptions: { ...popupOptions(features), ...(disposition === 'foreground-tab' ? { show: false } : {}) }
});
/** Link mit target=_blank (kein window.opener): gehört in einen Tab. true = Popup wurde durch einen Tab ersetzt */
function popupToTab(popup, details, openTab) {
  if (details.disposition !== 'foreground-tab') return false;
  if (!popup.webContents.opener && /^https?:/i.test(details.url)) { popup.destroy(); openTab(details.url); return true; }
  popup.show();
  return false;
}
const popupOptions = (features = '') => ({
  ...(/(?:^|,)\s*width\s*=/i.test(features) ? {} : { width: 520, height: 680 }), minWidth: 360, minHeight: 360,
  // Die Adresse in der Titelzeile darf nicht verschwinden: immer mit Rahmen, kein Vollbild
  frame: true, titleBarStyle: 'default', fullscreen: false, fullscreenable: false, kiosk: false, transparent: false,
  autoHideMenuBar: true, backgroundColor: '#ffffff', icon: nativeImage.createFromPath(ICON), title: 'Falcon',
  webPreferences: { preload: path.join(__dirname, 'popup-preload.js'), sandbox: true, contextIsolation: true, nodeIntegration: false }
});
/** Titel eines Popups: Adresse zuerst (bei Überlänge bleibt das Ende sichtbar – dort steht die eigentliche Domain), dann der Seitentitel */
function popupTitle(url, openerUrl, pageTitle) {
  let u = null;
  for (const x of [url, openerUrl]) { try { const p = new URL(x); if (/^https?:$/.test(p.protocol)) { u = p; break; } } catch { /* about:blank → Seite, die das Fenster geöffnet hat */ } }
  if (!u) return 'Falcon';
  const host = u.host.length > 42 ? `…${u.host.slice(-41)}` : u.host;
  const text = String(pageTitle || '').replace(/[ -​-‏‪-‮⁦-⁩]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 80);
  return `${u.protocol === 'https:' ? '' : `${tr('Nicht sicher')}: `}${host}${text && text !== u.host ? `  –  ${text}` : ''}`;
}
/** contents = öffnende Seite, tab = Tab im Hauptfenster (für Links, die als Tab aufgehen) */
function setupPopup(popup, contents, tab) {
  popup.setMenu(null);
  const wc = popup.webContents;
  wc.on('will-frame-navigate', (e) => { if (/^mailto:/i.test(e.url)) { e.preventDefault(); openMailto(wc, e.url); } });
  const opener = contents.isDestroyed() ? '' : contents.getURL();
  const update = () => { if (!popup.isDestroyed()) popup.setTitle(popupTitle(wc.getURL(), opener, wc.getTitle())); };
  popup.on('page-title-updated', (e) => { e.preventDefault(); update(); });
  for (const ev of ['did-navigate', 'did-navigate-in-page', 'did-finish-load']) wc.on(ev, update);
  update();
  // Popups aus Popups (z. B. Bank-Freigabe im Zahlungsfenster): wieder als Popup, sonst als Tab im Hauptfenster
  wc.setWindowOpenHandler(({ url, disposition, features }) => {
    if (openMailto(wc, url)) return { action: 'deny' };
    if (authFlow.isAppLink(url)) { authFlow.openAppLink(wc, url); return { action: 'deny' }; }
    if (isPopup(url, disposition)) return allowPopup(features, disposition);
    if (/^https?:/i.test(url) && !tab.isDestroyed()) toHost(tab, 'open-tab', { url, background: false });
    return { action: 'deny' };
  });
  wc.on('did-create-window', (child, details) => {
    if (!popupToTab(child, details, (url) => { if (!tab.isDestroyed()) toHost(tab, 'open-tab', { url, background: false }); })) setupPopup(child, wc, tab);
  });
}

app.on('web-contents-created', (_e, contents) => {
  // Neue Tabs sofort in den Netzwerk-Limiter aufnehmen
  if (netLimitBytes) setImmediate(() => throttleWebview(contents, netLimitBytes));
  if (contents.getType() !== 'webview') return;

  // E-Mail-Link angeklickt (auch in eingebetteten Frames): Mailprogramm statt Fehlerseite
  const onNav = (e) => { const url = e.url; if (/^mailto:/i.test(url)) { e.preventDefault(); openMailto(contents, url); } };
  contents.on('will-frame-navigate', onNav);

  // Game Mode an: auch neu geladene Seiten mit höchstens 30 Bildern/s animieren
  contents.on('did-finish-load', () => { if (gameBoostOn) limitAnimations(contents, true); });

  // Link unter der Maus: Verbindung schon aufbauen (spart beim Klick DNS, TCP und TLS)
  contents.on('update-target-url', (_ev, url) => { if (url && settings.preconnect !== false) preconnect(contents.session, url); });

  // Neue Seite im Tab → Werbeblocker-Zähler zurücksetzen
  contents.on('did-start-navigation', (_ev, url, isInPlace, isMainFrame) => {
    if (isMainFrame && !isInPlace) adblock.resetTab(contents.id, url);
  });
  contents.once('destroyed', () => adblock.resetTab(contents.id, ''));

  contents.setWindowOpenHandler(({ url, disposition, features }) => {
    // Echte Popups (window.open mit Größe, z. B. PayPal, 3-D Secure, „Mit Google anmelden“) brauchen window.opener,
    // um „bezahlt“/„angemeldet“ an die Seite zurückzumelden → eigenes kleines Fenster in derselben Sitzung.
    // Normale Links mit target=_blank / Mittelklick → Tab wie bisher.
    if (openMailto(contents, url)) return { action: 'deny' }; // <a href="mailto:…" target="_blank">
    if (authFlow.isAppLink(url)) { authFlow.openAppLink(contents, url); return { action: 'deny' }; }
    if (isPopup(url, disposition)) return allowPopup(features, disposition);
    toHost(contents, 'open-tab', { url, background: disposition === 'background-tab' });
    return { action: 'deny' };
  });
  contents.on('did-create-window', (popup, details) => {
    if (!popupToTab(popup, details, (url) => toHost(contents, 'open-tab', { url, background: false }))) setupPopup(popup, contents, contents);
  });

  // Kontextmenü wird in der Falcon-Oberfläche gezeichnet, damit es zum Design passt
  contents.on('context-menu', (_ev, p) => {
    toHost(contents, 'page-context-menu', {
      webContentsId: contents.id,
      x: p.x, y: p.y,
      linkURL: p.linkURL, linkText: p.linkText,
      srcURL: p.srcURL, mediaType: p.mediaType, hasImageContents: p.hasImageContents,
      selectionText: p.selectionText, isEditable: p.isEditable, editFlags: p.editFlags,
      misspelledWord: p.misspelledWord, dictionarySuggestions: p.dictionarySuggestions,
      pageURL: p.pageURL, canGoBack: contents.navigationHistory.canGoBack(), canGoForward: contents.navigationHistory.canGoForward()
    });
  });

  // Browser-Tastenkürzel auch dann, wenn die Webseite den Fokus hat
  contents.on('before-input-event', (event, input) => {
    if (input.type !== 'keyDown') return;
    const key = (input.key || '').toLowerCase();
    const ctrl = input.control || input.meta;
    const hit =
      (ctrl && SHORTCUT_KEYS_CTRL.includes(key)) ||
      ['f5', 'f6', 'f9', 'f11', 'f12'].includes(key) ||
      (input.alt && ['arrowleft', 'arrowright', 'home'].includes(key)) ||
      (ctrl && input.shift && ['g', 'b', 'n', 's', 'delete'].includes(key));
    const payload = { key, ctrl, shift: input.shift, alt: input.alt };
    if (key === 'escape') return toHost(contents, 'shortcut', payload); // Seite bekommt Escape trotzdem
    if (!hit) return;
    event.preventDefault();
    toHost(contents, 'shortcut', payload);
  });
});

ipcMain.handle('webview:replace-misspelling', (_e, id, word) => {
  const wc = require('electron').webContents.fromId(id);
  if (wc && wc.getType() === 'webview') wc.replaceMisspelling(word);
});
ipcMain.handle('webview:add-to-dictionary', (_e, word) => session.defaultSession.addWordToSpellCheckerDictionary(word));

// ---------------------------------------------------------------------------
// IPC: Fenster & Einstellungen
// ---------------------------------------------------------------------------
ipcMain.on('win', (e, action) => {
  const w = BrowserWindow.fromWebContents(e.sender);
  if (!alive(w)) return;
  if (action === 'min') w.minimize();
  else if (action === 'max') w.isMaximized() ? w.unmaximize() : w.maximize();
  else if (action === 'close') w.close();
  else if (action === 'fullscreen') w.setFullScreen(!w.isFullScreen());
});
ipcMain.on('overlay-dim', (e, dim) => {
  const w = BrowserWindow.fromWebContents(e.sender);
  if (!alive(w) || IS_MAC || !w.setTitleBarOverlay) return;
  const base = w.falconIncognito ? INCOGNITO_BG : CHROME_BG;
  try { w.setTitleBarOverlay({ color: dim ? '#08090a' : base, symbolColor: dim ? '#55555c' : '#9a9aa3' }); } catch {}
});

ipcMain.handle('settings:get', () => { lastAccent = accentNow(); return uiSettings(); });
ipcMain.handle('settings:set', async (e, patch) => {
  const { window: _ignored, ...safe } = patch || {};
  if (safe.pwRequireAuth === false && settings.pwRequireAuth && !(await confirmUser('Falcon möchte den Passwortschutz ausschalten.'))) {
    delete safe.pwRequireAuth;
  }
  // Akzentfarbe nur als gültige Farbe
  if ('accent' in safe && !/^#[0-9a-f]{6}$/i.test(safe.accent)) delete safe.accent;
  if (updateLock) for (const k of ['accent', 'gameMode', 'rgbMode']) delete safe[k];
  if ('startUrl' in safe && !/^https?:\/\/[^\s]+$/i.test(safe.startUrl)) safe.startUrl = '';
  settings = { ...settings, ...safe };
  if ('netLimit' in safe || 'netLimitGameOnly' in safe || 'gameMode' in safe) applyNetLimit();
  if ('gameMode' in safe) applyGameBoost();
  if ('bookmarks' in safe) account.markDirty('bookmarks');
  if ('wishlist' in safe) setTimeout(wishlistTick, 3000);
  if (SYNC_SETTINGS.some((k) => k in safe)) account.markDirty('settings');
  if ('adblock' in safe || 'adblockAnnoyances' in safe || 'adblockAllow' in safe) {
    adblock.configure({ enabled: settings.adblock !== false, annoyances: !!settings.adblockAnnoyances, allow: settings.adblockAllow || [] });
  }
  saveSettings();
  for (const w of uiWindows) if (alive(w) && w.webContents !== e.sender) w.webContents.send('settings-changed', uiSettings());
  lastAccent = accentNow();
  return uiSettings();
});

ipcMain.handle('metrics', () => {
  const m = app.getAppMetrics();
  let mem = 0, cpu = 0;
  for (const p of m) {
    mem += p.memory.workingSetSize || 0; // KB
    cpu += p.cpu.percentCPUUsage || 0;
  }
  return { memMB: Math.round(mem / 1024), cpu: Math.round(cpu * 10) / 10, processes: m.length, blocked: adblock.stats(-1).total };
});

// Task-Manager im Leistungs-Fenster: CPU und Speicher je Tab (Tabs derselben Website teilen sich einen Prozess)
ipcMain.handle('metrics:tabs', (e) => {
  if (!isUi(e)) return [];
  const byPid = new Map(app.getAppMetrics().map((m) => [m.pid, m]));
  const host = e.sender;
  const out = [];
  for (const wc of webContents.getAllWebContents()) {
    if (wc.isDestroyed() || wc.getType() !== 'webview' || wc.hostWebContents !== host) continue;
    const pid = wc.getOSProcessId();
    const m = byPid.get(pid);
    if (!m) continue;
    out.push({ id: wc.id, pid, cpu: Math.round((m.cpu.percentCPUUsage || 0) * 10) / 10, memMB: Math.round((m.memory.workingSetSize || 0) / 1024) });
  }
  const shared = new Map();
  for (const x of out) shared.set(x.pid, (shared.get(x.pid) || 0) + 1);
  return out.map((x) => ({ ...x, shared: shared.get(x.pid) > 1 }));
});
// Vorladen: Verbindung zu einer Seite aufbauen, bevor sie geöffnet wird (Adressleiste)
const preconnected = new Map();
function preconnect(ses, url) {
  if (updateLock) return;
  let origin;
  try { const u = new URL(url); if (!/^https?:$/.test(u.protocol)) return; origin = u.origin; } catch { return; }
  const now = Date.now();
  if (now - (preconnected.get(origin) || 0) < 30_000) return;
  preconnected.set(origin, now);
  if (preconnected.size > 300) preconnected.clear();
  try { ses.preconnect({ url: origin, numSockets: 1 }); } catch { /* egal */ }
}
// Falcon minimiert/verdeckt: nach der Wartezeit dem Fenster sagen, dass es Tabs einfrieren soll
ipcMain.on('ui:hidden', (e, hidden, ms) => {
  if (!isUi(e)) return;
  const wc = e.sender;
  clearTimeout(wc.falconBgTimer);
  if (hidden) wc.falconBgTimer = setTimeout(() => { if (!wc.isDestroyed()) wc.send('bg-freeze'); }, Math.min(Math.max(Number(ms) || 120_000, 3000), 3_600_000));
});
// E-Mail-Links (mailto:): Linksklick öffnet das Standard-Mailprogramm mit der Adresse. Seiten dürfen das nicht
// ununterbrochen auslösen – höchstens einmal alle 3 Sekunden pro Seite.
function openMailto(contents, url) {
  if (!/^mailto:/i.test(String(url)) || String(url).length > 2000) return false;
  const now = Date.now();
  if (now - (contents.falconMailAt || 0) < 3000) return true;
  contents.falconMailAt = now;
  shell.openExternal(url).catch(() => {});
  return true;
}
// Website als App (seit 2.9.0)
ipcMain.handle('webapp:preview', (e, info) => (isUi(e) && webapps.supported() ? webapps.preview(info).catch(() => ({ ok: false, error: 'UNKNOWN' })) : { ok: false, error: 'UNSUPPORTED' }));
ipcMain.handle('webapp:install', (e, a) => (isUi(e) ? webapps.install(a || {}).catch(() => ({ ok: false, error: 'WRITE_FAILED' })) : { ok: false }));
/** Link aus einem App-Fenster im normalen Falcon öffnen (ein Fenster gibt es dann evtl. noch nicht) */
/** Tab in einem Falcon-Fenster öffnen. Lädt die Oberfläche noch, warten – sonst ginge der Link verloren */
function sendOpenTab(w, url) {
  if (w.falconUiReady) { w.webContents.send('open-tab', url); return; }
  (w.falconOpenQueue ||= []).push(url);
}
function openInFalcon(url) {
  if (alive(win)) { if (win.isMinimized()) win.restore(); win.focus(); sendOpenTab(win, url); }
  else createWindow({ open: url });
}
ipcMain.on('net:preconnect', (e, url) => { if (isUi(e)) preconnect(BrowserWindow.fromWebContents(e.sender)?.falconIncognito ? incognitoSession() : session.defaultSession, String(url)); });

ipcMain.handle('open-external', (_e, p) => shell.openPath(p));
ipcMain.handle('show-in-folder', (_e, p) => shell.showItemInFolder(p));
ipcMain.handle('clear-data', async () => {
  await session.defaultSession.clearCache();
  await session.defaultSession.clearStorageData();
  return true;
});

// ---------- Lesezeichen Import/Export ----------
ipcMain.handle('bookmarks:export', async (e) => {
  const { canceled, filePath } = await dialog.showSaveDialog(parentFor(e), {
    title: tr('Lesezeichen exportieren'),
    defaultPath: path.join(app.getPath('documents'), tr('falcon-lesezeichen.html')),
    filters: [{ name: tr('Lesezeichen (HTML)'), extensions: ['html'] }, { name: 'JSON', extensions: ['json'] }]
  });
  if (canceled || !filePath) return null;
  const list = settings.bookmarks || [];
  const data = filePath.toLowerCase().endsWith('.json') ? JSON.stringify(list, null, 2) : bookmarksIO.toHtml(list);
  fs.writeFileSync(filePath, data, 'utf8');
  return { count: bookmarksIO.count(list), filePath };
});
ipcMain.handle('bookmarks:import', async (e) => {
  const { canceled, filePaths } = await dialog.showOpenDialog(parentFor(e), {
    title: tr('Lesezeichen importieren'),
    properties: ['openFile'],
    filters: [{ name: tr('Lesezeichen (HTML, JSON)'), extensions: ['html', 'htm', 'json'] }]
  });
  if (canceled || !filePaths[0]) return null;
  let imported;
  try { imported = bookmarksIO.parse(fs.readFileSync(filePaths[0], 'utf8')); }
  catch (err) { return { error: err.message }; }
  const { tree, added, total } = bookmarksIO.merge(settings.bookmarks || [], imported);
  settings.bookmarks = tree;
  saveSettings();
  account.markDirty('bookmarks');
  return { added, total, bookmarks: tree };
});

// ---------- Passwörter ----------
const pendingLogins = new Map();
const frameUrl = (e) => (e.senderFrame && e.senderFrame.url) || e.sender.getURL();

// Aus Webseiten (webview-preload): die Herkunft wird immer aus dem echten Frame ermittelt, nie von der Seite übernommen
// Nur Benutzernamen – das Passwort gibt es erst über pw:fill nach einem Klick
ipcMain.handle('pw:accounts', (e) => {
  if (e.sender.getType() !== 'webview') return [];
  return pw.forUrl(frameUrl(e)).map(({ id, username }) => ({ id, username }));
});
ipcMain.handle('pw:fill', (e, webContentsId, id) => {
  if (!isUi(e)) return false;
  const wc = require('electron').webContents.fromId(webContentsId);
  if (!wc || wc.isDestroyed() || wc.getType() !== 'webview') return false;
  // Nur passend zur Seite, die gerade wirklich in diesem Webview geladen ist
  const cred = pw.forUrl(wc.getURL()).find((c) => c.id === id);
  if (!cred) return false;
  wc.send('pw-fill', { username: cred.username, password: cred.password });
  pw.touch(id);
  return true;
});
ipcMain.on('pw:submitted', (e, data) => {
  if (e.sender.getType() !== 'webview' || e.sender.session === incognitoSession()) return;
  const origin = pw.originOf(frameUrl(e));
  if (!origin || !data || typeof data.password !== 'string' || !data.password) return;
  if ((settings.pwNever || []).includes(origin)) return;
  const entry = { origin, username: String(data.username || '').slice(0, 200), password: data.password.slice(0, 500) };
  if (pw.exists(entry)) return;
  const known = pw.forUrl(origin).some((x) => x.username === entry.username);
  const id = crypto.randomUUID();
  pendingLogins.set(id, entry);
  setTimeout(() => pendingLogins.delete(id), 5 * 60 * 1000);
  toHost(e.sender, 'pw-offer', { id, origin, username: entry.username, update: known });
});

// Aus der Falcon-Oberfläche
ipcMain.handle('pw:offer-answer', (_e, id, answer) => {
  const entry = pendingLogins.get(id);
  pendingLogins.delete(id);
  if (!entry) return false;
  if (answer === 'save') return pw.upsert(entry);
  if (answer === 'never') {
    settings.pwNever = [...new Set([...(settings.pwNever || []), entry.origin])];
    saveSettings();
  }
  return true;
});
ipcMain.handle('pw:list', () => ({ entries: pw.list(), encrypted: pw.canEncrypt(), never: settings.pwNever || [] }));
ipcMain.handle('pw:reveal', async (_e, id) => ((await confirmUser('Falcon möchte ein gespeichertes Passwort anzeigen.')) ? pw.reveal(id) : null));
ipcMain.handle('pw:delete', (_e, id) => { pw.remove(id); return true; });
ipcMain.handle('pw:update', (_e, id, patch) => pw.update(id, patch || {}));
ipcMain.handle('pw:add', (_e, { url, username, password } = {}) => {
  let u = String(url || '').trim();
  if (u && !/^[a-z]+:\/\//i.test(u)) u = 'https://' + u;
  const origin = pw.originOf(u);
  if (!origin || !password) return false;
  return pw.upsert({ origin, username: String(username || ''), password: String(password) });
});
ipcMain.handle('pw:never-remove', (_e, origin) => {
  settings.pwNever = (settings.pwNever || []).filter((o) => o !== origin);
  saveSettings();
  return true;
});
ipcMain.handle('pw:import', async (e) => {
  if (!(await confirmUser('Falcon möchte Passwörter importieren.'))) return { error: 'auth' };
  const { canceled, filePaths } = await dialog.showOpenDialog(parentFor(e), {
    title: tr('Passwörter importieren (CSV aus Chrome, Edge, Opera, Firefox, Brave …)'),
    properties: ['openFile'],
    filters: [{ name: 'CSV', extensions: ['csv'] }]
  });
  if (canceled || !filePaths[0]) return null;
  try { return pw.importCsv(fs.readFileSync(filePaths[0], 'utf8')); }
  catch (err) { return { error: tr(err.message) }; }
});
ipcMain.handle('pw:export', async (e) => {
  const { response } = await dialog.showMessageBox(parentFor(e), {
    type: 'warning',
    title: tr('Passwörter exportieren'),
    message: tr('Passwörter als unverschlüsselte Datei exportieren?'),
    detail: tr('Jeder, der Zugriff auf die CSV-Datei hat, kann deine Passwörter lesen. Lösche die Datei, sobald du sie nicht mehr brauchst.'),
    buttons: [tr('Abbrechen'), tr('Exportieren')],
    defaultId: 0,
    cancelId: 0
  });
  if (response !== 1) return null;
  if (!(await confirmUser('Falcon möchte deine gespeicherten Passwörter exportieren.'))) return { error: 'auth' };
  const { canceled, filePath } = await dialog.showSaveDialog(parentFor(e), {
    title: tr('Passwörter exportieren'),
    defaultPath: path.join(app.getPath('documents'), tr('falcon-passwoerter.csv')),
    filters: [{ name: 'CSV', extensions: ['csv'] }]
  });
  if (canceled || !filePath) return null;
  fs.writeFileSync(filePath, pw.exportCsv(), 'utf8');
  return { count: pw.count(), filePath };
});
ipcMain.handle('copy', async (_e, text) => { await clipboard.writeText(String(text)); return true; });
// Bearbeiten-Befehle für Textfelder der Oberfläche (Rechtsklick-Menü der Adressleiste usw.)
ipcMain.handle('edit', (e, cmd) => { if (['undo', 'redo', 'cut', 'copy', 'paste', 'delete', 'selectAll'].includes(cmd)) e.sender[cmd](); return true; });
ipcMain.handle('clipboard:read', () => clipboard.readText().catch(() => ''));

// „Bild kopieren“: copyImageAt funktioniert in Webviews nicht zuverlässig. Deshalb lädt Falcon das
// Bild selbst (mit den Cookies der Sitzung), die Oberfläche wandelt es in PNG um und schreibt es hier.
const MAX_IMAGE_BYTES = 30 * 1024 * 1024;
ipcMain.handle('image:fetch', async (e, url) => {
  if (!isUi(e) || !/^(https?|data):/i.test(String(url))) return null;
  try {
    const res = await session.defaultSession.fetch(url);
    if (!res.ok) return null;
    const bytes = Buffer.from(await res.arrayBuffer());
    if (bytes.length > MAX_IMAGE_BYTES) return null;
    return { bytes, type: res.headers.get('content-type') || '' };
  } catch {
    return null;
  }
});
ipcMain.handle('image:write', async (e, png) => {
  if (!isUi(e)) return false;
  const img = nativeImage.createFromBuffer(Buffer.from(png));
  if (img.isEmpty()) return false;
  await clipboard.write([new ClipboardItem({ 'image/png': new Blob([img.toPNG()], { type: 'image/png' }) })]);
  return true;
});
ipcMain.handle('auth:available', () => isAvailable());

// ---------- Leseansicht (Mozilla Readability) ----------
// Läuft in einer isolierten JavaScript-Welt der Seite: die Seite kann nicht eingreifen, CSP greift nicht.
const READER_WORLD = 1801;
let readerScripts = null;
function readerSource() {
  if (!readerScripts) {
    const dir = path.dirname(require.resolve('@mozilla/readability/package.json'));
    readerScripts = {
      readability: fs.readFileSync(path.join(dir, 'Readability.js'), 'utf8'),
      readerable: fs.readFileSync(path.join(dir, 'Readability-readerable.js'), 'utf8')
    };
  }
  return readerScripts;
}
function readerTarget(e, id) {
  if (!isUi(e)) return null;
  const wc = require('electron').webContents.fromId(id);
  return wc && !wc.isDestroyed() && wc.getType() === 'webview' ? wc : null;
}
ipcMain.handle('reader:check', async (e, id) => {
  const wc = readerTarget(e, id);
  if (!wc) return false;
  const code = `(() => { ${readerSource().readerable}; return isProbablyReaderable(document, { minContentLength: 180, minScore: 22 }); })()`;
  try { return !!(await wc.executeJavaScriptInIsolatedWorld(READER_WORLD, [{ code }])); } catch { return false; }
});
ipcMain.handle('reader:extract', async (e, id) => {
  const wc = readerTarget(e, id);
  if (!wc) return null;
  const code = `(() => { ${readerSource().readability};
    const a = new Readability(document.cloneNode(true), { charThreshold: 300 }).parse();
    return a && { title: a.title, byline: a.byline, content: a.content, siteName: a.siteName, length: a.length, lang: a.lang || document.documentElement.lang };
  })()`;
  try { return await wc.executeJavaScriptInIsolatedWorld(READER_WORLD, [{ code }]); } catch { return null; }
});

// ---------- Startseite ----------
const newtabConfig = () => {
  const n = { image: '', showShortcuts: true, showClock: true, showDeals: true, ...(settings.newtab || {}) };
  const image = n.image && fs.existsSync(n.image) ? `${require('url').pathToFileURL(n.image).href}?v=${fs.statSync(n.image).mtimeMs}` : '';
  return { image, showShortcuts: n.showShortcuts !== false, showClock: n.showClock !== false, showDeals: n.showDeals !== false };
};
ipcMain.on('newtab:config', (e) => {
  const url = e.senderFrame?.url || '';
  e.returnValue = /^file:.*\/ui\/newtab\.html/.test(url) ? newtabConfig() : null;
});
ipcMain.handle('newtab:choose-image', async (e) => {
  const { canceled, filePaths } = await dialog.showOpenDialog(parentFor(e), {
    properties: ['openFile'],
    filters: [{ name: tr('Bilder'), extensions: ['jpg', 'jpeg', 'png', 'webp', 'gif', 'avif'] }]
  });
  if (canceled || !filePaths[0]) return null;
  // Kopie im Datenordner, damit das Bild auch nach Verschieben des Originals bleibt
  const dest = path.join(app.getPath('userData'), `newtab-background${path.extname(filePaths[0]).toLowerCase()}`);
  for (const f of fs.readdirSync(app.getPath('userData'))) if (f.startsWith('newtab-background')) fs.rmSync(path.join(app.getPath('userData'), f), { force: true });
  fs.copyFileSync(filePaths[0], dest);
  settings.newtab = { ...(settings.newtab || {}), image: dest };
  saveSettings();
  return uiSettings();
});
ipcMain.handle('newtab:clear-image', () => {
  if (settings.newtab?.image) fs.rmSync(settings.newtab.image, { force: true });
  settings.newtab = { ...(settings.newtab || {}), image: '' };
  saveSettings();
  return uiSettings();
});
ipcMain.handle('update:status', () => updater.getStatus());
ipcMain.handle('update:check', () => updater.check());
ipcMain.on('update:download', () => updater.download());
ipcMain.on('update:install', () => updater.install());
ipcMain.on('signin-user-agent', (e) => { e.returnValue = googleSignin.firefoxUserAgent(); });

// ---------- Passkeys auf Websites (über webauthn.dll) ----------
ipcMain.on('webauthn:available', (e) => { e.returnValue = winAuthn.isAvailable(); });
ipcMain.handle('webauthn:request', async (e, req) => {
  const fail = (name, message = name) => ({ error: { name, message } });
  if (e.sender.getType() !== 'webview' || !req || typeof req !== 'object') return fail('NotAllowedError');
  let url;
  try { url = new URL(frameUrl(e)); } catch { return fail('SecurityError'); }
  const host = url.hostname;
  if (url.protocol !== 'https:' && !['localhost', '127.0.0.1'].includes(host)) return fail('SecurityError', 'Passkeys need a secure connection (https).');
  const pk = req.publicKey || {};
  const rpId = String((req.kind === 'create' ? pk.rp?.id : pk.rpId) || host).toLowerCase();
  // RP-ID muss die eigene Domain oder eine übergeordnete, registrierbare Domain sein (keine öffentliche Endung wie „co.uk“)
  const registrable = tldts.getDomain(host, { allowPrivateDomains: true }) || host;
  if (!(rpId === host || (host.endsWith(`.${rpId}`) && rpId.length >= registrable.length))) return fail('SecurityError', 'The relying party ID is not valid for this site.');

  const bytes = (x) => (x && typeof x.__b === 'string' ? Buffer.from(x.__b, 'base64url') : Buffer.alloc(0));
  const hostWin = BrowserWindow.fromWebContents(e.sender.hostWebContents) || win;
  const hwnd = alive(hostWin) ? hostWin.getNativeWindowHandle().readBigUInt64LE(0) : 0n;
  const b64 = (buf) => (buf ? Buffer.from(buf).toString('base64url') : null);
  try {
    if (req.kind === 'create') {
      const sel = pk.authenticatorSelection || {};
      const r = await winAuthn.makeCredential({
        hwnd, origin: url.origin, challenge: bytes(pk.challenge), timeout: pk.timeout,
        rp: { id: rpId, name: String(pk.rp?.name || rpId) },
        user: { id: bytes(pk.user?.id), name: String(pk.user?.name || ''), displayName: String(pk.user?.displayName || pk.user?.name || '') },
        algs: (pk.pubKeyCredParams || []).map((p) => p.alg).filter(Number.isInteger),
        exclude: (pk.excludeCredentials || []).map((c) => ({ id: bytes(c.id) })),
        residentKey: sel.residentKey || (sel.requireResidentKey ? 'required' : 'discouraged'),
        userVerification: sel.userVerification || 'preferred',
        attachment: sel.authenticatorAttachment
      });
      return { result: {
        id: b64(r.credentialId), clientDataJSON: b64(r.clientDataJSON), attestationObject: b64(r.attestationObject),
        authenticatorData: b64(r.authenticatorData), publicKey: b64(r.publicKey), alg: r.alg, transports: r.transports,
        attachment: r.transports.includes('internal') ? 'platform' : 'cross-platform'
      } };
    }
    const r = await winAuthn.getAssertion({
      hwnd, origin: url.origin, rpId, challenge: bytes(pk.challenge), timeout: pk.timeout,
      allow: (pk.allowCredentials || []).map((c) => ({ id: bytes(c.id) })),
      userVerification: pk.userVerification || 'preferred'
    });
    return { result: {
      id: b64(r.credentialId), clientDataJSON: b64(r.clientDataJSON), authenticatorData: b64(r.authenticatorData),
      signature: b64(r.signature), userHandle: b64(r.userHandle)
    } };
  } catch (err) {
    const name = /^[A-Za-z]+Error$/.test(String(err.name)) ? err.name : 'NotAllowedError';
    return fail(name, String(err.message || name));
  }
});

ipcMain.handle('passkey:list', () => passkeys.list());
ipcMain.handle('passkey:register', async () => {
  // Wer schon einen Passkey hat, muss neue Passkeys bestätigen – sonst ließe sich der Schutz umgehen
  if (passkeys.count() && !(await confirmUser('Falcon möchte einen neuen Passkey hinzufügen.', { force: true }))) return { ok: false, error: 'auth' };
  const r = await passkeys.register({ parent: focusedUi(), strings: passkeyStrings(), reason: tr('Falcon möchte einen neuen Passkey hinzufügen.') });
  if (r.ok) lastConfirmed = Date.now();
  return { ok: r.ok, error: r.error };
});
ipcMain.handle('passkey:remove', async (_e, id) => {
  if (!(await confirmUser('Falcon möchte einen Passkey entfernen.', { force: true }))) return false;
  passkeys.remove(id);
  return true;
});

// ---------- Start ----------
// Merker „Falcon läuft“: Liegt er beim Start noch da, wurde Falcon nicht richtig beendet (Absturz, „Beenden erzwingen“, Stromausfall)
const RUNNING_FILE = path.join(app.getPath('userData'), 'running');
let lastExitClean = true;
function markRunning() {
  try { lastExitClean = !fs.existsSync(RUNNING_FILE); fs.writeFileSync(RUNNING_FILE, ''); } catch { /* Ordner nicht beschreibbar */ }
}
function markClosed() {
  try { fs.rmSync(RUNNING_FILE, { force: true }); } catch { /* bleibt liegen – dann bietet Falcon die Tabs noch einmal an */ }
}
// Nur das erste Fenster nach dem Start bekommt die echte Antwort
ipcMain.handle('app:last-exit-clean', () => { const clean = lastExitClean; lastExitClean = true; return clean; });

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  // macOS: Links und HTML-Dateien aus anderen Apps kommen als Ereignis (auch schon vor dem Start)
  let pendingOpen = null;
  let booted = false; // Einstellungen geladen, erstes Fenster offen
  const openFromOs = (url) => {
    if (alive(win)) { if (win.isMinimized()) win.restore(); win.focus(); sendOpenTab(win, url); } else pendingOpen = url;
  };
  app.on('open-url', (e, url) => { e.preventDefault(); if (/^https?:/i.test(url)) openFromOs(url); });
  app.on('open-file', (e, file) => { e.preventDefault(); openFromOs(pathToFileURL(file).href); });
  app.on('browser-window-created', (_e, w) => {
    if (!pendingOpen) return;
    if (!uiWindows.has(w)) setImmediate(() => { if (pendingOpen && uiWindows.has(w)) { sendOpenTab(w, pendingOpen); pendingOpen = null; } });
    else { sendOpenTab(w, pendingOpen); pendingOpen = null; }
  });
  app.on('second-instance', (_e, argv) => {
    // Desktop-Verknüpfung einer Web-App
    const appUrl = webapps.appUrlFromArgv(argv);
    if (appUrl) { webapps.openAppWindow(appUrl); return; }
    if (!booted) { pendingOpen = defaultBrowser.urlFromArgv(argv) || pendingOpen; return; } // Falcon startet gerade erst
    if (!alive(win)) { createWindow({ open: defaultBrowser.urlFromArgv(argv) || '' }); return; }
    if (win.isMinimized()) win.restore();
    win.focus();
    const url = defaultBrowser.urlFromArgv(argv);
    if (url) sendOpenTab(win, url);
  });

  app.whenReady().then(async () => {
    markRunning();
    powerMonitor.on('shutdown', markClosed);
    loadSettings();
    // macOS braucht ein App-Menü, sonst funktionieren Cmd+C/V/X/A/Q nicht; Windows/Linux zeigen keins
    Menu.setApplicationMenu(IS_MAC ? Menu.buildFromTemplate([
      { role: 'appMenu' },
      { role: 'editMenu' },
      { label: 'Fenster', submenu: [{ role: 'minimize' }, { role: 'zoom' }, { type: 'separator' }, { role: 'front' }] }
    ]) : null);
    setupAdblock(session.defaultSession);
    for (const ses of [session.defaultSession, incognitoSession()]) {
      if (ses !== session.defaultSession) adblock.attach(ses);
      googleSignin.setup(ses);
      setupDownloads(ses);
      setupFalconProtocol(ses);
      // Berechtigungen (Kamera/Mikro für Discord etc.) erlauben
      ses.setPermissionRequestHandler((wc, permission, cb, details) => {
        // Weiterleitung an ein Programm (z. B. Callback einer Anmeldung): nachfragen, Falcon öffnet den Link dann selbst
        if (permission === 'openExternal') { cb(false); authFlow.openAppLink(wc, details.externalURL, details.requestingUrl); return; }
        cb(['media', 'fullscreen', 'notifications', 'clipboard-sanitized-write', 'pointerLock', 'display-capture'].includes(permission));
      });
    }
    applyNetLimit();
    // Erweiterungen laden, bevor die ersten Seiten öffnen
    await extensions.loadAll().catch((err) => console.error('Erweiterungen:', err));
    webapps.setup({ openInBrowser: openInFalcon, isPopup, allowPopup, popupToTab, setupPopup });
    authFlow.setup({
      tr,
      isPrivate: (wc) => wc.session === incognitoSession(),
      allowed: () => settings.appLinks || [],
      allow: (key) => { settings.appLinks = [...new Set([...(settings.appLinks || []), key])].slice(-200); saveSettings(); }
    });
    // Gestartet über die Verknüpfung einer Web-App: nur das App-Fenster, kein Browserfenster
    const appUrl = webapps.appUrlFromArgv(process.argv);
    const first = appUrl ? webapps.openAppWindow(appUrl) : createWindow();
    booted = true;
    updater.init((channel, data) => { broadcast(channel, data); setUpdateLock(data.required); }, {
      get: () => settings.pendingUpdate || null,
      set: (v) => { settings.pendingUpdate = v; saveSettings(); }
    });
    setUpdateLock(updater.getStatus().required);
    trackFalconFocus();
    applyGameBoost(); // Game Mode war beim letzten Beenden an
    // Sofort prüfen, sobald die Oberfläche geladen ist – nicht erst nach einer Wartezeit
    first.webContents.once('did-finish-load', () => {
      updater.check();
      if (appUrl) return;
      // Falcon wurde über einen Link oder eine HTML-Datei gestartet
      const startUrl = defaultBrowser.urlFromArgv(process.argv);
      if (startUrl) setTimeout(() => { if (alive(first)) first.webContents.send('open-tab', startUrl); }, 300);
    });
    defaultBrowser.refreshRegistration();
    account.init({ notify: (state) => { broadcast('account-changed', state, { incognito: false }); refreshAccent(); }, providers: syncProviders, locale: pageLanguage });
    app.on('browser-window-focus', () => account.syncIfStale());
    app.on('browser-window-focus', () => updater.checkIfStale());
    // Automatischer Game Mode: Spiel im Vollbild erkannt → Oberfläche schaltet Game Mode ein (und danach wieder aus)
    gameDetect.watch((game) => { if (settings.autoGameMode !== false) broadcast('game-detected', { game }, { incognito: false }); });
    // Suchmaschine und häufige Seiten schon beim Start ansprechen
    setTimeout(() => { for (const u of ['https://www.google.com', 'https://duckduckgo.com', 'https://www.youtube.com']) preconnect(session.defaultSession, u); }, 2500);
  });

  // macOS (Cmd+Q): Fenster schließen dort nicht die App – darum auch beim Beenden nach laufenden Downloads fragen
  let quitOk = false;
  app.on('before-quit', (e) => {
    if (IS_MAC && !quitOk && confirmQuitWithDownloads(null, () => { quitOk = true; app.quit(); })) { e.preventDefault(); return; }
    writeSettingsNow();
  });
  app.on('will-quit', markClosed);
  app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit(); });
  app.on('activate', () => { if (uiWindows.size === 0) createWindow(); });
}
