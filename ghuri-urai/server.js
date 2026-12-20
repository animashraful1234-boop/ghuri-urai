'use strict';
/* ঘুড়ি উড়াই multiplayer server.
   Needs only Node 18 or newer, no packages:  node server.js
   Settings (environment variables): PORT, MAX_PLAYERS, ROUND_SECONDS, BREAK_SECONDS, TOP_FILE, WORKERS, BOTS (computer players for a lone
   person, default 3, 0 = off)

   Rooms hold 10. A new player goes to the fullest room that still has a seat, also in
   the middle of a round. A round runs as soon as a room has 2 players. A person alone in a room gets
   computer players, who give their seats back the moment a second person arrives. The server decides
   every cut, so a changed browser page cannot cheat its way to points. */
const fs = require('fs'), os = require('os'), path = require('path'), cluster = require('cluster'), { open } = require('./gateway.js');

if (cluster.isWorker) {                                        // a connection helper: pass messages both ways, newest position only
  let box = [], at = new Map(), timer = null;
  const flush = () => { timer = null; const b = box.concat([...at.values()]); box = []; at.clear(); if (process.connected) process.send(b); };
  const down = open(+process.env.PORT || 3000, +process.env.GATE, m => { if (m[0] === 'at') at.set(m[1], m); else { if (m[0] === 'bye') at.delete(m[1]); box.push(m); } timer = timer || setTimeout(flush, 6); }, () => process.send('ready'));
  process.on('message', b => b.forEach(down)); process.on('disconnect', () => process.exit());
} else {

const PORT = +process.env.PORT || 3000;
const MAX_PLAYERS = +process.env.MAX_PLAYERS || 2000;
const WORKERS = Math.min(60, +process.env.WORKERS || 0);   // 0 = everything in one process (right for small hosts); on a big machine set WORKERS=4 for 500+ players
const ROUND = +process.env.ROUND_SECONDS || 180;
const BREAK = +process.env.BREAK_SECONDS || 10;
const IDLE = +process.env.IDLE_SECONDS || 90;
const BOTS = process.env.BOTS === undefined ? 3 : +process.env.BOTS || 0;
const ROOM = 10, MIN = 2, HZ = 40, DT = 1 / HZ, SNAP = 2;      // physics 40/s, pictures sent 20/s

// The world. index.html draws the same roofs, so W, H and TOPS must match there.
const W = 1600, H = 900, TOP = 130, FLOOR = H - 235, R = 29, VMAX = 1500;
const TOPS = [96, 140, 112, 158, 120, 144, 100];
const SEATS = Array.from({ length: ROOM }, (_, i) => ({ x: W / ROOM * (i + .45), y: H - TOPS[i % 7] - 30 }));
const ORDER = [2, 7, 4, 0, 9, 5, 1, 8, 3, 6];                   // spread early players apart

const rand = (a, b) => a + Math.random() * (b - a), clamp = (v, a, b) => v < a ? a : v > b ? b : v;

/* ---------- all-time top list, kept in a file ---------- */
const TOP_FILE = process.env.TOP_FILE || path.join(__dirname, 'top.json');
let top = [], saving = null;                                    // [name, best round score, cuts in that round]
try { top = JSON.parse(fs.readFileSync(TOP_FILE, 'utf8')).filter(e => Array.isArray(e) && typeof e[0] === 'string' && e[1] > 0).slice(0, 50); } catch { /* first run */ }
function record(p) {
  if (p.bot || !(p.score > 0)) return;
  const old = top.find(e => e[0] === p.name);
  if (old ? old[1] >= p.score : top.length >= 50 && top[top.length - 1][1] >= p.score) return;
  if (old) { old[1] = p.score; old[2] = p.cuts; } else top.push([p.name, p.score, p.cuts]);
  top.sort((a, b) => b[1] - a[1]); top.length = Math.min(top.length, 50);
  saving = saving || setTimeout(() => { saving = null; fs.writeFile(TOP_FILE, JSON.stringify(top), e => e && console.error('top list not saved:', e.message)); }, 1000);
}

/* ---------- rooms ---------- */
const rooms = new Set(), players = new Set();
let nextRoom = 1, nextThing = 1;
class Room {
  constructor() { this.id = nextRoom++; this.seats = Array(ROOM).fill(null); this.phase = 'wait'; this.left = 0; this.falls = []; this.gifts = []; this.giftT = 6; this.events = []; this.touch = []; rooms.add(this); }
  get list() { return this.seats.filter(Boolean); }
  get size() { let n = 0; for (const p of this.seats) if (p) n++; return n; }
  get humans() { let n = 0; for (const p of this.seats) if (p && !p.bot) n++; return n; }
}
function bestRoom(need = 1, not = null) {
  let best = null, size = -1;
  for (const r of rooms) { const n = r.humans; if (r !== not && n > size && n + need <= ROOM) { best = r; size = n; } }
  return best;
}
const BOTNAMES = ['রাজু', 'সুমি', 'তুহিন', 'মিম', 'বাবু', 'নাজমুল', 'পপি', 'শাকিল', 'রিমা', 'জুয়েল'];
function enter(p, r) {
  if (!p.bot && r.size >= ROOM) dropBot(r);                      // a person always gets a seat, from a computer if need be
  const seat = ORDER.find(i => !r.seats[i]);
  Object.assign(p, { room: r, seat, score: 0, cuts: 0, combo: 0, comboT: 0 }); r.seats[seat] = p; rise(p, 2);
  r.roster = true; r.events.push(['in', seat]);
  if (p.bot) return;
  say([p], { t: 'room', id: r.id, you: seat, round: ROUND });
  balance(r);
  if (r.phase === 'wait' && r.size >= MIN) start(r);
}
function leave(p) {
  const r = p.room; if (!r) return; if (r.phase === 'play') record(p);
  r.seats[p.seat] = null; p.room = null; r.roster = true;
  if (!r.humans) { for (const b of r.list) b.room = null; rooms.delete(r); return; }   // computers never keep a room alive
  balance(r); if (r.size < MIN && r.phase === 'play') r.phase = 'wait';
}
// computer players: exactly BOTS of them while one person is alone, none once two people share the room
function balance(r) {
  const h = r.humans, want = h === 1 ? BOTS : 0; let bots = r.size - h;
  while (bots > want && dropBot(r)) bots--;
  while (bots < want && r.size < ROOM) { addBot(r); bots++; }
}
function dropBot(r) { const b = r.list.find(p => p.bot); if (!b) return false; r.seats[b.seat] = null; b.room = null; r.roster = true; return true; }
function addBot(r) {
  const used = new Set(r.list.map(p => p.name)); let name;
  for (let i = 0; i < 30; i++) { name = 'বট ' + BOTNAMES[Math.random() * BOTNAMES.length | 0]; if (!used.has(name)) break; }
  enter({ bot: true, id: -1, name, skill: rand(.55, 1), ph: rand(0, 9), foe: null, foeT: 0 }, r);
}
// where a computer player steers: sweep its kite across a rival's string, run for the sky when thread is nearly gone
function think(r, p) {
  const a = SEATS[p.seat]; p.ph += DT;
  if (r.phase !== 'play') { p.tx = a.x + Math.sin(p.ph * .7) * 260; p.ty = 330 + Math.sin(p.ph * 1.3) * 70; return; }
  if (!p.foe || (p.foeT -= DT) <= 0 || p.foe.room !== r || p.foe.dead > 0) {
    const c = r.list.filter(q => q !== p && q.dead <= 0); p.foe = c.length ? c[Math.random() * c.length | 0] : null; p.foeT = rand(4, 9);
  }
  const f = p.foe; if (!f) return;
  if (p.hp < 30) { p.tx = clamp(p.x + (p.x - f.x) * 2, 28, W - 28); p.ty = TOP + 40; return; }
  const w = 3.6 + p.skill * 3, amp = 100 + p.skill * 70;
  p.tx = clamp(f.x + Math.sin(p.ph * w) * amp, 28, W - 28); p.ty = clamp(f.y + 70 + Math.cos(p.ph * w * 1.3) * amp * .45, TOP, FLOOR);
}
function rise(p, safe) { const a = SEATS[p.seat]; Object.assign(p, { x: a.x, y: FLOOR - 60, vx: 0, vy: 0, sp: 0, tx: a.x, ty: 400, hp: 100, gold: 0, dead: 0, safe, calm: 0 }); }
function start(r) {
  r.phase = 'play'; r.left = ROUND; r.falls = []; r.gifts = []; r.giftT = 6;
  for (const p of r.list) { Object.assign(p, { score: 0, cuts: 0, combo: 0, comboT: 0 }); rise(p, 2); }
  r.events.push(['go']);
}
function finish(r) { r.phase = 'over'; r.left = BREAK; r.list.forEach(record); r.events.push(['over']); }
function moveAll(r, to) { for (const p of r.list.filter(q => !q.bot)) { leave(p); enter(p, to); } }

/* ---------- string geometry ---------- */
const N = 10;
function line(p) {
  const a = SEATS[p.seat], l = p.line || (p.line = new Float64Array((N + 1) * 2));
  const mx = (a.x + p.x) / 2 - p.vx * .03, my = (a.y + p.y) / 2 + Math.hypot(p.x - a.x, p.y - a.y) * .09;
  let x0 = 1e9, x1 = -1e9;
  for (let i = 0; i <= N; i++) { const t = i / N, u = 1 - t, x = u * u * a.x + 2 * u * t * mx + t * t * p.x; l[i * 2] = x; l[i * 2 + 1] = u * u * a.y + 2 * u * t * my + t * t * p.y; if (x < x0) x0 = x; if (x > x1) x1 = x; }
  p.x0 = x0; p.x1 = x1;
}
function meet(p, q) {
  if (p.x1 < q.x0 || q.x1 < p.x0) return null;
  const a = p.line, b = q.line;
  for (let i = 0; i < N * 2; i += 2) for (let j = 0; j < N * 2; j += 2) {
    const rx = a[i + 2] - a[i], ry = a[i + 3] - a[i + 1], sx = b[j + 2] - b[j], sy = b[j + 3] - b[j + 1], k = rx * sy - ry * sx; if (!k) continue;
    const dx = b[j] - a[i], dy = b[j + 1] - a[i + 1], t = (dx * sy - dy * sx) / k, u = (dx * ry - dy * rx) / k;
    if (t >= 0 && t <= 1 && u >= 0 && u <= 1) return [a[i] + rx * t, a[i + 1] + ry * t];
  }
  return null;
}
// how fast `me` loses thread to `foe`: the faster hand wins, two still strings wear slowly
const wear = (me, foe) => me.gold > 0 ? 0 : foe.gold > 0 ? 170 : 3 + clamp((foe.sp - me.sp * .5 - 100) / 300, 0, 1.6) * 42;

/* ---------- one step of one room ---------- */
function cut(r, v, k) {
  v.dead = 3; v.combo = 0; v.gold = 0;
  k.cuts++; k.combo++; k.comboT = 8; const m = Math.min(k.combo, 5), pts = 100 * m; k.score += pts; k.hp = Math.min(100, k.hp + 15);
  r.events.push(['cut', k.seat, v.seat, v.x | 0, v.y | 0, pts, m]);
  r.falls.push({ id: nextThing++, seat: v.seat, owner: v, x: v.x, y: v.y, t: 0, vx: clamp(v.vx * .3, -90, 90), vy: -50, q: rand(0, 6) });
}
function step(r) {
  const ps = r.list, play = r.phase === 'play', A = Math.exp(-13 * DT), B = 1 - Math.exp(-7 * DT);
  for (const p of ps) {
    if (p.dead > 0) { if ((p.dead -= DT) <= 0) rise(p, 2); continue; }
    if (p.safe > 0) p.safe -= DT; if (p.gold > 0) p.gold -= DT;
    if (p.comboT > 0 && (p.comboT -= DT) <= 0) p.combo = 0;
    if (p.bot) think(r, p);
    p.vx = (p.vx + (p.tx - p.x) * 95 * DT) * A; p.vy = (p.vy + (p.ty - p.y) * 95 * DT) * A;
    const v = Math.hypot(p.vx, p.vy); if (v > VMAX) { p.vx *= VMAX / v; p.vy *= VMAX / v; }
    p.x = clamp(p.x + p.vx * DT, 28, W - 28); p.y = clamp(p.y + p.vy * DT, TOP, FLOOR); p.sp += (Math.min(v, VMAX) - p.sp) * B;
    p.calm += DT; if (p.calm > 3) p.hp = Math.min(100, p.hp + 7 * DT);
    line(p); p.hurt = 0; p.by = null;
  }
  r.touch = [];
  if (play) {
    for (let i = 0; i < ps.length; i++) for (let j = i + 1; j < ps.length; j++) {
      const a = ps[i], b = ps[j]; if (a.dead > 0 || b.dead > 0 || a.safe > 0 || b.safe > 0) continue;
      const at = meet(a, b); if (!at) continue;
      const wa = wear(a, b), wb = wear(b, a); a.calm = b.calm = 0;
      a.hurt += wa; b.hurt += wb; if (!a.by || wa > a.most) { a.by = b; a.most = wa; } if (!b.by || wb > b.most) { b.by = a; b.most = wb; }
      r.touch.push([a.seat, b.seat, at[0] | 0, at[1] | 0, wa < wb ? 1 : 0]);
    }
    for (const p of ps) if (p.dead <= 0 && p.by) p.hp -= Math.min(p.hurt, 170) * DT;
    for (const p of ps) if (p.dead <= 0 && p.hp <= 0 && p.by) cut(r, p, p.by);
    if ((r.giftT -= DT) < 0 && r.gifts.length < 4) { const g = Math.random() < .4; r.gifts.push({ id: nextThing++, gold: g ? 1 : 0, x: rand(W * .08, W * .92), y: g ? H - 200 : 80, vx: rand(-16, 16), vy: g ? -62 : 48 }); r.giftT = rand(5, 10); }
  }
  for (const k of r.gifts) {
    k.x += k.vx * DT; k.y += k.vy * DT; if (k.y < -40 || k.y > H - 160) k.gone = true;
    for (const p of ps) if (!k.gone && p.dead <= 0 && Math.hypot(p.x - k.x, p.y - k.y) < R + 30) { k.gone = true; if (k.gold) p.gold = 6; else p.hp = Math.min(100, p.hp + 35); r.events.push(['gift', p.seat, k.gold, k.x | 0, k.y | 0]); }
  }
  for (const k of r.falls) {
    k.t += DT; k.vy = Math.min(k.vy + 120 * DT, 78); k.x += (k.vx + Math.sin(k.t * 2.6 + k.q) * 95) * DT; k.y += k.vy * DT; if (k.y > H + 40) k.gone = true;
    if (k.t > .45) for (const p of ps) if (!k.gone && p !== k.owner && p.dead <= 0 && Math.hypot(p.x - k.x, p.y - k.y) < R * 2 + 4) { k.gone = true; p.score += 50; p.hp = Math.min(100, p.hp + 8); r.events.push(['loot', p.seat, k.x | 0, k.y | 0]); }
  }
  if (r.gifts.some(k => k.gone)) r.gifts = r.gifts.filter(k => !k.gone);
  if (r.falls.some(k => k.gone)) r.falls = r.falls.filter(k => !k.gone);
  if (r.phase !== 'wait' && (r.left -= DT) <= 0) {
    if (play) finish(r);
    else {
      const to = r.humans <= 5 && bestRoom(r.humans, r);         // join small rooms together between rounds
      if (to) moveAll(r, to); else if (r.size >= MIN) start(r); else r.phase = 'wait';
    }
  }
}
function send(r, ms) {
  const ps = r.list;
  if (r.roster) { r.roster = false; say(ps, { t: 'who', list: ps.map(p => [p.seat, p.name, p.bot ? 1 : 0]) }); }
  const m = {
    t: 's', m: ms, h: r.phase, l: Math.ceil(r.left),
    p: r.list.map(p => [p.seat, p.x | 0, p.y | 0, Math.max(0, Math.ceil(p.hp)), (p.dead > 0 ? 1 : 0) | (p.safe > 0 ? 2 : 0) | (p.gold > 0 ? 4 : 0), p.score, p.cuts]),
    g: r.gifts.map(k => [k.id, k.gold, k.x | 0, k.y | 0]), f: r.falls.map(k => [k.id, k.seat, k.x | 0, k.y | 0]), c: r.touch, e: r.events
  };
  say(ps, m, !r.events.length); r.events = [];
}

/* ---------- clock ---------- */
const stats = { worst: 0, steps: 0, busy: 0, since: Date.now(), stepMs: 0, worstMs: 0 };
let due = performance.now(), count = 0;
function clock() {
  const now = performance.now(); if (now - due > 500) due = now;
  while (due <= now) {
    due += 1000 / HZ; count++; const a = performance.now();
    for (const r of [...rooms]) if (rooms.has(r)) { step(r); if (rooms.has(r) && (count + r.id) % SNAP === 0) send(r, Math.round(now)); }
    const ms = performance.now() - a; stats.steps++; stats.busy += ms; if (ms > stats.worst) stats.worst = ms;
  }
  deliver();
  setTimeout(clock, Math.max(1, due - performance.now()));
}
setInterval(() => {
  for (const p of [...players]) if (Date.now() - p.moved > IDLE * 1000) { say([p], { t: 'idle' }); order(p.id % 64, ['end', p.id]); p.moved = Date.now(); }
}, 1000);

/* ---------- players and their connections ---------- */
const gates = [];                                              // one entry per gateway: {send, box}
const people = new Map();
const order = (gate, m) => gates[gate]?.box.push(m);
function say(ps, o, canSkip = false) {
  const by = new Map(), text = JSON.stringify(o);
  for (const p of ps) { if (p.bot) continue; const g = p.id % 64; if (by.has(g)) by.get(g).push(p.id); else by.set(g, [p.id]); }
  for (const [g, ids] of by) order(g, ['say', ids, text, canSkip]);
}
function deliver() { for (const g of gates) if (g && g.box.length) { const b = g.box; g.box = []; g.send(b); } }
function goodbye(p) { leave(p); people.delete(p.id); players.delete(p); }
function heard(m) {
  const [what, id, x, y] = m, p = people.get(id);
  if (what === 'join' && !p) {
    if (players.size >= MAX_PLAYERS) { say([{ id }], { t: 'full' }); return order(id % 64, ['end', id]); }
    const q = { id, name: x, room: null, moved: Date.now() }; people.set(id, q); players.add(q); enter(q, bestRoom() || new Room());
  } else if (what === 'at' && p) {
    const nx = clamp(x, 28, W - 28), ny = clamp(y, TOP, FLOOR); if (nx !== p.tx || ny !== p.ty) p.moved = Date.now(); p.tx = nx; p.ty = ny;
  } else if (what === 'bye' && p) goodbye(p);
}
setInterval(() => {                                            // what /top and /health show
  if (Date.now() - stats.since > 5000) { Object.assign(stats, { stepMs: stats.busy / (stats.steps || 1), worstMs: stats.worst, worst: 0, steps: 0, busy: 0, since: Date.now() }); }
  const health = { players: players.size, rooms: rooms.size, bots: [...rooms].reduce((n, r) => n + r.size - r.humans, 0), sizes: [...rooms].map(r => r.size), stepMs: +stats.stepMs.toFixed(2), worstMs: +stats.worstMs.toFixed(1), memoryMb: process.memoryUsage().rss >> 20, gateways: gates.length };
  for (const g of gates) g?.box.push(['info', { top: top.slice(0, 10), health }]);
}, 250);

/* ---------- start ---------- */
const hello = () => { console.log('Ghuri Urai cholche: http://localhost:' + PORT); clock(); };
if (!WORKERS) {
  const down = open(PORT, 0, heard, hello); gates[0] = { box: [], send: b => b.forEach(down) };
} else {
  let up = 0;
  const hire = n => {
    const w = cluster.fork({ GATE: n });
    gates[n] = { box: [], send: b => { if (w.isConnected()) w.send(b); } };
    w.on('message', b => { if (b === 'ready') { if (++up === WORKERS) hello(); } else b.forEach(heard); });
    w.on('exit', () => { for (const p of [...players]) if (p.id % 64 === n) goodbye(p); setTimeout(hire, 1000, n); });
  };
  for (let n = 0; n < WORKERS; n++) hire(n);
}
}
