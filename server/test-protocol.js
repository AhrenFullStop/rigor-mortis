'use strict';
// Smoke test for the relay protocol. Start the server, then: node test-protocol.js
const WebSocket = require('ws');
const URL = process.env.WS || 'ws://127.0.0.1:3010/ws';

const open = name => new Promise((res, rej) => {
  const ws = new WebSocket(URL);
  ws.inbox = [];
  ws.bin = [];
  ws.on('message', (d, isBin) => { if (isBin) ws.bin.push(Buffer.from(d)); else ws.inbox.push(JSON.parse(d.toString())); });
  ws.on('open', () => { ws.send(JSON.stringify({ t: 'hello', name: name })); res(ws); });
  ws.on('error', rej);
});
const wait = ms => new Promise(r => setTimeout(r, ms));
const grab = (ws, t) => ws.inbox.filter(m => m.t === t).pop();
const send = (ws, o) => ws.send(JSON.stringify(o));

let fails = 0;
const ok = (cond, label) => { console.log((cond ? 'PASS  ' : 'FAIL  ') + label); if (!cond) fails++; };

(async () => {
  const host = await open('Host');
  const g1 = await open('Guest1');
  const g2 = await open('Guest2');
  await wait(150);
  const w = grab(host, 'welcome');
  ok(w && w.proto === 1 && w.max === 4, 'welcome: proto 1, max 4');

  send(host, { t: 'create', map: 2, public: true });
  await wait(150);
  const room = grab(host, 'room');
  ok(room && room.you === 0 && room.host === true, 'create -> pid 0, host');
  const code = room ? room.code : '';
  ok(/^[A-Z0-9]{4}$/.test(code), 'lobby code is 4 chars: ' + code);

  send(g1, { t: 'join', code: code.toLowerCase() });
  await wait(150);
  const r1 = grab(g1, 'room');
  ok(r1 && r1.you === 1, 'join with lowercase code -> pid 1');
  ok(!!grab(host, 'joined'), 'host told about the joiner');
  const lob = grab(host, 'lobby');
  ok(lob && lob.players.length === 2 && lob.map === 2, 'lobby state has 2 players, map 2');

  send(g2, { t: 'join', code: 'ZZZZ' });
  await wait(120);
  ok(grab(g2, 'err') && grab(g2, 'err').code === 'nf', 'bad code -> err nf');
  send(g2, { t: 'join', code: code });
  await wait(120);
  ok(grab(g2, 'room') && grab(g2, 'room').you === 2, 'second guest -> pid 2');

  // public listing
  send(g2, { t: 'list' });
  await wait(120);
  const ls = grab(g2, 'lobbies');
  ok(ls && ls.lobbies.some(l => l.code === code && l.players === 3), 'public lobby listed with 3 players');

  // host starts the run
  send(host, { t: 'start', seed: 12345 });
  await wait(150);
  ok(grab(g1, 'start') && grab(g1, 'start').seed === 12345, 'guest got start + seed');

  // binary: guest input -> host (gets pid stamped in)
  g1.send(Buffer.from([1, 9, 9, 9]), { binary: true });
  await wait(120);
  const inp = host.bin.find(b => b[0] === 1);
  ok(inp && inp[1] === 1 && inp[2] === 9 && inp.length === 5, 'guest INPUT relayed to host with pid byte');

  // binary: host snapshot -> all guests
  host.bin.length = 0; g1.bin.length = 0; g2.bin.length = 0;
  host.send(Buffer.from([2, 7, 7]), { binary: true });
  await wait(120);
  ok(g1.bin.some(b => b[0] === 2 && b[1] === 7) && g2.bin.some(b => b[0] === 2), 'host SNAP broadcast to both guests');
  ok(host.bin.length === 0, 'host does not get its own snapshot back');

  // binary: host targeted snapshot -> one guest only, re-tagged as kind 2
  g1.bin.length = 0; g2.bin.length = 0;
  host.send(Buffer.from([3, 2, 42]), { binary: true });
  await wait(120);
  ok(g2.bin.some(b => b[0] === 2 && b[1] === 42), 'SNAP_ONE reached pid 2 as kind 2');
  ok(g1.bin.length === 0, 'SNAP_ONE did not reach pid 1');

  // guests cannot forge snapshots
  g1.bin.length = 0; g2.bin.length = 0;
  g1.send(Buffer.from([2, 1, 2]), { binary: true });
  await wait(120);
  ok(g2.bin.length === 0, 'guest cannot broadcast snapshots');

  // JSON event routing
  send(g1, { t: 'ev', to: 'host', d: { k: 'choice', i: 2 } });
  await wait(120);
  const ev = grab(host, 'ev');
  ok(ev && ev.from === 1 && ev.d.i === 2, 'guest -> host event carries sender pid');

  // guest leaves
  send(g2, { t: 'leave' });
  await wait(150);
  ok(grab(host, 'left') && grab(host, 'left').pid === 2, 'host told pid 2 left');

  // host leaves -> room closes for everyone
  host.close();
  await wait(250);
  ok(grab(g1, 'closed'), 'host leaving closes the room');

  g1.close(); g2.close();
  await wait(100);
  console.log(fails ? '\n' + fails + ' FAILED' : '\nall good');
  process.exit(fails ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
