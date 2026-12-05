# Last Costco Standing

A play-by-email strategy game for 5 players, set in Greater Yellowstone after the collapse.

## How it works
- The host opens the site, enters the host key and each player's name and email, and creates a game.
- Every player gets an email with a private link. The link is their login.
- When a player clicks End turn, the game saves and emails the next player automatically.

## Settings (Render environment variables)
Add `GMAIL_USER` and `GMAIL_APP_PASSWORD` yourself on the service's Environment page in Render.

| Variable | What it is |
| --- | --- |
| `CREATE_KEY` | Host key needed to create new games, so strangers can't use your Gmail. Render generates one; copy it from the Environment page. |
| `GMAIL_USER` | The Gmail address turn emails come from. |
| `GMAIL_APP_PASSWORD` | A Google app password for that account (not your normal password). |
| `BASE_URL` | Optional. The site's address for email links. Defaults to Render's own URL. |
| `DATA_DIR` | Where games are saved. `/var/data` on Render (the attached disk). |

Without the Gmail settings the site still works: new-game links are shown on screen and turn emails print to the server log.

## Run locally
```
npm install
CREATE_KEY=test node server.js
```
Then open http://localhost:3000.
