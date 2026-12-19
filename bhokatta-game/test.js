'use strict';
/* Plays the server with robot players and checks the room rules.  node test.js [players]   (Node 22 or newer) */
const { spawn } = require('child_process'), path = require('path'), assert = require('assert');
const BIG = +process.argv[2] || 1000, sleep = ms => new Promise(r => setTimeout(r, ms));

function boot(port, env) {
  return new Promise((ok, bad) => {
    const s = spawn(process.execPath, [path.join(__dirname, 'server.js')], { env: { ...process.env, PORT: port, TOP_FILE: path.join(require('os').tmpdir(), 'bhokatta-test-' + process.pid + '.json'), ...env }, stdio: ['ignore', 'pipe', 'inherit'] });
    s.stdout.once('data', () => ok(s)); s.once('exit', c => bad(Error('server stopped, code ' + c)));
  });
}
const health = port => fetch(`http://127.0.0.1:${port}/health`).then(r => r.json());
async function until(what, f, ms = 8000) { const end = Date.now() + ms; let v; while (Date.now() < end) { if (v = await f()) return v; await sleep(40); } throw Error('timed out: ' + what); }
class Bot {
  constructor(port, name, style = 'saw') {
    this.n = 0; this.gaps = []; this.seen = new Set(); this.events = []; this.style = style; this.t = Math.random() * 9;
    this.ws = new WebSocket(`ws://127.0.0.1:${port}/play`);
    this.ws.onopen = () => this.ws.send(JSON.stringify({ t: 'join', name }));
    this.ws.onclose = () => { this.closed = true; clearInterval(this.timer); };
    this.ws.onmessage = e => {
      const m = JSON.parse(e.data); this.bytes = (this.bytes || 0) + e.data.length;
      if (m.t === 'room') { this.room = m.id; this.you = m.you; this.snap = null; }
      else if (m.t === 'who') this.who = m.list;
      else if (m.t === 's') { const now = performance.now(); if (this.at) this.gaps.push(now - this.at); this.at = now; this.n++; this.snap = m; this.seen.add(m.h); for (const v of m.e) this.events.push(v); }
      else this.said = m.t;
    };
    if (style !== 'idle') this.timer = setInterval(() => {
      if (this.ws.readyState !== 1 || !this.snap) return; this.t += .05;
      const x = 800 + Math.sin(this.t * .5) * 600 + Math.sin(this.t * 9) * 130;
      this.ws.send(JSON.stringify([x | 0, 350 + Math.cos(this.t * 2) * 120 | 0]));
    }, 50);
  }
  quit() { this.ws.close(); }
}

async function rules() {
  const port = 3977, s = await boot(port, { ROUND_SECONDS: 5, BREAK_SECONDS: 1, IDLE_SECONDS: 14 }), bots = [], add = (n, st) => { const b = new Bot(port, n, st); bots.push(b); return b; };
  try {
    const a = add('  <b>রহিম</b> অনেক লম্বা নাম  ');
    await until('first snapshot', () => a.snap && a.who); assert.equal(a.snap.h, 'play'); assert.equal(a.snap.p.length, 4); assert.equal(a.who.filter(w => w[2]).length, 3);
    assert([...a.who.find(w => w[0] === a.you)[1]].length <= 14); assert(a.who.filter(w => w[2]).every(w => w[1].startsWith('বট ')));
    console.log('ok  1 person alone: 3 computer players fill the room, game starts at once');
    await until('computers fight', () => a.events.some(e => e[0] === 'cut'), 20000); console.log('ok  the computer players really play (kites get cut)');
    const b = add('B'); await until('computers leave', () => b.snap && a.snap.p.length === 2 && a.who.length === 2); assert.equal(a.room, b.room); assert(a.who.every(w => !w[2]));
    assert.equal(a.snap.h, 'play'); console.log('ok  2nd person joins: computers give their seats back, round goes on');
    await sleep(500); const left = a.snap.l; for (let i = 0; i < 8; i++) add('C' + i);
    await until('late joiners', () => a.who.length === 10); assert.equal(a.snap.h, 'play'); assert(a.snap.l <= left); assert.equal(new Set(a.snap.p.map(p => p[0])).size, 10);
    console.log('ok  8 more join the round already running, room is 10/10');
    const k = add('K'); await until('11th', () => k.snap); assert.notEqual(k.room, a.room); assert.equal(k.snap.p.length, 4);
    console.log('ok  11th person: new room, with computer players');
    bots[5].quit(); await until('merged at break', () => k.room === a.room, 20000); await until('roster updated', () => k.who.length === 10 && k.who.every(w => !w[2]));
    console.log('ok  seat opened: the lone person moved into the people room at the next break, computers gone');
    await until('a cut', () => a.events.some(e => e[0] === 'cut'), 15000);
    await until('round ends', () => a.events.some(e => e[0] === 'over'), 15000); const go = a.events.filter(e => e[0] === 'go').length;
    await until('next round', () => a.events.filter(e => e[0] === 'go').length > go, 6000); console.log('ok  kites get cut, round ends, next one starts');
    const top = await fetch(`http://127.0.0.1:${port}/top`).then(r => r.json()); assert(top.length && top[0][1] >= 100 && top.every((e, i) => !i || e[1] <= top[i - 1][1]));
    assert(top.every(e => !e[0].startsWith('বট '))); console.log('ok  all-time top list filled and sorted, computers never enter it');
    const bad = new WebSocket(`ws://127.0.0.1:${port}/play`); await new Promise(r => bad.onopen = r); for (const m of ['x', '[]', '["a",null]', '{"t":"join"', 'null', '[1e999,5]']) bad.send(m); bad.send('y'.repeat(5000));
    await until('bad client dropped', () => bad.readyState === 3); assert.equal((await health(port)).players, 10); console.log('ok  nonsense messages: that client is dropped, game goes on');
    const z = add('Z', 'idle'); await until('idle removed', () => z.closed, 25000); assert.equal(z.said, 'idle'); console.log('ok  idle player removed');
    for (const x of bots) x.quit(); await until('empty', async () => { const h = await health(port); return h.rooms === 0 && h.bots === 0; }); console.log('ok  empty rooms are deleted, no computer players left behind');
  } finally { bots.forEach(x => x.quit()); s.removeAllListeners('exit'); s.kill(); }
}
async function crowd() {
  const port = 3978, s = await boot(port, {}), bots = [];
  try {
    for (let i = 0; i < BIG; i++) { bots.push(new Bot(port, 'bot' + i)); if (i % 50 === 49) await until('connect', () => bots.every(b => b.snap), 20000); }
    await until('all in', () => bots.every(b => b.snap), 20000); await health(port); for (const b of bots) { b.gaps = []; b.bytes = 0; }
    const t0 = Date.now(); await sleep(15000); const secs = (Date.now() - t0) / 1000, h = await health(port);
    const gaps = bots.flatMap(b => b.gaps).sort((x, y) => x - y), full = h.sizes.filter(n => n === 10).length;
    console.log(`\n${h.players} players in ${h.rooms} rooms, ${full} of them full`);
    console.log(`server step: ${h.stepMs} ms average, ${h.worstMs} ms worst (budget 25 ms), memory ${h.memoryMb} MB`);
    console.log(`pictures reach players every ${gaps[gaps.length >> 1].toFixed(0)} ms (target 50), slowest 1%: ${gaps[gaps.length * .99 | 0].toFixed(0)} ms`);
    console.log(`data per player: ${(bots.reduce((n, b) => n + b.bytes, 0) / BIG / secs / 1024).toFixed(1)} KB/s`);
    assert.equal(h.players, BIG); assert.equal(h.rooms, Math.ceil(BIG / 10)); assert(Math.max(...h.sizes) <= 10); assert(h.stepMs < 12, 'server too slow');
  } finally { bots.forEach(b => b.quit()); s.removeAllListeners('exit'); s.kill(); }
}
rules().then(crowd).then(() => { console.log('\nall passed'); process.exit(0); }, e => { console.error('\nFAILED', e); process.exit(1); });
