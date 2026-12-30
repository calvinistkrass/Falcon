// Meldet eine neue Version im Discord-Kanal #releases – mit dem Abschnitt aus der CHANGELOG.md.
// Aufruf: node .github/discord-release.js v3.0.1   (mit --dry-run nur anzeigen, nichts senden)
// DISCORD_WEBHOOK: Webhook-Adresse des Kanals (Secret bei GitHub).
const fs = require('fs');
const path = require('path');

const REPO = process.env.GITHUB_REPOSITORY || 'calvinistkrass/Falcon';
const ROLE = '1587933844999241912'; // Rolle „Release Ping“ auf dem Falcon-Server
const MAX = 3800; // Discord erlaubt 4096 Zeichen in der Beschreibung

// Text zwischen „## [x.y.z]“ und der nächsten Version
function section(changelog, version) {
  const lines = changelog.split(/\r?\n/);
  const start = lines.findIndex((l) => l.startsWith(`## [${version}]`));
  if (start < 0) return '';
  let end = lines.findIndex((l, i) => i > start && (l.startsWith('## ') || /^\[[0-9.]+\]:/.test(l)));
  if (end < 0) end = lines.length;
  return lines.slice(start + 1, end).join('\n').trim();
}

// Zu lange Texte an einer Zeilengrenze kürzen
function shorten(text, url) {
  if (text.length <= MAX) return text;
  const cut = text.slice(0, MAX);
  const at = cut.lastIndexOf('\n');
  return `${cut.slice(0, at > 0 ? at : MAX).trim()}\n\n[Read the full changelog](${url})`;
}

function message(version, changelog, role) {
  const url = `https://github.com/${REPO}/releases/tag/v${version}`;
  const hasRole = /^\d{17,20}$/.test(role || '');
  return {
    username: 'Falcon',
    avatar_url: 'https://www.falconbrowser.de/assets/logo-512.png',
    content: `${hasRole ? `<@&${role}> ` : ''}**Falcon ${version}** is here!`,
    allowed_mentions: { parse: [], roles: hasRole ? [role] : [] },
    embeds: [{
      title: `What's new in ${version}`,
      url,
      description: shorten(section(changelog, version), url) || 'Improvements and bug fixes.',
      color: 0x3b82f6,
      thumbnail: { url: 'https://www.falconbrowser.de/assets/logo-512.png' },
      fields: [{ name: 'Get it', value: `Falcon updates itself, or [download it here](https://falconbrowser.de). Files for some systems can follow a little later.` }],
    }],
  };
}

async function send(webhook, body) {
  for (let i = 1; i <= 4; i++) {
    let wait = i * 3000;
    try {
      const res = await fetch(webhook, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      if (res.ok) return;
      const text = await res.text();
      if (res.status !== 429 && res.status < 500) throw Object.assign(new Error(`Discord antwortet ${res.status}: ${text.slice(0, 300)}`), { final: true });
      if (res.status === 429) wait = Math.min(60, Number(res.headers.get('retry-after')) || 3) * 1000;
    } catch (err) {
      if (err.final) throw err;
    }
    if (i < 4) await new Promise((r) => setTimeout(r, wait));
  }
  throw new Error('Discord war nach 4 Versuchen nicht erreichbar');
}

async function main() {
  const version = (process.argv[2] || '').replace(/^v/, '');
  if (!/^\d+\.\d+\.\d+/.test(version)) throw new Error('Version fehlt, z. B. v3.0.1');
  const changelog = fs.readFileSync(path.join(__dirname, '..', 'CHANGELOG.md'), 'utf8');
  const body = message(version, changelog, process.env.DISCORD_RELEASE_ROLE ?? ROLE);
  if (process.argv.includes('--dry-run')) return console.log(JSON.stringify(body, null, 2));
  if (!process.env.DISCORD_WEBHOOK) return console.log('::notice::Kein Secret DISCORD_WEBHOOK hinterlegt – keine Discord-Nachricht gesendet');
  await send(process.env.DISCORD_WEBHOOK, body);
  console.log(`Falcon ${version} im Discord gemeldet`);
}

main().catch((err) => {
  console.log(`::error title=Discord-Nachricht fehlgeschlagen::${err.message.replace(/\s+/g, ' ')}`);
  process.exitCode = 1;
});
