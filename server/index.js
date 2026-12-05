'use strict';
// Rigor Mortis co-op: lobby + relay server.
//
// Deliberately dumb: it owns lobbies and shovels bytes. The authoritative
// simulation runs in the host player's browser (pid 0), which streams
// snapshots to guests and receives their inputs. If this process is down the
// game still loads from GitHub Pages / the service worker cache and plays
// single player.

const http = require('http');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { WebSocketServer } = require('ws');
const { Rooms, MAX_PLAYERS } = require('./rooms.js');
const { iceConfig, STUN } = require('./ice.js');

// server/.env, if it is there: KEY=value a line, # for comments. It holds the
// TURN credentials, so it is kept out of git and never logged.
try {
  for (const line of fs.readFileSync(path.join(__dirname, '.env'), 'utf8').split(/\r?\n/)) {
    const m = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line);
    if (!m || line.trim().startsWith('#')) continue;
    if (process.env[m[1]] === undefined) process.env[m[1]] = m[2].trim().replace(/^["']|["']$/g, '');
  }
  console.log('[env] read server/.env');
} catch (e) { /* no .env is the normal case */ }

const PORT = +(process.env.PORT || 3010);
const HOST = process.env.BIND || '';                 // '' = every interface, IPv4 and IPv6
const ROOT = path.resolve(__dirname, '..');          // the game itself, served as a mirror
const PROTO = 1;                                     // wire protocol version
const MAX_MSG = 96 * 1024;
const MSG_BUDGET = 400;                              // messages per second per connection
const PING_EVERY = 10;                               // seconds between keepalive pings
const PING_MISS = 4;                                 // give up after this many silent pings

const t0 = Date.now();
const log = (...a) => console.log(new Date().toISOString(), ...a);
const rooms = new Rooms(log);

// ---------------------------------------------------------------- static files
const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json', '.png': 'image/png', '.jpg': 'image/jpeg',
  '.svg': 'image/svg+xml', '.ico': 'image/x-icon', '.woff2': 'font/woff2', '.md': 'text/plain; charset=utf-8',
};
const SERVE_OK = new Set(Object.keys(MIME));

function sendJSON(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'access-control-allow-origin': '*',
    'cache-control': 'no-store',
  });
  res.end(body);
}

function serveFile(req, res, urlPath) {
  let rel = decodeURIComponent(urlPath.split('?')[0]);
  if (rel === '/' || rel === '') rel = '/index.html';
  const full = path.resolve(ROOT, '.' + rel);
  if (!full.startsWith(ROOT + path.sep) && full !== ROOT) { res.writeHead(403).end('no'); return; }
  const ext = path.extname(full).toLowerCase();
  if (!SERVE_OK.has(ext)) { res.writeHead(404).end('not found'); return; }
  if (full.startsWith(path.join(ROOT, 'server'))) { res.writeHead(404).end('not found'); return; }
  fs.stat(full, (err, st) => {
    if (err || !st.isFile()) { res.writeHead(404).end('not found'); return; }
    const noCache = ext === '.html' || rel.endsWith('sw.js') || rel.endsWith('mp.js') || rel.endsWith('voice.js');
    res.writeHead(200, {
      'content-type': MIME[ext],
      'content-length': st.size,
      'cache-control': noCache ? 'no-cache' : 'public, max-age=3600',
      'access-control-allow-origin': '*',
    });
    fs.createReadStream(full).pipe(res);
  });
}

const server = http.createServer((req, res) => {
  const u = req.url || '/';
  if (req.method === 'OPTIONS') {
    res.writeHead(204, { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*' });
    res.end();
    return;
  }
  if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405).end('method'); return; }
  if (u === '/health' || u.startsWith('/health?')) {
    return sendJSON(res, 200, Object.assign({ ok: true, proto: PROTO, up: Math.round((Date.now() - t0) / 1000) }, rooms.stats()));
  }
  if (u === '/api/lobbies' || u.startsWith('/api/lobbies?')) {
    return sendJSON(res, 200, { ok: true, proto: PROTO, max: MAX_PLAYERS, lobbies: rooms.publicList() });
  }
  if (u === '/api/ice' || u.startsWith('/api/ice?')) {
    return iceConfig()
      .then(c => sendJSON(res, 200, c))
      .catch(() => sendJSON(res, 200, { ok: true, turn: false, ttl: 300, iceServers: [{ urls: STUN }] }));
  }
  serveFile(req, res, u);
});

// ---------------------------------------------------------------- websockets
const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_MSG, perMessageDeflate: false });

server.on('upgrade', (req, socket, head) => {
  const p = (req.url || '').split('?')[0];
  if (p !== '/ws') { socket.destroy(); return; }
  wss.handleUpgrade(req, socket, head, ws => wss.emit('connection', ws, req));
});

let nextConnId = 1;

class Conn {
  constructor(ws, req) {
    this.ws = ws;
    this.id = nextConnId++;
    this.ip = (req.headers['cf-connecting-ip'] || req.socket.remoteAddress || '').toString();
    this.name = 'Rider';
    this.char = 'gunslinger';
    this.ready = false;
    this.pid = -1;
    this.room = null;
    this.rtt = 0;
    this.hello = false;
    this.cid = '';                                   // stable per-device id, so a rejoin finds its seat
    this.budget = MSG_BUDGET;
    this.alive = true;
    this.misses = 0;
    // Lets a dropped player reclaim their seat: phones kill the socket as soon
    // as you switch apps, and the lobby code has to keep working.
    this.sess = crypto.randomBytes(9).toString('base64url');
  }
  sendText(s) {
    if (this.ws.readyState !== 1) return;
    try { this.ws.send(typeof s === 'string' ? s : JSON.stringify(s)); } catch (e) {}
  }
  sendBin(buf) {
    if (this.ws.readyState !== 1) return;
    try { this.ws.send(buf, { binary: true }); } catch (e) {}
  }
  err(code, msg) { this.sendText({ t: 'err', code: code, msg: msg }); }
}

const conns = new Set();

function cleanName(n) {
  return String(n || '').replace(/[\u0000-\u001f<>]/g, '').trim().slice(0, 16) || 'Rider';
}

wss.on('connection', (ws, req) => {
  const c = new Conn(ws, req);
  conns.add(c);

  ws.on('message', (data, isBinary) => {
    if (c.budget-- <= 0) return;                     // refilled by the ticker
    if (isBinary) return onBinary(c, data);
    let m;
    try { m = JSON.parse(data.toString()); } catch (e) { return; }
    if (!m || typeof m.t !== 'string') return;
    onText(c, m);
  });

  ws.on('pong', () => { c.alive = true; });
  ws.on('close', () => { rooms.drop(c, true); conns.delete(c); });
  ws.on('error', () => { try { ws.close(); } catch (e) {} });
});

function onText(c, m) {
  switch (m.t) {
    case 'hello': {
      c.name = cleanName(m.name);
      c.char = String(m.char || 'gunslinger').slice(0, 24);
      if (m.cid) c.cid = String(m.cid).replace(/[^A-Za-z0-9_-]/g, '').slice(0, 40);
      c.hello = true;
      c.sendText({ t: 'welcome', proto: PROTO, max: MAX_PLAYERS, name: c.name, sess: c.sess });
      return;
    }
    case 'ping': return c.sendText({ t: 'pong', s: m.s });
    case 'rtt': { c.rtt = Math.max(0, Math.min(5000, m.ms | 0)); return; }
    case 'list': return c.sendText({ t: 'lobbies', lobbies: rooms.publicList(c) });

    case 'create': {
      if (c.room) rooms.drop(c);
      const r = rooms.create(c, { map: m.map, public: m.public, name: m.name || (c.name + ' posse') });
      if (r.err) return c.err(r.err, r.msg);
      c.ready = true;
      c.sendText({ t: 'room', code: r.room.code, you: 0, host: true });
      c.sendText(r.room.lobbyState());
      return;
    }
    case 'join': {
      if (c.room) rooms.drop(c);
      const r = rooms.join(c, m.code, { any: !!m.any });
      if (r.err) return c.err(r.err, r.msg);
      const room = r.room;
      if (!r.back) c.char = String(m.char || c.char).slice(0, 24);
      c.sendText({
        t: 'room', code: room.code, you: c.pid, host: c.pid === room.hostPid,
        phase: room.phase, map: room.map, back: !!r.back,
        seed: room.phase === 'run' ? room.seed : undefined,
      });
      room.broadcast(room.lobbyState());
      if (room.host && room.host !== c) {
        room.host.sendText({ t: 'joined', pid: c.pid, name: c.name, char: c.char, late: room.phase === 'run', back: !!r.back });
      }
      return;
    }
    case 'leave': { rooms.drop(c); c.sendText({ t: 'leftok' }); return; }
    case 'resume': {                                 // came back from a dead socket
      const r = rooms.resume(c, m.code, m.pid, m.sess);
      if (r.err) return c.err(r.err, r.msg);
      const room = r.room;
      c.sendText({
        t: 'room', code: room.code, you: c.pid, host: c.pid === room.hostPid,
        phase: room.phase, map: room.map, resumed: true, back: true,
        seed: room.phase === 'run' ? room.seed : undefined,
      });
      if (room.host && room.host !== c) {
        room.host.sendText({ t: 'joined', pid: c.pid, name: c.name, char: c.char, back: true, late: room.phase === 'run' });
      }
      return;
    }

    case 'me': {
      if (m.name !== undefined) c.name = cleanName(m.name);
      if (m.char !== undefined) c.char = String(m.char).slice(0, 24);
      if (m.ready !== undefined) c.ready = !!m.ready;
      if (m.vote !== undefined) c.vote = typeof m.vote === 'number' ? m.vote | 0 : -1;
      if (!c.room) return;                           // name noted; nothing to broadcast yet
      c.room.touched = Date.now();
      c.room.broadcast(c.room.lobbyState());
      return;
    }
    case 'setup': {                                  // host changes map / lobby settings
      const room = c.room;
      if (!room || c.pid !== room.hostPid) return;
      if (typeof m.map === 'number') room.map = m.map | 0;
      if (m.public !== undefined) room.public = !!m.public;
      room.touched = Date.now();
      room.broadcast(room.lobbyState());
      return;
    }
    case 'kick': {
      const room = c.room;
      if (!room || c.pid !== room.hostPid) return;
      const pid = m.pid | 0;
      if (pid === room.hostPid) return;
      const v = room.players.get(pid);
      if (v) { v.sendText({ t: 'kicked' }); rooms.drop(v); return; }
      if (room.away.has(pid)) {                       // give a held seat back to the lobby
        room.away.delete(pid);
        room.broadcast({ t: 'left', pid: pid });
        room.broadcast(room.lobbyState());
      }
      return;
    }
    case 'start': {                                  // host kicks off the run
      const room = c.room;
      if (!room || c.pid !== room.hostPid) return;
      for (const seat of [...room.away.keys()]) {
        room.away.delete(seat);
        room.broadcast({ t: 'left', pid: seat });
      }
      room.phase = 'run';
      room.seed = (m.seed | 0) || ((Math.random() * 0x7fffffff) | 0);
      room.map = typeof m.map === 'number' ? m.map | 0 : room.map;
      room.touched = Date.now();
      room.broadcast({ t: 'start', seed: room.seed, map: room.map, players: room.list(), at: Date.now() });
      log('room ' + room.code + ': run started, map ' + room.map + ', ' + room.players.size + 'p');
      return;
    }
    case 'endrun': {
      const room = c.room;
      if (!room || c.pid !== room.hostPid) return;
      room.phase = 'lobby';
      room.touched = Date.now();
      rooms.runOver(room);
      room.broadcast({ t: 'runover', d: m.d || null });
      room.broadcast(room.lobbyState());
      return;
    }
    case 'ev': {                                     // generic in-run JSON event
      const room = c.room;
      if (!room) return;
      room.touched = Date.now();
      const out = { t: 'ev', from: c.pid, d: m.d };
      if (m.to === undefined || m.to === 'all') {
        room.broadcast(out, c.pid);
      } else if (m.to === 'host') {
        if (room.host) room.host.sendText(out);
      } else {
        const v = room.players.get(m.to | 0);
        if (v) v.sendText(out);
      }
      return;
    }
  }
}

// Binary hot path. First byte is the channel:
//   1 INPUT     guest -> host        forwarded as [1, pid, ...]
//   2 SNAP      host  -> all guests  forwarded as [2, ...]
//   3 SNAP_ONE  host  -> one guest   [3, pid, ...] forwarded as [2, ...]
//   4 HOSTEV    host  -> all guests  forwarded as [4, ...]
//   5 GUESTEV   guest -> host        forwarded as [5, pid, ...]
function onBinary(c, data) {
  const room = c.room;
  if (!room || data.length < 1) return;
  const buf = Buffer.isBuffer(data) ? data : Buffer.from(data);
  const kind = buf[0];
  const isHost = c.pid === room.hostPid;
  if (kind === 1 || kind === 5) {
    if (isHost) return;
    const host = room.host;
    if (!host) return;
    const out = Buffer.allocUnsafe(buf.length + 1);
    out[0] = kind; out[1] = c.pid;
    buf.copy(out, 2, 1);
    host.sendBin(out);
    if (kind === 1) room.touched = Date.now();
    return;
  }
  if (!isHost) return;
  if (kind === 2 || kind === 4) {
    room.broadcastBin(buf, c.pid);
    room.touched = Date.now();
    return;
  }
  if (kind === 3) {
    if (buf.length < 2) return;
    const v = room.players.get(buf[1]);
    if (!v) return;
    const out = Buffer.allocUnsafe(buf.length - 1);
    out[0] = 2;
    buf.copy(out, 1, 2);
    // a guest on a slow link: drop this snapshot rather than queue it, the next one is fresher
    if (v.ws.bufferedAmount > 64 * 1024) return;
    v.sendBin(out);
    room.touched = Date.now();
  }
}

const ticker = setInterval(() => {
  for (const c of conns) c.budget = MSG_BUDGET;
}, 1000);
if (ticker.unref) ticker.unref();

// Keepalive. Deliberately slack: a backgrounded phone tab stops answering for
// a while and must not be torn down for it -- the room is only given up after
// PING_EVERY * PING_MISS seconds of real silence, and even then the seat is
// held for the grace period in rooms.js.
const pinger = setInterval(() => {
  for (const c of conns) {
    if (c.ws.readyState !== 1) continue;
    if (c.alive) { c.alive = false; c.misses = 0; }
    else if (++c.misses >= PING_MISS) { try { c.ws.terminate(); } catch (e) {} continue; }
    try { c.ws.ping(); } catch (e) {}
  }
}, PING_EVERY * 1000);
if (pinger.unref) pinger.unref();

const listenArgs = HOST ? [PORT, HOST] : [PORT];
server.listen(...listenArgs, () => {
  log('rigor-mortis co-op server on http://' + (HOST || 'localhost') + ':' + PORT + '  (ws /ws, proto ' + PROTO + ')');
  log('serving game mirror from ' + ROOT);
});

process.on('SIGINT', () => { log('shutting down'); process.exit(0); });
process.on('SIGTERM', () => { log('shutting down'); process.exit(0); });
