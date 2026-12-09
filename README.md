# EvenCoder

Voice-drive the terminals on any of your computers from Even Realities G2 glasses.

Each computer runs Claude Code, Pi or plain shells in tmux. You talk, Grok Voice picks a
tool, and the glasses show a toolbar of terminals with a live, small-text view of the one
you are on. The Even app on your phone is a viewer for anything visual (images, PDFs,
videos, web pages, sign-in links).

EvenCoder is self-hosted: you run your own small server on Cloudflare, and only your
glasses and your computers can use it.

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/ojassurana/evencoder)

## What you need

- Even Realities G2 glasses and the Even app on your phone
- A Cloudflare account (the free plan is enough to start; file sharing uses R2, which you
  enable once in the dashboard)
- An [xAI API key](https://console.x.ai) for Grok voice
- An [Exa API key](https://dashboard.exa.ai) for web search (optional: everything else works without it)
- One or more computers (macOS or Linux) to control

## Set up

### 1. Deploy your server

Click **Deploy to Cloudflare** above. It copies this repo to your GitHub account, creates
the Worker, its Durable Object and the R2 bucket, and asks for three secrets:

| Secret | What to enter |
|---|---|
| `USER_TOKEN` | A long random string you make up, for example the output of `openssl rand -hex 32`. It is the password your glasses app uses. Keep it. |
| `XAI_API_KEY` | Your xAI API key |
| `EXA_API_KEY` | Your Exa API key |

When it finishes you get an address like `https://evencoder.<you>.workers.dev`. That is
your server. `https://<your-server>/health` should answer `{"ok":true}`.

Prefer the command line? See [Deploy by hand](#deploy-by-hand).

### 2. Open the app on your glasses

The app is served by your server at `/g2/`, and takes your `USER_TOKEN` once, in the link:

```
https://<your-server>/g2/#k=<USER_TOKEN>
```

- **Try it in a browser first.** Open that link on your computer: you get the phone view
  and a preview of the glasses screen. The token is saved and removed from the address bar.
- **On the glasses.** Turn that link into a QR code and scan it from the Even app
  (developer mode):

  ```bash
  cd glasses && npm install
  npx evenhub qr --url "https://<your-server>/g2/#k=<USER_TOKEN>"
  ```

- **As an installed app.** To keep it in your glasses menu, publish your own private build
  to Even Hub. See [Package for Even Hub](#package-for-even-hub).

Treat the link like a password: anyone who has it can control your computers.

### 3. Add a computer

On each computer you want to control:

```bash
curl -fsSL https://<your-server>/install | bash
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

## Using it

Talk normally: "open a Claude terminal in the evencoder project", "what's it doing?",
"tell it to run the tests", "show me the PDF it just made", "switch to the server".

- Asking never moves the screen; only "open / show / go to" does.
- Terminal tools know whether they are talking to Claude Code, Pi or a shell.
- Shell commands that delete things wait for a spoken yes.
- Searching the web always uses Exa.
- Links a terminal opens (logins, OAuth) and files it shares appear on your phone.

New Claude terminals start with
`--dangerously-skip-permissions --model claude-opus-5-5 --effort medium` and their start-up
questions are accepted automatically, so Claude acts on that computer without asking first.
Change `claudeCommand` in `~/.evencoder/config.json` if you want something stricter.

## How it fits together

```
glasses + phone (Even app) ──wss──> Cloudflare Worker + Durable Object <──wss── agent on each computer
        │                                  │  keys: xAI, Exa (secrets)              (tmux, Claude, Pi)
        └──wss (short-lived token)──> Grok Voice                R2: files shown on the phone
```

| Path | What |
|---|---|
| `worker/` | The Worker: serves the app, installer and agent; holds the API keys; one Durable Object (`src/account.mjs`) keeps paired devices, pairing codes, artifacts and every live connection, and routes tool calls to the active computer. `src/voice.mjs` is every tool Grok can call and its instructions. |
| `glasses/g2/` | The app that runs inside the Even app: draws the glasses screen (4-bit image tiles), runs the voice session, and is the phone viewer. |
| `glasses/agent.mjs` | The computer agent: tmux control, status detection, terminal tools, file uploads, link redirect. Dials out to the Worker, so it works behind any NAT. |
| `glasses/cli/` | `install.sh` (the one-liner) and the `evencoder` command. |
| `glasses/bin/open`, `glasses/zdot/` | Make links that terminals open appear on the phone. |
| `wrangler.jsonc`, `scripts/deploy.mjs` | Worker configuration and deploy. |

Security model: one server is one owner. The app authenticates with `USER_TOKEN`; each
computer has only its own device token, revocable from the app. Computers never hold the
xAI or Exa keys: voice tokens, web search and terminal summaries go through the Worker.

## Deploy by hand

```bash
git clone https://github.com/ojassurana/evencoder && cd evencoder
npm install
npx wrangler login
npx wrangler r2 bucket create evencoder-files
npx wrangler secret put USER_TOKEN      # openssl rand -hex 32
npx wrangler secret put XAI_API_KEY
npx wrangler secret put EXA_API_KEY
npm run deploy                          # builds the app, the agent and the installer, then deploys
```

`npm run deploy` reads two optional settings from the environment or a `.secrets.env` file
in the repo root (gitignored):

| Setting | Effect |
|---|---|
| `PUBLIC_HOSTNAME` | Serve on your own domain (a zone in your Cloudflare account), e.g. `evencoder.example.com`, instead of `*.workers.dev` |
| `CLOUDFLARE_ACCOUNT_ID` | Which account to deploy to, if you have more than one |

`npm run dev` runs the Worker locally (copy `.dev.vars.example` to `.dev.vars` first).
After changing the agent or the app, `npm run deploy` again, then `evencoder update` on
each computer.

## Package for Even Hub

To install EvenCoder as an app in your glasses menu, build your own private package. It has
your server address and `USER_TOKEN` baked in, so never share the `.ehpk` file.

Put these in `.secrets.env` in the repo root:

```
PUBLIC_HOSTNAME=<your-server hostname, without https://>
USER_TOKEN=<your USER_TOKEN>
EVENHUB_PACKAGE_ID=com.<yourname>.evencoder
```

```bash
cd glasses && npm install
npx evenhub login
npm run package                                   # writes evencoder.ehpk
npx evenhub create evencoder.ehpk --name EvenCoder --tagline "Voice-drive your terminals"
# later versions: bump "version" in g2/app.json, npm run package, then
npx evenhub upload evencoder.ehpk -m "what changed"
npx evenhub promote <version> --to beta --package-id com.<yourname>.evencoder
```

## License

[MIT](LICENSE)
