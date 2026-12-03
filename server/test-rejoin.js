// The thing that bit the user: leave/close, come back, end up as a second
// rider in the same lobby. Plus rejoining a run that is already going.
const WebSocket = require('ws');
const URL = 'ws://127.0.0.1:3010/ws';

function client(name, cid) {
  const c = { name, cid, msgs: [], cur: 0, sess: '', code: '', pid: -1, lobby: null };
  c.ws = new WebSocket(URL);
  c.ws.on('message', d => {
    const m = JSON.parse(d.toString());
    c.msgs.push(m);
    if (m.t === 'welcome') c.sess = m.sess;
    if (m.t === 'room') { c.code = m.code; c.pid = m.you; c.room = m; }
    if (m.t === 'lobby') c.lobby = m;
    if (m.t === 'ev') c.lastEv = m;
  });
  c.send = o => { try { c.ws.send(JSON.stringify(o)); } catch (e) {} };
  c.open = new Promise(r => c.ws.on('open', () => { c.send({ t: 'hello', name, cid }); r(); }));
  c.waitFor = (t, ms = 5000) => new Promise((res, rej) => {
    const look = () => { for (let i = c.cur; i < c.msgs.length; i++) if (c.msgs[i].t === t) { c.cur = i + 1; return c.msgs[i]; } return null; };
    const hit = look(); if (hit) return res(hit);
    const iv = setInterval(() => { const m = look(); if (m) { clearInterval(iv); clearTimeout(to); res(m); } }, 20);
    const to = setTimeout(() => { clearInterval(iv); rej(new Error(name + ' never got ' + t + '; saw ' + c.msgs.map(x => x.t).join(','))); }, ms);
  });
  return c;
}
const sleep = ms => new Promise(r => setTimeout(r, ms));
const untilLobby = (c, pred, ms = 5000) => new Promise((res, rej) => {
  const t0 = Date.now();
  const iv = setInterval(() => {
    if (c.lobby && pred(c.lobby)) { clearInterval(iv); res(c.lobby); }
    else if (Date.now() - t0 > ms) { clearInterval(iv); rej(new Error('no match; last ' + JSON.stringify(c.lobby && c.lobby.players))); }
  }, 20);
});
let fails = 0;
const ok = (c, l) => { console.log((c ? '  PASS  ' : '  FAIL  ') + l); if (!c) fails++; };

(async () => {
  const host = client('Ahren', 'cid-host');
  await host.open;
  host.send({ t: 'create', map: 0, public: false, name: 'test' });
  const code = (await host.waitFor('room')).code;
  console.log('lobby ' + code);

  // --- 1. the user's bug: close the tab, come back, do NOT become a second rider
  const phone = client('Father', 'cid-phone');
  await phone.open;
  phone.send({ t: 'join', code: code });
  await phone.waitFor('room');
  const firstPid = phone.pid;
  ok(firstPid === 1, 'joined as pid 1');

  phone.ws.terminate();                               // tab closed, no goodbye
  await untilLobby(host, l => l.players.some(p => p.pid === 1 && p.away));
  ok(true, 'seat held while they are gone');

  const phone2 = client('Father', 'cid-phone');       // same device, fresh socket
  await phone2.open;
  phone2.send({ t: 'join', code: code });
  const back = await phone2.waitFor('room');
  ok(back.you === firstPid && back.back === true, 'rejoining took the same seat back (pid ' + back.you + ')');
  const l2 = await untilLobby(host, l => !l.players.some(p => p.away));
  ok(l2.players.length === 2, 'still only two riders, no ghost (' + l2.players.map(p => p.pid + ':' + p.name).join(' ') + ')');

  // --- 2. a second device is still a separate rider
  const mate = client('Jess', 'cid-mate');
  await mate.open;
  mate.send({ t: 'join', code: code });
  await mate.waitFor('room');
  ok(mate.pid === 2, 'a different device gets its own seat');

  // --- 3. the host can free a seat that is being held
  phone2.ws.terminate();
  await untilLobby(host, l => l.players.some(p => p.pid === 1 && p.away));
  host.send({ t: 'kick', pid: 1 });
  const freed = await untilLobby(host, l => !l.players.some(p => p.pid === 1));
  ok(!!freed, 'host freed the held seat');

  // --- 4. drop mid-run, come back mid-run
  const rider = client('Cal', 'cid-rider');
  await rider.open;
  rider.send({ t: 'join', code: code });
  await rider.waitFor('room');
  const ridePid = rider.pid;
  host.send({ t: 'start', seed: 12345, map: 2 });
  await rider.waitFor('start');
  ok(true, 'run started');

  rider.ws.terminate();                               // connection dies mid-run
  await sleep(300);
  // /health is global and other parked rooms linger, so ask this room instead:
  // the host must still be in a live run with the rider flagged away.
  const gone = await untilLobby(host, l => l.players.some(p => p.pid === ridePid && p.away)).catch(() => null);
  ok(!!gone && !host.msgs.some(m => m.t === 'closed'), 'run carries on without them');

  const mark = host.msgs.length;                      // only look at what happens next
  const rider2 = client('Cal', 'cid-rider');
  await rider2.open;
  rider2.send({ t: 'join', code: code });
  const rj = await rider2.waitFor('room');
  ok(rj.you === ridePid && rj.phase === 'run' && rj.seed === 12345,
    'rejoined the running game on the same seat, with the seed (pid ' + rj.you + ', seed ' + rj.seed + ')');
  const told = await new Promise((res, rej) => {
    const t0 = Date.now();
    const iv = setInterval(() => {
      const m = host.msgs.slice(mark).find(x => x.t === 'joined' && x.back === true);
      if (m) { clearInterval(iv); res(m); }
      else if (Date.now() - t0 > 5000) { clearInterval(iv); rej(new Error('no back:true joined')); }
    }, 20);
  });
  ok(told.pid === ridePid && told.late === true, 'host told to re-seat them (pid ' + told.pid + ', late ' + told.late + ')');

  // --- 5. the run you are already in shows up when you come back
  // Refreshing the page loses the code. The open list hides a running game from
  // strangers, which left the rider whose seat is being held with an empty list
  // and no way back in except being told the code again.
  rider2.ws.terminate();
  await untilLobby(host, l => l.players.some(p => p.pid === ridePid && p.away));
  const backAgain = client('Cal', 'cid-rider');
  await backAgain.open;
  backAgain.send({ t: 'list' });
  const seen = await backAgain.waitFor('lobbies');
  const row = (seen.lobbies || []).find(r => r.code === code);
  ok(!!row, 'the run with my held seat is in the list (' + (seen.lobbies || []).map(r => r.code).join(',') + ')');
  ok(!!row && row.mine === true && row.pid === ridePid, 'it is flagged as mine, with my seat number');
  ok(!!row && row.phase === 'run', 'and it says the run is already going');

  const outsider = client('Someone', 'cid-outsider');
  await outsider.open;
  outsider.send({ t: 'list' });
  const theirs = await outsider.waitFor('lobbies');
  ok(!(theirs.lobbies || []).some(r => r.code === code), 'a stranger still cannot see the running game');
  try { outsider.ws.close() } catch (e) {}
  backAgain.send({ t: 'join', code: code });
  await backAgain.waitFor('room');

  // --- 6. a stranger cannot walk into a private posse from the open list
  const stranger = client('Nobody', 'cid-stranger');
  await stranger.open;
  stranger.send({ t: 'join', any: 1 });
  const none = await stranger.waitFor('err');
  ok(none.code === 'none', 'invite-only posse is not offered to quick join');

  for (const c of [host, mate, backAgain, stranger, phone2]) try { c.ws.close(); } catch (e) {}
  await sleep(200);
  console.log(fails ? '\n' + fails + ' FAILED' : '\nall good');
  process.exit(fails ? 1 : 0);
})().catch(e => { console.error('ERROR', e.message); process.exit(1); });
