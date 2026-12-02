// Anybody in the lobby can say where they want to ride. The host's pick still
// starts the run, so what this checks is that the show of hands reaches every
// screen - and that it survives a rider stepping away and coming back.
const WebSocket = require('ws');
const URL = 'ws://127.0.0.1:3010/ws';

function client(name, cid) {
  const c = { name, cid, msgs: [], cur: 0, pid: -1, lobby: null };
  c.ws = new WebSocket(URL);
  c.ws.on('message', d => {
    const m = JSON.parse(d.toString());
    c.msgs.push(m);
    if (m.t === 'room') { c.code = m.code; c.pid = m.you; }
    if (m.t === 'lobby') c.lobby = m;
  });
  c.send = o => { try { c.ws.send(JSON.stringify(o)); } catch (e) {} };
  c.open = new Promise(r => c.ws.on('open', () => { c.send({ t: 'hello', name, cid }); r(); }));
  c.waitFor = (t, ms = 5000) => new Promise((res, rej) => {
    const look = () => { for (let i = c.cur; i < c.msgs.length; i++) if (c.msgs[i].t === t) { c.cur = i + 1; return c.msgs[i]; } return null; };
    const hit = look(); if (hit) return res(hit);
    const iv = setInterval(() => { const m = look(); if (m) { clearInterval(iv); clearTimeout(to); res(m); } }, 20);
    const to = setTimeout(() => { clearInterval(iv); rej(new Error(name + ' never got ' + t)); }, ms);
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
const voteOf = (l, pid) => (l.players.find(p => p.pid === pid) || {}).vote;
let fails = 0;
const ok = (c, l) => { console.log((c ? '  PASS  ' : '  FAIL  ') + l); if (!c) fails++; };

(async () => {
  const host = client('Ahren', 'cid-v-host');
  await host.open;
  host.send({ t: 'create', map: 0, public: false, name: 'vote test' });
  const code = (await host.waitFor('room')).code;
  console.log('lobby ' + code);

  const a = client('Jess', 'cid-v-a');
  const b = client('Cal', 'cid-v-b');
  await a.open; a.send({ t: 'join', code }); await a.waitFor('room');
  await b.open; b.send({ t: 'join', code }); await b.waitFor('room');
  await untilLobby(host, l => l.players.length === 3);

  // 1. nobody has voted yet, and the host's hand is on their own map
  ok(voteOf(host.lobby, a.pid) === -1 && voteOf(host.lobby, b.pid) === -1, 'a fresh rider has not voted');
  ok(voteOf(host.lobby, host.pid) === 0, "the host's vote is the map they picked (" + voteOf(host.lobby, host.pid) + ')');

  // 2. a guest votes, and it reaches every screen, not just their own
  a.send({ t: 'me', vote: 3 });
  await untilLobby(host, l => voteOf(l, a.pid) === 3);
  const seenByB = await untilLobby(b, l => voteOf(l, a.pid) === 3).catch(() => null);
  ok(!!seenByB, 'a guest vote is visible to the other guest, not only to the host');
  ok(voteOf(a.lobby, a.pid) === 3, 'the voter sees their own vote come back');

  // 3. the host moving their pick moves their vote with it
  host.send({ t: 'setup', map: 2 });
  await untilLobby(b, l => l.map === 2);
  ok(voteOf(b.lobby, host.pid) === 2, "the host's vote follows their pick");

  // 4. taking your vote back
  a.send({ t: 'me', vote: -1 });
  await untilLobby(host, l => voteOf(l, a.pid) === -1);
  ok(true, 'a vote can be taken back');

  // 5. a vote survives the phone going to sleep and coming back
  b.send({ t: 'me', vote: 4 });
  await untilLobby(host, l => voteOf(l, b.pid) === 4);
  const bpid = b.pid;
  b.ws.terminate();
  await untilLobby(host, l => l.players.some(p => p.pid === bpid && p.away));
  ok(voteOf(host.lobby, bpid) === 4, 'a held seat keeps its vote while the rider is away');
  const b2 = client('Cal', 'cid-v-b');
  await b2.open; b2.send({ t: 'join', code }); await b2.waitFor('room');
  await untilLobby(host, l => !l.players.some(p => p.away));
  ok(voteOf(host.lobby, bpid) === 4, 'the vote is still theirs when they come back');

  // 6. a vote is not a veto: the run starts on the host's map
  a.send({ t: 'me', ready: true }); b2.send({ t: 'me', ready: true });
  await sleep(150);
  host.send({ t: 'start', seed: 999, map: 2 });
  const st = await a.waitFor('start');
  ok(st.map === 2, 'the run starts on the map the host picked, whatever the votes say (map ' + st.map + ')');

  for (const c of [host, a, b2]) try { c.ws.close(); } catch (e) {}
  await sleep(200);
  console.log(fails ? '\n' + fails + ' FAILED' : '\nall good');
  process.exit(fails ? 1 : 0);
})().catch(e => { console.error('ERROR', e.message); process.exit(1); });
