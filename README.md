# EvenCoder

Voice-drive the terminals on any of your computers from Even Realities G2 glasses.
Each computer runs Claude Code, Pi or plain shells in tmux; you talk, Grok Voice 3.0 picks a
tool, and the glasses show a toolbar of terminals with a live, small-text view of the one
you are on. The Even app on your phone is a viewer for anything visual (images, PDFs,
videos, web pages, sign-in links), with comments.

## Add a computer

```bash
curl -fsSL https://evencoder.ojassurana.com/install | bash
```

It installs into `~/.evencoder` (Node and tmux are installed if missing), prints a pairing
code, and waits. Enter the code in the phone app (EvenCoder > Devices > Add) or just say
"add device K7QP-2MXD" with the glasses on. The agent then runs as a background service
(launchd on macOS, systemd --user on Linux), starts at login, and reconnects by itself
whenever the computer is back online.

```bash
evencoder status    # running? paired?
evencoder logs      # follow the agent log
evencoder restart | stop | attach | update | pair | uninstall
```

Pair as many computers as you like. The Devices tab shows which are online; "switch to the
server" (or the Use button) picks the one the glasses control. An offline computer shows as
offline on the glasses and comes back on its own.

## How it fits together

```
glasses + phone (Even app) ──wss──> Cloudflare Worker + Durable Object <──wss── agent on each computer
        │                                  │  keys: xAI, Exa (secrets)              (tmux, Claude, Pi)
        └──wss (short-lived token)──> Grok Voice 3.0          R2: files shown on the phone
```

| Path | What |
|---|---|
| `worker/` | The Worker at `evencoder.ojassurana.com`: serves the app, installer and agent; holds the API keys; one Durable Object (`src/account.mjs`) keeps paired devices, pairing codes, artifacts and every live connection, and routes tool calls to the active computer. `src/voice.mjs` is every tool Grok can call and its instructions. |
| `glasses/g2/` | The app that runs inside the Even app: draws the glasses screen (4-bit image tiles), runs the voice session, and is the phone viewer (On phone / Devices / Glasses tabs). |
| `glasses/agent.mjs` | The computer agent: tmux control, status detection, terminal tools, file uploads, link redirect. Dials out to the Worker, so it works behind any NAT. |
| `glasses/cli/` | `install.sh` (the one-liner) and the `evencoder` command. |
| `glasses/bin/open`, `glasses/zdot/` | Make links that terminals open (logins, OAuth) appear on the phone. |

Computers never hold the xAI or Exa keys: voice tokens, web search and terminal summaries go
through the Worker. Each computer has only its own device token, revocable from the app.

## Deploy

```bash
cd worker && npm install
npx wrangler secret put USER_TOKEN      # the token the app uses (also baked into the packaged app)
npx wrangler secret put XAI_API_KEY
npx wrangler secret put EXA_API_KEY
npm run deploy                          # builds the app, the agent tarball and the installer, then deploys
```

Even Hub build (private beta): `cd glasses && npm run package`, then
`evenhub upload evencoder.ehpk -m "..."` and `evenhub promote <version> --to beta --package-id com.ojassurana.evencoder`.
The packaged build reads `USER_TOKEN` from `../.secrets.env`.

## Voice

Asking never moves the screen; only "open / show / go to" does. Terminal tools know whether
they are talking to Claude Code, Pi or a shell. Shell commands that delete things wait for a
spoken yes. Searching the web always uses Exa. New Claude terminals start with
`--dangerously-skip-permissions --model claude-opus-5-5 --effort medium` and their start-up
questions are accepted automatically (`claudeCommand` in `~/.evencoder/config.json` changes it).
