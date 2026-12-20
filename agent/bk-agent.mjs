// Buildkite test session: Xray VLESS+WS behind trycloudflare + relays.
// Prints ready-made vless links to the job log (private project) and
// keeps the session alive KEEP_ALIVE_MINUTES (default 55).
import { spawn, execFileSync, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { buildXrayConfig, WS_PORT } from './xray-config.mjs';
import { createRelays } from './relays.mjs';

const WORK = fs.mkdtempSync('/tmp/bk-');
const log = (m) => console.log(`[ci] ${m}`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const KEEP = Math.min(350, Math.max(5, parseInt(process.env.KEEP_ALIVE_MINUTES || '55', 10) || 55));
const XRAY = { url: 'https://github.com/XTLS/Xray-core/releases/download/v26.9.9/Xray-linux-64.zip', sha256: '1eb9175d0f0a8f8149c9230a7fc5ae66ce332ed20a53155ce61fe62e3f58b7df' };
const CFD = { url: 'https://github.com/cloudflare/cloudflared/releases/download/2026.9.1/cloudflared-linux-amd64', sha256: '03f1f25d1cc93b9ad6c60569d44060bc4f17ed97075760ed8cfca4b12dcd68cc' };

async function download({ url, sha256 }, dest) {
  const r = await fetch(url, { redirect: 'follow' });
  if (!r.ok) throw new Error(`download ${url} HTTP ${r.status}`);
  const buf = Buffer.from(await r.arrayBuffer());
  const got = crypto.createHash('sha256').update(buf).digest('hex');
  if (got !== sha256) throw new Error(`sha256 mismatch ${url}`);
  fs.writeFileSync(dest, buf);
}

const uuid = crypto.randomUUID();
const wsPath = '/' + crypto.randomBytes(9).toString('base64url');
log(`session uuid=${uuid} path=${wsPath} keep=${KEEP}m work=${WORK}`);

await download(XRAY, path.join(WORK, 'xray.zip'));
execFileSync('unzip', ['-o', '-q', path.join(WORK, 'xray.zip'), '-d', WORK]);
await download(CFD, path.join(WORK, 'cloudflared'));
fs.chmodSync(path.join(WORK, 'cloudflared'), 0o755);
fs.chmodSync(path.join(WORK, 'xray'), 0o755);

const cfg = buildXrayConfig({ uuid, wsPath });
fs.writeFileSync(path.join(WORK, 'xray.json'), JSON.stringify(cfg));
const xray = spawn(path.join(WORK, 'xray'), ['run', '-c', path.join(WORK, 'xray.json')],
  { cwd: WORK, stdio: ['ignore', 'inherit', 'inherit'] });
xray.on('exit', (c) => { log(`xray exited ${c}`); process.exit(1); });
await sleep(1500);

const link = (name, host) => 'vless://' + uuid + '@' + host + ':443?encryption=none&security=tls&sni=' +
  encodeURIComponent(host) + '&type=ws&host=' + encodeURIComponent(host) + '&path=' +
  encodeURIComponent(wsPath) + '&fp=chrome&alpn=http%2F1.1#' + name;

const seen = new Set();
function publish(kind, host) {
  if (!host || seen.has(host)) return;
  seen.add(host);
  console.log(`CONFIG ${kind} ${link('Buildkite-' + kind, host)}`);
}

// trycloudflare quick tunnel
const cfdLog = path.join(WORK, 'cfd.log');
const cfdOut = fs.openSync(cfdLog, 'a');
const cfd = spawn(path.join(WORK, 'cloudflared'),
  ['tunnel', '--no-autoupdate', '--url', `http://127.0.0.1:${WS_PORT}`],
  { stdio: ['ignore', cfdOut, cfdOut] });
cfd.on('exit', (c) => log(`cloudflared exited ${c}`));
(async () => {
  for (let i = 0; i < 120; i++) {
    await sleep(1000);
    try {
      const m = fs.readFileSync(cfdLog, 'utf8').match(/https:\/\/([a-z0-9-]+\.trycloudflare\.com)/);
      if (m) { publish('CF', m[1]); return; }
    } catch (e) {}
  }
  log('no trycloudflare host after 120s');
})();

// relays srv/lhr/lt/serveo, proven by wsProbe inside createRelays
const relays = createRelays({
  work: WORK, log, sleep, wsPort: WS_PORT, wsPath,
  pexec: promisify(execFile),
  onChange: () => { for (const r of relays.live()) publish(r.kind, r.host); },
});
relays.begin().then(async (ps) => {
  await Promise.allSettled(ps);
  relays.started();
  for (const r of relays.live()) publish(r.kind, r.host);
  log(`relays: ${relays.describe()}`);
  setInterval(() => relays.supervise(true).catch(() => {}), 60000);
}).catch((e) => log(`relays error ${e.message}`));

// exit geo for flag/name
try {
  const g = await (await fetch('https://ipinfo.io/json')).json();
  log(`exit ip=${g.ip} city=${g.city} country=${g.country} org=${g.org}`);
} catch (e) { log(`geo failed ${e.message}`); }

log(`keeping alive ${KEEP} minutes`);
await sleep(KEEP * 60000);
log('keep-alive done');
process.exit(0);
