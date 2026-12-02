'use strict';
// ICE servers for the co-op voice chat.
//
// STUN alone is enough for most home broadband: both riders learn their public
// address and punch a hole straight through. It is NOT enough on a lot of
// mobile networks, where carrier-grade NAT gives every connection a different
// outside port, so there is no hole to punch and the call just stays silent.
// That case needs a TURN relay, and this is where one gets plugged in.
//
// Set either of these in the environment (server/.env is read by start.ps1):
//
//   CF_TURN_KEY_ID + CF_TURN_API_TOKEN   Cloudflare Realtime TURN. Make a TURN
//                                        key at dash.cloudflare.com -> Realtime
//                                        -> TURN Server; the key's uid is the
//                                        id and its secret is the token. (The
//                                        names TURN_KEY_ID / TURN_KEY_API_TOKEN
//                                        from Cloudflare's own docs also work.)
//   TURN_URL + TURN_USER + TURN_PASS     any TURN server of your own, e.g.
//                                        turn:host:3478 (TURN_URL may be a
//                                        comma separated list).
//
// With neither set the game still works: it falls back to STUN only and says
// so, which is exactly how it behaved before.

const STUN = [
  'stun:stun.l.google.com:19302',
  'stun:stun1.l.google.com:19302',
  'stun:stun.cloudflare.com:3478',
];

const TTL = 12 * 3600;          // how long we ask Cloudflare to make a credential good for
const EARLY = 10 * 60 * 1000;   // refresh this long before it actually expires

let cached = null;              // { servers, until, turn }

// Is there an actual relay in here, or only STUN dressed up as one?
function relays(list) {
  return list.some(s => s && [].concat(s.urls || []).some(u => /^turns?:/i.test(u)));
}

function staticTurn() {
  const url = process.env.TURN_URL;
  if (!url) return null;
  return [{
    urls: url.split(',').map(s => s.trim()).filter(Boolean),
    username: process.env.TURN_USER || '',
    credential: process.env.TURN_PASS || '',
  }];
}

async function cloudflareTurn() {
  const key = process.env.CF_TURN_KEY_ID || process.env.TURN_KEY_ID;
  const tok = process.env.CF_TURN_API_TOKEN || process.env.TURN_KEY_API_TOKEN;
  if (!key || !tok) return null;
  const r = await fetch(
    'https://rtc.live.cloudflare.com/v1/turn/keys/' + encodeURIComponent(key) + '/credentials/generate-ice-servers',
    {
      method: 'POST',
      headers: { authorization: 'Bearer ' + tok, 'content-type': 'application/json' },
      body: JSON.stringify({ ttl: TTL }),
    });
  if (!r.ok) throw new Error('cloudflare turn ' + r.status + ' ' + (await r.text()).slice(0, 200));
  const j = await r.json();
  // generate-ice-servers answers with an array; the older generate endpoint
  // answers with a single object. Take either, and keep every URL it gives --
  // Cloudflare lists TURN on 443 and 80 as well, which is what gets through on
  // the locked-down networks that need a relay in the first place.
  const list = Array.isArray(j.iceServers) ? j.iceServers : j.iceServers ? [j.iceServers] : [];
  if (!relays(list)) throw new Error('cloudflare turn: no relay in the reply (' + JSON.stringify(j).slice(0, 160) + ')');
  return list;
}

// Returns { ok, ttl, turn, iceServers }. Never throws: if TURN cannot be had,
// the riders get STUN and the client tells them a relay is missing.
async function iceConfig() {
  if (cached && Date.now() < cached.until) return cached.body;

  let turn = null, err = '';
  try {
    turn = staticTurn() || await cloudflareTurn();
  } catch (e) {
    err = String((e && e.message) || e);
    console.log('[ice] no TURN:', err);
  }

  const list = [{ urls: STUN }].concat(turn || []);
  const ok = relays(list);
  const body = { ok: true, turn: ok, ttl: ok ? TTL : 300, iceServers: list };
  if (err) body.err = err;

  cached = { body, until: Date.now() + (ok ? TTL * 1000 - EARLY : 60 * 1000) };
  return body;
}

module.exports = { iceConfig, STUN };
