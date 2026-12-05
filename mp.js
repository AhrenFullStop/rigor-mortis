/* Rigor Mortis co-op.
 *
 * Loaded after the game. If this file never arrives, or the server is down,
 * MP.on stays 0 and the game is exactly the single-player game.
 *
 * Shape of it: one player's browser (the host, pid 0) runs the real
 * simulation. It streams a per-rider snapshot of the world to each guest and
 * replays the inputs guests send back. Guests predict their own movement and
 * draw their own guns locally; everything that matters is the host's word.
 */
(function () {
if (typeof MP === 'undefined' || !MP.hook) return;

// ---------------------------------------------------------------- config
const PROTO = 1, SNAPV = 2;
const TICK_IN = 1 / 30;        // input send rate
const TICK_SNAP = 1 / 16;      // snapshot rate
const TICK_WORLD = 1 / 8;      // fixed-map world state (doors, depth, traffic)
const VIEWPAD = 1.35;          // how much past the view we replicate

function serverURL() {
  try {
    const q = new URLSearchParams(location.search).get('mp');
    if (q) { localStorage.setItem('rm.mp.url', q); return q; }
    const saved = localStorage.getItem('rm.mp.url');
    if (saved) return saved;
  } catch (e) {}
  const h = location.hostname;
  if (location.protocol === 'file:') return 'ws://127.0.0.1:3010/ws';
  if (h === 'localhost' || h === '127.0.0.1' || /^192\.168\.|^10\.|^172\.(1[6-9]|2\d|3[01])\./.test(h))
    return (location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host + '/ws';
  return 'wss://rigor.reem.dev/ws';
}
const URL_WS = serverURL();
const httpBase = URL_WS.replace(/^ws/, 'http').replace(/\/ws$/, '');

// ---------------------------------------------------------------- net
const NET = {
  ws: null, state: 'off', pid: -1, host: false, code: '', max: 4,
  players: [], loads: {}, err: '', rtt: 0, seed: 0, map: 0, phase: 'lobby',
  name: '', pingT: 0, pingS: 0, lastSnap: 0, sess: '', resuming: 0, vote: -1,
};
MP.net = NET;

// The seat we are allowed to climb back into. A phone kills the socket the
// moment you switch apps to share the code, so coming back has to be the
// normal case, not an error. Kept in sessionStorage so even a tab the OS
// threw away can resume.
const RES_KEY = 'rm.mp.seat';
const GRACE = 170000;                                // just inside the server's hold
let RES = { code: '', pid: -1, sess: '', at: 0 };
try { const j = JSON.parse(sessionStorage.getItem(RES_KEY) || 'null'); if (j && j.code) RES = j; } catch (e) {}
function keepSeat() {
  RES = { code: NET.code, pid: NET.pid, sess: NET.sess, at: Date.now() };
  try { sessionStorage.setItem(RES_KEY, JSON.stringify(RES)); } catch (e) {}
}
function forgetSeat() {
  RES = { code: '', pid: -1, sess: '', at: 0 };
  NET.resuming = 0;
  try { sessionStorage.removeItem(RES_KEY); } catch (e) {}
}
const seatFresh = () => !!RES.code && (MP.on ? !MP.host : Date.now() - RES.at < GRACE);

const log = (...a) => { if (window.MPDEBUG) console.log('[mp]', ...a); };
const myCid = () => {
  try {
    let c = localStorage.getItem('rm.mp.cid');
    if (!c) { c = 'c' + Math.random().toString(36).slice(2, 10) + Date.now().toString(36); localStorage.setItem('rm.mp.cid', c); }
    return c;
  } catch (e) { return ''; }
};
const myName = () => {
  try { return localStorage.getItem('rm.mp.name') || ''; } catch (e) { return ''; }
};
const setName = n => { try { localStorage.setItem('rm.mp.name', n); } catch (e) {} };

let retryT = 0, retryN = 0;
// Come back as fast as is polite, then back off. Cleared the moment a socket opens.
function retrySoon(now) {
  if (retryT || NET.state === 'on' || NET.state === 'wait') return;
  if (!seatFresh()) { forgetSeat(); return; }
  const wait = now ? 0 : Math.min(8000, 500 * Math.pow(2, retryN++));
  retryT = setTimeout(() => {
    retryT = 0;
    if (NET.state === 'off' && seatFresh()) { NET.resuming = 1; connect(); }
    else if (!seatFresh()) giveUpSeat();
  }, wait);
}
function giveUpSeat() {
  const wasIn = !!MP.on;
  forgetSeat();
  NET.code = ''; NET.players = [];
  paintTag();
  if (wasIn) { dropOut('Lost the connection'); return; }
  if (mode === 'coop') { renderCoop(); toastCoop('That lobby is gone. Start a new posse.'); }
}

function connect(then) {
  if (NET.ws && (NET.state === 'on' || NET.state === 'wait')) { if (then) then(); return; }
  NET.state = 'wait'; NET.err = '';
  paintTag();
  let ws;
  try { ws = new WebSocket(URL_WS); } catch (e) { NET.state = 'off'; NET.err = 'bad address'; paintTag(); return; }
  NET.ws = ws;
  ws.binaryType = 'arraybuffer';
  const to = setTimeout(() => { if (NET.state === 'wait') { try { ws.close(); } catch (e) {} } }, 8000);
  ws.onopen = () => {
    clearTimeout(to);
    NET.state = 'on';
    NET.name = myName() || (CHARS[SV.char] ? CHARS[SV.char].name.split(' ')[0] : 'Rider');
    send({ t: 'hello', name: NET.name, char: SV.char, ver: PROTO, cid: myCid() });
    retryN = 0;
    if (NET.resuming && seatFresh()) send({ t: 'resume', code: RES.code, pid: RES.pid, sess: RES.sess });
    paintTag(); if (mode === 'coop') renderCoop(); if (then) then();
  };
  ws.onclose = () => {
    clearTimeout(to);
    const wasIn = !!MP.on;
    NET.state = 'off'; NET.ws = null;
    if (seatFresh()) {
      // the server is holding our seat -- in the lobby or in the middle of a
      // run -- so stay put and go get it back
      NET.resuming = 1;
      paintTag();
      if (wasIn) banner('Connection lost', 'Getting you back in…');
      else if (mode === 'coop') renderCoop();
      retrySoon();
      return;
    }
    NET.code = ''; NET.players = [];
    paintTag();
    if (wasIn) dropOut('Lost the connection');
    else if (mode === 'coop') renderCoop();
  };
  ws.onerror = () => { NET.err = 'server offline'; };
  ws.onmessage = ev => {
    if (typeof ev.data === 'string') { let m; try { m = JSON.parse(ev.data); } catch (e) { return; } onMsg(m); }
    else onBin(new DataView(ev.data));
  };
}
function send(o) { const ws = NET.ws; if (ws && ws.readyState === 1) ws.send(JSON.stringify(o)); }
function sendBin(buf) { const ws = NET.ws; if (ws && ws.readyState === 1) ws.send(buf); }
function ev(to, d) { send({ t: 'ev', to: to, d: d }); }

// ---------------------------------------------------------------- lobby messages
function onMsg(m) {
  switch (m.t) {
    case 'welcome': NET.max = m.max || 4; NET.sess = m.sess || ''; break;
    case 'pong': if (m.s === NET.pingS) { NET.rtt = Math.round(performance.now() - NET.pingT); send({ t: 'rtt', ms: NET.rtt }); } break;
    case 'room': {
      NET.code = m.code; NET.pid = m.you; NET.host = !!m.host; NET.phase = m.phase || 'lobby';
      if (typeof m.map === 'number') NET.map = m.map;
      if (NET.host && NET.phase !== 'run') NET.map = SV.map;
      NET.resuming = 0;
      NET.vote = -1; centredOn = -1;
      keepSeat();
      NET.loads = {};
      sendLoad();
      const rejoinRun = NET.phase === 'run' && !NET.host && !MP.on;
      renderCoop();
      if (rejoinRun) rejoin();
      break;
    }
    case 'lobby':
      NET.players = m.players || []; NET.max = m.max || 4;
      if (m.pub !== undefined) NET.pub = !!m.pub;
      if (NET.code) keepSeat();                    // the hold runs from the drop, not from the join
      if (MP.voice) MP.voice.sync();
      if (typeof m.map === 'number' && !NET.host) NET.map = m.map;
      const mine = NET.players.find(p => p.pid === NET.pid);
      if (mine && typeof mine.vote === 'number') NET.vote = mine.vote;
      renderCoop();
      break;
    case 'lobbies': paintList(m.lobbies || []); break;
    case 'joined':
      // somebody walked in: resend our loadout so they have it
      sendLoad();
      if (MP.on && MP.host) hostLateJoin(m);
      break;
    case 'back': break;
    case 'left': onLeft(m.pid); break;
    case 'away': case 'back': break;               // the lobby update right behind this says who
    case 'kicked': if (MP.voice) MP.voice.stop(); forgetSeat(); NET.code = ''; NET.players = []; toastCoop('The host closed the door on you'); renderCoop(); break;
    case 'closed':
      if (MP.voice) MP.voice.stop();
      forgetSeat();
      NET.code = ''; NET.players = [];
      if (MP.on) dropOut(m.why === 'host-left' ? 'The host left' : 'Lobby closed');
      else { toastCoop(m.why === 'host-left' ? 'The host left' : 'Lobby closed'); renderCoop(); }
      break;
    case 'start': onStart(m); break;
    case 'runover': break;
    case 'err':
      NET.err = m.msg || m.code;
      if (m.code === 'gone') { giveUpSeat(); break; }
      toastCoop(NET.err); renderCoop(); break;
    case 'ev': onGameEv(m.from, m.d); break;
  }
}

function sendLoad() {
  if (!NET.code) return;
  const o = CHR();
  ev('all', {
    k: 'load', name: NET.name, char: SV.char, power: SV.power,
    baseS: baseStats(), wpn: o.wpn, start: o.start, mast: SV.mast || {},
    fang: hasRel('fang') ? 1 : 0,
    rerolls: 2 * rank('reroll') + (hasRel('die') ? 2 : 0),
    revives: rank('revival') + (hasRel('phoenix') ? 1 : 0),
    head: hasRel('headstart') ? 1 : 0,
    look: typeof myLook === 'function' ? myLook() : null,
  });
}

function onGameEv(from, d) {
  if (!d || !d.k) return;
  switch (d.k) {
    case 'load': NET.loads[from] = d; break;
    case 'roster': NET.roster = d.players; break;
    case 'resume': guestResume(d); break;
    case 'lvl': guestLevel(d); break;
    case 'pick': if (MP.on && MP.host) hostApplyPick(from, d); break;
    case 'box': guestBox(d); break;
    case 'chest': guestChest(d); break;
    case 'banner': if (!MP.host) banner(d.a, d.b || ''); break;
    case 'over': if (!MP.host) guestOver(d); break;
    case 'w': if (MP.on && !MP.host) applyWorld(d.w); break;
    case 'bye': if (MP.on && MP.host) markGone(from); break;
    case 'v': if (MP.voice) MP.voice.signal(from, d.v); break;
    case 'goop': if (MP.on && !MP.host && typeof goopHit === 'function') goopHit(); break;
    case 'ungoop': if (MP.on && MP.host && G) { const pl = G.players.find(p => p.pid === from); if (pl) pl.jam = 0; } break;
  }
}

// ---------------------------------------------------------------- lobby UI
let listTimer = 0, listRows = [];

function paintTag() {
  const t = $('coopTag'), n = $('coopNet');
  const txt = NET.resuming && NET.state !== 'on' ? 'reconnecting…'
    : NET.state === 'on' ? (NET.code ? 'lobby ' + NET.code : 'server up')
    : NET.state === 'wait' ? 'connecting…' : 'server offline';
  if (t) { t.textContent = txt; t.className = NET.state === 'on' ? 'ok' : NET.state === 'wait' ? '' : 'err'; }
  if (n) {
    n.textContent = NET.state === 'on' ? (NET.rtt ? '● online · ' + NET.rtt + 'ms' : '● online') : NET.state === 'wait' ? 'connecting…' : '○ offline';
    n.className = 'cloudtag ' + (NET.state === 'on' ? 'ok' : NET.state === 'off' ? 'err' : '');
  }
}

function openCoop() {
  mode = 'coop';
  const nm = $('coopName');
  if (nm && !nm.value) nm.value = myName() || (CHARS[SV.char] ? CHARS[SV.char].name.split(' ')[0] : '');
  if (seatFresh() && !NET.code) { NET.resuming = 1; NET.code = RES.code; NET.pid = RES.pid; }
  connect(() => { if (!NET.resuming) send({ t: 'list' }); });
  renderCoop();
  show('coop');
  if (!listTimer) listTimer = setInterval(() => {
    if (mode !== 'coop') return;
    if (NET.state === 'on' && !NET.code) send({ t: 'list' });
    if (NET.state === 'on' && NET.code) keepSeat();
    if (NET.state === 'on') { NET.pingT = performance.now(); NET.pingS = (NET.pingS + 1) & 255; send({ t: 'ping', s: NET.pingS }); }
    paintTag();
  }, 2500);
}
MP.openCoop = openCoop;

function toastCoop(t) { const el = $('coopMsg'); if (el) el.textContent = t || ''; }

function renderCoop() {
  if (mode !== 'coop') return;
  paintTag();
  const inRoom = !!NET.code;
  $('coopHome').style.display = inRoom ? 'none' : 'block';
  $('coopRoom').style.display = inRoom ? 'flex' : 'none';
  const btns = $('coopBtns'); btns.innerHTML = '';
  const mk = (label, cls, fn) => { const b = document.createElement('button'); b.className = 'btn ' + cls; b.textContent = label; b.onclick = fn; btns.appendChild(b); return b; };

  if (!inRoom) {
    $('coopCreate').disabled = NET.state !== 'on';
    $('coopJoin').disabled = NET.state !== 'on';
    if (NET.state === 'off') toastCoop('Server offline — single player still works. ' + (NET.err ? '(' + NET.err + ')' : ''));
    else if (NET.state === 'wait') toastCoop('Reaching the server…');
    else if (!$('coopMsg').textContent || NET.state === 'on') toastCoop('Start a posse and share the code, or join one.');
    mk('Back', '', () => { toTitle(); });
    return;
  }

  $('coopRoomCode').textContent = NET.code;
  $('coopRoomSub').textContent = NET.state !== 'on'
    ? 'reconnecting… your seat is held'
    : NET.host ? 'share this code · you are the host' : 'waiting for the host';
  const pl = $('coopPlayers'); pl.innerHTML = '';
  for (const p of NET.players) {
    const d = document.createElement('div');
    d.className = 'prow' + (p.pid === NET.pid ? ' me' : '');
    const ld = NET.loads[p.pid];
    const ch = (ld && ld.char) || p.char || 'gunslinger';
    const por = CHARS[ch] ? heroPortrait(ch, 34).url : '';
    d.innerHTML = '<img src="' + por + '" alt=""><i class="vdot" data-pid="' + p.pid + '"></i><div class="pn">' + esc(p.name) +
      '<i>' + (CHARS[ch] ? CHARS[ch].name : ch) + (p.rtt ? ' · ' + p.rtt + 'ms' : '') + '</i></div>' +
      '<span class="ptag' + (p.away ? '' : p.ready ? ' rdy' : '') + '">' +
      (p.away ? 'AWAY' : p.host ? 'HOST' : p.ready ? 'READY' : 'waiting') + '</span>';
    if (p.away) d.style.opacity = '.6';
    if (NET.host && p.pid !== NET.pid) {
      const k = document.createElement('button');
      k.className = 'kick';
      k.textContent = '✕';
      k.title = p.away ? 'Free this seat' : 'Remove from the posse';
      k.onclick = e => { e.stopPropagation(); send({ t: 'kick', pid: p.pid }); };
      d.appendChild(k);
    }
    pl.appendChild(d);
  }
  const empty = NET.max - NET.players.length;
  if (empty > 0) {
    // one quiet line rather than three big ones: the map picker needs the room
    const d = document.createElement('div');
    d.className = 'prow empty';
    d.innerHTML = '<div class="pn">' + empty + ' empty saddle' + (empty > 1 ? 's' : '') +
      '<i>share code ' + NET.code + '</i></div>';
    pl.appendChild(d);
  }

  renderCoopMaps();
  $('coopMapH').textContent = NET.host ? 'Ground (your pick)' : 'Ground (tap to vote)';

  const pr = $('coopPrivRow');
  if (pr) {
    pr.innerHTML = '';
    if (NET.host) {
      const t = document.createElement('button');
      t.className = 'chip' + (NET.pub ? ' on' : '');
      t.textContent = NET.pub ? 'Open to anyone' : 'Invite only';
      t.title = NET.pub ? 'Anyone can walk in from the open list' : 'Only riders with the code can join';
      t.onclick = () => { NET.pub = !NET.pub; send({ t: 'setup', public: NET.pub }); renderCoop(); };
      pr.appendChild(t);
    } else if (!NET.pub) {
      const s = document.createElement('span');
      s.className = 'note'; s.textContent = 'Invite only';
      pr.appendChild(s);
    }
  }

  const me = NET.players.find(p => p.pid === NET.pid);
  const others = NET.players.filter(p => p.pid !== NET.pid);
  const allReady = others.every(p => p.ready);
  $('coopHint').textContent = NET.host
    ? (NET.players.length < 2 ? 'Waiting for riders to join…' : allReady ? 'Everyone is ready. Ride out.' : 'Waiting on the others to ready up.')
    : (me && me.ready ? 'Ready. The host starts the run.' : 'Hit ready when you are set.');

  // The host is the one who can act on a vote, so tell them when the posse is
  // leaning somewhere else. Their own map always has their own hand up, so a
  // tie is already the others outnumbering them.
  if (NET.host && NET.players.length > 1) {
    const votes = mapVotes();
    let lead = -1;
    for (let i = 0; i < votes.length; i++)
      if (i !== NET.map && votes[i].length && (lead < 0 || votes[i].length > votes[lead].length)) lead = i;
    if (lead >= 0 && votes[lead].length >= votes[NET.map].length)
      $('coopHint').textContent = (votes[lead].length === 1 ? votes[lead][0].name + ' wants ' : votes[lead].length + ' riders want ')
        + MAPS[lead].name + ' — tap it to switch.';
  }

  const away = NET.players.filter(p => p.away);
  if (away.length) {
    $('coopHint').textContent = away.map(p => p.name).join(', ') +
      (away.length > 1 ? ' stepped away. Their seats are held.' : ' stepped away. Their seat is held.');
  }

  mk('Share code', '', shareCode);
  if (MP.voice && MP.voice.can) {
    const vb = mk('Voice', '', () => MP.voice.toggle());
    vb.id = 'coopVoice';
  } else if (MP.voice) {
    const vb = mk(MP.voice.why || 'Voice n/a', '', () => {});
    vb.disabled = true;
  }
  if (NET.host) {
    const b = mk('Ride out', 'pri', hostStart);
    b.disabled = NET.players.length < 2 || away.length > 0 || NET.state !== 'on';
    if (NET.players.length < 2) b.title = 'Nobody has joined yet';
    else if (away.length) b.title = 'Waiting for ' + away.map(p => p.name).join(', ') + ' to come back';
  } else {
    const b = mk(me && me.ready ? 'Not ready' : 'Ready', me && me.ready ? '' : 'pri', () => send({ t: 'me', ready: !(me && me.ready) }));
    b.disabled = NET.state !== 'on';
  }
  if (MP.voice) MP.voice.paint();
  mk('Leave', '', () => { send({ t: 'leave' }); if (MP.voice) MP.voice.stop(); forgetSeat(); NET.code = ''; NET.players = []; renderCoop(); });
}

// Everyone gets a say in where the posse rides. The host's pick is still the
// one that starts - a vote is a show of hands, not a veto - but it is on every
// screen, so nobody has to say "can we do Boot Hill" into a chat that is not
// there. The host does not vote separately: the map they have picked is their
// say in it, which is what the server reports for them.
function myVote() { return NET.host ? NET.map : NET.vote; }
function mapVotes() {
  const out = MAPS.map(() => []);
  for (const p of NET.players) {
    const v = p.pid === NET.pid ? myVote() : (typeof p.vote === 'number' ? p.vote : -1);
    if (v >= 0 && v < out.length) out[v].push(p);
  }
  return out;
}
function voteChips(rows) {
  if (!rows.length) return '';
  const who = rows.map(p => {
    const ld = NET.loads[p.pid];
    const ch = (ld && ld.char) || p.char || 'gunslinger';
    const por = CHARS[ch] ? heroPortrait(ch, 26).url : '';
    return '<img src="' + por + '" alt="" title="' + esc(p.name) + '">';
  }).join('');
  const names = rows.length === 1 ? esc(rows[0].name) + ' wants this'
    : rows.length === NET.players.length ? 'the whole posse wants this'
    : rows.length + ' riders want this';
  return '<div class="mvote">' + who + '<b>' + names + '</b></div>';
}

// The lobby uses the same card carousel as "Choose your ground", so picking a
// map in co-op looks and feels like picking one on your own.
let centredOn = -1;
function renderCoopMaps() {
  const L = $('coopMapRow'), D = $('coopMapDots');
  if (!L) return;
  const votes = mapVotes();
  L.innerHTML = '';
  MAPS.forEach((M, i) => {
    const un = !!SV.maps[i];
    const d = document.createElement('div');
    d.className = 'mc2' + (un ? '' : ' locked') + (i === NET.map ? ' pick' : '');
    d.style.setProperty('--a', M.pal.hi);
    d.style.setProperty('--b', M.pal.lo);
    const best = SV.best[i] ? 'Best ' + fmtT(SV.best[i]) : '';
    const tag = i === NET.map ? '<span>' + (NET.host ? 'Your pick' : "Host's pick") + '</span>'
      : i === myVote() ? '<span class="mine">Your vote</span>'
      : (best ? '<span>' + best + '</span>' : '');
    d.innerHTML =
      '<div class="mthumb" id="cmt' + i + '"' + (THUMB[i] ? ' style="background-image:url(' + THUMB[i] + ')"' : '') + '>' +
      (un ? '' : '<div class="mlockic">🔒</div>') +
      '<div class="mname"><b>' + M.name + '</b>' + tag + '</div></div>' +
      '<div class="mbody">' + voteChips(votes[i]) + '<div class="mdesc">' + M.desc + '</div>' +
      (un ? '<div class="tags"><span>Enemy HP ×' + M.hp + '</span><span>Coins ×' + M.gold + '</span><span>XP ×' + M.xp + '</span></div>'
          : '<div class="lock">' + (NET.host ? 'Locked — buy it in Choose your ground' : 'You do not own this one; you can still ride it') + '</div>') +
      '</div>';
    d.onclick = () => {
      centredOn = i; centreMap(i);
      if (NET.host) {                              // the host picking IS the host voting
        if (!un || i === NET.map) return;
        NET.map = i;
        send({ t: 'setup', map: i });
      } else {
        NET.vote = NET.vote === i ? -1 : i;        // tapping your own vote takes it back
        send({ t: 'me', vote: NET.vote });
      }
      renderCoop();
    };
    L.appendChild(d);
  });
  if (D) D.innerHTML = MAPS.map((M, i) => '<i class="' + (i === NET.map ? 'on' : '') + '"></i>').join('');
  // A lobby update lands whenever somebody readies up or their ping moves, and
  // scrolling the carousel back to the host's map every time made it impossible
  // to look anywhere else. Only move when the map you are following changes.
  const focus = myVote() >= 0 ? myVote() : NET.map;
  if (focus !== centredOn) { centredOn = focus; centreMap(focus, true); }
}

function centreMap(i, jump) {
  const L = $('coopMapRow');
  const el = L && L.children[i];
  if (!el) return;
  const to = el.offsetLeft + el.offsetWidth / 2 - L.clientWidth / 2;
  if (jump) { L.scrollLeft = to; requestAnimationFrame(() => { L.scrollLeft = to; }); }
  else L.scrollTo({ left: to, behavior: 'smooth' });
}

function esc(s) { return String(s == null ? '' : s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c])); }

function paintList(rows) {
  listRows = rows;
  const L = $('coopList'); if (!L || NET.code) return;
  L.innerHTML = '';
  if (!rows.length) { const d = document.createElement('div'); d.className = 'note'; d.textContent = NET.state === 'on' ? 'No open posses right now.' : ''; L.appendChild(d); return; }
  for (const r of rows) {
    const d = document.createElement('div'); d.className = 'lobrow' + (r.mine ? ' mine' : '');
    const where = (MAPS[r.map] ? MAPS[r.map].name : '?');
    d.innerHTML = '<b>' + esc(r.code) + '</b><span>' +
      (r.mine ? 'your seat is held · ' + where + (r.phase === 'run' ? ' · riding' : '') : esc(r.host || 'someone') + ' · ' + where) +
      '</span><span class="ptag' + (r.mine ? ' rdy' : '') + '">' + (r.mine ? 'REJOIN' : r.players + '/' + r.max) + '</span>';
    d.onclick = () => doJoin(r.code);
    L.appendChild(d);
  }
}

// Hand the code over without leaving the game: the share sheet keeps this page
// alive, where switching to another app does not.
function shareCode() {
  if (!NET.code) return;
  const url = location.origin + location.pathname + '?lobby=' + NET.code;
  const txt = 'Join my Rigor Mortis posse — code ' + NET.code + ' ' + url;
  if (navigator.share) {
    navigator.share({ title: 'Rigor Mortis co-op', text: 'Join my posse — code ' + NET.code, url: url })
      .then(() => toastCoop('')).catch(() => {});
    return;
  }
  const done = () => { const s = $('coopRoomSub'); if (s) s.textContent = 'code copied · you are the host'; };
  if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(txt).then(done).catch(() => {});
  else done();
}

// Drop into whichever posse has room, no code needed.
function doQuick() {
  const nm = ($('coopName').value || '').trim();
  if (nm) { setName(nm); NET.name = nm; }
  toastCoop('Looking for an open posse…');
  connect(() => {
    if (nm) send({ t: 'me', name: nm, char: SV.char });
    send({ t: 'join', any: 1, char: SV.char });
  });
}

function doJoin(code) {
  code = String(code || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 4);
  if (code.length !== 4) { toastCoop('A lobby code is four characters'); return; }
  const nm = ($('coopName').value || '').trim();
  if (nm) { setName(nm); NET.name = nm; }
  connect(() => {
    if (nm) send({ t: 'me', name: nm, char: SV.char });
    send({ t: 'join', code: code, char: SV.char });
  });
}

function doCreate() {
  const nm = ($('coopName').value || '').trim();
  if (nm) { setName(nm); NET.name = nm; }
  connect(() => {
    if (nm) send({ t: 'me', name: nm, char: SV.char });
    send({ t: 'create', map: SV.map, public: true, name: (nm || NET.name) + ' posse' });
  });
}

// ---------------------------------------------------------------- starting a run
function hostStart() {
  if (!NET.host || NET.players.length < 2) return;
  const seed = (Math.random() * 0x7ffffff) | 0;
  const roster = NET.players.map(p => {
    const ld = NET.loads[p.pid] || {};
    return {
      pid: p.pid, name: p.name, char: ld.char || (p.pid === NET.pid ? SV.char : p.char) || 'gunslinger', power: ld.power || (p.pid === NET.pid ? SV.power : 'fan'),
      baseS: ld.baseS || (p.pid === NET.pid && typeof baseStats === 'function' ? baseStats() : null), wpn: ld.wpn || null, start: ld.start || null, mast: ld.mast || {},
      fang: ld.fang || 0, rerolls: ld.rerolls || 0, revives: ld.revives || 0, head: ld.head || 0,
      look: ld.look || (p.pid === NET.pid && typeof myLook === 'function' ? myLook() : null),
    };
  });
  NET.roster = roster;
  ev('all', { k: 'roster', players: roster });
  send({ t: 'start', seed: seed, map: NET.map });
}

let rejoinT = 0;
function rejoin() {
  // The host answers with everything we need; until then stay on the lobby
  // screen rather than guessing at a half-built run.
  if (rejoinT) clearTimeout(rejoinT);
  toastCoop('Dropping back into the run…');
  const sub = $('coopRoomSub'); if (sub) sub.textContent = 'dropping back into the run…';
  rejoinT = setTimeout(() => {
    rejoinT = 0;
    if (!MP.on) { toastCoop('The host did not answer. Still in the posse.'); renderCoop(); }
  }, 8000);
}

function guestResume(d) {
  if (NET.host || !NET.code) return;        // only ever for a guest being seated
  if (rejoinT) { clearTimeout(rejoinT); rejoinT = 0; }
  if (MP.on) return;                        // already riding
  NET.seed = d.seed; NET.map = typeof d.map === 'number' ? d.map : NET.map;
  NET.phase = 'run';
  NET.roster = d.players || [];
  beginCoopRun(NET.roster);
  if (G) {
    if (typeof d.time === 'number') G.time = d.time;
    if (typeof d.plv === 'number') G.plv = Math.max(G.plv, d.plv);
  }
  applyRiderState(d.you);
  banner('Back in the saddle', '');
}

function onStart(m) {
  NET.seed = m.seed; NET.map = m.map; NET.phase = 'run';
  const roster = NET.roster || (m.players || []).map(p => ({ pid: p.pid, name: p.name, char: p.char }));
  beginCoopRun(roster);
}

function beginCoopRun(roster) {
  MP.on = 1; MP.host = NET.pid === 0; MP.pid = NET.pid; MP.code = NET.code;
  MP.ending = 0;
  if (SV.maps[NET.map]) { SV.map = NET.map; save(); }
  else SV.map = NET.map;                 // guest riding a map they have not bought yet
  // the server's row wins: after a resume our local copy can be stale
  const meRow = NET.players.find(p => p.pid === NET.pid);
  startRun({ pid: NET.pid, name: (meRow && meRow.name) || NET.name });
  // everyone else in the party
  for (const r of roster) {
    if (r.pid === NET.pid) continue;
    addMate(r);
  }
  G.co = { roster: roster };
  spreadParty();
  snapState.reset();
  log('run started', { host: MP.host, pid: MP.pid, players: G.players.length });
}

function addMate(r) {
  const pl = mkPlayer({
    pid: r.pid, loc: 0, name: r.name || 'Rider', char: CHARS[r.char] ? r.char : 'gunslinger',
    // a rider's power comes with the rider: the roster entry for the host carries no loadout
    power: CHARS[r.char] ? CHARS[r.char].power : (r.power || 'fan'), baseS: r.baseS || null, mast: r.mast || {},
    fang: r.fang, rerolls: r.rerolls, revives: r.revives,
  });
  pl.look = r.look && typeof r.look === 'object' ? r.look : {};
  if (!pl.baseS) pl.baseS = Object.assign({}, G.me.baseS || baseStats());
  pl.S = statsOf(pl);
  pl.hp = pl.S.maxHp;
  pl.x = G.me.x; pl.y = G.me.y;
  // mirror their starting weapon so their guns exist on the host
  const pool = r.wpn && r.wpn.length ? r.wpn : ['bolt'];
  const first = r.start && pool.indexOf(r.start) >= 0 ? r.start : pool[0];
  const keep = P;
  use(pl); addWeapon(first, pl); use(keep);
  if (r.head) { pl.lv = 5; pl.pending = 4; pl.xpNext = xpFor(5); }
  G.players.push(pl);
  if (pl.lv > G.plv) G.plv = pl.lv;
  return pl;
}

function spreadParty() {
  const n = G.players.length;
  if (n < 2) return;
  const c = G.me, R0 = 34;
  G.players.forEach((pl, i) => {
    if (pl === c) return;
    const a = (i / n) * Math.PI * 2;
    pl.x = c.x + Math.cos(a) * R0; pl.y = c.y + Math.sin(a) * R0;
  });
}

function hostLateJoin(m) {
  const pid = m.pid | 0;
  let pl = G.players.find(p => p.pid === pid);
  if (pl && !pl.loc) {
    // they dropped out and came back: same rider, everything they had earned
    pl.gone = 0; pl.down = 0; pl.downT = 0; pl.revT = 0;
    if (pl.S) pl.hp = Math.max(pl.hp, Math.ceil(pl.S.maxHp * 0.5));
    pl.ifr = Math.max(pl.ifr || 0, 2);
    pl.x = G.me.x + rr(-26, 26); pl.y = G.me.y + rr(-26, 26);
    banner(pl.name + ' is back', '');
  } else if (!pl) {
    const r0 = { pid: pid, name: m.name, char: m.char };
    const ld = NET.loads[pid];
    const r = ld ? Object.assign(r0, { char: ld.char, power: ld.power, baseS: ld.baseS, wpn: ld.wpn, start: ld.start, mast: ld.mast, fang: ld.fang, rerolls: ld.rerolls, revives: ld.revives, look: ld.look }) : r0;
    pl = addMate(r);
    pl.x = G.me.x + rr(-26, 26); pl.y = G.me.y + rr(-26, 26);
    pl.ifr = Math.max(pl.ifr || 0, 2);
    banner(m.name + ' rides in', '');
  } else return;                           // that is us; nothing to do
  const roster = G.players.map(q => ({
    pid: q.pid, name: q.name, char: q.char, power: q.power, baseS: q.baseS,
    mast: q.mast, fang: q.fang, look: q.look,
  }));
  NET.roster = roster;
  ev('all', { k: 'roster', players: roster });
  // hand them the run itself: where it is, and what their rider is carrying
  ev(pid, { k: 'resume', seed: NET.seed, map: NET.map, time: G.time, plv: G.plv, players: roster, you: riderState(pl) });
}

// Everything a rider earned, small enough to send in one message.
function riderState(pl) {
  return {
    lv: pl.lv, xp: pl.xp, xpNext: pl.xpNext, pending: pl.pending | 0,
    coins: pl.coins || 0, rerolls: pl.rerolls || 0, revives: pl.revives || 0,
    hpf: pl.S && pl.S.maxHp ? pl.hp / pl.S.maxHp : 1,
    w: (pl.weapons || []).map(w => ({ id: w.id, lv: w.lv, rolls: w.rolls || [], evo: !!w.evo })),
    p: (pl.passives || []).map(q => ({ id: q.id, lv: q.lv, rolls: q.rolls || [] })),
  };
}

function applyRiderState(st) {
  if (!st || !G) return;
  const pl = G.me, keep = P;
  use(pl);
  try {
    pl.lv = st.lv || 1; pl.xp = st.xp || 0; pl.xpNext = st.xpNext || xpFor(pl.lv);
    pl.pending = st.pending | 0; pl.coins = st.coins || 0;
    pl.rerolls = st.rerolls || 0; pl.revives = st.revives || 0;
    pl.weapons.length = 0;
    for (const w of st.w || []) {
      if (!WEAP[w.id]) continue;
      addWeapon(w.id, pl);
      const nw = pl.weapons[pl.weapons.length - 1];
      if (!nw) continue;
      nw.lv = w.lv || 1; nw.rolls = w.rolls || []; if (w.evo) nw.evo = true;
      wcalc(nw);
    }
    pl.passives.length = 0;
    for (const q of st.p || []) if (PASS[q.id]) pl.passives.push({ id: q.id, lv: q.lv || 1, rolls: q.rolls || [] });
    refreshStats(pl);
    pl.hp = Math.max(1, Math.min(pl.S.maxHp, Math.round((st.hpf || 1) * pl.S.maxHp)));
  } catch (e) { log('could not restore the rider', e); }
  use(keep);
}
function plExists(pid) { return !!(G && G.players.some(p => p.pid === pid)); }

function onLeft(pid) {
  if (MP.on && G) markGone(pid);
  if (!MP.on) renderCoop();
}
function markGone(pid) {
  const pl = G && G.players.find(p => p.pid === pid);
  if (!pl || pl.loc) return;
  pl.gone = 1; pl.down = 0; pl.drv = null;
  banner(pl.name + ' left', '');
  if (MP.host && !G.players.some(p => !p.gone && !p.down)) partyWipe();
}

function dropOut(why) {
  if (!MP.on) return;
  MP.on = 0; MP.host = 1;
  if (G) { for (const pl of G.players) if (!pl.loc) pl.gone = 1; }
  banner(why, 'Carrying on alone');
  // the run continues as a solo run from here
}

function leaveRun() {
  if (!MP.on) return;
  ev('all', { k: 'bye' });
  send({ t: 'leave' });
  if (MP.voice) MP.voice.stop();
  forgetSeat();
  MP.on = 0; MP.host = 1; NET.code = ''; NET.players = [];
  if (G) for (const pl of G.players) if (!pl.loc) pl.gone = 1;
}

// ---------------------------------------------------------------- hooks the game calls
MP.hook.runStart = function () { /* party is seated by beginCoopRun */ };

MP.hook.levelUp = function (pl) {
  if (!MP.on || !MP.host || pl.loc) return;
  pl.picking = 1;
  ev(pl.pid, { k: 'lvl', lv: pl.lv, n: pl.pending });
};

MP.hook.chose = function (o) {
  if (!MP.on || MP.host) return;
  ev('host', { k: 'pick', o: slimOpt(o) });
};

MP.hook.ask = function (pl, kind, arg) {
  if (!MP.host) return;
  if (kind === 'box') { pl.picking = 1; ev(pl.pid, { k: 'box' }); }
};

MP.hook.chestOut = function (pl, kind, res, gold) {
  ev(pl.pid, {
    k: 'chest', kind: kind, gold: gold,
    res: res.map(r => r.ev ? { ev: r.ev.id } : { o: slimOpt(r.o) }),
  });
};

MP.hook.down = function (pl) {
  if (!MP.host) return;
  ev('all', { k: 'banner', a: pl.name + ' is down', b: 'Stand over them to revive' });
};

MP.hook.endRun = function (quit) {
  if (!MP.on || MP.ending) return;
  MP.ending = 1;
  if (MP.host) { ev('all', { k: 'over', quit: !!quit, riders: riderTally() }); send({ t: 'endrun' }); }
};

// What each guest did this run, as the host saw it: their stats and their
// bounty tracker, minus the parts only the guest's own device can know.
function riderTally() {
  const o = {};
  for (const pl of G.players) {
    if (pl === G.me) continue;
    const rt = {};
    if (pl.rt) for (const k in pl.rt) if (RT_LOCAL.indexOf(k) < 0) rt[k] = pl.rt[k];
    o[pl.pid] = { st: pl.st || {}, rt: rt };
  }
  return o;
}
function takeTally(t) {
  const pl = G && G.me;
  if (!pl || !t) return;
  if (t.st) { pl.st = pl.st || {}; for (const k in t.st) if (typeof t.st[k] === 'number') pl.st[k] = Math.max(pl.st[k] || 0, t.st[k]); }
  if (t.rt && pl.rt) for (const k in t.rt) if (RT_LOCAL.indexOf(k) < 0) pl.rt[k] = t.rt[k];
}

MP.dbg = { writeSnap: pl => writeSnap(pl) };
MP.hook.wipe = function () {};
// goop: the host decides who got hit; the guest wipes it off and says so
MP.hook.goop = function (pl) { ev(pl.pid, { k: 'goop' }); };
MP.hook.ungoop = function () { ev('host', { k: 'ungoop' }); };

MP.hook.interact = function () {
  // guests ask the host to work doors, cars, lifts and pickups for them
  if (!MP.on || MP.host) return false;
  const b = new Uint8Array(2); b[0] = 5; b[1] = 1;
  sendBin(b.buffer);
  localPrompt();
  return true;
};

function localPrompt() {
  // instant feedback for the guest: the host confirms by snapshot
  const a = G && G.me && G.me.act;
  if (a && a.t === 'pickup') return;
}

function slimOpt(o) {
  const q = { t: o.t };
  if (o.id) q.id = o.id;
  if (o.roll !== undefined) q.roll = o.roll;
  if (o.v !== undefined) q.v = o.v;
  return q;
}

// ---- guest side of the asks
function guestLevel(d) {
  if (!G || MP.host) return;
  const pl = G.me;
  if (pl.lv < d.lv) pl.lv = d.lv;
  pl.pending = Math.max(d.n || 1, pl.pending);
  if (mode === 'play' && !G.pick) openLevelUp();
}
function guestBox(d) {
  if (!G || MP.host) return;
  const o = genOptions()[0];
  applyOpt(o); banner('Mystery Box', optName(o)); sfx('lvl');
  ev('host', { k: 'pick', o: slimOpt(o), box: 1 });
}
function guestChest(d) {
  if (!G || MP.host) return;
  const res = [];
  for (const r of d.res || []) {
    if (r.ev) { const w = P.weapons.find(x => x.id === r.ev); if (w) { w.evo = true; wcalc(w); res.push({ ev: w }); } }
    else if (r.o) { applyOpt(r.o); res.push({ o: r.o, html: cardHTML(r.o) }); }
  }
  P.coins += d.gold || 0;
  refreshStats();
  showChest(res, d.gold || 0, res.some(r => r.ev), d.kind);
}
function guestOver(d) {
  if (!G || MP.ending) return;
  MP.ending = 1;
  try { takeTally(d.riders && d.riders[MP.pid]); } catch (e) { log('tally', e); }
  endRun(!!d.quit);
}

function hostApplyPick(from, d) {
  const pl = G && G.players.find(p => p.pid === from);
  if (!pl || !d.o) return;
  const keep = P;
  use(pl);
  try { applyOpt(d.o); refreshStats(pl); } catch (e) { log('bad pick', e); }
  use(keep);
  if (!d.box) pl.pending = Math.max(0, pl.pending - 1);
  pl.picking = pl.pending > 0 ? 1 : 0;
  if (pl.pending > 0) ev(pl.pid, { k: 'lvl', lv: pl.lv, n: pl.pending });
}

// ---------------------------------------------------------------- wire format
// ids
const ETYPE = Object.keys(ETYPES);
const PKIND = ['bolt', 'shard', 'arc', 'pulse', 'pool', 'ray', 'dyn', 'btl', 'ice', 'storm', 'hole', 'ball', 'dart', 'fire', 'boom', 'bee', 'saw', 'trap', 'met', 'msh'];
const FXK = ['nova', 'zap', 'beam', 'lash', 'muzzle', 'say', 'hand', 'dice'];
const PICKK = ['coin', 'heal', 'magnet', 'bomb', 'chest', 'insta', 'rapid', 'invuln', 'oil'];
const CARKEYS = typeof CARK !== 'undefined' ? Object.keys(CARK) : ['sedan'];

const SC = 4;                              // 0.25px precision on relative coords
let buf = new ArrayBuffer(192 * 1024), DV = new DataView(buf);
function grow(need) {
  if (need <= buf.byteLength) return;
  buf = new ArrayBuffer(Math.max(need, buf.byteLength * 2)); DV = new DataView(buf);
}

const SNAP_CAP = { e: 240, g: 140, p: 110 };
function writeSnap(pl) {
  const ox = Math.round(pl.x), oy = Math.round(pl.y);
  const hw = VW * VIEWPAD / 2 + 60, hh = VH * VIEWPAD / 2 + 90;
  let o = 0;
  const u8 = v => { DV.setUint8(o, v & 255); o += 1 },
    u16 = v => { DV.setUint16(o, v & 65535); o += 2 },
    i16 = v => { DV.setInt16(o, Math.max(-32768, Math.min(32767, v | 0))); o += 2 },
    f32 = v => { DV.setFloat32(o, v); o += 4 },
    rx = x => i16(Math.round((x - ox) * SC)), ry = y => i16(Math.round((y - oy) * SC));
  const vis = (x, y) => Math.abs(x - pl.x) < hw && Math.abs(y - pl.y) < hh;
  // late-game crowds: send only the nearest few hundred, so a snapshot stays a few KB
  const near = (arr, cap, ok) => {
    const out = [];
    for (const a of arr) if (!a.dead && vis(a.x, a.y) && (!ok || ok(a))) out.push(a);
    if (out.length <= cap) return out;
    const d = a => (a.x - pl.x) * (a.x - pl.x) + (a.y - pl.y) * (a.y - pl.y);
    for (const a of out) a._d = d(a) - (a.boss ? 1e9 : 0);
    // keep the host's order: guests match gems by index between snapshots
    const cut = out.map(a => a._d).sort((p, q) => p - q)[cap - 1];
    let n = 0;
    return out.filter(a => a._d <= cut && n++ < cap);
  };

  grow(256 * 1024);
  u8(3); u8(pl.pid);                       // SNAP_ONE header, server strips the pid
  u8(SNAPV);
  u16(G.tick & 65535);
  f32(G.time); f32(ox); f32(oy);
  // the receiving rider, authoritative
  rx(pl.x); ry(pl.y);
  f32(pl.hp); f32(pl.xp); u8(Math.min(255, pl.lv));
  f32(pl.coins);
  u8((pl.down ? 1 : 0) | (pl.ifr > 0 ? 2 : 0) | (pl.mv ? 4 : 0) | (pl.face > 0 ? 8 : 0) | (pl.picking ? 16 : 0) | (pl.gone ? 32 : 0) | (pl.drv ? 64 : 0));
  u8(Math.min(255, Math.ceil(pl.downT))); u8(Math.min(255, Math.ceil(pl.revT * 50)));
  u8(Math.min(255, Math.ceil(pl.shieldT * 10))); u8(Math.min(255, Math.ceil(pl.instaT))); u8(Math.min(255, Math.ceil(pl.rapidT))); u8(Math.min(255, Math.ceil(pl.invT)));
  u8(Math.min(255, Math.ceil(pl.powT * 10)));
  f32(pl.rayT || 0);
  if (pl.drv) {
    const c = pl.drv;
    rx(c.x); ry(c.y); i16(Math.round(c.a * 1000));
    u8(Math.max(0, CARKEYS.indexOf(c.kind))); u8(Math.max(0, CARCOL.indexOf(c.col)));
    u8((c.wreck ? 1 : 0) | (c.burn > 0 ? 2 : 0) | (c.lit ? 4 : 0));
    u8(Math.max(0, Math.min(255, Math.round(c.hp / (c.mhp || 1) * 255))));
    i16(Math.round((c.vx || 0) / 8)); i16(Math.round((c.vy || 0) / 8));
  }
  // world bits the HUD needs
  u16(Math.min(65535, G.kills)); u8(G.wave.n); u8(Math.min(255, Math.ceil(G.wave.brk))); u8(Math.min(255, Math.ceil(G.wave.t)));
  u8(G.plv); u8(Math.min(255, Math.ceil(G.shake))); u8(Math.max(0, Math.min(255, Math.round((G.flash || 0) * 100))));
  // the rest of the party
  const mates = G.players.filter(p => p !== pl);
  u8(mates.length);
  for (const m of mates) {
    u8(m.pid); rx(m.x); ry(m.y);
    u8(Math.max(0, Math.min(255, Math.round(m.hp / ((m.S && m.S.maxHp) || 100) * 255))));
    u8(Math.min(255, m.lv)); u16(Math.min(65535, Math.floor(m.coins || 0))); u8(Math.round(Math.max(0, Math.min(1, (m.xp || 0) / (m.xpNext || 1))) * 255));
    u8((m.down ? 1 : 0) | (m.gone ? 2 : 0) | (m.mv ? 4 : 0) | (m.face > 0 ? 8 : 0) | (m.drv ? 16 : 0) | (m.invT > 0 ? 32 : 0) | (m.shieldT > 0 ? 64 : 0) | (m.actT > 0 ? 128 : 0));
    u8(Math.min(255, Math.ceil(m.downT))); u8(Math.min(255, Math.ceil(m.revT * 50)));
    if (m.drv) { const c = m.drv; rx(c.x); ry(c.y); i16(Math.round(c.a * 1000)); u8(c.wreck ? 1 : 0); u8(Math.max(0, CARKEYS.indexOf(c.kind))); u8(Math.max(0, CARCOL.indexOf(c.col))); }
  }
  // enemies in view
  let nE = 0; const eAt = o; u16(0);
  for (const e of near(G.enemies, SNAP_CAP.e)) {
    u16(e.id & 65535);
    const ti = ETYPE.indexOf(e.type);
    u8((ti < 0 ? 0 : ti) | (e.pod ? 32 : 0) | (e.ghost ? 64 : 0) | (e.dash ? 128 : 0));
    rx(e.x); ry(e.y);
    u8(Math.max(0, Math.min(255, Math.round(e.hp / e.mhp * 255))));
    u8(Math.max(1, Math.min(255, Math.round(e.sc * 32))));
    u8((e.elite || 0) | (e.fl > 0 ? 4 : 0) | (e.frz > 0 ? 8 : 0) | (e.cop ? (e.cop === 2 ? 48 : 16) : 0) | (e.fc < 0 ? 64 : 0) | (e.boss ? 128 : 0));
    u8((e.psn > 0 ? 1 : 0) | (e.brn > 0 ? 2 : 0) | (e.chm > 0 ? 4 : 0));   // poisoned, burning, a traitor
    nE++;
    if (o > buf.byteLength - 4096) break;
  }
  DV.setUint16(eAt, nE);
  // xp gems
  let nG = 0; const gAt = o; u16(0);
  for (const g of near(G.gems, SNAP_CAP.g)) {
    rx(g.x); ry(g.y); u8((g.v <= 2 ? 0 : g.v <= 9 ? 1 : g.v <= 40 ? 2 : 3) | (g.big ? 4 : 0));
    nG++;
    if (o > buf.byteLength - 4096) break;
  }
  DV.setUint16(gAt, nG);
  // pickups
  let nK = 0; const kAt = o; u16(0);
  for (const k of G.picks) {
    if (k.dead || !vis(k.x, k.y)) continue;
    rx(k.x); ry(k.y); u8(Math.max(0, PICKK.indexOf(k.k)) | (k.big ? 32 : 0) | (k.kind ? k.kind << 6 : 0));
    nK++;
  }
  DV.setUint16(kAt, nK);
  // projectiles other riders fired (this rider predicts their own)
  let nP = 0; const pAt = o; u16(0);
  for (const p of near(G.projs, SNAP_CAP.p, p => p.o !== pl.pid)) {
    const ki = PKIND.indexOf(p.k); if (ki < 0) continue;
    u8(ki); rx(p.x); ry(p.y);
    i16(Math.round((p.vx || 0) / 8)); i16(Math.round((p.vy || 0) / 8));
    u8(Math.min(255, Math.round(p.r || 4)));
    u8(Math.min(255, Math.round((p.R || 0) / 4)));
    u8(Math.min(255, Math.round((p.life || 0) * 20)));
    // what a shot looks like: slippers, parcels, trees, fireworks and the nuke ride on existing kinds
    u8((p.evo ? 1 : 0) | (p.k2 > .9 ? 2 : 0) | (p.tree ? 4 : 0) | (p.slip ? 8 : 0) | (p.box ? 16 : 0) | (p.nuke ? 32 : 0) | (p.fw ? 64 : 0) | (p.k === 'pool' && !p.col ? 128 : 0));
    nP++;
    if (o > buf.byteLength - 4096) break;
  }
  // the Marshal's and the Reaper's shots, so guests can dodge them too
  if (G.mshots) for (const b of G.mshots) {
    if (b.dead || !vis(b.x, b.y) || o > buf.byteLength - 4096) continue;
    u8(PKIND.length - 1); rx(b.x); ry(b.y);
    i16(Math.round(b.vx / 8)); i16(Math.round(b.vy / 8));
    u8(b.big ? 1 : 0); u8(0); u8(Math.min(255, Math.round(Math.max(0, b.l) * 20))); u8(0);
    nP++;
  }
  // goop in flight, drawn where it is in the air
  if (G.goops) for (const b of G.goops) {
    if (b.dead || !vis(b.x, b.y) || o > buf.byteLength - 4096) continue;
    u8(PKIND.length - 1); rx(b.x); ry(b.y - (b.z || 0));
    i16(0); i16(0); u8(2); u8(0); u8(20); u8(0);
    nP++;
  }
  DV.setUint16(pAt, nP);
  // short-lived effects, so guests see novas, beams and whip arcs
  let nF = 0; const fAt = o; u8(0);
  for (const f of G.fx) {
    const ki = FXK.indexOf(f.k); if (ki < 0 || f.l <= 0) continue;
    if (!vis(f.x, f.y)) continue;
    u8(ki); rx(f.x); ry(f.y);
    u8(Math.min(255, Math.round(f.l * 50))); u8(Math.min(255, Math.round(f.m * 50)));
    u16(Math.min(65535, Math.round(f.r || f.hw || 0)));
    i16(Math.round((f.a || 0) * 1000));
    u8(f.dir < 0 ? 1 : 0);
    u8(Math.min(255, Math.round(f.hh || f.w || 0)));
    rx(f.x2 !== undefined ? f.x2 : f.x); ry(f.y2 !== undefined ? f.y2 : f.y);
    u8(colIdx(f.col));
    nF++;
    if (nF >= 40) break;
  }
  DV.setUint8(fAt, nF);
  return buf.slice(0, o);
}

const FXCOL = ['#7aff8a', '#ff7a3a', '#9aff8a', '#5ad8ff', '#ffd36b', '#ff5a5a', '#e0d8b0', '#bfe8ff', '#d8f8ff', '#9affea'];
function colIdx(c) { const i = FXCOL.indexOf(c); return i < 0 ? 0 : i; }

function readSnap(dv) {
  let o = 1;                               // [0] is the kind byte
  const u8 = () => { const v = dv.getUint8(o); o += 1; return v },
    u16 = () => { const v = dv.getUint16(o); o += 2; return v },
    i16 = () => { const v = dv.getInt16(o); o += 2; return v },
    f32 = () => { const v = dv.getFloat32(o); o += 4; return v };
  const ver = u8(); if (ver !== SNAPV) return null;
  const tick = u16(), time = f32(), ox = f32(), oy = f32();
  const rx = () => ox + i16() / SC, ry = () => oy + i16() / SC;
  const s = {
    tick, time, ox, oy,
    me: {}, mates: [], enemies: [], gems: [], picks: [], projs: [], fx: [],
  };
  const M = s.me;
  M.x = rx(); M.y = ry(); M.hp = f32(); M.xp = f32(); M.lv = u8(); M.coins = f32();
  const fl = u8();
  M.down = !!(fl & 1); M.ifr = !!(fl & 2); M.mv = !!(fl & 4); M.face = (fl & 8) ? 1 : -1; M.picking = !!(fl & 16); M.gone = !!(fl & 32);
  M.driving = !!(fl & 64);
  M.downT = u8(); M.revT = u8() / 50; M.shieldT = u8() / 10; M.instaT = u8(); M.rapidT = u8(); M.invT = u8(); M.powT = u8() / 10; M.rayT = f32();
  if (M.driving) {
    M.car = { x: rx(), y: ry(), a: i16() / 1000, kind: CARKEYS[u8()] || 'sedan', col: CARCOL[u8()] || CARCOL[0] };
    const f2 = u8();
    M.car.wreck = f2 & 1; M.car.burn = (f2 & 2) ? 1 : 0; M.car.lit = (f2 & 4) ? 1 : 0;
    M.car.hpf = u8() / 255; M.car.vx = i16() * 8; M.car.vy = i16() * 8;
  }
  s.kills = u16(); s.wave = u8(); s.brk = u8(); s.wt = u8(); s.plv = u8(); s.shake = u8(); s.flash = Math.min(1, u8() / 100);
  const nM = u8();
  for (let i = 0; i < nM; i++) {
    const m = { pid: u8(), x: rx(), y: ry(), hpf: u8() / 255, lv: u8(), coins: u16(), xpf: u8() / 255 };
    const f = u8();
    m.down = !!(f & 1); m.gone = !!(f & 2); m.mv = !!(f & 4); m.face = (f & 8) ? 1 : -1; m.driving = !!(f & 16); m.inv = !!(f & 32); m.shield = !!(f & 64); m.act = !!(f & 128);
    m.downT = u8(); m.revT = u8() / 50;
    if (m.driving) { m.cx = rx(); m.cy = ry(); m.ca = i16() / 1000; m.cw = u8(); m.ck = CARKEYS[u8()] || 'sedan'; m.cc = u8(); }
    s.mates.push(m);
  }
  const nE = u16();
  for (let i = 0; i < nE; i++) {
    const id = u16(), tb = u8(), x = rx(), y = ry(), hpf = u8() / 255, sc = u8() / 32, f = u8(), sf = u8();
    s.enemies.push({
      id, type: ETYPE[tb & 31] || 'crawler', pod: !!(tb & 32), ghost: !!(tb & 64), dash: !!(tb & 128),
      x, y, hpf, sc, elite: f & 3, fl: !!(f & 4), frz: !!(f & 8), cop: (f & 48) === 48 ? 2 : (f & 48) === 16 ? 1 : 0,
      fc: (f & 64) ? -1 : 1, boss: !!(f & 128), psn: sf & 1, brn: (sf >> 1) & 1, chm: (sf >> 2) & 1,
    });
  }
  const nG = u16();
  for (let i = 0; i < nG; i++) { const x = rx(), y = ry(), t = u8(); s.gems.push({ x, y, tier: t & 3, big: !!(t & 4) }); }
  const nK = u16();
  for (let i = 0; i < nK; i++) { const x = rx(), y = ry(), t = u8(); s.picks.push({ x, y, k: PICKK[t & 31] || 'coin', big: !!(t & 32), kind: t >> 6 }); }
  const nP = u16();
  for (let i = 0; i < nP; i++) {
    const k = PKIND[u8()] || 'bolt', x = rx(), y = ry(), vx = i16() * 8, vy = i16() * 8, r = u8(), R0 = u8() * 4, life = u8() / 20, f = u8();
    s.projs.push({ k, x, y, vx, vy, r, R: R0, life, evo: !!(f & 1), k2: (f & 2) ? 1 : 0, f });
  }
  const nF = u8();
  for (let i = 0; i < nF; i++) {
    const k = FXK[u8()] || 'nova', x = rx(), y = ry(), l = u8() / 50, m = u8() / 50, r = u16(), a = i16() / 1000, dir = u8(), hh = u8(), x2 = rx(), y2 = ry(), ci = u8();
    s.fx.push({ k, x, y, l, m, r, hw: r, a, dir: dir ? -1 : 1, hh, w: hh, x2, y2, col: FXCOL[ci] || '#7aff8a' });
  }
  return s;
}

// ---------------------------------------------------------------- host tick
let snapT = 0, worldT = 0;
MP.hook.tick = function (dt) {
  if (!MP.on || !MP.host) return;
  G.tick = (G.tick || 0) + 1;
  if (G.map.fixed) {
    worldT -= dt;
    if (worldT <= 0) {
      worldT = TICK_WORLD;
      if (G.map.city) {                    // traffic is culled around each rider
        for (const pl of G.players) {
          if (pl.loc || pl.gone) continue;
          const w = worldState(pl);
          if (w) ev(pl.pid, { k: 'w', w: w });
        }
      } else {
        const w = worldState(G.me);
        if (w) ev('all', { k: 'w', w: w });
      }
    }
  }
  snapT -= dt;
  if (snapT > 0) return;
  snapT = TICK_SNAP;
  // a slow uplink must not queue snapshots: stale ones only add lag, so skip this beat
  if (NET.ws && NET.ws.bufferedAmount > 48 * 1024) return;
  for (const pl of G.players) {
    if (pl.loc || pl.gone) continue;
    const keep = P; use(G.me);
    try { sendBin(writeSnap(pl)); } catch (e) { log('snap fail', e); }
    use(keep);
  }
};

function onBin(dv) {
  const kind = dv.getUint8(0);
  if (kind === 1) {                        // a guest's input (host only)
    if (!MP.on || !MP.host || !G) return;
    const pid = dv.getUint8(1), pl = G.players.find(p => p.pid === pid);
    if (!pl) return;
    pl.ix = dv.getInt8(2) / 100; pl.iy = dv.getInt8(3) / 100;
    const b = dv.getUint8(4);
    pl.lastIn = performance.now();
    if (b & 1) { const keep = P; use(pl); usePower(); use(keep); }
    if (b & 2) { const keep = P; use(pl); kinoInteractHost(pl); use(keep); }
    return;
  }
  if (kind === 5) {                        // a guest asked to interact
    if (!MP.on || !MP.host || !G) return;
    const pid = dv.getUint8(1), pl = G.players.find(p => p.pid === pid);
    if (pl) { const keep = P; use(pl); kinoInteractHost(pl); use(keep); }
    return;
  }
  if (kind === 2) {                        // snapshot (guest only)
    if (!MP.on || MP.host || !G) return;
    const s = readSnap(dv);
    if (!s) return;
    snapState.push(s);
    return;
  }
  if (kind === 4) return;
}

// ---------------------------------------------------------------- fixed-map world
// Open ground needs nothing: the terrain is seeded, so every client builds it
// the same. The theatre, the mine and the city carry progress (doors bought,
// how deep the lift went, where the traffic is) that only the host can know.
function worldState(pl) {
  const w = {};
  if (G.map.cave) {
    const m = G.mine;
    if (!m) return null;
    w.m = {
      d: m.depth, oil: Math.round(m.oil), key: m.key ? 1 : 0, kp: m.keyPos || null,
      ds: m.desc > 0 ? 1 : 0,
      bz: (m.L && m.L.braz) ? m.L.braz.map(b => (b.lit ? 1 : 0) + (b.ch ? 2 : 0)) : null,
    };
  } else if (G.map.city) {
    const c = G.city;
    if (!c) return null;
    const cs = c.cars, out = [], ox = pl ? pl.x : cam.x, oy = pl ? pl.y : cam.y;
    for (let i = 0; i < cs.length; i++) {
      const v = cs[i];
      if (Math.abs(v.x - ox) > VW * .75 || Math.abs(v.y - oy) > VH * .75) continue;
      out.push([i, Math.round(v.x), Math.round(v.y), Math.round(v.a * 100),
        Math.round(v.hp), (v.wreck ? 1 : 0) | (v.burn > 0 ? 2 : 0) | (v.lit ? 4 : 0)]);
      if (out.length > 60) break;
    }
    w.c = { heat: Math.round(c.heat * 10) / 10, ring: c.ring, rt: Math.round(c.ringT), mw: c.mowed, cars: out,
      lk: c.lkp ? [Math.round(c.lkp.x), Math.round(c.lkp.y)] : null, sn: (c.seenT > 0 ? 1 : 0) | (c.out ? 2 : 0) };
  } else {
    const k = G.kino;
    if (!k) return null;
    w.k = {
      o: [...k.opened], p: k.power ? 1 : 0, l: k.linked ? 1 : 0, tc: Math.round(k.teleCd || 0),
      bl: k.box ? k.box.loc : 0, br: (k.box && k.box.roll > 0) ? 1 : 0,
      ip: k.inProj ? 1 : 0, rt: k.rayTaken ? 1 : 0,
    };
  }
  return w;
}

function applyWorld(w) {
  if (!w || !G || !G.map.fixed) return;
  if (w.k && G.kino) {
    const k = G.kino, was = k.opened.size;
    k.opened = new Set(w.k.o);
    if (k.opened.size !== was) { try { kinoRooms(k) } catch (e) {} }
    k.power = !!w.k.p; k.linked = !!w.k.l; k.teleCd = w.k.tc;
    k.inProj = !!w.k.ip; k.rayTaken = !!w.k.rt;
    if (k.box) { k.box.loc = w.k.bl; if (!w.k.br) k.box.roll = 0; }
  }
  if (w.m && G.mine) {
    const m = G.mine;
    if (m.depth !== w.m.d) { try { mineEnter(w.m.d) } catch (e) { log('depth fail', e) } }
    m.oil = w.m.oil; m.key = w.m.key; m.keyPos = w.m.kp; m.desc = w.m.ds ? Math.max(m.desc, .1) : 0;
    if (w.m.bz && m.L && m.L.braz) m.L.braz.forEach((b, i) => { const v = w.m.bz[i] || 0; b.lit = v & 1; b.ch = (v & 2) ? 1 : 0 });
  }
  if (w.c && G.city) {
    const ct = G.city;
    ct.heat = w.c.heat; ct.ring = w.c.ring; ct.ringT = w.c.rt; ct.mowed = w.c.mw;
    ct.lkp = w.c.lk ? { x: w.c.lk[0], y: w.c.lk[1] } : null; ct.seenT = (w.c.sn & 1) ? 1 : 0; ct.out = (w.c.sn & 2) ? 1 : 0;
    for (const r of w.c.cars) {
      const v = ct.cars[r[0]];
      if (!v || v === G.me.drv) continue;
      v.hx = r[1]; v.hy = r[2]; v.a = r[3] / 100; v.hp = r[4];
      v.wreck = !!(r[5] & 1); v.burn = (r[5] & 2) ? Math.max(v.burn || 0, .5) : 0; v.lit = !!(r[5] & 4);
      if (v.x === undefined || Math.hypot(v.hx - v.x, v.hy - v.y) > 220) { v.x = v.hx; v.y = v.hy }
    }
  }
}

// guests do not run the city's own update, so ease traffic toward the host's word
function easeCars(dt) {
  if (!G.city) return;
  const f = Math.min(1, dt * 12);
  for (const v of G.city.cars) {
    if (v.hx === undefined || v === G.me.drv) continue;
    v.x += (v.hx - v.x) * f; v.y += (v.hy - v.y) * f;
  }
}

function kinoInteractHost(pl) {
  const a = pl.act;
  if (!a) return;
  if (a.t === 'pickup') {
    const o = G.players.find(x => x.down && !x.gone && Math.hypot(x.x - pl.x, x.y - pl.y) < 48);
    if (o) o.revT = Math.max(o.revT, REVIVE_HOLD * .5);
    return;
  }
  if (G.map.cave) mineInteract();
  else if (G.map.city) cityInteract();
  else kinoInteractRaw();
}
// the theatre branch of kinoInteract without the co-op redirect
function kinoInteractRaw() {
  const saved = MP.hook.interact; MP.hook.interact = null;
  try { kinoInteract(); } finally { MP.hook.interact = saved; }
}

// ---------------------------------------------------------------- guest tick
const snapState = {
  a: null, b: null, t: 0, lastTick: -1,
  reset() { this.a = this.b = null; this.t = 0; this.lastTick = -1; },
  push(s) {
    if (s.tick === this.lastTick) return;
    this.lastTick = s.tick;
    this.a = this.b || s; this.b = s; this.t = 0;
    NET.lastSnap = performance.now();
  },
  // 0..1 across the pair
  k() { return this.a === this.b ? 1 : Math.min(1, this.t / TICK_SNAP); },
};

let inT = 0;
MP.hook.gTick = function (dt) {
  if (!MP.on || MP.host || !G) return;
  const pl = G.me;
  G.time += dt;
  snapState.t += dt;

  // 1. our own rider: read the sticks, predict, send
  use(pl);
  updPlayer(dt);
  updPower(dt);
  if (pl.rt) trkTick(pl, dt);
  inT -= dt;
  if (inT <= 0) {
    inT = TICK_IN;
    const b = new Uint8Array(4);
    b[0] = 1;
    b[1] = Math.max(-100, Math.min(100, Math.round(pl.mx * 100))) & 255;
    b[2] = Math.max(-100, Math.min(100, Math.round(pl.my * 100))) & 255;
    b[3] = (powWanted ? 1 : 0);
    powWanted = 0;
    const dvb = new DataView(b.buffer);
    dvb.setInt8(1, Math.max(-100, Math.min(100, Math.round(pl.mx * 100))));
    dvb.setInt8(2, Math.max(-100, Math.min(100, Math.round(pl.my * 100))));
    sendBin(b.buffer);
  }

  // 2. our own guns, for the feel of it (damage is the host's call)
  if (!pl.down && !pl.jam) updWeapons(pl.rapidT > 0 ? dt * 2 : dt);
  updProjs(dt);
  if (typeof updPets === 'function') updPets(dt);
  compact(G.projs);
  updMisc(dt);

  // 3. fold in the latest word from the host
  applySnap(dt);

  // 4. camera and the rest of the local trimmings
  const k = Math.min(1, dt * 8);
  cam.x += (pl.x - cam.x) * k; cam.y += (pl.y - cam.y) * k;
  updZoom(dt);
  updBuildings();
  if (G.map.fixed) {
    const kk = G.kino;
    if (kk) { kk.flowT -= dt; if (kk.flowT <= 0) { kk.flowT = .25; try { kinoFlow() } catch (e) {} } }
    if (G.map.cave) { try { mineActFor(pl, G.mine, FM) } catch (e) {} }
    else if (G.map.city) { easeCars(dt); try { cityAct(G.city.cars, pl.drv, pl) } catch (e) {} }
    else { try { kinoActFor(pl, G.kino, KINO) } catch (e) {} }
    actLabel();
  }
  G.shake = Math.max(0, G.shake - dt * 20);
  if (pl.hurtFl > 0) pl.hurtFl -= dt;
  G.flash = Math.max(0, G.flash - dt);
  prefetch(G.map, cam.x, cam.y);
  if (performance.now() - NET.lastSnap > 6000 && NET.lastSnap) { NET.lastSnap = performance.now(); banner('Host is quiet…', 'Still trying'); }
};

let powWanted = 0;
MP.hook.power = function () { powWanted = 1; };

function applySnap(dt) {
  const s = snapState.b;
  if (!s) return;
  const a = snapState.a, k = snapState.k(), pl = G.me;
  const lerp2 = (p, q) => p + (q - p) * k;

  // our own rider: trust the host, but slide instead of snapping
  const hx = s.me.x, hy = s.me.y;
  const dx = hx - pl.x, dy = hy - pl.y, d = Math.hypot(dx, dy);
  if (d > 90 || s.me.down) { pl.x = hx; pl.y = hy; }
  else if (d > 1.2) { const f = Math.min(1, dt * 7); pl.x += dx * f; pl.y += dy * f; }
  if (pl.hp > s.me.hp + .5) { pl.hurtFl = .25; sfx('hurt'); G.shake = Math.min(8, G.shake + 3); }
  // the host does the collecting, so the chime has to come off the XP going up
  if (s.me.xp > pl.xp + .01 || s.me.lv > pl.lv) sfx('gem');
  pl.hp = s.me.hp; pl.xp = s.me.xp; pl.coins = s.me.coins;
  if (s.me.lv > pl.lv) pl.lv = s.me.lv;
  pl.xpNext = xpFor(pl.lv);
  pl.shieldT = s.me.shieldT; pl.instaT = s.me.instaT; pl.rapidT = s.me.rapidT; pl.invT = s.me.invT;
  // the power button's cooldown, and how long a timed power (a ride, the blades) has left
  pl.powT = s.me.powT;
  { const pw = POWERS[pl.power], st = pl.S; pl.actT = pw && pw.dur && st ? Math.max(0, pw.dur * (st.duration || 1) - (pw.cd * st.cd * (st.pcd || 1) - s.me.powT)) : 0; }
  pl.rayT = s.me.rayT;
  if (s.me.driving) {
    const c0 = s.me.car, am = a && a.me && a.me.driving ? a.me.car : null;
    if (!pl.drv) pl.drv = { kind: c0.kind, col: c0.col, x: c0.x, y: c0.y, a: c0.a, vx: 0, vy: 0, spin: 0, wreck: 0, burn: 0, lit: 0, hp: 1, mhp: 1, wid: (CARK[c0.kind] || CARK.sedan).wid, len: (CARK[c0.kind] || CARK.sedan).len };
    const c = pl.drv;
    c.x = am ? lerp2(am.x, c0.x) : c0.x; c.y = am ? lerp2(am.y, c0.y) : c0.y;
    c.a = c0.a; c.kind = c0.kind; c.col = c0.col; c.wreck = c0.wreck; c.burn = c0.burn; c.lit = c0.lit;
    c.vx = c0.vx; c.vy = c0.vy; c.hp = c0.hpf; c.mhp = 1;
    c.wid = (CARK[c0.kind] || CARK.sedan).wid; c.len = (CARK[c0.kind] || CARK.sedan).len;
  } else pl.drv = null;
  if (!pl.down && s.me.down) { pl.down = 1; banner('You are down', 'A mate can pick you up'); }
  if (pl.down && !s.me.down) { pl.down = 0; banner('Back on your feet', ''); }
  pl.downT = s.me.downT; pl.revT = s.me.revT;
  if (s.me.ifr && pl.ifr <= 0) pl.ifr = .2;
  G.kills = s.kills; G.plv = s.plv; G.time = s.time;
  G.wave.n = s.wave; G.wave.brk = s.brk; G.wave.t = s.wt;
  if (s.shake > G.shake) G.shake = s.shake;
  if (s.flash > G.flash) G.flash = s.flash;

  // the rest of the party
  for (const m of s.mates) {
    let p = G.players.find(x => x.pid === m.pid);
    if (!p) { p = addMate({ pid: m.pid, name: (NET.players.find(q => q.pid === m.pid) || {}).name || 'Rider', char: 'gunslinger' }); }
    const am = a && a.mates.find(x => x.pid === m.pid);
    p.x = am ? lerp2(am.x, m.x) : m.x;
    p.y = am ? lerp2(am.y, m.y) : m.y;
    p.hp = m.hpf * ((p.S && p.S.maxHp) || 100); p.lv = m.lv; p.coins = m.coins; p.xpf = m.xpf;
    p.down = m.down ? 1 : 0; p.gone = m.gone ? 1 : 0; p.mv = m.mv ? 1 : 0; p.face = m.face;
    p.downT = m.downT; p.revT = m.revT;
    p.invT = m.inv ? 1 : 0; p.shieldT = m.shield ? 1 : 0; p.actT = m.act ? 1 : 0;
    if (m.driving) {
      if (!p.drv) p.drv = { kind: m.ck || 'sedan', col: CARCOL[m.cc || 0] || CARCOL[0], x: m.cx, y: m.cy, a: m.ca, vx: 0, vy: 0, wid: 11, len: 24, wreck: 0, burn: 0, spin: 0, hp: 1, mhp: 1 };
      const c = p.drv;
      c.x = am && am.driving ? lerp2(am.cx, m.cx) : m.cx;
      c.y = am && am.driving ? lerp2(am.cy, m.cy) : m.cy;
      c.a = m.ca; c.wreck = m.cw;
    } else p.drv = null;
  }

  // world entities: rebuild the arrays, interpolating what we can match up
  const prev = G.eMap || new Map();
  const next = new Map();
  G.enemies.length = 0;
  // index the older snapshot once, not a linear search per enemy per frame
  let aMap = null;
  if (a && a !== s) { if (!a.eIdx) { a.eIdx = new Map(); for (const q of a.enemies) a.eIdx.set(q.id, q); } aMap = a.eIdx; }
  for (const e of s.enemies) {
    const old = prev.get(e.id);
    const h = hash32(e.id);
    const o = old || {
      id: e.id, vi: h % 12, ph: (h >>> 8) / 16777216 * Math.PI * 2, kx: 0, ky: 0, kt: 0, chill: 0, sc: e.sc, r: 12,
    };
    const ae = aMap ? aMap.get(e.id) : null;
    o.x = ae ? lerp2(ae.x, e.x) : e.x;
    o.y = ae ? lerp2(ae.y, e.y) : e.y;
    o.type = e.type; o.pod = e.pod ? 1 : 0; o.ghost = e.ghost ? 1 : 0; o.dash = e.dash ? 1 : 0;
    o.sc = e.sc; o.r = (ETYPES[e.type] ? ETYPES[e.type].r : 12) * e.sc;
    o.mhp = 100; o.hp = e.hpf * 100;
    o.elite = e.elite; o.fl = e.fl ? .09 : 0; o.frz = e.frz ? 1 : 0; o.cop = e.cop; o.fc = e.fc;
    o.psn = e.psn; o.brn = e.brn; o.chm = e.chm;
    o.dead = 0; o.vx = e.dash ? (e.fc > 0 ? 1 : -1) : 0;
    G.enemies.push(o); next.set(e.id, o);
  }
  // anything that vanished within sight probably died: throw some blood
  // (a full snapshot is capped to the nearest few hundred, so then a vanish may just be distance)
  if (prev.size && s.enemies.length < SNAP_CAP.e) for (const [id, o] of prev) {
    if (next.has(id)) continue;
    if (Math.abs(o.x - pl.x) > VW * .6 || Math.abs(o.y - pl.y) > VH * .6) continue;
    burst(o.x, o.y - (o.r || 12) * 1.4, mixh(BLOODCOL[G.map.id], '#ff2020', .35), o.elite ? 20 : 6, o.elite ? 240 : 140, 1);
    if (o.elite) { G.shake = Math.min(8, G.shake + 4); sfx('boom'); }
  }
  G.eMap = next;

  // Gems carry no id, but the host's array keeps its order, so while the count
  // is unchanged index i is the same gem in both snapshots — enough to slide a
  // gem that is flying towards you instead of hopping it 16 times a second.
  const ag = a && a !== s && a.gems.length === s.gems.length ? a.gems : null;
  G.gems.length = 0;
  for (let i = 0; i < s.gems.length; i++) {
    const g = s.gems[i], o = ag ? ag[i] : null;
    G.gems.push({ x: o ? lerp2(o.x, g.x) : g.x, y: o ? lerp2(o.y, g.y) : g.y, v: [1, 5, 20, 60][g.tier], big: g.big ? 1 : 0, m: 0, sp: 0 });
  }
  const ak = a && a !== s && a.picks.length === s.picks.length ? a.picks : null;
  G.picks.length = 0;
  for (let i = 0; i < s.picks.length; i++) {
    const q = s.picks[i], o = ak ? ak[i] : null;
    G.picks.push({ x: o ? lerp2(o.x, q.x) : q.x, y: o ? lerp2(o.y, q.y) : q.y, k: q.k, big: q.big ? 1 : 0, kind: q.kind, m: 0, sp: 0 });
  }

  // other riders' shots: keep ours (predicted) and replace theirs
  G.projs = G.projs.filter(p => p.o === pl.pid && !p.dead);
  G.mshots = s.projs.filter(p => p.k === 'msh').map(p => ({ x: p.x, y: p.y, vx: p.vx, vy: p.vy, l: p.life, big: p.r ? 1 : 0, col: p.r === 2 ? '#9aff3a' : p.r ? '#a87aff' : null }));
  for (const p of s.projs) {
    if (p.k === 'msh') continue;
    G.projs.push({
      k: p.k, x: p.x, y: p.y, vx: p.vx, vy: p.vy, r: p.r, R: p.R, life: p.life, ml: (p.f & 4) ? p.life + 1 : Math.max(p.life, .1),
      dmg: 0, pierce: 0, hit: new Set(), evo: p.evo, k2: p.k2, o: -1, rot: 0, sd: 0, z: 0, vz: 0,
      col: (p.f & 128) ? undefined : (p.f & 4) ? '#6aff8a' : (p.f & 64) ? '#ff5ad8' : (p.f & 32) ? '#ffe060' : (p.f & 16) ? '#ffb040' : p.k === 'shard' ? '#bfe8ff' : '#ffd07a',
      tree: (p.f & 4) ? 1 : 0, slip: (p.f & 8) ? 1 : 0, box: (p.f & 16) ? 1 : 0, nuke: (p.f & 32) ? 1 : 0, fw: (p.f & 64) ? 1 : 0,
    });
  }
  // host-side effects
  for (const f of s.fx) {
    if (G.fx.length > 120) break;
    if (G.fx.some(q => q.net && q.k === f.k && Math.abs(q.x - f.x) < 2 && Math.abs(q.y - f.y) < 2)) continue;
    G.fx.push(Object.assign({ net: 1 }, f));
  }
}

function hash32(i) { let x = Math.imul(i ^ 0x9e3779b9, 0x85ebca6b); x ^= x >>> 13; x = Math.imul(x, 0xc2b2ae35); x ^= x >>> 16; return x >>> 0; }

// ---------------------------------------------------------------- wiring
function wire() {
  const b = $('bCoop');
  if (b) b.onclick = () => { unlockAudio(); openCoop(); };
  const cc = $('coopCreate'); if (cc) cc.onclick = doCreate;
  const cj = $('coopJoin'); if (cj) cj.onclick = () => doJoin($('coopCode').value);
  const cq = $('coopQuick'); if (cq) cq.onclick = doQuick;
  const ci = $('coopCode');
  if (ci) {
    ci.addEventListener('input', () => { ci.value = ci.value.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 4); });
    ci.addEventListener('keydown', e => { if (e.key === 'Enter') doJoin(ci.value); e.stopPropagation(); });
  }
  const cn = $('coopName');
  if (cn) {
    cn.addEventListener('change', () => { const v = cn.value.trim(); if (v) { setName(v); NET.name = v; send({ t: 'me', name: v }); } });
    cn.addEventListener('keydown', e => e.stopPropagation());
  }
  // leaving a co-op run means leaving the posse, not ending everyone's night
  const q = $('pQuit');
  if (q) q.onclick = () => {
    if (MP.on) {
      if (MP.host) { endRun(true); }
      else { leaveRun(); endRun(true); }
      return;
    }
    if (mode === 'pause') endRun(true);
  };
  const r = $('oRetry');
  if (r) r.onclick = () => {
    if (NET.code) { MP.on = 0; MP.ending = 0; G = null; openCoop(); return; }
    MP.on = 0; startRun();
  };
  const m = $('oMenu');
  if (m) m.onclick = () => { if (MP.on || NET.code) { leaveRun(); } MP.on = 0; toTitle(); };
  const ok = $('chOk');
  if (ok) ok.onclick = () => { if (mode === 'chest' || (G && G.pick)) afterModal(); };
  paintTag();

  // Back from the app switcher: reclaim the seat at once instead of waiting out
  // the backoff. Same when the phone decides the socket is dead on resume.
  // Only while the co-op screen is up: being handed back into a lobby you are
  // not looking at would be a surprise, and the seat keeps waiting either way
  // (opening Co-op again picks it back up).
  const wake = () => {
    if (document.visibilityState !== 'visible' || mode !== 'coop') return;
    if (NET.state !== 'off') return;
    if (seatFresh() && NET.code) { NET.resuming = 1; retrySoon(true); }
    else connect(() => send({ t: 'list' }));
  };
  addEventListener('visibilitychange', wake);
  addEventListener('focus', wake);
  addEventListener('online', wake);

  // a shared ?lobby=CODE link walks straight into the posse
  try {
    const q = new URLSearchParams(location.search).get('lobby');
    if (q && /^[A-Za-z0-9]{4}$/.test(q)) setTimeout(() => { openCoop(); doJoin(q); }, 50);
  } catch (e) {}
}

if (document.readyState === 'loading') addEventListener('DOMContentLoaded', wire);
else wire();

// keep the title tag honest without hammering the socket
setInterval(() => {
  if (mode !== 'title' || NET.state !== 'off' || MP.on) return;
  fetch(httpBase + '/health', { cache: 'no-store' })
    .then(r => r.ok ? r.json() : null)
    .then(j => { if (j && j.ok) { const t = $('coopTag'); if (t) { t.textContent = 'server up'; t.className = 'ok'; } } })
    .catch(() => {});
}, 20000);

// --------------------------------------------------- hooks for voice.js
// Optional layer: if voice.js never loads, none of this is ever called.
MP.httpBase = () => httpBase;
MP.vsend = (to, v) => { if (NET.code) ev(to, { k: 'v', v: v }); };
MP.vroster = () => NET.players.filter(p => !p.away && p.pid !== NET.pid).map(p => p.pid);
MP.vname = pid => { const p = NET.players.find(x => x.pid === pid); return p ? p.name : 'Rider'; };
MP.leaveRun = leaveRun;
MP.NET = NET;
log('co-op layer ready, server', URL_WS);
})();
