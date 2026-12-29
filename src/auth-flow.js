'use strict';
/*
 * Anmeldungen, die an eine Seite oder an ein Programm zurückmelden (OAuth-Callback).
 *
 * 1. Anmeldefenster: window.open() ohne Größe wäre sonst ein normaler Tab – ohne window.opener. Die Callback-Seite
 *    könnte dann „angemeldet“ nicht zurückmelden. Login-Adressen und zunächst leere Fenster bleiben deshalb echte Popups.
 * 2. App-Links (z. B. discord://, vscode://…/callback): Falcon fragt nach und übergibt den Link an das Programm.
 */

const { app, dialog, shell, BrowserWindow } = require('electron');

const LOGIN_HOSTS = /^(accounts\.google\.com|appleid\.apple\.com|login\.microsoftonline\.com|login\.live\.com|(auth|login|signin|sso|oauth|id|accounts?)\..+)$/i;
const LOGIN_PATH = /(^|[/_.-])(oauth2?|authorize|auth|sso|saml2?|sign-?in|log-?in)([/_.-]|$)/i;
const LOGIN_PARAMS = ['client_id', 'redirect_uri', 'response_type', 'SAMLRequest'];

function isLoginUrl(url) {
  let u;
  try { u = new URL(url); } catch { return false; }
  if (!/^https?:$/.test(u.protocol)) return false;
  return LOGIN_HOSTS.test(u.hostname) || LOGIN_PATH.test(u.pathname) || LOGIN_PARAMS.some((p) => u.searchParams.has(p));
}

/** window.open ohne Größe, das trotzdem ein echtes Fenster mit window.opener braucht */
const isLoginPopup = (url, disposition) => disposition === 'foreground-tab' && (!url || /^about:blank/i.test(url) || isLoginUrl(url));

// ---------------------------------------------------------------------------
// App-Links
// ---------------------------------------------------------------------------
// Adressen, die der Browser selbst behandelt, und Windows-Schemas, über die Webseiten Schaden anrichten könnten
const INTERNAL = new Set(['http', 'https', 'about', 'blob', 'data', 'file', 'javascript', 'vbscript', 'view-source', 'filesystem', 'ws', 'wss', 'ftp',
  'falcon', 'chrome', 'chrome-extension', 'devtools', 'mailto', 'mk', 'res', 'shell', 'hcp', 'its', 'ms-its', 'mhtml', 'nntp', 'jar', 'ie.http',
  'search', 'search-ms', 'ms-msdt', 'ms-officecmd', 'ms-appinstaller', 'ms-cxh', 'ms-cxh-full', 'ms-settings', 'ms-help', 'ldap', 'disk', 'disks', 'afp', 'smb', 'vnd.ms.radio']);
const schemeOf = (url) => (/^([a-z][a-z0-9+.-]*):/i.exec(String(url)) || [])[1]?.toLowerCase() || '';
const isAppLink = (url) => { const s = schemeOf(url); return !!s && !INTERNAL.has(s) && String(url).length <= 8000; };

let ctx = { tr: (s) => s, allowed: () => [], allow: () => {}, isPrivate: () => false };
const asking = new WeakSet();
const deniedAt = new WeakMap();

/** Link an das zuständige Programm übergeben – nur nach Rückfrage. wc = Seite, die den Link öffnet */
async function openAppLink(wc, url, from) {
  if (!isAppLink(url) || !wc || wc.isDestroyed()) return;
  // Seiten dürfen nicht mit Fragen fluten: eine zur Zeit, nach „Abbrechen“ kurz Ruhe
  if (asking.has(wc) || Date.now() - (deniedAt.get(wc) || 0) < 2000) return;
  const scheme = schemeOf(url);
  let origin = '';
  for (const x of [from, wc.getURL()]) { try { const u = new URL(x); if (/^https?:$/.test(u.protocol)) { origin = u.origin; break; } } catch { /* nächste */ } }
  const key = `${origin}|${scheme}`;
  const open = () => shell.openExternal(url).catch(() => {});
  if (origin && ctx.allowed().includes(key)) { await open(); return; }

  asking.add(wc);
  try {
    let name = '';
    try { name = app.getApplicationNameForProtocol(`${scheme}://`); } catch { /* unbekannt */ }
    const parent = BrowserWindow.fromWebContents(wc.hostWebContents || wc);
    const site = origin ? new URL(origin).host : ctx.tr('Diese Website');
    const show = (o) => (parent && !parent.isDestroyed() ? dialog.showMessageBox(parent, o) : dialog.showMessageBox(o));
    if (!name && process.platform === 'win32') {
      await show({ type: 'info', title: 'Falcon', message: ctx.tr('Kein Programm für „{scheme}“-Links installiert').replace('{scheme}', () => `${scheme}:`), buttons: ['OK'], noLink: true });
      return;
    }
    const canRemember = origin.startsWith('https:') && !ctx.isPrivate(wc);
    const { response, checkboxChecked } = await show({
      type: 'question', title: 'Falcon', noLink: true, defaultId: 0, cancelId: 1,
      message: ctx.tr('{app} öffnen?').replace('{app}', () => name || `${scheme}:`),
      detail: ctx.tr('{site} möchte dieses Programm öffnen.').replace('{site}', () => site),
      buttons: [ctx.tr('Öffnen'), ctx.tr('Abbrechen')],
      ...(canRemember ? { checkboxLabel: ctx.tr('Für diese Website immer erlauben') } : {})
    });
    if (response !== 0) { if (!wc.isDestroyed()) deniedAt.set(wc, Date.now()); return; }
    if (checkboxChecked && canRemember) ctx.allow(key);
    await open();
  } finally { asking.delete(wc); }
}

const setup = (opts) => { ctx = { ...ctx, ...opts }; };

module.exports = { setup, isLoginUrl, isLoginPopup, isAppLink, openAppLink };
