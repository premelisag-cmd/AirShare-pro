'use strict';
/*
 * AirShare Pro - local web server + WebRTC signaling.
 * File contents NEVER pass through this server; it only serves the website
 * and relays small signaling messages (SDP / ICE) between the two devices in a room.
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { WebSocketServer } = require('ws');

const PORT = parseInt(process.env.PORT, 10) || 3000;
const PUBLIC_DIR = path.join(__dirname, 'public');
let QR_LIB = null;
try { QR_LIB = require.resolve('qrcode-generator'); } catch (_) { console.warn('Missing qrcode-generator. Run: npm install'); }

const MIME = {
  '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8', '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon'
};

function lanIPs() {
  return Object.values(os.networkInterfaces()).flat()
    .filter(i => i && (i.family === 'IPv4' || i.family === 4) && !i.internal)
    .map(i => i.address);
}
const cleanIp = ip => String(ip || '').replace(/^::ffff:/, '');
const cleanName = n => String(n || '').replace(/[\u0000-\u001f<>]/g, '').trim().slice(0, 32) || 'Device';

/* ---------- HTTP: static files ---------- */
const server = http.createServer((req, res) => {
  let pathname;
  try { pathname = decodeURIComponent(new URL(req.url, 'http://localhost').pathname); }
  catch (_) { res.writeHead(400); return res.end('Bad request'); }

  if (pathname === '/api/info') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ ips: lanIPs(), port: PORT }));
  }
  let file;
  if (pathname === '/vendor/qrcode.js' && QR_LIB) file = QR_LIB;
  else {
    if (pathname === '/') pathname = '/index.html';
    file = path.join(PUBLIC_DIR, path.normalize(pathname));
    if (!file.startsWith(PUBLIC_DIR + path.sep)) { res.writeHead(403); return res.end('Forbidden'); }
  }
  fs.readFile(file, (err, data) => {
    if (err) { res.writeHead(404); return res.end('Not found'); }
    res.writeHead(200, {
      'Content-Type': MIME[path.extname(file)] || 'application/octet-stream',
      'Cache-Control': 'no-cache', 'X-Content-Type-Options': 'nosniff'
    });
    res.end(data);
  });
});

/* ---------- WebSocket: rooms + signaling ---------- */
const wss = new WebSocketServer({ server, maxPayload: 64 * 1024 });
const rooms = new Map();            // code -> Set<ws> (max 2 devices)
const fails = new Map();            // ip -> { n, until }  (brute-force protection)
const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // 32 chars, no 0/O/1/I
const CODE_RE = /^[A-HJ-NP-Z2-9]{6}$/;

function newCode() {
  let code;
  do { code = ''; for (const b of crypto.randomBytes(6)) code += ALPHABET[b % 32]; } while (rooms.has(code));
  return code;
}
const isBlocked = ip => { const f = fails.get(ip); return !!f && f.n >= 10 && Date.now() < f.until; };
function addFail(ip) {
  let f = fails.get(ip);
  if (!f || Date.now() > f.until) f = { n: 0, until: Date.now() + 60000 };
  f.n++; fails.set(ip, f);
}
const send = (ws, obj) => { if (ws.readyState === 1) ws.send(JSON.stringify(obj)); };
const other = ws => { const r = rooms.get(ws.room); return r ? [...r].find(c => c !== ws) : null; };

function leave(ws) {
  const r = rooms.get(ws.room);
  if (!r) { ws.room = null; return; }
  r.delete(ws);
  r.forEach(p => send(p, { t: 'peer-left' }));
  if (r.size === 0) rooms.delete(ws.room);
  ws.room = null;
}

wss.on('connection', (ws, req) => {
  ws.ip = cleanIp(req.socket.remoteAddress);
  ws.alive = true; ws.room = null; ws.name = 'Device';
  ws.on('pong', () => { ws.alive = true; });
  ws.on('error', () => {});
  ws.on('close', () => leave(ws));

  ws.on('message', (data, isBinary) => {
    if (isBinary) return;
    let m;
    try { m = JSON.parse(data.toString()); } catch (_) { return send(ws, { t: 'error', msg: 'Bad message' }); }
    if (!m || typeof m !== 'object' || typeof m.t !== 'string') return;

    switch (m.t) {
      case 'create': {
        let code;
        if (m.room !== undefined) {                        // resume an old code after a drop
          code = String(m.room).toUpperCase();
          if (isBlocked(ws.ip)) return send(ws, { t: 'error', code: 'blocked', msg: 'Too many attempts. Wait a minute.' });
          if (!CODE_RE.test(code) || rooms.has(code)) { addFail(ws.ip); return send(ws, { t: 'error', code: 'create-failed', msg: 'Room code unavailable' }); }
        } else code = newCode();
        if (ws.room) leave(ws);
        ws.name = cleanName(m.name);
        rooms.set(code, new Set([ws])); ws.room = code;
        send(ws, { t: 'created', room: code });
        break;
      }
      case 'join': {
        if (isBlocked(ws.ip)) return send(ws, { t: 'error', code: 'blocked', msg: 'Too many attempts. Wait a minute.' });
        const code = String(m.room || '').toUpperCase();
        if (ws.room) leave(ws);
        const r = CODE_RE.test(code) ? rooms.get(code) : null;
        if (!r || r.size >= 2) { addFail(ws.ip); return send(ws, { t: 'error', code: 'join-failed', msg: 'Room not found or already full' }); }
        ws.name = cleanName(m.name);
        const existing = [...r][0];
        r.add(ws); ws.room = code;
        send(ws, { t: 'joined', room: code, peer: { name: existing.name, ip: existing.ip } });
        send(existing, { t: 'peer-joined', peer: { name: ws.name, ip: ws.ip } });
        break;
      }
      case 'signal': {
        const p = other(ws);
        if (!p || !m.data || typeof m.data !== 'object' || JSON.stringify(m.data).length > 20000) return;
        send(p, { t: 'signal', data: m.data });
        break;
      }
      case 'leave': leave(ws); break;
      default: send(ws, { t: 'error', msg: 'Unknown message type' });
    }
  });
});

setInterval(() => {
  wss.clients.forEach(ws => { if (!ws.alive) return ws.terminate(); ws.alive = false; ws.ping(); });
  const now = Date.now();
  fails.forEach((f, ip) => { if (now > f.until) fails.delete(ip); });
}, 25000);

server.listen(PORT, '0.0.0.0', () => {
  console.log('\n  AirShare Pro is running. Open on BOTH devices (same Wi-Fi / hotspot):\n');
  console.log(`    This computer:  http://localhost:${PORT}`);
  lanIPs().forEach(ip => console.log(`    Other devices:  http://${ip}:${PORT}`));
  console.log('\n  Press Ctrl+C to stop.\n');
});
