'use strict';
// Room / lobby bookkeeping for Rigor Mortis co-op.
// The server is a dumb relay: it never simulates the game. One player's
// browser (the host, pid 0) owns the simulation and streams snapshots.

const CODE_ALPHABET = 'ACDEFGHJKLMNPQRTUVWXY349'; // no I/O/0/1/S/5/B/8/2/Z
const MAX_PLAYERS = 4;
const ROOM_IDLE_MS = 45 * 60 * 1000;
const MAX_ROOMS = 200;
// How long a seat is held for somebody whose socket dropped. Phones kill the
// socket the moment you switch apps to share the code, so the lobby has to
// outlive the connection or the code you just shared is already dead.
const GRACE_MS = 3 * 60 * 1000;

function makeCode(rooms) {
  for (let tries = 0; tries < 400; tries++) {
    let c = '';
    for (let i = 0; i < 4; i++) c += CODE_ALPHABET[(Math.random() * CODE_ALPHABET.length) | 0];
    if (!rooms.has(c)) return c;
  }
  return null;
}

class Room {
  constructor(code, opts) {
    this.code = code;
    this.players = new Map(); // pid -> live connection
    this.away = new Map();    // pid -> parked seat, waiting out GRACE_MS
    this.map = typeof opts.map === 'number' ? opts.map : 0;
    this.name = (opts.name || '').slice(0, 24);
    this.public = !!opts.public;
    this.phase = 'lobby'; // lobby | run
    this.seed = 0;
    this.created = Date.now();
    this.touched = Date.now();
    this.hostPid = 0;
  }
  get host() { return this.players.get(this.hostPid) || null; }
  freePid() {
    for (let i = 0; i < MAX_PLAYERS; i++) if (!this.players.has(i) && !this.away.has(i)) return i;
    return -1;
  }
  get seats() { return this.players.size + this.away.size; }
  get hostAway() { return this.away.has(this.hostPid); }
  // Hold somebody's seat instead of dropping them: same pid, same name, same
  // loadout when they come back.
  park(conn) {
    this.away.set(conn.pid, {
      pid: conn.pid, name: conn.name, char: conn.char, ready: !!conn.ready, vote: conn.vote,
      sess: conn.sess, cid: conn.cid, at: Date.now(), run: this.phase === 'run',
    });
    this.players.delete(conn.pid);
    this.touched = Date.now();
  }
  // The seat this device already owns here, if any.
  seatOf(conn) {
    if (!conn.cid) return null;
    for (const s of this.away.values()) if (s.cid === conn.cid) return s;
    return null;
  }
  unpark(conn, pid, sess) {
    const seat = this.away.get(pid);
    const mine = seat && conn.cid && seat.cid === conn.cid;
    if (!seat || (!mine && (!sess || seat.sess !== sess))) return false;
    if (this.players.has(pid)) return false;
    this.away.delete(pid);
    conn.name = seat.name;
    conn.char = seat.char;
    conn.ready = seat.ready;
    conn.vote = seat.vote;
    this.add(conn, pid);
    return true;
  }
  add(conn, pid) {
    conn.pid = pid;
    conn.room = this;
    this.players.set(pid, conn);
    this.touched = Date.now();
  }
  remove(pid) {
    this.players.delete(pid);
    this.touched = Date.now();
  }
  // -1 is no vote yet. The host does not vote separately: the map they have
  // chosen is their say in it, so the tally always shows where they stand.
  voteOf(p) { return p.pid === this.hostPid ? this.map : (typeof p.vote === 'number' ? p.vote : -1); }
  list() {
    const rows = [...this.players.values()].map(c => ({
      pid: c.pid, name: c.name, char: c.char, ready: !!c.ready, host: c.pid === this.hostPid, rtt: c.rtt | 0,
      vote: this.voteOf(c),
    }));
    for (const s of this.away.values()) {
      rows.push({ pid: s.pid, name: s.name, char: s.char, ready: s.ready, host: s.pid === this.hostPid, rtt: 0, away: true,
        vote: this.voteOf(s) });
    }
    return rows.sort((a, b) => a.pid - b.pid);
  }
  info() {
    return {
      code: this.code, name: this.name, map: this.map, phase: this.phase,
      players: this.seats, max: MAX_PLAYERS, hostAway: this.hostAway,
      host: this.host ? this.host.name : '', age: Date.now() - this.created,
    };
  }
  lobbyState() {
    return { t: 'lobby', code: this.code, map: this.map, phase: this.phase, host: this.hostPid, players: this.list(), max: MAX_PLAYERS, pub: this.public };
  }
  broadcast(msg, exceptPid) {
    const s = typeof msg === 'string' ? msg : JSON.stringify(msg);
    for (const c of this.players.values()) {
      if (exceptPid !== undefined && c.pid === exceptPid) continue;
      c.sendText(s);
    }
  }
  broadcastBin(buf, exceptPid) {
    for (const c of this.players.values()) {
      if (exceptPid !== undefined && c.pid === exceptPid) continue;
      c.sendBin(buf);
    }
  }
}

class Rooms {
  constructor(log) {
    this.rooms = new Map();
    this.log = log || (() => {});
    this.gcTimer = setInterval(() => this.gc(), 5 * 1000);
    if (this.gcTimer.unref) this.gcTimer.unref();
  }
  create(conn, opts) {
    if (this.rooms.size >= MAX_ROOMS) return { err: 'full', msg: 'Server is at capacity' };
    const code = makeCode(this.rooms);
    if (!code) return { err: 'full', msg: 'No free lobby codes' };
    const room = new Room(code, opts || {});
    this.rooms.set(code, room);
    room.add(conn, 0);
    this.log(`room ${code} created by ${conn.name}`);
    return { room };
  }
  // Pick the posse a "join any" request should land in: open, public, still in
  // the lobby, host actually present. Fullest first so posses fill up instead
  // of everyone sitting alone.
  pickOpen() {
    let best = null;
    for (const r of this.rooms.values()) {
      if (!r.public || r.phase !== 'lobby' || r.hostAway) continue;
      if (r.seats >= MAX_PLAYERS) continue;
      if (!best || r.seats > best.seats || (r.seats === best.seats && r.created < best.created)) best = r;
    }
    return best;
  }
  join(conn, code, opts) {
    let room;
    if (opts && opts.any) {
      room = this.pickOpen();
      if (!room) return { err: 'none', msg: 'No open posses right now — start one' };
    } else {
      code = String(code || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 4);
      room = this.rooms.get(code);
    }
    if (!room) return { err: 'nf', msg: 'No lobby with that code' };

    // Same device as a seat we are holding? Give that seat back, whatever the
    // phase: this is somebody coming back, not a second rider.
    const held = room.seatOf(conn);
    if (held && room.unpark(conn, held.pid, held.sess)) {
      this.log(`room ${room.code}: ${conn.name} took their seat (pid ${held.pid}) back`);
      return { room, back: true };
    }
    // A live socket with the same id is somebody's second tab, not a ghost:
    // give it its own seat. (Dropping it here could take the host with it, and
    // the keepalive clears a genuinely dead socket on its own anyway.)
    const pid = room.freePid();
    if (pid < 0) return { err: 'full', msg: 'That lobby is full' };
    room.add(conn, pid);
    this.log(`room ${room.code}: ${conn.name} joined as pid ${pid}`);
    return { room };
  }
  resume(conn, code, pid, sess) {
    code = String(code || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 4);
    const room = this.rooms.get(code);
    if (!room) return { err: 'gone', msg: 'That lobby is gone' };
    if (conn.room && conn.room !== room) this.drop(conn);
    if (!room.unpark(conn, pid | 0, sess)) return { err: 'gone', msg: 'Your seat was given away' };
    this.log(`room ${room.code}: pid ${conn.pid} came back`);
    room.broadcast({ t: 'back', pid: conn.pid });
    room.broadcast(room.lobbyState());
    return { room };
  }
  runOver(room) {
    const now = Date.now();
    for (const seat of room.away.values()) { seat.run = false; seat.at = now; }
  }
  // A run that has already started is hidden from the open list, because a
  // stranger walking into somebody's wave 12 is not a feature. But the rider
  // whose seat is still being held in there is not a stranger: without this
  // they refresh, see an empty list, and have to be told the code again by the
  // person they were playing with.
  publicList(conn) {
    const out = [], mine = [];
    for (const r of this.rooms.values()) {
      const seat = conn ? r.seatOf(conn) : null;
      if (seat) {
        const i = r.info();
        i.mine = true; i.pid = seat.pid;
        mine.push(i);
        continue;
      }
      if (!r.public || r.phase !== 'lobby' || r.hostAway) continue;
      if (r.seats >= MAX_PLAYERS) continue;
      out.push(r.info());
    }
    out.sort((a, b) => b.players - a.players || a.age - b.age);
    return mine.concat(out.slice(0, 40));
  }
  // hard: the player chose to go (Leave, kicked). soft: the socket died, which
  // on a phone usually just means they switched apps -- hold the seat.
  drop(conn, soft) {
    const room = conn.room;
    if (!room) return;
    conn.room = null;
    if (!room.players.get(conn.pid) || room.players.get(conn.pid) !== conn) return;
    if (soft && conn.sess && (room.phase === 'lobby' || (room.phase === 'run' && conn.pid !== room.hostPid))) {
      room.park(conn);
      room.broadcast({ t: 'away', pid: conn.pid });
      room.broadcast(room.lobbyState());
      this.log(`room ${room.code}: pid ${conn.pid} went away (seat held)`);
      return;
    }
    room.remove(conn.pid);
    room.away.delete(conn.pid);
    if (conn.pid === room.hostPid || room.seats === 0) {
      // host left: the simulation is gone, so the room dies with it
      room.broadcast({ t: 'closed', why: room.players.size ? 'host-left' : 'empty' });
      for (const c of room.players.values()) c.room = null;
      room.players.clear();
      room.away.clear();
      this.rooms.delete(room.code);
      this.log(`room ${room.code} closed (host left)`);
    } else {
      room.broadcast({ t: 'left', pid: conn.pid });
      room.broadcast(room.lobbyState());
      this.log(`room ${room.code}: pid ${conn.pid} left`);
    }
  }
  gc() {
    const now = Date.now();
    for (const r of [...this.rooms.values()]) {
      for (const seat of [...r.away.values()]) {
        if (r.phase === 'run' && seat.run) continue;   // held for the whole run: come back any time
        if (now - seat.at <= GRACE_MS) continue;
        r.away.delete(seat.pid);
        if (seat.pid === r.hostPid) {
          r.broadcast({ t: 'closed', why: 'host-left' });
          for (const c of r.players.values()) c.room = null;
          r.players.clear();
          this.rooms.delete(r.code);
          this.log(`room ${r.code} closed (host never came back)`);
          break;
        }
        r.broadcast({ t: 'left', pid: seat.pid });
        r.broadcast(r.lobbyState());
        this.log(`room ${r.code}: pid ${seat.pid} never came back`);
      }
    }
    for (const [code, r] of this.rooms) {
      if (r.seats === 0 || now - r.touched > ROOM_IDLE_MS) {
        r.broadcast({ t: 'closed', why: 'idle' });
        for (const c of r.players.values()) c.room = null;
        this.rooms.delete(code);
        this.log(`room ${code} reaped`);
      }
    }
  }
  stats() {
    let players = 0, running = 0;
    for (const r of this.rooms.values()) { players += r.players.size; if (r.phase === 'run') running++; }
    return { rooms: this.rooms.size, players, running };
  }
}

module.exports = { Rooms, Room, MAX_PLAYERS };
