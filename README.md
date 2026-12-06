# smash-social

Friends backend for Project Smash: presence (who is online and in which server), friend requests and DMs, with offline delivery. One Cloudflare Worker + one Durable Object. Free plan is enough.

## Deploy (GitHub + Cloudflare)

1. **Create a repo** on GitHub (e.g. `smash-social`) and push this folder to `main`:
   ```
   cd smash-social
   git init && git add . && git commit -m "init"
   git branch -M main
   git remote add origin https://github.com/YOU/smash-social.git
   git push -u origin main
   ```
2. **Cloudflare API token**: dash.cloudflare.com > My Profile > API Tokens > Create Token > template **"Edit Cloudflare Workers"** > create, copy it.
3. **Account ID**: Cloudflare dashboard > Workers & Pages > right sidebar "Account ID".
4. **GitHub secrets**: repo > Settings > Secrets and variables > Actions > New repository secret:
   - `CLOUDFLARE_API_TOKEN` = the token
   - `CLOUDFLARE_ACCOUNT_ID` = the account ID
5. **Deploy**: repo > Actions > "Deploy" > Run workflow (or just push to `main`). The first run creates the Durable Object.
6. **Get the URL**: Cloudflare > Workers & Pages > `smash-social` > it looks like `https://smash-social.<your-subdomain>.workers.dev`. Opening it in a browser should show `smash-social ok`.
7. **Point the game at it**: in `smash-arena.html` find
   ```js
   const SOCIAL='https://smash-social.CHANGE-ME.workers.dev';
   ```
   and put your URL there. Commit/upload the game file wherever you host it.

Local test instead of Actions: `npm i && npx wrangler login && npx wrangler deploy`.

## How it works

- Game opens `wss://<worker>/ws` after login and sends `hello {n, k}`. `k` is a random secret stored in the account (included in Backup codes). First one to use a username owns it; anyone else with that name gets an error.
- `pres` = current game server, `who` = ask which friends are online, `to` = send a request/DM to a user. Offline recipients get it queued (max 100, 7 days) and receive it on next login.
- Messages are relayed only to the named recipient. Single Durable Object = fine for hundreds of players; shard by name hash if you ever need more.
- Friend lists and DM history stay in the player's account in their browser. Clearing the browser without a Backup code loses them.
