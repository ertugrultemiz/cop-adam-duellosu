// Çöp Adam Düellosu - online sunucu
const http = require('http');
const fs = require('fs');
const path = require('path');
const { WebSocketServer } = require('ws');

const PORT = process.env.PORT || 3000;

// ---- Oyun sabitleri ----
const W = 1000, H = 600;      // harita boyutu
const R = 16;                 // karakter vuruş yarıçapı
const MAX_MOVE = 200;         // tur başına en fazla hareket mesafesi
const MAX_HP = 3;
const RESOLVE_MS = 3200;      // animasyon süresi (sonra yeni tur)
const WALLS = [
  { x: 300, y: 110, w: 30, h: 150 },
  { x: 670, y: 340, w: 30, h: 150 },
  { x: 470, y: 270, w: 60, h: 60 },
  { x: 140, y: 440, w: 130, h: 24 },
  { x: 730, y: 136, w: 130, h: 24 },
  { x: 470, y: 60, w: 60, h: 24 },
  { x: 470, y: 516, w: 60, h: 24 },
];
const SPAWNS = [
  { x: 80, y: 80 }, { x: 920, y: 520 }, { x: 920, y: 80 }, { x: 80, y: 520 },
  { x: 500, y: 200 }, { x: 500, y: 400 }, { x: 80, y: 300 }, { x: 920, y: 300 },
];
const COLORS = ['#e6194b', '#3cb44b', '#4363d8', '#f58231', '#911eb4', '#42d4f4', '#f032e6', '#bfef45'];
const MAX_PLAYERS = 8;

// ---- HTTP (statik dosyalar) ----
const server = http.createServer((req, res) => {
  const file = req.url === '/' || req.url.startsWith('/?') ? 'index.html' : null;
  if (!file) { res.writeHead(404); return res.end('404'); }
  fs.readFile(path.join(__dirname, 'public', file), (err, data) => {
    if (err) { res.writeHead(500); return res.end('error'); }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(data);
  });
});

// ---- Yardımcılar ----
const rooms = new Map();
let nextId = 1;

function makeCode() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
  let c;
  do { c = Array.from({ length: 4 }, () => chars[Math.floor(Math.random() * chars.length)]).join(''); }
  while (rooms.has(c));
  return c;
}
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const insideWall = (x, y) => WALLS.some(w => x > w.x - R && x < w.x + w.w + R && y > w.y - R && y < w.y + w.h + R);

// Işın (p + d*t) ile dikdörtgen kesişimi -> t veya null
function rayRect(p, d, w) {
  let tmin = 0, tmax = Infinity;
  for (const [o, dir, lo, hi] of [[p.x, d.x, w.x, w.x + w.w], [p.y, d.y, w.y, w.y + w.h]]) {
    if (Math.abs(dir) < 1e-9) { if (o < lo || o > hi) return null; continue; }
    let t1 = (lo - o) / dir, t2 = (hi - o) / dir;
    if (t1 > t2) [t1, t2] = [t2, t1];
    tmin = Math.max(tmin, t1); tmax = Math.min(tmax, t2);
    if (tmin > tmax) return null;
  }
  return tmin;
}
// Işın ile daire kesişimi -> t veya null
function rayCircle(p, d, c, r) {
  const fx = p.x - c.x, fy = p.y - c.y;
  const b = fx * d.x + fy * d.y;
  const cc = fx * fx + fy * fy - r * r;
  const disc = b * b - cc;
  if (disc < 0) return null;
  const t = -b - Math.sqrt(disc);
  return t >= 0 ? t : null;
}
// Harita kenarına kadar olan t
function rayBounds(p, d) {
  let t = Infinity;
  if (d.x > 0) t = Math.min(t, (W - p.x) / d.x);
  if (d.x < 0) t = Math.min(t, -p.x / d.x);
  if (d.y > 0) t = Math.min(t, (H - p.y) / d.y);
  if (d.y < 0) t = Math.min(t, -p.y / d.y);
  return t;
}

function send(ws, msg) { if (ws.readyState === 1) ws.send(JSON.stringify(msg)); }
function broadcast(room, msg) { for (const p of room.players.values()) send(p.ws, msg); }

function publicState(room) {
  return {
    t: 'state',
    code: room.code,
    phase: room.phase,
    round: room.round,
    hostId: room.hostId,
    planTime: room.planTime,
    remaining: room.phase === 'plan' ? Math.max(0, room.deadline - Date.now()) : 0,
    winnerId: room.winnerId ?? null,
    map: { W, H, R, MAX_MOVE, MAX_HP, walls: WALLS },
    players: [...room.players.values()].map(p => ({
      id: p.id, name: p.name, color: p.color, x: p.x, y: p.y, hp: p.hp,
      alive: p.alive, ready: p.ready, facing: p.facing, wins: p.wins,
    })),
  };
}
const sync = room => broadcast(room, publicState(room));

// ---- Oyun akışı ----
function startGame(room) {
  let i = 0;
  const order = [...room.players.values()].sort(() => Math.random() - 0.5);
  for (const p of order) {
    const s = SPAWNS[i++ % SPAWNS.length];
    Object.assign(p, { x: s.x, y: s.y, hp: MAX_HP, alive: true, facing: s.x < W / 2 ? 0 : Math.PI });
  }
  room.round = 0;
  room.winnerId = null;
  startPlan(room);
}

function startPlan(room) {
  room.round++;
  room.phase = 'plan';
  room.deadline = Date.now() + room.planTime * 1000;
  for (const p of room.players.values()) { p.plan = null; p.ready = false; }
  clearTimeout(room.timer);
  room.timer = setTimeout(() => resolve(room), room.planTime * 1000);
  sync(room);
}

function resolve(room) {
  if (room.phase !== 'plan') return;
  clearTimeout(room.timer);
  room.phase = 'resolve';
  const alive = [...room.players.values()].filter(p => p.alive);

  // 1) Herkes aynı anda hareket eder
  const moves = alive.map(p => {
    const from = { x: p.x, y: p.y };
    if (p.plan && p.plan.move) { p.x = p.plan.move.x; p.y = p.plan.move.y; }
    return { id: p.id, from, to: { x: p.x, y: p.y } };
  });

  // 2) Herkes aynı anda ateş eder (yeni konumlardan)
  const shots = [];
  const damage = new Map();
  for (const p of alive) {
    if (!p.plan || !p.plan.aim) continue;
    const dx = p.plan.aim.x - p.x, dy = p.plan.aim.y - p.y;
    const len = Math.hypot(dx, dy);
    if (len < 1) continue;
    const d = { x: dx / len, y: dy / len };
    p.facing = Math.atan2(d.y, d.x);
    const origin = { x: p.x + d.x * (R + 2), y: p.y + d.y * (R + 2) };
    let best = rayBounds(origin, d), hitId = null;
    for (const w of WALLS) { const t = rayRect(origin, d, w); if (t !== null && t < best) { best = t; hitId = null; } }
    for (const o of alive) {
      if (o === p) continue;
      const t = rayCircle(origin, d, o, R);
      if (t !== null && t < best) { best = t; hitId = o.id; }
    }
    if (hitId !== null) damage.set(hitId, (damage.get(hitId) || 0) + 1);
    shots.push({ id: p.id, from: origin, to: { x: origin.x + d.x * best, y: origin.y + d.y * best }, hitId });
  }

  // 3) Hasar uygula
  for (const [id, dmg] of damage) {
    const p = room.players.get(id);
    if (!p) continue;
    p.hp = Math.max(0, p.hp - dmg);
    if (p.hp === 0) p.alive = false;
  }

  broadcast(room, { t: 'resolve', moves, shots, duration: RESOLVE_MS });

  room.timer = setTimeout(() => afterResolve(room), RESOLVE_MS);
}

function afterResolve(room) {
  const alive = [...room.players.values()].filter(p => p.alive);
  if (alive.length <= 1) {
    room.phase = 'over';
    room.winnerId = alive[0] ? alive[0].id : null;
    if (alive[0]) alive[0].wins++;
    sync(room);
  } else {
    startPlan(room);
  }
}

function checkAllReady(room) {
  const alive = [...room.players.values()].filter(p => p.alive);
  if (room.phase === 'plan' && alive.length && alive.every(p => p.ready)) resolve(room);
}

function leave(player) {
  const room = rooms.get(player.room);
  if (!room) return;
  room.players.delete(player.id);
  if (room.players.size === 0) { clearTimeout(room.timer); rooms.delete(room.code); return; }
  if (room.hostId === player.id) room.hostId = room.players.keys().next().value;
  if (room.phase === 'plan' || room.phase === 'resolve') {
    const alive = [...room.players.values()].filter(p => p.alive);
    if (alive.length <= 1 && room.phase === 'plan') { clearTimeout(room.timer); afterResolve(room); return; }
    if (room.phase === 'plan') checkAllReady(room);
  }
  sync(room);
}

// ---- WebSocket ----
const wss = new WebSocketServer({ server });
wss.on('connection', ws => {
  let player = null;

  ws.on('message', raw => {
    let m;
    try { m = JSON.parse(raw); } catch { return; }
    const room = player && rooms.get(player.room);

    if ((m.t === 'create' || m.t === 'join') && !player) {
      const name = String(m.name || '').trim().slice(0, 14) || 'Oyuncu';
      let r;
      if (m.t === 'create') {
        r = { code: makeCode(), players: new Map(), hostId: null, phase: 'lobby', round: 0, planTime: 10, timer: null };
        rooms.set(r.code, r);
      } else {
        r = rooms.get(String(m.code || '').toUpperCase().trim());
        if (!r) return send(ws, { t: 'error', msg: 'Oda bulunamadı.' });
        if (r.players.size >= MAX_PLAYERS) return send(ws, { t: 'error', msg: 'Oda dolu.' });
      }
      const used = new Set([...r.players.values()].map(p => p.color));
      player = {
        id: nextId++, name, ws, room: r.code, color: COLORS.find(c => !used.has(c)) || COLORS[0],
        x: -100, y: -100, hp: MAX_HP, alive: false, ready: false, plan: null, facing: 0, wins: 0,
      };
      r.players.set(player.id, player);
      if (!r.hostId) r.hostId = player.id;
      send(ws, { t: 'joined', id: player.id, code: r.code });
      // Oyun sürüyorsa izleyici olarak girer, sonraki oyunda katılır
      sync(r);
      return;
    }
    if (!room) return;

    switch (m.t) {
      case 'start':
        if (player.id !== room.hostId || room.phase === 'plan' || room.phase === 'resolve') return;
        if (room.players.size < 2) return send(ws, { t: 'error', msg: 'En az 2 oyuncu gerekli.' });
        room.planTime = clamp(Number(m.planTime) || 10, 3, 30);
        startGame(room);
        break;
      case 'plan': {
        if (room.phase !== 'plan' || !player.alive || player.ready) return;
        const plan = { move: null, aim: null };
        if (m.move && isFinite(m.move.x) && isFinite(m.move.y)) {
          let dx = m.move.x - player.x, dy = m.move.y - player.y;
          const dist = Math.hypot(dx, dy);
          if (dist > MAX_MOVE) { dx *= MAX_MOVE / dist; dy *= MAX_MOVE / dist; }
          const nx = clamp(player.x + dx, R, W - R), ny = clamp(player.y + dy, R, H - R);
          if (!insideWall(nx, ny)) plan.move = { x: nx, y: ny };
        }
        if (m.aim && isFinite(m.aim.x) && isFinite(m.aim.y)) plan.aim = { x: +m.aim.x, y: +m.aim.y };
        player.plan = plan;
        if (m.ready) { player.ready = true; sync(room); checkAllReady(room); }
        break;
      }
      case 'lobby':
        if (player.id === room.hostId && room.phase === 'over') { room.phase = 'lobby'; sync(room); }
        break;
    }
  });

  ws.on('close', () => { if (player) leave(player); });
});

server.listen(PORT, () => console.log(`Sunucu hazır: http://localhost:${PORT}`));
