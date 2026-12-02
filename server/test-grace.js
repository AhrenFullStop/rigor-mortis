// Unit-test the grace expiry without waiting three minutes for it.
const { Rooms } = require('./rooms.js');
let fails = 0;
const ok = (c, l) => { console.log((c ? '  PASS  ' : '  FAIL  ') + l); if (!c) fails++; };
const conn = n => ({ name: n, char: 'gunslinger', ready: false, pid: -1, room: null, rtt: 0, sess: 's-' + n, sent: [], sendText(m) { this.sent.push(typeof m === 'string' ? JSON.parse(m) : m); } });

const rooms = new Rooms(() => {});
const host = conn('Host'), mate = conn('Mate'), mate2 = conn('Mate2');
const { room } = rooms.create(host, { public: true });
rooms.join(mate, room.code);
rooms.join(mate2, room.code);

// a guest's phone dies and never comes back
rooms.drop(mate, true);
ok(room.away.has(1) && room.seats === 3, 'guest seat parked');
room.away.get(1).at -= 4 * 60 * 1000;
rooms.gc();
ok(!room.away.has(1) && room.seats === 2, 'expired guest seat released');
ok(mate2.sent.some(m => m.t === 'left' && m.pid === 1), 'others told the guest left');
ok(rooms.rooms.has(room.code), 'room still alive');

// now the host never comes back
rooms.drop(host, true);
ok(rooms.rooms.has(room.code) && room.hostAway, 'room survives the host dropping');
room.away.get(0).at -= 4 * 60 * 1000;
rooms.gc();
ok(!rooms.rooms.has(room.code), 'room closed once the host never came back');
ok(mate2.sent.some(m => m.t === 'closed' && m.why === 'host-left'), 'guest told the lobby closed');
ok(mate2.room === null, 'guest detached from the dead room');

// an empty room with no held seats is reaped
const solo = conn('Solo');
const r2 = rooms.create(solo, { public: true }).room;
rooms.drop(solo, false);
rooms.gc();
ok(!rooms.rooms.has(r2.code), 'deliberately-left empty room is gone');

console.log(fails ? '\n' + fails + ' FAILED' : '\nall good');
process.exit(fails ? 1 : 0);
