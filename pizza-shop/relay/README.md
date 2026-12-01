# Pizza shop relay

The relay puts the pizza shop online for a class while the shop itself, with all six agents and Claude Code, keeps running on your PC.

```
students' browsers ──HTTPS──► relay (Cloud Run) ◄──WebSocket, opened by your PC── npm run online
```

- Your PC connects out to the relay, so no ports are opened on your network.
- The relay holds no shop data and never calls Claude. It only passes requests to your PC and the answers back, including the live event stream.
- When your PC is offline, students see "The shop is closed".

## Who sees what

| Visitor | Gets |
|---|---|
| Anyone with the link | A page asking for the **class code** (if `CLASS_CODE` is set) |
| A student who typed the code | The customer panel (`/?solo`): the order form, the chat with the Order Desk, and their order's tracker. They can order, but they can't pause the shop, send walk-ins or put workers on a break. |
| You, after typing the **teacher key** at `/teacher` | The full shop view with the map, the board and all the controls. Put it on the projector. |

Both codes are kept in a cookie for 12 hours.

## Deploy to Cloud Run (one time)

You need a Google Cloud project with billing turned on, and the [gcloud CLI](https://cloud.google.com/sdk/docs/install) logged in (`gcloud auth login`, `gcloud config set project YOUR_PROJECT`).

1. Make a long random secret. Your PC uses it to prove it's your shop:
   ```powershell
   node -e "console.log(require('crypto').randomBytes(24).toString('base64url'))"
   ```
2. Deploy from this folder. Pick your own class code and teacher key:
   ```powershell
   cd pizza-shop/relay
   gcloud run deploy pizza-relay --source . --region us-central1 --allow-unauthenticated `
     --max-instances 1 --timeout 3600 --memory 256Mi `
     --set-env-vars "RELAY_SECRET=THE_SECRET,CLASS_CODE=pizza42,TEACHER_KEY=YOUR_TEACHER_KEY"
   ```
   - The first deploy asks to turn on a few APIs (Cloud Run, Cloud Build, Artifact Registry). Answer yes.
   - It prints the service URL, `https://pizza-relay-….run.app`.
   - **`--max-instances 1` is required.** Your PC is connected to one relay instance, so every student has to reach that same one.
   - `--timeout 3600` keeps long connections open for up to an hour. The PC and the pages reconnect on their own after that.
   - To keep the secret out of the command line, store it in Secret Manager and use `--set-secrets RELAY_SECRET=pizza-relay-secret:latest`.
3. On your PC, copy `app/.env.relay.example` to `app/.env.relay` and fill in `RELAY_URL` and `RELAY_SECRET`.

## Each class

```powershell
cd pizza-shop/app
npm run online
```
- Wait for `relay: connected, the shop is online at https://…`.
- Give students the URL and the class code.
- Open `https://…run.app/teacher` on the projector and type the teacher key.
- Stop with Ctrl+C. The link then shows "The shop is closed".

`https://…run.app/_health` says whether your PC is connected.

## Cost and limits

- While your PC is connected, the instance counts as busy and is billed. Otherwise Cloud Run scales to zero and costs nothing. At this size it should be a few dollars a month at most. Check the pricing calculator for your region.
- Each student's chat uses an Order Desk session on your PC. At most `MAX_DESK_SESSIONS` (default 6) stay open at once. Older ones close and reopen when that student writes again, which takes a few seconds. Every message is a Claude Code turn on your login, so a busy class uses your usage limits quickly.
- Serving a class through a personal Claude subscription may not be allowed under Anthropic's consumer terms. Check them before class. The clear alternative is an API key from an Anthropic Console account.

## Try it locally first

```powershell
# terminal 1: the relay
$env:RELAY_SECRET='local-test-secret-123456'; $env:CLASS_CODE='pizza42'; $env:TEACHER_KEY='teach-me'; node relay.mjs
# terminal 2: the shop with fake agents, connected to it
cd ../app; $env:AGENTS='fake'; $env:RELAY_URL='http://localhost:8080'; $env:RELAY_SECRET='local-test-secret-123456'; npx tsx src/index.ts
```
Then open http://localhost:8080. The tests in `app/tests/relay.test.ts` run this same setup automatically.
