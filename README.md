# Rigor Mortis: Bullet Rain

A Vampire Survivors style gunslinger vs zombies survival game. Single-file HTML5 canvas, installable as an app.

Play: open the GitHub Pages site on your phone in Chrome, then ⋮ → Add to Home screen (or Install app).
Progress is saved on the device. Move it between devices with Loadout → tap your rider (Records) → Copy save code / Restore from code.

## Bounties

A daily layer on top of the runs. Tap the swaying Wanted poster on the title screen to open the Bounty Board.

- **Today**: two contracts (one easier, one harder, leaning towards the maps, riders and tricks you use least) and one **Wanted** outlaw. Ride out to the outlaw's map and hunt them down. They never come at you, so you might find them in forty seconds or still be searching at minute twelve. Each day's hunt has a personality (coward, sleeper, ghost, gang boss, decoys…) and a house rule (Glass Jaw, Fog of War, Low Gravity…). Finish all three for a bonus and to keep your streak.
- **Records**: around a hundred tiered achievements, from the grind (Body Count, Still Breathing) to the player-is-not-okay (Unattended: survive without ever moving). Each tier earns notches and coins. Anything already provable from an old save is granted on first load.
- **Ledger**: every past day, every unlock with its date, and a wall of the outlaws you brought in.

Unlocks pop up mid-run as a toast at the top of the screen. Cosmetics are the slots beside your rider in Loadout, set per rider: a companion that follows you about, the tombstone that drops where you fall, the blood colour, and a title. The **Marked Deck** relic gives one contract reroll a day and more frequent sightings of the outlaw.

Everything is stored in the save (`SV.ach`, `SV.life`, `SV.day`, `SV.hist`, `SV.wall`, `SV.cos`), so the save code and cloud sync carry it. In co-op the host sends each guest what it tracked for them at the end of the run, and riders see each other's companions and titles.

## The celebrity crew

Twenty-one hireable riders beyond the original four: parody versions of pop-culture figures (Tesla, Kratos, Elon, Jensen, Hawking, Ash Ketchup, Gordon Ramsay, Florida Man, Ouma with the slipper, Sipho the Sixty60 driver and more). Each one has its own power. Most bring a pal, which joins the shared wardrobe when you hire them. The powers are built from the same pieces as the weapons (bolts, pools, dynamite, pulses, zaps, beams), so co-op guests see them without any new netcode. Two new projectile kinds (`hole`, `ball`) are in `PKIND`. Timed powers (Cybertruck, scooter, zoomies, blades) count down in `actT`. A guest works out its own `actT` from the `powT` the host sends, and mates carry it in bit 128 of their flags.

Companions fight now as well: every second or so they nip the nearest zombie for a couple of points of damage. It's for the feel of it, not the numbers.

## The black-market Armory

Twelve weapons only show up in the Armory, never in a run, until a rider buys them there. The level-up pool only offers what the current rider owns (`SV.chars[id].wpn`). The weapons are Poison Darts, Flamethrower, Traitor's Hex (the zombie it hits fights for you for a while), Bear Traps, Boomerang, Gatling Gun, Bee Swarm, Grave Hands, Ricochet Saw, Meteor Shower, Dice of Fate and Shrink Ray. Each has a pair and an Awakening like the originals. Poison, burning and the traitor charm are enemy statuses (`psn`, `brn`, `chm`). `statTick` runs them on the host, and they go to guests as one extra status byte per enemy. The new shots are projectile kinds `dart fire boom bee saw trap met` in `PKIND`, and `hand`/`dice` in `FXK`.

## Co-op

Up to four riders share one run. The game is still the same single-player game when the
lobby server is not there: `mp.js` only adds to it, every hook is optional, and if the file
never loads or the socket never opens, the Co-op button goes quiet and nothing else changes.
A run already in progress survives losing the server too — it turns back into a solo run.

How it fits together:

- **One player's browser runs the game.** The host (pid 0) owns the simulation: enemies,
  damage, pickups, doors, the lift, traffic. Guests predict their own movement and draw their
  own guns so it feels instant, then take the host's word for everything.
- **The server is a lobby and a byte relay.** It never simulates anything, so it stays small
  and cheap to host (`server/`, Node + ws, no database — lobbies live in memory).
- **The world itself is not replicated.** Every map is generated from a seed, so each client
  builds identical terrain and only the moving parts travel: per-rider interest-culled
  snapshots at 16 Hz, inputs at 30 Hz, both as binary.
- **Each rider levels on their own.** Only the rider who levelled stops to pick a card; the
  run carries on for everyone else. XP, weapons, relics and masteries stay personal, the
  world is shared.
- **Your seat outlives your connection.** Switching apps on a phone kills the
  websocket, so the server holds your seat (and the lobby) for three minutes and
  the game quietly climbs back into it. A dropped rider shows as AWAY, the host
  cannot ride out until they are back, and the code you shared keeps working.
  Leaving on purpose really leaves.
- **Come back to a run that is already going.** A seat held during a run is held
  for as long as the run lasts, not three minutes. Open the game again, join with
  the same code (or just reopen the tab), and the host puts you back on your own
  rider: same level, XP, weapons, relics, coins and rerolls. If you were down when
  you dropped you come back up on half health with a couple of seconds of mercy.
  Your device is remembered, so rejoining never leaves a ghost behind — it takes
  your old seat back rather than opening a new one.
- **Joining.** By code, by tapping a posse in the open list, with *Join any open
  posse* (no code at all), or from a shared `?lobby=CODE` link. **Share code**
  in the lobby uses the phone's share sheet, which does not background the game.
  The host can flip a posse to **Invite only**, which keeps it off the open list
  and out of *Join any open posse*, and can tap the ✕ on a rider to free a seat —
  including one that is only being held.
- **Voice chat.** Opt-in, peer-to-peer (WebRTC mesh, up to four), signalled over
  the lobby socket and tuned for latency rather than fidelity: Opus at 32 kbit/s
  mono with in-band FEC, a short jitter buffer and `playoutDelayHint` pinned low,
  so on a decent connection it lands around a frame or two behind. Join it in the
  lobby, then the mic button in the bottom-right corner mutes and unmutes
  (hold **V** on a keyboard for push-to-talk, long-press the button to leave
  voice). Whoever is talking shows as a chip above it. The audio never touches the
  server. The browser only hands out a microphone over https or localhost, so the
  plain-http LAN mirror has voice greyed out. The button and the dot beside each
  rider say what the link is doing — waiting, connecting, live, or failed — and a
  failed one can be tapped to try again; `MP.voice.diag()` prints the lot.
- **Going down instead of dying.** A downed rider bleeds out for 45 s; a mate standing over
  them for a few seconds brings them back on half health. When the whole posse is down the
  run ends — no solo revive minigame in co-op.

### Running the server

```powershell
cd server
npm install
npm start           # http://localhost:3010  (game mirror, /health, /api/lobbies, ws /ws)
```

Tests, with the server running (`test-grace.js` needs no server):

```powershell
node server	est-protocol.js   # relay, lobby and snapshot routing
node server	est-seat.js       # seats held across a dead socket, resume, join-any
node server	est-rejoin.js     # same-device rejoin, freeing a seat, rejoining a run
node server	est-grace.js      # grace expiry, without waiting three minutes for it
```

To keep it up across reboots, register the scheduled task (runs as you, no admin rights):

```powershell
pwsh -NoProfile -File server\install-autostart.ps1
```

It runs `server/autostart.ps1` at logon and every two minutes, which starts the server only
when nothing is listening on :3010. Log: `%LOCALAPPDATA%\ReemLab\rigor-server.log`.

### Voice chat needs a relay on mobile

Riders find each other with STUN, which is enough on ordinary home broadband:
both sides learn their public address and punch a hole straight through. It is
not enough on most mobile networks. Carrier-grade NAT gives every connection a
different outside port, so there is no hole to punch, ICE sits in `checking`
and the call stays silent — the game says *No voice with <name> · these two
networks need a relay* after fifteen seconds rather than retrying in silence.

The cure is a TURN server, which the lobby server hands out at `/api/ice`.
Cloudflare Realtime has one; make a key in the dashboard under **Realtime →
TURN Server** ([direct link](https://dash.cloudflare.com/?to=/:account/realtime/turn)).
It gives you a key ID and a secret, and the secret is shown only once. Then:

```powershell
pwsh -NoProfile -File server\set-turn.ps1 -CloudflareKeyId <id> -CloudflareToken <token>
```

or point it at a TURN server of your own:

```powershell
pwsh -NoProfile -File server\set-turn.ps1 -Url turn:host:3478 -User me -Pass secret
```

Either way the credentials land in `server\.env`, which git ignores, and the
script restarts the server and checks `/api/ice` reports `"turn": true`. The
credentials the server hands to players are short-lived ones minted from that
key; the key itself never leaves the PC.
`-Clear` takes them out again. Without any of this the game falls back to
STUN-only and everything else keeps working exactly as before.

### Where the client looks for it

In order: `?mp=ws://host:port/ws` in the URL (remembered afterwards), then `rm.mp.url` in
localStorage, then same-origin `/ws` when the page itself came from localhost or a LAN
address, and otherwise `wss://rigor.reem.dev/ws`. So the GitHub Pages copy reaches the PC,
and the PC's own mirror serves LAN players without any configuration.

Behind Cloudflare: `rigor.reem.dev` is route 4 on the `reemlab` tunnel, pointing at
`http://localhost:3010`, so `https://rigor.reem.dev/health` and `wss://rigor.reem.dev/ws`
answer from anywhere. No Access policy sits in front of it — guests have to reach a lobby
without signing in to anything. `server/cf-setup.ps1` can rebuild that route through the
API if it is ever lost (it prints a plan and changes nothing without `-Apply`).
