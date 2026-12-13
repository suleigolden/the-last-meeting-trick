// Validates the extension: manifest sanity, script syntax, and a privacy guard
// that fails if any shipped script gains a network API.
import { readFileSync, existsSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const fail = (m) => { console.error('✗ ' + m); process.exitCode = 1; };
const ok = (m) => console.log('✓ ' + m);

const manifest = JSON.parse(readFileSync(join(root, 'manifest.json'), 'utf8'));
if (manifest.manifest_version !== 3) fail('manifest_version must be 3'); else ok('Manifest V3');

const scripts = new Set([manifest.background?.service_worker]);
for (const cs of manifest.content_scripts || []) {
  cs.js.forEach((f) => scripts.add(f));
  if (!cs.matches.every((m) => m.startsWith('https://meet.google.com/'))) fail(`content script ${cs.js} runs outside Meet`);
}
ok('Content scripts limited to meet.google.com');

const icons = Object.values(manifest.icons || {});
icons.forEach((f) => existsSync(join(root, f)) || fail(`missing icon ${f}`));
ok(`${icons.length} icons present`);

const FORBIDDEN = [/\bfetch\s*\(/, /XMLHttpRequest/, /WebSocket/, /sendBeacon/, /EventSource/, /RTCPeerConnection/, /importScripts/, /\bimport\s*\(/];
for (const f of scripts) {
  if (!f) continue;
  const path = join(root, f);
  if (!existsSync(path)) { fail(`missing script ${f}`); continue; }
  try { execFileSync(process.execPath, ['--check', path]); } catch { fail(`syntax error in ${f}`); continue; }
  const src = readFileSync(path, 'utf8');
  const hit = FORBIDDEN.find((re) => re.test(src));
  if (hit) fail(`privacy: ${f} uses a network API (${hit})`);
  else ok(`${f}: syntax ok, no network APIs`);
}

if (manifest.permissions?.length || manifest.host_permissions?.length) fail('unexpected permissions requested');
else ok('No extra permissions requested');

if (process.exitCode) console.error('\nValidation failed.'); else console.log('\nAll checks passed.');
