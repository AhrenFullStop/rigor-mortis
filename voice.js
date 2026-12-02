/* Rigor Mortis co-op voice.
 *
 * Peer to peer, not through the server: every rider in voice opens a direct
 * WebRTC audio link to every other one (four riders is six links at most), so
 * the only hop is phone -> mate's phone. The lobby socket is used to trade
 * offers and ICE candidates and for nothing else.
 *
 * Entirely optional, like mp.js: if this file never loads, MP.voice stays
 * undefined and co-op plays exactly as before. If it loads where WebRTC or a
 * microphone is not available, the button says so and the game is untouched.
 *
 * Opt in only. Nothing connects, and no microphone is asked for, until the
 * rider taps the voice button -- a direct link means the riders you are
 * talking to can see your IP address, so that is never done behind their back.
 */
(function () {
if (typeof MP === 'undefined' || !MP.hook) return;

const RTC = window.RTCPeerConnection || window.webkitRTCPeerConnection;
// A microphone needs a secure context: https, or localhost. The PC's own LAN
// mirror is plain http, so say so instead of failing at the tap.
const secure = window.isSecureContext !== false;
const canVoice = !!(RTC && secure && navigator.mediaDevices && navigator.mediaDevices.getUserMedia);
const why = !RTC ? 'no WebRTC here' : !secure ? 'voice needs https' : !canVoice ? 'no microphone here' : '';

// STUN gets two riders talking directly on most home broadband. It is not
// enough on a lot of mobile networks: carrier-grade NAT hands every connection
// a different outside port, so there is no hole to punch and the call sits
// there silent. That needs a TURN relay, which the lobby server hands out at
// /api/ice when one is configured. Falling back to plain STUN keeps voice
// working wherever it already did.
let ICE = [
  { urls: ['stun:stun.l.google.com:19302', 'stun:stun1.l.google.com:19302', 'stun:stun.cloudflare.com:3478'] },
];
let haveTurn = false, iceAt = 0;
// A TURN server can also be pinned by hand:
//   localStorage['rm.voice.turn'] = JSON.stringify({urls:'turn:host:3478',username:'u',credential:'p'})
function localTurn() {
  try {
    const t = JSON.parse(localStorage.getItem('rm.voice.turn') || 'null');
    return t && t.urls ? t : null;
  } catch (e) { return null; }
}
async function loadIce() {
  const mine = localTurn();
  if (mine) { ICE = [ICE[0], mine]; haveTurn = true; return; }
  if (haveTurn && Date.now() - iceAt < 6 * 3600e3) return;   // credentials still good
  if (!MP.httpBase) return;
  try {
    const r = await fetch(MP.httpBase() + '/api/ice', { cache: 'no-store' });
    const j = await r.json();
    if (j && j.iceServers && j.iceServers.length) {
      ICE = j.iceServers;
      haveTurn = !!j.turn;
      iceAt = Date.now();
      log('ice servers', ICE.length, haveTurn ? 'with TURN' : 'STUN only');
    }
  } catch (e) { log('no ice config from the server', e); }
}

const MIC = {
  channelCount: 1,
  echoCancellation: true,      // the game is loud; without this mates hear themselves
  noiseSuppression: true,
  autoGainControl: true,
  sampleRate: 48000,
};

const SPEAK_ON = 0.028, SPEAK_OFF = 0.014;   // rms thresholds, with hysteresis
const log = (...a) => { if (window.MPDEBUG) console.log('[voice]', ...a); };

const me = () => (MP.net ? MP.net.pid : MP.pid);

const V = {
  on: false, muted: false, joining: false, err: '',
  stream: null, ac: null, peers: new Map(),   // pid -> peer
  talk: new Set(),                            // pids currently speaking, us included
};

// ---------------------------------------------------------------- peers
function peer(pid) {
  let p = V.peers.get(pid);
  if (p) return p;
  const pc = new RTC({ iceServers: ICE, bundlePolicy: 'max-bundle', rtcpMuxPolicy: 'require' });
  p = { pid: pid, pc: pc, state: 'connecting', audio: null, an: null, src: null, making: false, polite: me() > pid, t0: Date.now(), tries: 0 };

  pc.onicecandidate = e => { if (e.candidate) MP.vsend(pid, { t: 'ice', c: e.candidate.toJSON() }); };
  pc.onconnectionstatechange = () => {
    const s = pc.connectionState;
    p.state = s === 'connected' ? 'live' : s === 'failed' ? 'failed' : s === 'closed' ? 'off' : 'connecting';
    if (s === 'connected') p.tries = 0;
    // A failed link used to be torn down and rebuilt forever, in silence. Try
    // an ICE restart, then a fresh connection, then say out loud that these two
    // networks will not talk to each other.
    if (s === 'failed' && V.on) {
      p.tries = (p.tries || 0) + 1;
      if (p.tries === 1 && !p.polite) { log('peer', pid, 'failed: restarting ice'); try { pc.restartIce(); } catch (e) {} offer(p); }
      else if (p.tries <= 3) { log('peer', pid, 'failed: rebuilding'); const n = p.tries; closePeer(pid); const q = peer(pid); q.tries = n; hail(pid); }
      else giveUp(pid);
    }
    paint();
  };
  pc.ontrack = e => {
    const st = e.streams[0] || new MediaStream([e.track]);
    hear(p, st);
    lowLatency(e.receiver);
  };
  pc.onnegotiationneeded = () => { if (!p.polite) offer(p); };

  if (V.stream) for (const t of V.stream.getTracks()) pc.addTrack(t, V.stream);
  else pc.addTransceiver('audio', { direction: 'recvonly' });

  V.peers.set(pid, p);
  return p;
}

async function offer(p) {
  if (p.making) return;
  p.making = true;
  try {
    const o = await p.pc.createOffer();
    o.sdp = tune(o.sdp);
    await p.pc.setLocalDescription(o);
    MP.vsend(p.pid, { t: 'sdp', s: p.pc.localDescription.toJSON ? p.pc.localDescription.toJSON() : { type: o.type, sdp: o.sdp } });
  } catch (e) { log('offer failed', e); }
  p.making = false;
}

// Opus knobs that actually matter for chat: short frames, in-band FEC so a lost
// packet does not punch a hole, mono and a modest bitrate for phone uplinks.
function tune(sdp) {
  return sdp.replace(/a=fmtp:(\d+) ([^\r\n]*minptime=\d+[^\r\n]*)/g,
    (m, pt, body) => 'a=fmtp:' + pt + ' ' + body.replace(/minptime=\d+/, 'minptime=10') +
      (/useinbandfec/.test(body) ? '' : ';useinbandfec=1') +
      (/maxaveragebitrate/.test(body) ? '' : ';maxaveragebitrate=32000') +
      (/stereo/.test(body) ? '' : ';stereo=0'));
}

// Ask the jitter buffer to stay short. Both of these are best-effort: where the
// browser does not know them, nothing happens and we keep the default.
function lowLatency(receiver) {
  if (!receiver) return;
  try { receiver.jitterBufferTarget = 60; } catch (e) {}
  try { receiver.playoutDelayHint = 0.06; } catch (e) {}
}

function hear(p, stream) {
  if (!p.audio) {
    const a = new Audio();
    a.autoplay = true;
    a.playsInline = true;
    a.setAttribute('playsinline', '');
    a.volume = 1;
    // Safari on iOS will not play an element that is not in the page, and an
    // element it never sees is an element it never unblocks either.
    a.style.cssText = 'position:fixed;left:0;top:0;width:1px;height:1px;opacity:0;pointer-events:none';
    try { document.body.appendChild(a); } catch (e) {}
    p.audio = a;
  }
  p.audio.srcObject = stream;
  start(p);
  watch(p, stream);
}

function start(p) {
  if (!p.audio) return;
  const go = p.audio.play();
  if (go && go.catch) go.catch(e => { V.blocked = true; log('playback blocked', e); paint(); });
}

// Any tap is a gesture, and a gesture is what the browser was holding out for.
addEventListener('pointerdown', () => {
  if (V.ac && V.ac.state === 'suspended') { try { V.ac.resume(); } catch (e) {} }
  if (!V.blocked) return;
  V.blocked = false;
  for (const p of V.peers.values()) start(p);
  paint();
}, true);

// ---------------------------------------------------------------- speaking
function ctx() {
  if (!V.ac) {
    const AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) return null;
    V.ac = new AC();
  }
  if (V.ac.state === 'suspended') V.ac.resume().catch(() => {});
  return V.ac;
}

function watch(p, stream) {
  const ac = ctx();
  if (!ac || !stream.getAudioTracks().length) return;
  try {
    // Two things that both have to be right, or the talking light never comes
    // on for anybody but you:
    //  - the <audio> element has already claimed this stream, and Chrome hands
    //    Web Audio silence for a remote stream that something else is playing,
    //    so the analyser gets its own clone;
    //  - the graph is pulled from the destination, so an analyser hanging off
    //    the end with nothing after it is never rendered. A gain of zero puts
    //    it in the path without making a sound.
    p.anStream = stream.clone();
    p.src = ac.createMediaStreamSource(p.anStream);
    p.an = ac.createAnalyser();
    p.an.fftSize = 512;
    p.sink = ac.createGain();
    p.sink.gain.value = 0;
    p.src.connect(p.an);
    p.an.connect(p.sink);
    p.sink.connect(ac.destination);
  } catch (e) { log('no analyser for', p.pid, e); }
}

function rms(an, buf) {
  if (!an) return 0;
  an.getByteTimeDomainData(buf);
  let s = 0;
  for (let i = 0; i < buf.length; i++) { const v = (buf[i] - 128) / 128; s += v * v; }
  return Math.sqrt(s / buf.length);
}

let meterT = 0, buf = null;
function meter() {
  if (!V.on) return;
  if (!buf) buf = new Uint8Array(512);
  const was = V.talk.size;
  // us
  if (V.an) {
    const live = !V.muted && rms(V.an, buf) > (V.talk.has(MP.pid) ? SPEAK_OFF : SPEAK_ON);
    if (live) V.talk.add(me()); else V.talk.delete(me());
  }
  for (const p of V.peers.values()) {
    const live = rms(p.an, buf) > (V.talk.has(p.pid) ? SPEAK_OFF : SPEAK_ON);
    if (live) V.talk.add(p.pid); else V.talk.delete(p.pid);
  }
  if (V.talk.size !== was || V.talk.size) paintHud();
  // the run starts and ends without a screen change, so keep the in-game
  // button in step from here rather than hoping for a repaint
  if ((V.tick = (V.tick || 0) + 1) % 20 === 0) { paint(); watchdog(); }
  meterT = requestAnimationFrame(meter);
}

// ---------------------------------------------------------------- joining
async function mic() {
  if (V.stream) return V.stream;
  V.stream = await navigator.mediaDevices.getUserMedia({ audio: MIC, video: false });
  const ac = ctx();
  if (ac) {
    try {
      V.msrc = ac.createMediaStreamSource(V.stream);
      V.an = ac.createAnalyser();
      V.an.fftSize = 512;
      V.msink = ac.createGain();
      V.msink.gain.value = 0;                  // heard by nobody, but it keeps the graph running
      V.msrc.connect(V.an);
      V.an.connect(V.msink);
      V.msink.connect(ac.destination);
    } catch (e) { log('no local analyser', e); }
  }
  return V.stream;
}

function hail(pid) {
  MP.vsend(pid, { t: 'hi' });                  // no connection until they answer
}

// How the voice link is doing overall, for the button and the dots.
function linkState() {
  if (!V.on) return 'off';
  let any = false, live = false, bad = true;
  for (const p of V.peers.values()) {
    if (p.state === 'off') continue;
    any = true;
    if (p.state === 'live') { live = true; bad = false; }
    else if (!p.gaveUp) bad = false;
  }
  if (!any) return 'alone';
  return live ? 'live' : bad ? 'failed' : 'connecting';
}

// Every route between these two networks has been tried. Rather than retry in
// silence for ever, say so once and point at the thing that fixes it.
function giveUp(pid) {
  const p = V.peers.get(pid);
  if (!p || p.gaveUp) { paint(); return; }
  p.gaveUp = 1;
  const who = MP.vname ? MP.vname(pid) : 'them';
  const msg = haveTurn
    ? 'Your networks will not carry it'
    : 'These two networks need a relay';
  if (!V.said) {
    V.said = 1;
    try { banner('No voice with ' + who, msg); } catch (e) {}
    try { if (typeof toastCoop === 'function') toastCoop('No voice with ' + who + ' — ' + msg); } catch (e) {}
  }
  log('gave up on voice with', pid, msg);
  paint();
}

// ICE can sit in 'checking' for half a minute before the browser calls it
// failed, and three goes at that is a couple of minutes of silence with no
// explanation. Say something after fifteen seconds; keep trying underneath.
function watchdog() {
  if (!V.on) return;
  for (const [pid, p] of V.peers) {
    if (p.state === 'live') { if (p.gaveUp) { p.gaveUp = 0; paint(); } continue; }
    if (!p.gaveUp && Date.now() - (p.t0 || 0) > 15000) giveUp(pid);
  }
}

// Tear the links down and build them again from scratch.
function retry() {
  if (!V.on) return;
  V.said = 0;
  for (const pid of [...V.peers.keys()]) closePeer(pid);
  for (const pid of MP.vroster()) hail(pid);
  paint();
}

async function join() {
  if (!canVoice) { V.err = why; paint(); return; }
  if (V.on || V.joining) return;
  V.joining = true; V.err = ''; V.said = 0;
  paint();
  await loadIce();
  try {
    await mic();
  } catch (e) {
    V.joining = false;
    V.err = (e && e.name === 'NotAllowedError') ? 'microphone blocked' : 'no microphone';
    log('getUserMedia failed', e);
    paint();
    return;
  }
  V.joining = false;
  V.on = true; V.muted = false;
  for (const pid of MP.vroster()) hail(pid);
  if (!meterT) meter();
  paint(); paintHud();
}

function stop() {
  if (!V.on && !V.peers.size && !V.stream) return;
  for (const pid of [...V.peers.keys()]) { MP.vsend(pid, { t: 'bye' }); closePeer(pid); }
  if (V.stream) { for (const t of V.stream.getTracks()) t.stop(); V.stream = null; }
  if (meterT) { cancelAnimationFrame(meterT); meterT = 0; }
  V.an = null; V.msrc = null;
  V.on = false; V.muted = false; V.talk.clear();
  paint(); paintHud();
}

function closePeer(pid) {
  const p = V.peers.get(pid);
  if (!p) return;
  try { p.pc.close(); } catch (e) {}
  if (p.audio) { p.audio.srcObject = null; if (p.audio.remove) p.audio.remove(); p.audio = null; }
  if (p.anStream) { for (const t of p.anStream.getTracks()) t.stop(); p.anStream = null; }
  try { p.src && p.src.disconnect(); p.an && p.an.disconnect(); p.sink && p.sink.disconnect(); } catch (e) {}
  p.src = p.an = p.sink = null;
  V.peers.delete(pid);
  V.talk.delete(pid);
}

function setMute(m) {
  V.muted = !!m;
  if (V.stream) for (const t of V.stream.getAudioTracks()) t.enabled = !V.muted;
  if (V.muted) V.talk.delete(me());
  paint(); paintHud();
}

// ---------------------------------------------------------------- signalling
async function signal(from, m) {
  if (!m || !canVoice) return;
  if (m.t === 'bye') { closePeer(from); paint(); return; }
  if (m.t === 'hi') {
    if (!V.on) return;                         // not in voice: ignore the knock
    const had = V.peers.has(from);
    const p = peer(from);
    if (!had) MP.vsend(from, { t: 'hi' });     // answer once, so they open their side too
    if (!p.polite) offer(p);                   // lower pid makes the first move
    paint();
    return;
  }
  if (!V.on) return;
  const p = peer(from);
  try {
    if (m.t === 'sdp') {
      const desc = m.s;
      const clash = desc.type === 'offer' && (p.making || p.pc.signalingState !== 'stable');
      if (clash && !p.polite) return;          // impolite peer ignores the collision
      await p.pc.setRemoteDescription(desc);
      if (desc.type === 'offer') {
        const a = await p.pc.createAnswer();
        a.sdp = tune(a.sdp);
        await p.pc.setLocalDescription(a);
        MP.vsend(from, { t: 'sdp', s: { type: 'answer', sdp: p.pc.localDescription.sdp } });
      }
      for (const r of p.pc.getReceivers()) lowLatency(r);
    } else if (m.t === 'ice' && m.c) {
      await p.pc.addIceCandidate(m.c);
    }
  } catch (e) { log('signal', m.t, 'from', from, 'failed', e); }
}

// the roster moved: open links to new riders, drop the ones who left
function sync() {
  if (!V.on) return;
  const live = new Set(MP.vroster());
  for (const pid of [...V.peers.keys()]) if (!live.has(pid)) closePeer(pid);
  for (const pid of live) if (!V.peers.has(pid)) hail(pid);
  paint();
}

// ---------------------------------------------------------------- buttons
function $(id) { return document.getElementById(id); }

function label() {
  if (!canVoice) return 'Voice n/a';
  if (V.err) return V.err;
  if (V.joining) return 'Voice…';
  if (!V.on) return 'Voice';
  const s = linkState();
  if (s === 'failed') return 'Voice failed · retry';
  if (V.blocked) return 'Tap to hear';
  if (s === 'alone') return V.muted ? 'Unmute' : 'Mic on · waiting';
  if (s === 'connecting') return 'Connecting…';
  return V.muted ? 'Unmute' : 'Mute';
}

function paint() {
  const b = $('coopVoice');
  if (b) {
    b.textContent = label();
    b.disabled = !canVoice || V.joining;
    b.className = 'btn' + (V.on && !V.muted ? ' pri' : '');
  }
  const m = $('micBtn');
  if (m) {
    const show = MP.on && canVoice && (typeof mode === 'undefined' || mode === 'play');
    const s = linkState();
    m.style.display = show ? 'flex' : 'none';
    m.className = !V.on ? 'off' : s === 'failed' ? 'bad' : V.muted ? 'muted' : s === 'live' ? 'live' : 'wait';
    m.textContent = !V.on ? '🎙' : s === 'failed' ? '⚠' : V.muted ? '🔇' : '🎙';
    m.setAttribute('aria-label', !V.on ? 'Join voice chat'
      : s === 'failed' ? 'Voice could not connect — tap to try again'
      : V.muted ? 'Unmute' : 'Mute');
  }
}

function paintDots() {
  const dots = document.querySelectorAll('#coopPlayers .vdot');
  for (const d of dots) {
    const pid = +d.getAttribute('data-pid');
    const p = V.peers.get(pid);
    const st = pid === me() ? (V.on ? 'live' : 'off') : p ? p.state : 'off';
    d.className = 'vdot' + (st === 'live' ? ' in' : st === 'failed' ? ' bad' : st === 'connecting' ? ' wait' : '') + (V.talk.has(pid) ? ' talk' : '');
    d.title = st === 'live' ? (V.talk.has(pid) ? 'talking' : 'in voice')
      : st === 'failed' ? 'voice could not connect'
      : st === 'connecting' ? 'connecting…' : 'not in voice';
  }
}

function paintHud() {
  paintDots();
  const h = $('voiceHud');
  if (!h) return;
  if (!V.on || !MP.on) { h.style.display = 'none'; return; }
  const names = [...V.talk].sort().map(pid => pid === me() ? 'You' : MP.vname(pid));
  h.innerHTML = names.map(n => '<span>' + n.replace(/[&<>]/g, '') + '</span>').join('');
  h.style.display = names.length ? 'flex' : 'none';
}

function wire() {
  const tap = () => {
    if (!V.on) return join();
    if (linkState() === 'failed') return retry();
    setMute(!V.muted);
  };
  const b = $('coopVoice');
  if (b) b.onclick = tap;
  const m = $('micBtn');
  if (m) {
    m.onclick = e => { e.preventDefault(); tap(); };
    // a long press leaves voice altogether
    let t = 0;
    m.addEventListener('pointerdown', () => { t = setTimeout(() => { t = 0; stop(); }, 700); });
    const cancel = () => { if (t) { clearTimeout(t); t = 0; } };
    m.addEventListener('pointerup', cancel);
    m.addEventListener('pointercancel', cancel);
    m.addEventListener('pointerleave', cancel);
  }
  paint();
}
if (document.readyState === 'loading') addEventListener('DOMContentLoaded', wire);
else wire();

// push to talk from the keyboard, for whoever is at a desk
addEventListener('keydown', e => {
  if (e.code !== 'KeyV' || e.repeat || !V.on) return;
  if (document.activeElement && /input|textarea/i.test(document.activeElement.tagName)) return;
  if (V.muted) { setMute(false); V.ptt = 1; }
});
addEventListener('keyup', e => { if (e.code === 'KeyV' && V.ptt) { V.ptt = 0; setMute(true); } });

MP.voice = {
  can: canVoice,
  why: why,
  toggle: () => { if (!V.on) join(); else if (linkState() === 'failed') retry(); else setMute(!V.muted); },
  retry: retry,
  link: linkState,
  get turn() { return haveTurn; },
  signal: signal,
  sync: sync,
  stop: stop,
  join: join,
  mute: setMute,
  paint: paint,
  get on() { return V.on; },
  get muted() { return V.muted; },
  get err() { return V.err; },
  state: pid => { const p = V.peers.get(pid); return p ? p.state : 'off'; },
  // what the link is actually doing, for when somebody sounds bad
  stats: async pid => {
    const p = V.peers.get(pid);
    if (!p) return null;
    const out = { state: p.state };
    const rep = await p.pc.getStats();
    const by = new Map();
    rep.forEach(r => by.set(r.id, r));
    rep.forEach(r => {
      if (r.type === 'inbound-rtp' && r.kind === 'audio') {
        out.packets = r.packetsReceived; out.lost = r.packetsLost;
        out.jitter = r.jitter;
        if (r.jitterBufferDelay && r.jitterBufferEmittedCount) {
          out.bufferMs = Math.round(1000 * r.jitterBufferDelay / r.jitterBufferEmittedCount);
        }
        const c = by.get(r.codecId);
        if (c) { out.codec = c.mimeType; out.ptime = c.sdpFmtpLine; }
      }
      if (r.type === 'candidate-pair' && r.state === 'succeeded' && r.nominated !== false) {
        if (r.currentRoundTripTime !== undefined) out.rttMs = Math.round(r.currentRoundTripTime * 1000);
        const l = by.get(r.localCandidateId), m = by.get(r.remoteCandidateId);
        if (l) out.via = l.candidateType + (l.relayProtocol ? '/' + l.relayProtocol : '');
        if (m) out.peerVia = m.candidateType;
      }
    });
    return out;
  },
  speaking: pid => V.talk.has(pid),
  peers: () => [...V.peers.keys()],
  // one object to read out when somebody says voice is not working
  diag: async () => {
    const out = {
      can: canVoice, why: why, on: V.on, muted: V.muted, err: V.err,
      link: linkState(), blocked: !!V.blocked, turn: haveTurn,
      ice: ICE.map(s => [].concat(s.urls).join(',')),
      mic: !!(V.stream && V.stream.getAudioTracks().length),
      roster: MP.vroster ? MP.vroster() : [], peers: {},
    };
    for (const [pid, p] of V.peers) {
      out.peers[pid] = { state: p.state, tries: p.tries || 0, ice: p.pc.iceConnectionState };
      try { out.peers[pid].stats = await MP.voice.stats(pid); } catch (e) {}
    }
    return out;
  },
};
log('voice layer ready', canVoice ? 'ok' : 'unsupported here');
})();
