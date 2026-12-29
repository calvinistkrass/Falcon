'use strict';
/*
 * Websites als App (seit 2.9.0): Falcon legt eine Verknüpfung auf dem Desktop (und im Startmenü bzw. in den
 * Anwendungen) an, die die Seite in einem eigenen, schlichten Fenster öffnet – ohne Tabs und Adressleiste, mit dem
 * Symbol der Seite. Gestartet wird `Falcon --falcon-app=<Adresse>`; Anmeldungen teilt das App-Fenster mit Falcon.
 * Windows und Linux; auf macOS bräuchte es ein eigenes App-Bundle (noch nicht).
 */

const { app, BrowserWindow, nativeImage, session, shell } = require('electron');
const authFlow = require('./auth-flow');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ARG = '--falcon-app=';
const supported = () => process.platform === 'win32' || process.platform === 'linux';
const dir = () => path.join(app.getPath('userData'), 'webapps');
const idOf = (url) => crypto.createHash('sha1').update(new URL(url).origin).digest('hex').slice(0, 12);
const httpUrl = (u) => { try { const x = new URL(String(u)); return /^https?:$/.test(x.protocol) ? x.href : null; } catch { return null; } };

/** Adresse aus den Startargumenten (`--falcon-app=…`) */
function appUrlFromArgv(argv) {
  const a = (argv || []).find((x) => typeof x === 'string' && x.startsWith(ARG));
  return a ? httpUrl(a.slice(ARG.length).replace(/^"|"$/g, '')) : null;
}

// ---------------------------------------------------------------------------
// Symbol der Seite: größtes Bild aus Manifest, apple-touch-icon oder Favicon
// ---------------------------------------------------------------------------
async function fetchBytes(url, max) {
  const res = await session.defaultSession.fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0 Falcon' } });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.length > max) throw new Error('zu groß');
  return buf;
}
const sizeOf = (s) => Math.max(0, ...String(s || '').split(/\s+/).map((x) => Number(x.split('x')[0]) || 0));

async function bestIcon({ pageUrl, links = [], manifest = '' }) {
  const cand = [];
  for (const l of links.slice(0, 20)) { const u = httpUrl(new URL(l.href, pageUrl).href); if (u) cand.push({ url: u, size: sizeOf(l.sizes) || (/apple-touch/i.test(l.rel) ? 180 : 32) }); }
  let name = '';
  const m = httpUrl(manifest && new URL(manifest, pageUrl).href);
  if (m) {
    try {
      const j = JSON.parse((await fetchBytes(m, 200_000)).toString('utf8'));
      name = String(j.short_name || j.name || '').slice(0, 60);
      for (const i of (Array.isArray(j.icons) ? j.icons : []).slice(0, 30)) {
        const u = httpUrl(new URL(i.src, m).href);
        if (u && !/svg/i.test(i.type || u)) cand.push({ url: u, size: sizeOf(i.sizes) || 64 });
      }
    } catch { /* kein Manifest */ }
  }
  cand.push({ url: new URL('/favicon.ico', pageUrl).href, size: 16 });
  cand.sort((a, b) => b.size - a.size);
  for (const c of cand.slice(0, 8)) {
    if (/\.svg(\?|$)/i.test(c.url)) continue;
    try {
      const img = nativeImage.createFromBuffer(await fetchBytes(c.url, 3_000_000));
      if (!img.isEmpty() && img.getSize().width >= 16) return { img, name };
    } catch { /* nächstes */ }
  }
  return { img: null, name };
}

/** PNG in eine .ico-Datei packen (Windows Vista+ liest PNG-Einträge) */
function pngToIco(png, size) {
  const head = Buffer.alloc(22);
  head.writeUInt16LE(0, 0); head.writeUInt16LE(1, 2); head.writeUInt16LE(1, 4);
  head.writeUInt8(size >= 256 ? 0 : size, 6); head.writeUInt8(size >= 256 ? 0 : size, 7);
  head.writeUInt8(0, 8); head.writeUInt8(0, 9); head.writeUInt16LE(1, 10); head.writeUInt16LE(32, 12);
  head.writeUInt32LE(png.length, 14); head.writeUInt32LE(22, 18);
  return Buffer.concat([head, png]);
}

/** Symbol und Namen der Seite für den Dialog (Vorschau als data:-URL) */
async function preview(info) {
  const pageUrl = httpUrl(info?.url);
  if (!pageUrl) return { ok: false, error: 'INVALID' };
  const { img, name } = await bestIcon({ pageUrl, links: Array.isArray(info.links) ? info.links : [], manifest: info.manifest || '' });
  const title = String(name || info.name || info.title || new URL(pageUrl).hostname.replace(/^www\./, '')).replace(/\s+/g, ' ').trim().slice(0, 60);
  return { ok: true, name: title, icon: img ? img.resize({ width: 128, height: 128, quality: 'best' }).toDataURL() : '' };
}

// ---------------------------------------------------------------------------
// Verknüpfung anlegen
// ---------------------------------------------------------------------------
const fileName = (name) => String(name).replace(/[<>:"/\\|?*\x00-\x1f]/g, '').replace(/\s+/g, ' ').trim().slice(0, 60) || 'Web-App';

function launchArgs(url) {
  // In der Entwicklung startet electron.exe den App-Ordner
  return app.isPackaged ? [`${ARG}${url}`] : [app.getAppPath(), `${ARG}${url}`];
}

async function install({ url, name, iconDataUrl }) {
  if (!supported()) return { ok: false, error: 'UNSUPPORTED' };
  const pageUrl = httpUrl(url);
  if (!pageUrl || /["'`\s]/.test(pageUrl)) return { ok: false, error: 'INVALID' };
  const title = fileName(name);
  const id = idOf(pageUrl);
  fs.mkdirSync(dir(), { recursive: true });
  // Symbol: das der Seite, sonst Falcons eigenes
  let img = iconDataUrl && /^data:image\/png;base64,/.test(iconDataUrl) ? nativeImage.createFromDataURL(iconDataUrl) : null;
  if (!img || img.isEmpty()) img = nativeImage.createFromPath(path.join(__dirname, '..', 'assets', 'falcon.png'));
  const png = img.resize({ width: 256, height: 256, quality: 'best' }).toPNG();
  const pngPath = path.join(dir(), `${id}.png`);
  fs.writeFileSync(pngPath, png);
  const meta = { id, url: pageUrl, name: title, created: Date.now() };
  fs.writeFileSync(path.join(dir(), `${id}.json`), JSON.stringify(meta));
  const args = launchArgs(pageUrl);
  const made = [];
  if (process.platform === 'win32') {
    const icoPath = path.join(dir(), `${id}.ico`);
    fs.writeFileSync(icoPath, pngToIco(png, 256));
    const quote = (a) => (/\s/.test(a) ? `"${a}"` : a);
    const opts = { target: process.execPath, args: args.map(quote).join(' '), icon: icoPath, iconIndex: 0, description: `${title} – Falcon`, appUserModelId: `Falcon.WebApp.${id}` };
    const places = [app.getPath('desktop'), path.join(app.getPath('appData'), 'Microsoft', 'Windows', 'Start Menu', 'Programs')];
    for (const p of places) {
      const lnk = path.join(p, `${title}.lnk`);
      try { if (shell.writeShortcutLink(lnk, fs.existsSync(lnk) ? 'replace' : 'create', opts)) made.push(lnk); } catch { /* Ordner fehlt */ }
    }
  } else {
    const esc = (a) => `"${String(a).replace(/(["`$\\])/g, '\\$1')}"`;
    const entry = ['[Desktop Entry]', 'Type=Application', `Name=${title}`, `Comment=${pageUrl}`,
      `Exec=${[process.execPath, ...args].map(esc).join(' ')}`, `Icon=${pngPath}`, 'Terminal=false', 'Categories=Network;', `StartupWMClass=falcon-app-${id}`, ''].join('\n');
    const appsDir = path.join(process.env.XDG_DATA_HOME || path.join(os.homedir(), '.local', 'share'), 'applications');
    for (const p of [appsDir, app.getPath('desktop')]) {
      try {
        fs.mkdirSync(p, { recursive: true });
        const f = path.join(p, `falcon-app-${id}.desktop`);
        fs.writeFileSync(f, entry, { mode: 0o755 });
        made.push(f);
        // GNOME: Verknüpfungen auf dem Desktop erst nach „Vertrauen“ startbar
        if (p !== appsDir) require('child_process').execFile('gio', ['set', f, 'metadata::trusted', 'true'], () => {});
      } catch { /* kein Desktop-Ordner */ }
    }
  }
  return made.length ? { ok: true, name: title, files: made.length } : { ok: false, error: 'WRITE_FAILED' };
}

// ---------------------------------------------------------------------------
// App-Fenster
// ---------------------------------------------------------------------------
const windows = new Set();
let openInBrowser = () => {};
let popups = { isPopup: () => false, allowPopup: () => ({ action: 'deny' }), popupToTab: () => false, setupPopup: () => {} };

function sameApp(a, b) {
  try {
    const x = new URL(a).hostname.replace(/^www\./, ''), y = new URL(b).hostname.replace(/^www\./, '');
    return x === y || x.endsWith(`.${y}`) || y.endsWith(`.${x}`);
  } catch { return false; }
}

function openAppWindow(url) {
  const pageUrl = httpUrl(url);
  if (!pageUrl) return null;
  const id = idOf(pageUrl);
  let meta = {};
  try { meta = JSON.parse(fs.readFileSync(path.join(dir(), `${id}.json`), 'utf8')); } catch { /* ohne Verknüpfung gestartet */ }
  const iconFile = path.join(dir(), `${id}.png`);
  const icon = fs.existsSync(iconFile) ? nativeImage.createFromPath(iconFile) : undefined;
  const w = new BrowserWindow({
    width: 1200, height: 800, minWidth: 360, minHeight: 300, show: false, autoHideMenuBar: true,
    backgroundColor: '#ffffff', title: meta.name || 'Falcon', icon,
    webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, spellcheck: true }
  });
  w.setMenu(null);
  // Eigenes Symbol in der Taskleiste (statt unter Falcon gruppiert)
  if (process.platform === 'win32') {
    try {
      w.setAppDetails({ appId: `Falcon.WebApp.${id}`, appIconPath: path.join(dir(), `${id}.ico`), relaunchCommand: [process.execPath, ...launchArgs(pageUrl)].map((a) => (/\s/.test(a) ? `"${a}"` : a)).join(' '), relaunchDisplayName: meta.name || new URL(pageUrl).hostname });
    } catch { /* egal */ }
  }
  windows.add(w);
  w.on('closed', () => windows.delete(w));
  w.once('ready-to-show', () => w.show());
  const wc = w.webContents;
  // Links zu anderen Websites öffnen im normalen Falcon-Fenster
  wc.on('will-navigate', (e, target) => {
    if (/^mailto:/i.test(target)) { e.preventDefault(); shell.openExternal(target).catch(() => {}); return; }
    // Anmeldung über einen anderen Dienst bleibt im App-Fenster, sonst käme der Callback nicht hierher zurück
    if (authFlow.isLoginUrl(target) || !sameApp(wc.getURL(), pageUrl)) return;
    if (/^https?:/i.test(target) && !sameApp(target, pageUrl)) { e.preventDefault(); openInBrowser(target); }
  });
  wc.setWindowOpenHandler(({ url: target, disposition, features }) => {
    if (/^mailto:/i.test(target)) { shell.openExternal(target).catch(() => {}); return { action: 'deny' }; }
    if (authFlow.isAppLink(target)) { authFlow.openAppLink(wc, target); return { action: 'deny' }; }
    // Anmelde- und Zahlungsfenster bleiben Popups, damit sie der App antworten können
    if (popups.isPopup(target, disposition) && (disposition !== 'new-window' || /(?:^|,)\s*(width|height)\s*=/i.test(features || ''))) return popups.allowPopup(features, disposition);
    if (/^https?:/i.test(target)) openInBrowser(target);
    return { action: 'deny' };
  });
  wc.on('did-create-window', (popup, details) => { if (!popups.popupToTab(popup, details, openInBrowser)) popups.setupPopup(popup, wc, wc); });
  // Tasten: neu laden, zurück/vor, Zoom
  wc.on('before-input-event', (e, input) => {
    if (input.type !== 'keyDown') return;
    const ctrl = input.control || input.meta;
    const k = input.key.toLowerCase();
    if (k === 'f5' || (ctrl && k === 'r')) { wc.reload(); e.preventDefault(); }
    else if (input.alt && k === 'arrowleft' && wc.navigationHistory.canGoBack()) { wc.navigationHistory.goBack(); e.preventDefault(); }
    else if (input.alt && k === 'arrowright' && wc.navigationHistory.canGoForward()) { wc.navigationHistory.goForward(); e.preventDefault(); }
    else if (ctrl && (k === '+' || k === '=')) { wc.setZoomLevel(wc.getZoomLevel() + 0.5); e.preventDefault(); }
    else if (ctrl && k === '-') { wc.setZoomLevel(wc.getZoomLevel() - 0.5); e.preventDefault(); }
    else if (ctrl && k === '0') { wc.setZoomLevel(0); e.preventDefault(); }
  });
  w.loadURL(pageUrl);
  return w;
}

/** main.js übergibt, wie Links im Browser geöffnet werden und wie Popups aussehen */
function setup(opts) {
  openInBrowser = opts.openInBrowser || openInBrowser;
  popups = { ...popups, ...opts };
}

module.exports = { supported, appUrlFromArgv, preview, install, openAppWindow, setup, windows, _pngToIco: pngToIco };
