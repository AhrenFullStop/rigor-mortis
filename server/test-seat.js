// Protocol test for the three lobby fixes: seat held across a dead socket,
// resume, and join-any.
const WebSocket = require('ws');
const URL = 'ws://127.0.0.1:3010/ws';

function client(name) {
  const c = { name, msgs: [], sess: '', code: '', pid: -1, lobby: null };
  c.ws = new WebSocket(URL);
  c.ws.on('message', d => {
    const m = JSON.parse(d.toString());
    c.msgs.push(m);
    if (m.t === 'welcome') c.sess = m.sess;
    if (m.t === 'room') { c.code = m.code; c.pid = m.you; }
    if (m.t === 'lobby') c.lobby = m;
  });
  c.send = o => c.ws.send(JSON.stringify(o));
  c.open = new Promise(r => c.ws.on('open', () => { c.send({ t: 'hello', name }); r(); }));
  c.cur = 0;                                 // only ever look at messages we have not consumed
  c.waitFor = (t, ms = 4000) => new Promise((res, rej) => {
    const look = () => {
      for (let i = c.cur; i < c.msgs.length; i++) {
        if (c.msgs[i].t === t) { c.cur = i + 1; return c.msgs[i]; }
      }
      return null;
    };
    const hit = look();
    if (hit) return res(hit);
    const iv = setInterval(() => { const m = look(); if (m) { clearInterval(iv); clearTimeout(to); res(m); } }, 25);
    const to = setTimeout(() => { clearInterval(iv); rej(new Error(c.name + ' never got ' + t + '; got ' + c.msgs.map(x => x.t).join(','))); }, ms);
  });
  return c;
}
const sleep = ms => new Promise(r => setTimeout(r, ms));
// wait for a lobby update that actually satisfies what we are checking,
// rather than whichever one happens to be next in the queue
const untilLobby = (c, pred, ms = 4000) => new Promise((res, rej) => {
  const t0 = Date.now();
  const iv = setInterval(() => {
    if (c.lobby && pred(c.lobby)) { clearInterval(iv); res(c.lobby); }
    else if (Date.now() - t0 > ms) { clearInterval(iv); rej(new Error('lobby never matched; last ' + JSON.stringify(c.lobby && c.lobby.players))); }
  }, 25);
});
let fails = 0;
const ok = (cond, label) => { console.log((cond ? '  PASS  ' : '  FAIL  ') + label); if (!cond) fails++; };

(async () => {
  // ---------------------------------------------------------- 1. seat held
  const host = client('Ahren');
  await host.open;
  host.send({ t: 'create', map: 0, public: true, name: 'test posse' });
  const room = await host.waitFor('room');
  const code = room.code;
  console.log('lobby ' + code + ', host sess ' + (host.sess ? 'issued' : 'MISSING'));
  ok(!!host.sess, 'welcome carries a resume token');

  const mate = client('Jess');
  await mate.open;
  mate.send({ t: 'join', code: code });
  await mate.waitFor('room');
  await mate.waitFor('lobby');
  ok(mate.lobby.players.length === 2, 'two riders in the lobby');

  // host switches apps: socket dies with no close handshake
  console.log('-- host socket terminated (switching apps) --');
  host.ws.terminate();
  const away = await mate.waitFor('away');
  ok(away.pid === 0, 'mate is told the host stepped away');
  const afterAway = await mate.waitFor('lobby');
  const hostRow = afterAway.players.find(p => p.pid === 0);
  ok(!!hostRow && hostRow.away === true, 'host row is flagged away, seat still there');
  ok(!mate.msgs.some(m => m.t === 'closed'), 'lobby was NOT closed');

  const list = await fetch('http://127.0.0.1:3010/api/lobbies').then(r => r.json());
  ok(!list.lobbies.some(l => l.code === code), 'posse with an away host is hidden from quick join');

  await sleep(300);
  // host comes back
  const host2 = client('Ahren');
  await host2.open;
  host2.send({ t: 'resume', code: code, pid: 0, sess: host.sess });
  const back = await host2.waitFor('room');
  ok(back.code === code && back.you === 0 && back.host === true && back.resumed === true,
    'host resumed the same code as pid 0 host');
  const lob = await mate.waitFor('back');
  ok(lob.pid === 0, 'mate is told the host is back');
  const live = await mate.waitFor('lobby');
  ok(live.players.length === 2 && !live.players.some(p => p.away), 'both riders live again');

  // a stale/wrong token must not steal a seat
  const thief = client('Thief');
  await thief.open;
  thief.send({ t: 'resume', code: code, pid: 1, sess: 'not-the-token' });
  const e = await thief.waitFor('err');
  ok(e.code === 'gone', 'wrong token cannot claim a seat (' + e.msg + ')');

  // ---------------------------------------------------------- 2. join any
  const walkup = client('Walkup');
  await walkup.open;
  walkup.send({ t: 'join', any: 1 });
  const wr = await walkup.waitFor('room');
  ok(wr.code === code, 'join-any landed in the only open posse (' + wr.code + ')');

  const full = client('Fourth');
  await full.open;
  full.send({ t: 'join', any: 1 });
  await full.waitFor('room');
  const after4 = await untilLobby(mate, l => l.players.length === 4).catch(() => null);
  ok(!!after4, 'four seats taken');

  const fifth = client('Fifth');
  await fifth.open;
  fifth.send({ t: 'join', any: 1 });
  const none = await fifth.waitFor('err');
  ok(none.code === 'none', 'full server tells the fifth rider there is nothing open (' + none.msg + ')');

  // ---------------------------------------------------------- 3. deliberate leave
  mate.send({ t: 'leave' });
  await mate.waitFor('leftok');
  const afterLeave = await untilLobby(walkup, l => !l.players.some(p => p.pid === 1)).catch(() => null);
  ok(!!afterLeave, 'Leave really leaves — no seat held');

  for (const c of [host2, mate, thief, walkup, full, fifth]) try { c.ws.close(); } catch (e) {}
  await sleep(200);
  console.log(fails ? '\n' + fails + ' FAILED' : '\nall good');
  process.exit(fails ? 1 : 0);
})().catch(e => { console.error('ERROR', e.message); process.exit(1); });
