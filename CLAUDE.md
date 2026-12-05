# Working on Rigor Mortis

- Commit and push directly to `main`. GitHub Pages deploys from `main`, and the owner play-tests every change on the live site.
- Every release that changes the game: bump the version in three places together — `APP_V` in `index.html`, `"v"` in `version.json`, and `V` in `sw.js` (format `YYYY.MM.DD-N`, so they sort as strings). The title screen compares its own `APP_V` with the live `version.json` and offers an update button when the site is newer.
