(() => {
'use strict';

/* ================= helpers ================= */
const $ = s => document.querySelector(s);
const $$ = s => [...document.querySelectorAll(s)];
const NS = 'http://www.w3.org/2000/svg';
function el(tag, props, ...kids) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(props || {})) {
    if (k === 'class') e.className = v;
    else if (k === 'text') e.textContent = v;
    else if (k.startsWith('on')) e.addEventListener(k.slice(2), v);
    else e.setAttribute(k, v);
  }
  kids.forEach(c => e.append(c));
  return e;
}
function icon(name) {
  const s = document.createElementNS(NS, 'svg'); s.setAttribute('class', 'ic');
  const u = document.createElementNS(NS, 'use'); u.setAttribute('href', '#i-' + name);
  s.append(u); return s;
}
const store = {
  get(k, d) { try { const v = localStorage.getItem(k); return v === null ? d : JSON.parse(v); } catch (_) { return d; } },
  set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch (_) {} }
};
const fmtBytes = b => {
  if (b < 1024) return b + ' B';
  const u = ['KB', 'MB', 'GB', 'TB']; let i = -1;
  do { b /= 1024; i++; } while (b >= 1024 && i < 3);
  return b.toFixed(b < 10 ? 2 : 1) + ' ' + u[i];
};
const fmtTime = s => {
  s = Math.max(0, Math.round(s));
  const h = Math.floor(s / 3600), m = Math.floor(s % 3600 / 60), x = s % 60, p = n => String(n).padStart(2, '0');
  return h ? `${h}:${p(m)}:${p(x)}` : `${p(m)}:${p(x)}`;
};
const uid = () => Array.from(crypto.getRandomValues(new Uint8Array(8)), b => b.toString(16).padStart(2, '0')).join('');
function toast(msg, type) {
  const t = el('div', { class: 'toast ' + (type || ''), text: msg });
  $('#toasts').append(t); setTimeout(() => t.remove(), 4500);
}
function copyText(text) {
  if (navigator.clipboard && window.isSecureContext) return navigator.clipboard.writeText(text);
  const ta = el('textarea', { style: 'position:fixed;opacity:0' }); ta.value = text;
  document.body.append(ta); ta.select();
  try { document.execCommand('copy'); } catch (_) {}
  ta.remove(); return Promise.resolve();
}
const cleanName = n => String(n == null ? '' : n).replace(/[\u0000-\u001f<>]/g, '').trim().slice(0, 32) || 'Device';
function safeFileName(n) {
  n = String(n == null ? '' : n).replace(/[\u0000-\u001f\\/:*?"<>|]/g, '_').replace(/^\.+/, '').trim().slice(0, 150);
  return n || 'file';
}
const okMime = m => (typeof m === 'string' && m.length < 100 && /^[\w.+-]+\/[\w.+-]+$/.test(m)) ? m : 'application/octet-stream';

/* ================= settings ================= */
const defaultName = () => (/Android|iPhone|iPad|Mobile/i.test(navigator.userAgent) ? 'Phone-' : 'Laptop-') + Math.floor(100 + Math.random() * 900);
const settings = Object.assign({ name: defaultName(), theme: 'navy', chunk: 65536 }, store.get('airshare.settings', {}));
const saveSettings = () => store.set('airshare.settings', settings);
document.documentElement.dataset.theme = settings.theme;

/* ================= state ================= */
const MAX_BUFFER = 4 * 1024 * 1024;     // pause sending above this bufferedAmount
const MAX_FILE = 2 ** 36;               // 64 GB sanity limit
const MERGE_BYTES = 32 * 1024 * 1024;   // fold received chunks into one Blob this often (lets browser spill to disk)
let ws = null, pc = null, dc = null;
let room = null, lastRole = null, peer = null;
let intentional = false, resuming = false, retries = 0, retryTimer = null;
let pendingCands = [];
let netInfo = { ips: [] };
const items = new Map();                // id -> outgoing item
const queue = [];
let sending = false, rx = null;
const received = [];
const receivedNames = new Set();
let history = store.get('airshare.history', []);

const isOpen = () => !!dc && dc.readyState === 'open';

function setStatus(kind, text) {
  $('#status').className = 'pill ' + kind;
  $('#statusText').textContent = text;
}

/* ================= navigation ================= */
function go(view) {
  $$('.view').forEach(v => v.classList.toggle('active', v.id === 'view-' + view));
  $$('.nav button').forEach(b => b.classList.toggle('active', b.dataset.view === view));
  if (view === 'settings') refreshInfo();
  window.scrollTo(0, 0);
}
$$('.nav button').forEach(b => b.addEventListener('click', () => go(b.dataset.view)));

/* ================= signaling (WebSocket) ================= */
function openWS() {
  return new Promise((resolve, reject) => {
    const s = new WebSocket((location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host);
    let opened = false;
    s.onopen = () => { opened = true; ws = s; resolve(); };
    s.onerror = () => { if (!opened) reject(new Error('Cannot reach the AirShare server. Is it running?')); };
    s.onmessage = onWSMessage;
    s.onclose = () => { if (ws === s) { ws = null; onWSClosed(); } };
  });
}
const wsSend = o => { if (ws && ws.readyState === 1) ws.send(JSON.stringify(o)); };

async function start(role, code) {
  intentional = false; resuming = false; lastRole = role; teardownPeer();
  try { if (!ws) await openWS(); }
  catch (e) { toast(e.message, 'err'); setStatus('off', 'Server unreachable'); return; }
  if (role === 'host') wsSend({ t: 'create', name: settings.name });
  else wsSend({ t: 'join', room: code, name: settings.name });
  setStatus('wait', role === 'host' ? 'Creating room…' : 'Joining…');
}

async function resumeRoom() {
  if (!room) return;
  intentional = false; teardownPeer();
  try { if (!ws) await openWS(); } catch (_) { scheduleResume(); return; }
  resuming = true;
  wsSend({ t: 'join', room, name: settings.name });
  setStatus('wait', 'Reconnecting…');
}
function scheduleResume() {
  if (retryTimer) return;
  if (retries >= 5) { setStatus('off', 'Disconnected'); return; }
  retries++;
  retryTimer = setTimeout(() => { retryTimer = null; resumeRoom(); }, 2000);
}
function onWSClosed() {
  teardownPeer(); peer = null; renderPeer();
  if (intentional || !room) { setStatus('off', 'Disconnected'); return; }
  setStatus('wait', 'Server connection lost — retrying…'); scheduleResume();
}

function onWSMessage(e) {
  let m; try { m = JSON.parse(e.data); } catch (_) { return; }
  if (!m || typeof m.t !== 'string') return;
  switch (m.t) {
    case 'created':
      room = m.room; retries = 0; resuming = false; showRoom();
      setStatus('wait', 'Waiting for a device…'); break;
    case 'joined':
      room = m.room; retries = 0; resuming = false; peer = m.peer; showRoom(); renderPeer();
      setStatus('wait', 'Connecting…'); makePeer(false); break;
    case 'peer-joined':
      peer = m.peer; renderPeer(); setStatus('wait', 'Connecting…'); makePeer(true); break;
    case 'signal': onSignal(m.data); break;
    case 'peer-left':
      teardownPeer(); peer = null; renderPeer(); setStatus('wait', 'Device left — waiting…');
      toast('The other device left', 'warn'); break;
    case 'error': onServerError(m); break;
  }
}
function onServerError(m) {
  if (m.code === 'join-failed' && resuming && lastRole === 'host') {   // our room vanished: recreate with same code
    resuming = false; wsSend({ t: 'create', room, name: settings.name }); return;
  }
  resuming = false;
  toast(m.msg || 'Server error', 'err');
  if (m.code === 'join-failed' || m.code === 'create-failed') { if (!isOpen()) setStatus('off', 'Not connected'); }
}

/* ================= WebRTC ================= */
// mDNS (".local") host candidates often fail on hotspots; swap in the peer's LAN IP the server saw.
const MDNS = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.local\b/gi;
const fixIp = s => (peer && peer.ip) ? s.replace(MDNS, peer.ip) : s;

function makePeer(initiator) {
  teardownPeer();
  const mine = pc = new RTCPeerConnection({ iceServers: [] });   // no STUN/TURN: LAN only
  pendingCands = [];
  mine.onicecandidate = e => { if (e.candidate && pc === mine) wsSend({ t: 'signal', data: { candidate: e.candidate.toJSON() } }); };
  mine.onconnectionstatechange = () => {
    if (pc !== mine || mine.connectionState !== 'failed') return;
    toast('Link failed. Both devices must be on the same Wi-Fi/hotspot (and AP isolation must be off).', 'err');
    resumeRoom();
  };
  if (initiator) {
    setupDC(mine.createDataChannel('files', { ordered: true }));
    mine.createOffer().then(o => mine.setLocalDescription(o))
      .then(() => wsSend({ t: 'signal', data: { sdp: { type: mine.localDescription.type, sdp: mine.localDescription.sdp } } }))
      .catch(err => toast('Could not start connection: ' + err.message, 'err'));
  } else {
    mine.ondatachannel = e => setupDC(e.channel);
  }
}

async function onSignal(d) {
  if (!pc || !d || typeof d !== 'object') return;
  const mine = pc;
  try {
    if (d.sdp && (d.sdp.type === 'offer' || d.sdp.type === 'answer') && typeof d.sdp.sdp === 'string') {
      await mine.setRemoteDescription({ type: d.sdp.type, sdp: fixIp(d.sdp.sdp) });
      for (const c of pendingCands.splice(0)) await mine.addIceCandidate(c).catch(() => {});
      if (d.sdp.type === 'offer') {
        await mine.setLocalDescription(await mine.createAnswer());
        wsSend({ t: 'signal', data: { sdp: { type: mine.localDescription.type, sdp: mine.localDescription.sdp } } });
      }
    } else if (d.candidate && typeof d.candidate.candidate === 'string') {
      const c = { candidate: fixIp(d.candidate.candidate), sdpMid: d.candidate.sdpMid, sdpMLineIndex: d.candidate.sdpMLineIndex };
      if (mine.remoteDescription) await mine.addIceCandidate(c).catch(() => {});
      else pendingCands.push(c);
    }
  } catch (err) { toast('Signaling error: ' + err.message, 'err'); }
}

function teardownPeer() {
  const c = dc, p = pc; dc = null; pc = null; pendingCands = [];
  abortAll('Connection lost');
  if (c) { c.onopen = c.onclose = c.onmessage = null; try { c.close(); } catch (_) {} }
  if (p) { p.onicecandidate = p.onconnectionstatechange = p.ondatachannel = null; try { p.close(); } catch (_) {} }
}

function setupDC(ch) {
  dc = ch; ch.binaryType = 'arraybuffer'; ch.bufferedAmountLowThreshold = 1 << 20;
  ch.onopen = () => {
    if (dc !== ch) return;
    retries = 0; ctl({ t: 'hello', name: settings.name, v: 1 });
    setStatus('ok', 'Connected' + (peer ? ' to ' + peer.name : '')); renderPeer();
    toast('Device connected', 'ok'); go('transfer'); processQueue();
  };
  ch.onclose = () => {
    if (dc !== ch) return;
    abortAll('Connection lost'); renderPeer();
    setStatus('wait', 'Device disconnected — waiting…');
  };
  ch.onmessage = e => onData(e.data);
}
function ctl(o) { if (isOpen()) dc.send(JSON.stringify(o)); }

/* ================= data channel protocol =================
   JSON text frames: hello | meta | end | cancel | done | error
   Binary frames: raw file chunks for the file announced by the latest "meta". */
function onData(data) {
  if (typeof data !== 'string') return onChunk(data);
  let m; try { m = JSON.parse(data); } catch (_) { return; }
  if (!m || typeof m.t !== 'string') return;
  switch (m.t) {
    case 'hello':
      if (peer) { peer.name = cleanName(m.name); renderPeer(); setStatus('ok', 'Connected to ' + peer.name); } break;
    case 'meta': onMeta(m); break;
    case 'end': onEnd(m); break;
    case 'cancel': {
      const it = items.get(m.id);
      if (it && (it.state === 'sending' || it.state === 'queued')) { it.cancelled = true; it.byPeer = true; if (it.state === 'queued') finish(it, 'cancelled', 'Cancelled by receiver'); }
      if (rx && rx.id === m.id) { const r = rx; rx = null; r.parts = null; finish(r, 'cancelled', 'Cancelled by sender'); }
      break;
    }
    case 'done': { const it = items.get(m.id); if (it && it.state === 'await') finish(it, 'ok', 'Delivered'); break; }
    case 'error': { const it = items.get(m.id); if (it && it.state === 'await') finish(it, 'error', 'Receiver reported an error'); break; }
  }
}

/* ---------- receiving ---------- */
function onMeta(m) {
  if (rx) { const r = rx; rx = null; r.parts = null; finish(r, 'error', 'Superseded'); }
  const ok = typeof m.id === 'string' && m.id.length > 0 && m.id.length <= 40 &&
    Number.isSafeInteger(m.size) && m.size >= 0 && m.size <= MAX_FILE;
  if (!ok) { ctl({ t: 'error', id: String(m.id).slice(0, 40) }); return; }
  const r = { id: m.id, dir: 'recv', name: safeFileName(m.name), size: m.size, done: 0, state: 'receiving', parts: [], pend: 0, mime: okMime(m.mime) };
  r.row = makeRow(r); rx = r; paint(r);
  if (m.size === 0) return;                      // nothing to wait for; 'end' follows
}
function onChunk(buf) {
  if (!rx || !(buf instanceof ArrayBuffer)) return;
  rx.parts.push(buf); rx.done += buf.byteLength; rx.pend += buf.byteLength;
  if (rx.done > rx.size) {
    const r = rx; rx = null; r.parts = null; ctl({ t: 'cancel', id: r.id });
    finish(r, 'error', 'Received more data than announced'); return;
  }
  if (rx.pend > MERGE_BYTES) { rx.parts = [new Blob(rx.parts)]; rx.pend = 0; }
  tick(rx, rx.done);
}
function uniqueName(n) {
  if (!receivedNames.has(n)) return n;
  const dot = n.lastIndexOf('.'), base = dot > 0 ? n.slice(0, dot) : n, ext = dot > 0 ? n.slice(dot) : '';
  let i = 1; while (receivedNames.has(`${base} (${i})${ext}`)) i++;
  return `${base} (${i})${ext}`;
}
function onEnd(m) {
  if (!rx || rx.id !== m.id) return;
  const r = rx; rx = null;
  if (r.done !== r.size) { r.parts = null; ctl({ t: 'error', id: r.id }); finish(r, 'error', 'Incomplete file'); return; }
  const blob = new Blob(r.parts, { type: r.mime }); r.parts = null;
  r.name = uniqueName(r.name); receivedNames.add(r.name);
  received.unshift({ name: r.name, size: r.size, url: URL.createObjectURL(blob) });
  r.row.root.querySelector('.rname').textContent = r.name;
  finish(r, 'ok', 'Received'); renderReceived(); ctl({ t: 'done', id: r.id });
}

/* ---------- sending ---------- */
function addFiles(list) {
  if (!isOpen()) { toast('Connect to a device first', 'warn'); return; }
  for (const f of list) {
    const it = { id: uid(), dir: 'send', file: f, name: f.name, size: f.size, done: 0, state: 'queued', cancelled: false };
    it.row = makeRow(it); items.set(it.id, it); queue.push(it); paint(it);
  }
  processQueue();
}
async function processQueue() {
  if (sending) return; sending = true;
  try {
    for (;;) {
      const it = queue.find(i => i.state === 'queued');
      if (!it || !isOpen()) break;
      await sendFile(it);
    }
  } finally { sending = false; }
}
function drain() {
  return new Promise(res => {
    const done = () => { clearTimeout(t); dc && dc.removeEventListener('bufferedamountlow', done); res(); };
    const t = setTimeout(done, 500);           // safety: re-check channel state
    dc.addEventListener('bufferedamountlow', done);
  });
}
async function sendFile(it) {
  const { file } = it, chunk = settings.chunk;
  it.state = 'sending'; paint(it);
  try {
    ctl({ t: 'meta', id: it.id, name: file.name, size: file.size, mime: file.type || 'application/octet-stream', chunk });
    let off = 0;
    while (off < file.size) {
      if (it.cancelled) { if (!it.byPeer) ctl({ t: 'cancel', id: it.id }); return finish(it, 'cancelled', it.byPeer ? 'Cancelled by receiver' : 'Cancelled'); }
      if (!isOpen()) throw new Error('Connection lost');
      if (dc.bufferedAmount > MAX_BUFFER) { await drain(); continue; }
      const buf = await file.slice(off, off + chunk).arrayBuffer();
      if (!isOpen()) throw new Error('Connection lost');
      dc.send(buf); off += buf.byteLength; tick(it, off);
    }
    if (it.cancelled) return finish(it, 'cancelled', 'Cancelled');
    ctl({ t: 'end', id: it.id });
    it.state = 'await'; it.done = file.size; it.msg = 'Sent — waiting for confirmation'; paint(it);
  } catch (err) { finish(it, 'error', err.message || 'Send failed'); }
}
function abortAll(reason) {
  if (rx) { const r = rx; rx = null; r.parts = null; finish(r, 'error', reason); }
  for (const it of items.values()) if (['queued', 'sending', 'await'].includes(it.state)) { it.cancelled = true; finish(it, 'error', reason); }
}

/* ================= transfer UI ================= */
function makeRow(it) {
  const fill = el('i'), bar = el('div', { class: 'bar' }, fill), meta = el('div', { class: 'meta' });
  const btn = el('button', { class: 'icon-btn', title: 'Cancel', 'aria-label': 'Cancel', onclick: () => cancelItem(it) }, icon('x'));
  const root = el('div', { class: 'row' }, el('div', { class: 'ficon' }, icon(it.dir === 'send' ? 'send' : 'download')),
    el('div', { class: 'rbody' }, el('div', { class: 'rname', text: it.name }), bar, meta), btn);
  $('#active').prepend(root);
  return { root, fill, meta, btn };
}
function tick(it, bytes) {
  const now = performance.now();
  if (!it.lt) { it.lt = now; it.lb = 0; it.speed = 0; }
  it.done = bytes;
  if (now - it.lt >= 500) {
    const inst = (bytes - it.lb) / ((now - it.lt) / 1000);
    it.speed = it.speed ? it.speed * 0.6 + inst * 0.4 : inst;
    it.lt = now; it.lb = bytes; paint(it);
  }
}
function paint(it) {
  const r = it.row, pct = it.size ? Math.min(100, it.done / it.size * 100) : (it.state === 'ok' ? 100 : 0);
  r.fill.style.width = pct.toFixed(1) + '%'; r.root.dataset.state = it.state;
  if (it.state === 'sending' || it.state === 'receiving') {
    const sp = it.speed || 0, eta = sp > 0 ? fmtTime((it.size - it.done) / sp) : '--:--';
    r.meta.textContent = `${Math.floor(pct)}% · ${fmtBytes(it.done)} / ${fmtBytes(it.size)} · ${(sp / 1048576).toFixed(2)} MB/s · ${eta} left`;
  } else if (it.state === 'queued') r.meta.textContent = `Queued · ${fmtBytes(it.size)}`;
  else r.meta.textContent = `${it.msg || it.state} · ${fmtBytes(it.size)}`;
  r.btn.hidden = !['queued', 'sending', 'receiving'].includes(it.state);
}
function finish(it, state, msg) {
  if (['ok', 'error', 'cancelled'].includes(it.state)) return;
  it.state = state; it.msg = msg;
  if (state === 'ok') it.done = it.size;
  paint(it);
  history.unshift({ name: it.name, size: it.size, dir: it.dir, state, time: Date.now() });
  history = history.slice(0, 50); store.set('airshare.history', history); renderHistory();
  if (state === 'ok') toast(`${it.dir === 'send' ? 'Sent' : 'Received'}: ${it.name}`, 'ok');
  else if (state === 'error') toast(`${it.name}: ${msg}`, 'err');
}
function cancelItem(it) {
  if (it.dir === 'recv') {
    if (rx && rx.id === it.id) { const r = rx; rx = null; r.parts = null; ctl({ t: 'cancel', id: r.id }); finish(r, 'cancelled', 'Cancelled'); }
  } else if (it.state === 'queued') finish(it, 'cancelled', 'Cancelled');
  else it.cancelled = true;
}
function renderReceived() {
  $$('.recv-list').forEach(box => {
    box.replaceChildren();
    if (!received.length) { box.append(el('div', { class: 'empty', text: 'Files you receive appear here, ready to download.' })); return; }
    const list = el('div', { class: 'list' });
    received.forEach(f => {
      list.append(el('div', { class: 'row' }, el('div', { class: 'ficon' }, icon('file')),
        el('div', { class: 'rbody' }, el('div', { class: 'rname', text: f.name }), el('div', { class: 'meta', text: fmtBytes(f.size) })),
        el('a', { class: 'dl', href: f.url, download: f.name }, icon('download'), 'Download'),
        el('button', { class: 'icon-btn', title: 'Remove', 'aria-label': 'Remove', onclick: () => {
          URL.revokeObjectURL(f.url); received.splice(received.indexOf(f), 1); receivedNames.delete(f.name); renderReceived();
        } }, icon('x'))));
    });
    box.append(list);
  });
}
function renderHistory() {
  const box = $('#history'); box.replaceChildren();
  if (!history.length) { box.append(el('div', { class: 'empty', text: 'No transfers yet.' })); return; }
  history.forEach(h => box.append(el('div', { class: 'row' }, el('div', { class: 'ficon' }, icon(h.dir === 'send' ? 'send' : 'download')),
    el('div', { class: 'rbody' }, el('div', { class: 'rname', text: h.name }),
      el('div', { class: 'meta', text: `${h.dir === 'send' ? 'Sent' : 'Received'} · ${h.state} · ${fmtBytes(h.size)} · ${new Date(h.time).toLocaleString()}` })))));
}

/* ================= connect UI ================= */
function baseUrl() {
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(location.hostname);
  if (local && netInfo.ips.length) return `${location.protocol}//${netInfo.ips[0]}${location.port ? ':' + location.port : ''}`;
  return location.origin;
}
function showRoom() {
  $('#roomBox').hidden = false; $('#roomCode').textContent = room;
  const link = `${baseUrl()}/?room=${room}`;
  $('#roomLink').textContent = link;
  try {
    const qr = qrcode(0, 'M'); qr.addData(link); qr.make();
    $('#qr').innerHTML = qr.createSvgTag(5, 2);          // generated locally by the bundled library
  } catch (_) { $('#qr').textContent = ''; }
}
function renderPeer() {
  const open = isOpen();
  $('#peerName').textContent = peer ? peer.name : '—';
  $('#peerIp').textContent = peer ? peer.ip : '—';
  $('#peerState').textContent = open ? 'Connected (WebRTC, encrypted)' : (peer ? 'Connecting…' : 'No device');
  $('#sendLock').hidden = open; $('#drop').classList.toggle('disabled', !open);
}
function disconnect() {
  intentional = true; clearTimeout(retryTimer); retryTimer = null;
  wsSend({ t: 'leave' }); const s = ws; ws = null; if (s) s.close();
  teardownPeer(); peer = null; renderPeer(); setStatus('off', 'Disconnected');
}
const normCode = v => v.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 6);
$('#joinCode').addEventListener('input', e => { e.target.value = normCode(e.target.value); $('#joinBtn').disabled = e.target.value.length !== 6; });
$('#joinCode').addEventListener('keydown', e => { if (e.key === 'Enter' && !$('#joinBtn').disabled) $('#joinBtn').click(); });
$('#joinBtn').addEventListener('click', () => start('guest', $('#joinCode').value));
$('#createBtn').addEventListener('click', () => start('host'));
$('#copyLink').addEventListener('click', () => copyText($('#roomLink').textContent).then(() => toast('Link copied', 'ok')));
$('#disconnectBtn').addEventListener('click', disconnect);
$('#reconnectBtn').addEventListener('click', () => {
  if (!room) { toast('Nothing to reconnect to. Create or join a room.', 'warn'); return; }
  retries = 0; resumeRoom();
});
$('#homeCreate').addEventListener('click', () => { go('connect'); start('host'); });
$('#homeJoin').addEventListener('click', () => { go('connect'); $('#joinCode').focus(); });
$('#homeSend').addEventListener('click', () => { go('transfer'); if (!isOpen()) toast('Connect to a device first', 'warn'); });

/* file picking + drag and drop */
const drop = $('#drop');
$('#fileInput').addEventListener('change', e => { addFiles([...e.target.files]); e.target.value = ''; });
drop.addEventListener('click', e => { if (!isOpen()) { e.preventDefault(); toast('Connect to a device first', 'warn'); } });
['dragenter', 'dragover'].forEach(ev => drop.addEventListener(ev, e => { e.preventDefault(); if (isOpen()) drop.classList.add('over'); }));
['dragleave', 'drop'].forEach(ev => drop.addEventListener(ev, e => { e.preventDefault(); drop.classList.remove('over'); }));
drop.addEventListener('drop', e => { if (e.dataTransfer && e.dataTransfer.files.length) addFiles([...e.dataTransfer.files]); });
window.addEventListener('dragover', e => e.preventDefault());
window.addEventListener('drop', e => e.preventDefault());
$('#clearDone').addEventListener('click', () => $$('#active .row').forEach(r => { if (['ok', 'error', 'cancelled'].includes(r.dataset.state)) r.remove(); }));
$('#clearHist').addEventListener('click', () => { history = []; store.set('airshare.history', history); renderHistory(); });

/* settings */
$('#setName').value = settings.name; $('#setTheme').value = settings.theme; $('#setChunk').value = String(settings.chunk);
$('#setName').addEventListener('change', e => { settings.name = cleanName(e.target.value); e.target.value = settings.name; saveSettings(); ctl({ t: 'hello', name: settings.name }); });
$('#setTheme').addEventListener('change', e => { settings.theme = e.target.value; document.documentElement.dataset.theme = settings.theme; saveSettings(); });
$('#setChunk').addEventListener('change', e => { settings.chunk = parseInt(e.target.value, 10) || 65536; saveSettings(); });
async function refreshInfo() {
  $('#infoWs').textContent = ws && ws.readyState === 1 ? 'Connected to local server' : 'Not connected';
  $('#infoSecure').textContent = window.isSecureContext ? 'Yes (HTTPS/localhost)' : 'No (plain HTTP on LAN — fine for transfers)';
  $('#infoNet').textContent = navigator.onLine ? 'Online (not needed)' : 'Offline (works fine)';
  $('#infoHeld').textContent = fmtBytes(received.reduce((a, f) => a + f.size, 0)) + ' in ' + received.length + ' file(s)';
  try {
    const est = await navigator.storage.estimate();
    $('#infoStore').textContent = `${fmtBytes(est.usage || 0)} used of ${fmtBytes(est.quota || 0)}`;
  } catch (_) { $('#infoStore').textContent = 'Not available in this browser'; }
}

/* ================= boot ================= */
renderReceived(); renderHistory(); renderPeer();
fetch('/api/info').then(r => r.json()).then(d => { if (Array.isArray(d.ips)) netInfo = d; }).catch(() => {});
const qp = new URLSearchParams(location.search).get('room');
if (qp) {
  history_replace();
  const code = normCode(qp);
  if (code.length === 6) { go('connect'); $('#joinCode').value = code; $('#joinBtn').disabled = false; start('guest', code); }
}
function history_replace() { try { window.history.replaceState(null, '', location.pathname); } catch (_) {} }
if ('serviceWorker' in navigator && window.isSecureContext) navigator.serviceWorker.register('service-worker.js').catch(() => {});
window.addEventListener('beforeunload', () => { if (ws) wsSend({ t: 'leave' }); });
})();
