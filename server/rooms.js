'use strict';
// Room / lobby bookkeeping for Rigor Mortis co-op.
// The server is a dumb relay: it never simulates the game. One player's
// browser (the host, pid 0) owns the simulation and streams snapshots.

const CODE_ALPHABET = 'ACDEFGHJKLMNPQRTUVWXY349'; // no I/O/0/1/S/5/B/8/2/Z
const MAX_PLAYERS = 4;
const ROOM_IDLE_MS = 45 * 60 * 1000;
const MAX_ROOMS = 200;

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
    this.players = new Map(); // pid -> player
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
    for (let i = 0; i < MAX_PLAYERS; i++) if (!this.players.has(i)) return i;
    return -1;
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
  list() {
    return [...this.players.values()].map(c => ({
      pid: c.pid, name: c.name, char: c.char, ready: !!c.ready, host: c.pid === this.hostPid, rtt: c.rtt | 0,
    }));
  }
  info() {
    return {
      code: this.code, name: this.name, map: this.map, phase: this.phase,
      players: this.players.size, max: MAX_PLAYERS,
      host: this.host ? this.host.name : '', age: Date.now() - this.created,
    };
  }
  lobbyState() {
    return { t: 'lobby', code: this.code, map: this.map, phase: this.phase, host: this.hostPid, players: this.list(), max: MAX_PLAYERS };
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
    this.gcTimer = setInterval(() => this.gc(), 60 * 1000);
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
  join(conn, code) {
    code = String(code || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 4);
    const room = this.rooms.get(code);
    if (!room) return { err: 'nf', msg: 'No lobby with that code' };
    if (room.phase === 'run') return { err: 'started', msg: 'That run already started' };
    const pid = room.freePid();
    if (pid < 0) return { err: 'full', msg: 'That lobby is full' };
    room.add(conn, pid);
    this.log(`room ${code}: ${conn.name} joined as pid ${pid}`);
    return { room };
  }
  publicList() {
    const out = [];
    for (const r of this.rooms.values()) {
      if (!r.public || r.phase !== 'lobby' || r.players.size >= MAX_PLAYERS) continue;
      out.push(r.info());
    }
    out.sort((a, b) => b.players - a.players || a.age - b.age);
    return out.slice(0, 40);
  }
  drop(conn) {
    const room = conn.room;
    if (!room) return;
    conn.room = null;
    if (!room.players.get(conn.pid) || room.players.get(conn.pid) !== conn) return;
    room.remove(conn.pid);
    if (conn.pid === room.hostPid || room.players.size === 0) {
      // host left: the simulation is gone, so the room dies with it
      room.broadcast({ t: 'closed', why: room.players.size ? 'host-left' : 'empty' });
      for (const c of room.players.values()) c.room = null;
      room.players.clear();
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
    for (const [code, r] of this.rooms) {
      if (r.players.size === 0 || now - r.touched > ROOM_IDLE_MS) {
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
