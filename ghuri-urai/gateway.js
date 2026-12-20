'use strict';
/* The network side: serves the page and holds the players' connections.
   server.js runs several copies of this so that sending to 1000 players does not slow the game down.

   open(port, number, up) starts one copy. It reports to the game with up([...]) and takes orders with the returned function:
   up:    ['join', id, name]  ['at', id, x, y]  ['bye', id]
   down:  ['say', [ids], text, canSkip]  ['end', id]  ['info', {top, health}] */
const http = require('http'), fs = require('fs'), path = require('path'), crypto = require('crypto');
const PAGE = path.join(__dirname, 'index.html');

/* ---------- a small WebSocket server (RFC 6455, short text messages only) ---------- */
function frame(text, op = 1) {
  const d = Buffer.from(text), n = d.length;
  if (n > 65535) throw Error('message too long');
  return Buffer.concat([n < 126 ? Buffer.from([128 | op, n]) : Buffer.from([128 | op, 126, n >> 8, n & 255]), d]);
}
class Socket {
  constructor(sock, onText, onClose) {
    this.sock = sock; this.open = true; this.alive = true; this.buf = Buffer.alloc(0); this.onText = onText; this.onClose = onClose;
    sock.setNoDelay(true); sock.setTimeout(0);
    sock.on('data', d => this.read(d)); for (const e of ['error', 'close', 'end']) sock.on(e, () => this.end());
  }
  read(d) {
    if (!this.open) return;
    let b = this.buf.length ? Buffer.concat([this.buf, d]) : d;
    while (this.open && b.length >= 2) {
      const op = b[0] & 15, len = b[1] & 127;
      // browsers mask every message, and ours never need more than 125 bytes
      if (!(b[0] & 128) || !(b[1] & 128) || len > 125) return this.end();
      if (b.length < 6 + len) break;
      const p = Buffer.alloc(len); for (let i = 0; i < len; i++) p[i] = b[6 + i] ^ b[2 + (i & 3)];
      b = b.subarray(6 + len); this.alive = true;
      if (op === 1) this.onText(p.toString()); else if (op === 9) this.raw(frame(p, 10)); else if (op !== 10) return this.end();
    }
    this.buf = b;
  }
  raw(f) { if (this.open) this.sock.write(f); }
  end() {
    if (!this.open) return;
    this.open = false; this.buf = Buffer.alloc(0); this.sock.end(Buffer.from([136, 0])); setTimeout(() => this.sock.destroy(), 1000).unref(); this.onClose();
  }
}

// up to 14 letters, no control characters; the two joiners that Bangla spelling needs may stay
const cleanName = n => [...String(n ?? '').replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, m => m === '\u200c' || m === '\u200d' ? m : '').trim()].slice(0, 14).join('').trim();
const someName = () => 'ঘুড়িয়াল ' + (100 + Math.random() * 900 | 0).toLocaleString('bn-BD');

function open(port, number, up, ready) {
  const people = new Map(); let count = 0, info = { top: [], health: {} };
  const server = http.createServer((q, s) => {
    const url = q.url.split('?')[0], json = o => { s.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-cache', 'access-control-allow-origin': '*' }); s.end(JSON.stringify(o)); };
    if (url === '/top') return json(info.top);
    if (url === '/health') return json(info.health);
    if (url !== '/' && url !== '/index.html') { s.writeHead(404); return s.end('not found'); }
    fs.readFile(PAGE, (e, d) => { s.writeHead(e ? 500 : 200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-cache' }); s.end(e ? 'error' : d); });
  });
  server.on('upgrade', (q, sock, head) => {
    const key = q.headers['sec-websocket-key'];
    if (q.url.split('?')[0] !== '/play' || !key || (q.headers.upgrade || '').toLowerCase() !== 'websocket') return sock.destroy();
    const ok = crypto.createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
    sock.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' + ok + '\r\n\r\n');
    const id = ++count * 64 + number; let joined = false;
    const ws = new Socket(sock, text => {
      let m; try { m = JSON.parse(text); } catch { return; }
      if (Array.isArray(m)) { if (joined && Number.isFinite(m[0]) && Number.isFinite(m[1])) up(['at', id, m[0], m[1]]); }
      else if (m && m.t === 'join' && !joined) { joined = true; up(['join', id, cleanName(m.name) || someName()]); }
      else if (m && m.t === 'ping' && Number.isFinite(m.c)) ws.raw(frame('{"t":"pong","c":' + m.c + '}'));
    }, () => { people.delete(id); if (joined) up(['bye', id]); });
    people.set(id, ws); setTimeout(() => { if (!joined) ws.end(); }, 10000).unref();
    if (head && head.length) ws.read(head);
  });
  setInterval(() => { const ping = frame('', 9); for (const w of [...people.values()]) if (w.alive) { w.alive = false; w.raw(ping); } else w.end(); }, 15000);
  server.listen(port, ready);
  return m => {
    if (m[0] === 'say') {
      const f = frame(m[2]);
      // a slow phone skips pictures instead of falling behind
      for (const id of m[1]) { const w = people.get(id); if (w && !(m[3] && w.sock.writableLength > 65536)) w.raw(f); }
    } else if (m[0] === 'end') people.get(m[1])?.end();
    else if (m[0] === 'info') info = m[1];
  };
}
module.exports = { open };
