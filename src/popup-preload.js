// Popup-Fenster (Anmeldung, Zahlung): Google soll auch hier Firefox sehen – sonst passt die Kennung der Seite nicht
// zu der im Netzwerk-Header, und Google lehnt die Anmeldung mal ab und mal nicht (siehe google-signin.js).
const { ipcRenderer, webFrame } = require('electron');

if (location.hostname === 'accounts.google.com' || location.hostname === 'accounts.youtube.com') {
  const ua = ipcRenderer.sendSync('signin-user-agent');
  webFrame.executeJavaScript(`(() => {
    const ua = ${JSON.stringify(ua)};
    const define = (obj, key, value) => { try { Object.defineProperty(obj, key, { get: () => value, configurable: true }); } catch {} };
    define(Navigator.prototype, 'userAgent', ua);
    define(Navigator.prototype, 'appVersion', ua.slice(ua.indexOf('/') + 1));
    define(Navigator.prototype, 'vendor', '');
    define(Navigator.prototype, 'userAgentData', undefined);
    try { delete window.chrome; } catch {}
  })();`);
}
