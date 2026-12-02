# Rigor Mortis: Bullet Rain

A Vampire Survivors style gunslinger vs zombies survival game. Single-file HTML5 canvas, installable as an app.

Play: open the GitHub Pages site on your phone in Chrome, then ⋮ → Add to Home screen (or Install app).
Progress is saved on the device. Move it between devices with Loadout → Realms → Copy save code / Restore from code.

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
- **Joining.** By code, by tapping a posse in the open list, with *Join any open
  posse* (no code at all), or from a shared `?lobby=CODE` link. **Share code**
  in the lobby uses the phone's share sheet, which does not background the game.
- **Going down instead of dying.** A downed rider bleeds out for 45 s; a mate standing over
  them for a few seconds brings them back on half health. When the whole posse is down the
  run ends — no solo revive minigame in co-op.

### Running the server

```powershell
cd server
npm install
npm start           # http://localhost:3010  (game mirror, /health, /api/lobbies, ws /ws)
```

`node server/test-protocol.js` runs a protocol smoke test against a running server.

To keep it up across reboots, register the scheduled task (runs as you, no admin rights):

```powershell
pwsh -NoProfile -File server\install-autostart.ps1
```

It runs `server/autostart.ps1` at logon and every two minutes, which starts the server only
when nothing is listening on :3010. Log: `%LOCALAPPDATA%\ReemLab\rigor-server.log`.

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
