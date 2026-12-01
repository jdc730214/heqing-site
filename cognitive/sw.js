'use strict';
/* 長輩認知訓練小遊戲 網頁版 — Service Worker（2026-12-01）
   /cognitive/g/<遊戲路徑> 的每個請求都在這裡處理：
     1. 讀 IndexedDB 裡授權頁存的授權（授權碼、到期日、金鑰）；沒有或過期 → 導回授權頁
     2. 解密清單 /cognitive/p/m.bin，找到該檔案對應的 /cognitive/p/<id>.bin
     3. 下載（離線時用快取）→ AES-GCM 解密 → 回給遊戲頁
   遊戲本身完全不用改，相對路徑照常運作。加密檔由 cognitive-web-build/build_cognitive_web.mjs 產生。 */

const VALIDATE_URL = 'https://bodygo-web-backend-anfsetcnf4g9g8cq.eastasia-01.azurewebsites.net/api/cognitive/validate';
const RECHECK_HOURS = 20;
const BLOB_CACHE = 'cog-blobs-v1';
const PREFIX = '/cognitive/g/';

self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));

// ── IndexedDB（授權頁 index.html 用同一組名稱）──
function idb() {
  return new Promise((res, rej) => {
    const r = indexedDB.open('cog-web', 1);
    r.onupgradeneeded = () => r.result.createObjectStore('kv');
    r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error);
  });
}
async function idbGet(k) { const db = await idb(); return new Promise((res) => { const q = db.transaction('kv').objectStore('kv').get(k); q.onsuccess = () => res(q.result); q.onerror = () => res(undefined); }); }
async function idbSet(k, v) { const db = await idb(); return new Promise((res) => { const t = db.transaction('kv', 'readwrite'); t.objectStore('kv').put(v, k); t.oncomplete = () => res(); t.onerror = () => res(); }); }
async function idbDel(k) { const db = await idb(); return new Promise((res) => { const t = db.transaction('kv', 'readwrite'); t.objectStore('kv').delete(k); t.oncomplete = () => res(); t.onerror = () => res(); }); }

const todayTW = () => new Date(Date.now() + 8 * 3600e3).toISOString().slice(0, 10);

let mem = { keyB64: null, key: null, manifest: null, files: new Map() };
self.addEventListener('message', (e) => { if (e.data === 'reset') mem = { keyB64: null, key: null, manifest: null, files: new Map() }; });

async function cryptoKey(b64) {
  if (mem.keyB64 !== b64) {
    const raw = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
    mem = { keyB64: b64, key: await crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['decrypt']), manifest: null, files: new Map() };
  }
  return mem.key;
}
async function decrypt(key, buf) {
  const u = new Uint8Array(buf);
  return crypto.subtle.decrypt({ name: 'AES-GCM', iv: u.subarray(0, 12) }, key, u.subarray(12));
}

// 加密檔：檔名由內容決定，先用快取（離線也能玩）；清單：先問網路，失敗才用快取
async function getBlob(url, networkFirst) {
  const cache = await caches.open(BLOB_CACHE);
  if (!networkFirst) { const hit = await cache.match(url); if (hit) return hit.arrayBuffer(); }
  try {
    const r = await fetch(url, { cache: 'no-cache' });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    await cache.put(url, r.clone());
    return r.arrayBuffer();
  } catch (err) {
    const hit = await cache.match(url); if (hit) return hit.arrayBuffer();
    throw err;
  }
}

async function loadManifest(key, refresh) {
  if (mem.manifest && !refresh) return mem.manifest;
  const plain = await decrypt(key, await getBlob('/cognitive/p/m.bin', true));
  const m = JSON.parse(new TextDecoder().decode(plain));
  if (!mem.manifest || mem.manifest.built !== m.built) mem.files = new Map();
  mem.manifest = m;
  // 清掉新版清單已不用的舊加密檔
  caches.open(BLOB_CACHE).then(async (c) => {
    const live = new Set(Object.values(m.files).map((f) => '/cognitive/p/' + f.id + '.bin'));
    for (const req of await c.keys()) { const p = new URL(req.url).pathname; if (p !== '/cognitive/p/m.bin' && !live.has(p)) c.delete(req); }
  });
  return m;
}

// 背景重新確認授權（每 20 小時），雲端說無效就刪掉本機授權
async function recheck(lic) {
  try {
    const r = await fetch(VALIDATE_URL + '?code=' + encodeURIComponent(lic.code));
    if (!r.ok) return;
    const d = await r.json();
    if (d.valid && d.key) await idbSet('license', { ...lic, expiryDate: d.expiryDate, key: d.key, lastValidated: new Date().toISOString() });
    else if (d.valid === false) await idbDel('license');
  } catch { /* 離線：沿用本機授權 */ }
}

function toGate(req, reason) {
  const u = new URL(req.url);
  if (req.mode === 'navigate') return Response.redirect('/cognitive/?next=' + encodeURIComponent(u.pathname + u.search + u.hash) + (reason ? '&r=' + reason : ''), 302);
  return new Response('license required', { status: 403 });
}

async function serve(event) {
  const req = event.request, url = new URL(req.url);
  const lic = await idbGet('license');
  if (!lic || !lic.key) return toGate(req);
  if (lic.expiryDate < todayTW()) return toGate(req, 'expired');
  const nav = req.mode === 'navigate';
  if (nav && (!lic.lastValidated || (Date.now() - Date.parse(lic.lastValidated)) / 3600e3 > RECHECK_HOURS)) event.waitUntil(recheck(lic));

  let rel = decodeURIComponent(url.pathname.slice(PREFIX.length));
  if (rel === '' || rel.endsWith('/')) rel += 'index.html';
  try {
    const key = await cryptoKey(lic.key);
    const m = await loadManifest(key, nav);
    const f = m.files[rel];
    if (!f) return new Response('not found', { status: 404 });
    let body = mem.files.get(f.id);
    if (!body) { body = await decrypt(key, await getBlob('/cognitive/p/' + f.id + '.bin', false)); mem.files.set(f.id, body); }
    return new Response(body, { headers: { 'Content-Type': f.type, 'Cache-Control': 'no-store' } });
  } catch (err) {
    if (err && err.name === 'OperationError') { await idbDel('license'); return toGate(req, 'key'); } // 金鑰不對（雲端換過金鑰）
    return new Response('暫時無法載入，請確認網路後重新整理。', { status: 503, headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
  }
}

self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);
  if (url.origin !== self.location.origin || !url.pathname.startsWith(PREFIX) || event.request.method !== 'GET') return;
  event.respondWith(serve(event));
});
