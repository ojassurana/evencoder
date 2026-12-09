#!/usr/bin/env node
// EvenCoder agent: runs on each computer and lets the glasses drive its tmux terminals.
//
//   evencoder pair      get a pairing code; enter it in the EvenCoder phone app (or say it)
//   evencoder run       connect and serve (the installed background service runs this)
//
// It dials out to the EvenCoder Worker over a WebSocket and reconnects by itself, so it
// works behind any NAT/firewall. It holds no API keys: only its own device token.

import http from 'node:http';
import os from 'node:os';
import { execFile, spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { mkdir, readFile, readdir, stat } from 'node:fs/promises';
import { chmodSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, dirname, extname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import WebSocket from 'ws';
import { cleanLines, fitLine, wrapLines } from './server/text.mjs';
import { agentTurns, formatTurns, brief, searchTurns, replyText } from './server/agentlog.mjs';
import { Projects, norm } from './server/projects.mjs';
import { Jobs, loadUserPath, tail as jobTail, took } from './server/jobs.mjs';

const VERSION = '1.1.0';
const HERE = dirname(fileURLToPath(import.meta.url));
const HOME_DIR = process.env.EVENCODER_HOME || join(os.homedir(), '.evencoder');
const CONFIG_FILE = join(HOME_DIR, 'config.json');
const LOG_DIR = join(HOME_DIR, 'state');

// ---------------------------------------------------------------- options

function parseArgs(argv) {
  const o = { cmd: 'run', server: '', name: '', port: 7717, cwd: os.homedir(), cols: 63, rows: 16, resize: true };
  const rest = [...argv];
  if (rest[0] && !rest[0].startsWith('-')) o.cmd = rest.shift();
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (a === '--help' || a === '-h') {
      console.log(`evencoder agent ${VERSION}

  pair            get a pairing code for the EvenCoder app, then wait until it is entered
  run             connect to EvenCoder and serve this computer's terminals (default)

  --server <url>  your EvenCoder server (the Worker you deployed); remembered after pairing
  --name <name>   name this computer shows up as (pair)
  --port <n>      local port for links opened in terminals (default 7717)
  --cwd <dir>     folder for new terminals when none is named (default: home)
  --cols/--rows   terminal size drawn on the glasses (default 63 x 16)
  --no-resize     do not resize tmux windows`);
      process.exit(0);
    } else if (a === '--server') o.server = rest[++i];
    else if (a === '--name') o.name = rest[++i];
    else if (a === '--port') o.port = Number(rest[++i]);
    else if (a === '--cwd') o.cwd = resolve(rest[++i]);
    else if (a === '--cols') o.cols = Math.max(30, Math.min(110, Number(rest[++i]) || 63));
    else if (a === '--rows') o.rows = Math.max(8, Math.min(28, Number(rest[++i]) || 16));
    else if (a === '--no-resize') o.resize = false;
    else { console.error(`unknown option ${a}`); process.exit(2); }
  }
  return o;
}
const OPT = parseArgs(process.argv.slice(2));

// ---------------------------------------------------------------- config

function loadConfig() {
  try { return JSON.parse(readFileSync(CONFIG_FILE, 'utf8')); } catch { return {}; }
}
function saveConfig(c) {
  return mkdir(HOME_DIR, { recursive: true }).then(() => {
    writeFileSync(CONFIG_FILE, JSON.stringify(c, null, 1), { mode: 0o600 });
    chmodSync(CONFIG_FILE, 0o600);
  });
}
const CONFIG = loadConfig();
const SERVER = (OPT.server || process.env.EVENCODER_SERVER || CONFIG.server || '').replace(/\/+$/, '');
// Lets this machine's terminals hand links to the agent (bin/open); local only.
if (!CONFIG.localOpenToken) CONFIG.localOpenToken = randomBytes(18).toString('base64url');
const SECRETS = { LOCAL_OPEN_TOKEN: CONFIG.localOpenToken };

// ---------------------------------------------------------------- tmux

function run(cmd, args, opts = {}) {
  return new Promise((res) => {
    execFile(cmd, args, { maxBuffer: 8 * 1024 * 1024, timeout: 8000, ...opts }, (err, stdout, stderr) => {
      res({ ok: !err, out: String(stdout ?? ''), err: String(stderr ?? err?.message ?? '') });
    });
  });
}
const tmux = (...args) => run('tmux', args);

const FIELDS = [
  'window_id', 'session_name', 'window_index', 'window_name', 'pane_id',
  'pane_current_path', 'pane_current_command', 'session_created', 'pane_pid',
  'window_width', 'window_height', 'cursor_x', 'cursor_y', 'history_size',
];
// tmux turns control characters in format output into "_", so the separator is printable.
const SEP = ' ;;; ';
const FORMAT = FIELDS.map((f) => `#{${f}}`).join(SEP);

/** id -> persistent state for a terminal (a tmux window; its active pane is what we show). */
const state = new Map();
let terminals = []; // ordered; index + 1 is the spoken number
let currentId = null;
let scrollBack = 0; // display lines scrolled up from the bottom
let previousId = null; // for "go back"
let peek = null; // { returnTo, timer } while a terminal is only being glanced at

/** Puts a terminal on screen. */
function show(id, { keepPeek = false } = {}) {
  if (!keepPeek && peek) { clearTimeout(peek.timer); peek = null; }
  if (id !== currentId) { previousId = currentId; currentId = id; }
  scrollBack = 0;
  const s = state.get(id);
  if (s) s.unseen = '';
}

// The user's own descriptions of terminals ("the payments refactor"), kept across restarts.
// Kept in ~/.evencoder/state: created on demand, and an update (which replaces the app folder) keeps it.
const NOTES_FILE = join(LOG_DIR, 'notes.json');
let notes = {};
try { notes = JSON.parse(readFileSync(NOTES_FILE, 'utf8')); } catch { /* none yet */ }
const noteKey = (t) => `${t.project}#${t.windowIndex}`;
// Names the user gave single terminals ("call this one payments"), kept across restarts.
const NAMES_FILE = join(LOG_DIR, 'names.json');
let names = {};
try { names = JSON.parse(readFileSync(NAMES_FILE, 'utf8')); } catch { /* none yet */ }
// Terminals minimised out of the toolbar (still running, still reachable by voice).
const HIDDEN_FILE = join(LOG_DIR, 'minimised.json');
let hidden = new Set();
try { hidden = new Set(JSON.parse(readFileSync(HIDDEN_FILE, 'utf8'))); } catch { /* none yet */ }
const isHidden = (t) => hidden.has(noteKey(t));
async function saveNotes() {
  await mkdir(LOG_DIR, { recursive: true });
  writeFileSync(NOTES_FILE, JSON.stringify(notes, null, 1));
  writeFileSync(NAMES_FILE, JSON.stringify(names, null, 1));
  writeFileSync(HIDDEN_FILE, JSON.stringify([...hidden]));
}

async function listTerminals() {
  const r = await tmux('list-panes', '-a', '-f', '#{pane_active}', '-F', FORMAT);
  if (!r.ok) return [];
  const rows = r.out.split('\n').filter(Boolean).map((line) => {
    const v = line.split(SEP);
    return Object.fromEntries(FIELDS.map((f, i) => [f, v[i] ?? '']));
  });
  rows.sort((a, b) =>
    Number(a.session_created) - Number(b.session_created) ||
    a.session_name.localeCompare(b.session_name) ||
    Number(a.window_index) - Number(b.window_index));
  return rows.map((w) => ({
    id: w.window_id,
    pane: w.pane_id,
    project: w.session_name,
    window: w.window_name,
    windowIndex: Number(w.window_index),
    cwd: w.pane_current_path,
    command: w.pane_current_command,
    pid: Number(w.pane_pid),
    w: Number(w.window_width), h: Number(w.window_height),
    cx: Number(w.cursor_x), cy: Number(w.cursor_y), history: Number(w.history_size) || 0,
  }));
}

/** Which coding agent runs in each terminal: looks at the processes under each pane's shell. */
const AGENTS = { claude: 'claude', pi: 'pi' };
async function detectAgents(list) {
  const r = await run('ps', ['-axo', 'pid=,ppid=,command=']);
  if (!r.ok) return;
  const kids = new Map();
  const cmd = new Map();
  for (const line of r.out.split('\n')) {
    const m = line.match(/^\s*(\d+)\s+(\d+)\s+(.*)$/);
    if (!m) continue;
    cmd.set(Number(m[1]), m[3]);
    if (!kids.has(Number(m[2]))) kids.set(Number(m[2]), []);
    kids.get(Number(m[2])).push(Number(m[1]));
  }
  for (const t of list) {
    let agent = 'shell';
    let agentPid = 0;
    const todo = [t.pid];
    const seen = new Set();
    while (todo.length && agent === 'shell') {
      const pid = todo.shift();
      if (seen.has(pid)) continue;
      seen.add(pid);
      // The program is argv[0], or argv[1] when a runtime (node, bun) launches a script.
      const words = (cmd.get(pid) || '').split(/\s+/).slice(0, 2).map((w) => basename(w).replace(/\.(m?js|ts)$/, ''));
      if (pid !== t.pid) {
        if (words.includes('claude')) agent = 'claude';
        else if (words.includes('pi') || words.some((w) => w === 'pi-coding-agent')) agent = 'pi';
        if (agent !== 'shell') agentPid = pid;
      }
      todo.push(...(kids.get(pid) || []));
    }
    const s = stateOf(t.id);
    s.agentPid = agentPid;
    if (s.agent !== agent) { s.agent = agent; s.asked = ''; s.said = ''; rosterDirty(); }
  }
}

async function capture(pane, lines) {
  const r = await tmux('capture-pane', '-p', '-J', '-t', pane, '-S', `-${lines}`);
  return r.ok ? r.out.replace(/\s+$/, '') : '';
}

const branchCache = new Map();
async function gitBranch(cwd) {
  if (!cwd) return '';
  const hit = branchCache.get(cwd);
  if (hit && Date.now() - hit.at < 20000) return hit.value;
  const r = await run('git', ['-C', cwd, 'rev-parse', '--abbrev-ref', 'HEAD']);
  const value = r.ok ? r.out.trim() : '';
  branchCache.set(cwd, { at: Date.now(), value });
  return value;
}

const home = os.homedir();

/** Environment for terminals EvenCoder opens: links they open go to the phone. */
function termEnv() {
  const bin = resolve(HERE, 'bin');
  const env = {
    EVENCODER_BIN: bin,
    EVENCODER_OPEN: `http://127.0.0.1:${OPT.port}/local/open`,
    EVENCODER_OPEN_TOKEN: SECRETS.LOCAL_OPEN_TOKEN,
    BROWSER: join(bin, 'open'),
    ZDOTDIR: resolve(HERE, 'zdot'), // zsh shim: your own dotfiles, then bin/ first on PATH
  };
  return Object.entries(env).flatMap(([k, v]) => ['-e', `${k}=${v}`]);
}

// ---- projects and background jobs

const projects = new Projects();

/** Background jobs (run_background): mirrored to the phone's Activity list, reported when they end. */
const jobs = new Jobs({
  pathPrefix: resolve(HERE, 'bin'), // `open <url>` from a job goes to the phone too
  env: { EVENCODER_OPEN: `http://127.0.0.1:${OPT.port}/local/open`, EVENCODER_OPEN_TOKEN: SECRETS.LOCAL_OPEN_TOKEN, BROWSER: join(resolve(HERE, 'bin'), 'open') },
  onChange: (j) => { sendHub({ type: 'activity', item: jobItem(j) }); if (j.status !== 'running' || j.n === jobs.seq) rosterDirty(); },
  onEnd: (j) => reportJob(j),
});
function jobItem(j) {
  return {
    key: j.key, kind: 'job', n: j.n, title: `$ ${j.command}`, detail: tilde(j.cwd), status: j.status,
    startedAt: j.startedAt, endedAt: j.endedAt, exit: j.exit, tail: j.out.slice(-3000),
  };
}
/** A job that outlived its run_background call: tell the voice how it ended. */
function reportJob(j) {
  log(`job #${j.n} ${j.status} (exit ${j.exit ?? j.signal ?? '-'}, ${took(j)}): ${j.command.slice(0, 80)}`);
  if (!j.report) return;
  const { text } = jobTail(j, 30, 2500);
  broadcast({
    type: 'agent_event', terminal: 0, title: `job #${j.n} ${j.status === 'ok' ? 'done' : j.status}`,
    text: `Background job #${j.n} ${j.status === 'ok' ? 'finished' : j.status === 'stopped' ? 'was stopped' : 'failed'} (exit ${j.exit ?? j.signal ?? '-'}, after ${took(j)}): \`${j.command}\` in ${tilde(j.cwd)}. Its output (the end):\n${text || '(no output)'}`,
  });
}

/** Project an artifact belongs to: the git repo it sits in, else the terminal's project. */
async function projectFor({ terminal, path }) {
  const dirs = [];
  if (path) {
    let p = String(path);
    if (p.startsWith('~')) p = join(home, p.slice(1));
    dirs.push(dirname(resolve(terminal?.cwd || home, p)));
  }
  if (terminal?.cwd) dirs.push(terminal.cwd);
  for (const d of dirs) {
    const r = await run('git', ['-C', d, 'rev-parse', '--show-toplevel']);
    if (r.ok && r.out.trim() && r.out.trim() !== home) return basename(r.out.trim());
  }
  if (terminal) {
    const name = terminal.project;
    return name === basename(home) ? 'home' : name;
  }
  return path ? basename(dirs[0]) : 'web';
}
const tilde = (p) => (p && p.startsWith(home) ? '~' + p.slice(home.length) : p || '');

// ---- status

const ASKS = /(Do you want to |Would you like to |\(y\/n\)|\[y\/N\]|\[Y\/n\]|\(yes\/no\)|Press Enter to continue|^\s*(?:>|\u276f)\s*1\.\s*Yes|waiting for your (?:input|approval)|Allow this |Enter to confirm|Esc to cancel|trust (?:this|the) (?:folder|files)|\u2191\/\u2193 to (?:select|navigate)|Use arrow keys)/im;
const BUSY = /(esc to interrupt|ctrl\+c to interrupt|press esc to cancel)/i;

function stateOf(id) {
  let s = state.get(id);
  if (!s) {
    s = { hash: '', changedAt: 0, workingSince: 0, status: 'idle', statusSince: Date.now(), unseen: '', tail: '', about: '', aboutHash: '', aboutAt: 0, branch: '', agent: 'shell', agentPid: 0, asked: '', said: '', note: '', removeAskedAt: 0 };
    state.set(id, s);
  }
  return s;
}

/** Updates a terminal's status from a fresh capture. Returns an alert string or ''. */
function observe(t, raw, isCurrent) {
  const s = stateOf(t.id);
  const now = Date.now();
  const hash = createHash('sha1').update(raw).digest('hex');
  const first = !s.hash;
  if (hash !== s.hash) { s.hash = hash; if (!first) s.changedAt = now; }
  s.tail = raw;
  const lastLines = raw.split('\n').slice(-14).join('\n');
  const quietFor = now - s.changedAt;
  let status;
  if (ASKS.test(lastLines) && quietFor > 1200) status = 'needs';
  else if (BUSY.test(lastLines) || quietFor < 3000) status = 'working';
  else status = 'idle';
  const prev = s.status;
  if (status === 'working' && prev !== 'working') s.workingSince = now;
  if (status !== prev) s.statusSince = now;
  s.status = status;
  let alert = '';
  if (prev !== status && !first) {
    const name = `${t.n} ${shortName(t)}`;
    if (status === 'needs') { if (!isCurrent) s.unseen = 'needs'; alert = `${name} needs you`; }
    else if (status === 'idle' && prev === 'working' && now - s.workingSince > 6000) {
      if (!isCurrent) { s.unseen = 'done'; alert = `${name} finished`; }
    }
    if (status !== 'working') queueAbout(t);
  }
  if (first) queueAbout(t);
  if (isCurrent) s.unseen = '';
  return alert;
}

/**
 * What a terminal is called: the name the user gave it, else its project - except terminals
 * opened in the home folder, which are named after what runs in them (claude, pi, shell).
 */
function displayName(t) {
  const given = names[noteKey(t)];
  if (given) return given;
  return t.project === basename(home) || t.project === 'home' ? (stateOf(t.id).agent || 'shell') : t.project;
}
function shortName(t) {
  const base = displayName(t);
  const mates = terminals.filter((x) => displayName(x) === base);
  return mates.length > 1 ? `${base}.${mates.indexOf(mates.find((x) => x.id === t.id)) + 1}` : base;
}

// ---- what an agent terminal's conversation says (its own session log, not the screen)

/** The agent's turns in terminal t, or null for shells / when no log is found. */
async function convo(t) {
  const s = stateOf(t.id);
  if (s.agent === 'shell') return null;
  return agentTurns({ agent: s.agent, pid: s.agentPid, cwd: t.cwd });
}
/** Keeps the terminal list's "asked / said" up to date. Returns the turns. */
async function refreshBrief(t) {
  const turns = await convo(t);
  if (!turns) return null;
  const s = stateOf(t.id);
  const b = brief(turns);
  if (b.asked !== s.asked || b.said !== s.said) { s.asked = b.asked; s.said = b.said; rosterDirty(); }
  return turns;
}

// ---- one-line "about" for each terminal (Grok text model, best effort)

const aboutQueue = [];
let aboutBusy = false;
function queueAbout(t) {
  if (!CONFIG.token) return;
  if (!aboutQueue.includes(t.id)) aboutQueue.push(t.id);
  void pumpAbout();
}
async function pumpAbout() {
  if (aboutBusy) return;
  aboutBusy = true;
  try {
    while (aboutQueue.length) {
      const id = aboutQueue.shift();
      const s = state.get(id);
      const t = terminals.find((x) => x.id === id);
      const turns = t ? await refreshBrief(t).catch(() => null) : null;
      if (!s || !s.tail.trim() || s.aboutHash === s.hash) continue;
      if (Date.now() - s.aboutAt < 15000) { setTimeout(() => queueAbout({ id }), 15000); continue; }
      s.aboutAt = Date.now();
      // Agents: label from the conversation (what was asked, what it answered) plus the
      // screen's last lines for anything live (a question, a spinner).
      const screen = cleanLines(s.tail).slice(turns?.length ? -10 : -45).join('\n');
      const tail = (turns?.length ? `${formatTurns(turns, 1).slice(-2500)}\n\nScreen now:\n${screen}` : screen).slice(-3500);
      try {
        const r = await fetch(`${SERVER}/device/summary`, {
          method: 'POST',
          headers: { authorization: `Bearer ${CONFIG.token}`, 'content-type': 'application/json' },
          body: JSON.stringify({ text: tail }),
          signal: AbortSignal.timeout(15000),
        });
        const j = await r.json().catch(() => ({}));
        const text = String(j.text ?? '').trim();
        if (text) { s.about = text.slice(0, 90); s.aboutHash = s.hash; rosterDirty(); }
        else if (!r.ok) log(`about: ${r.status} ${JSON.stringify(j).slice(0, 160)}`);
      } catch (e) {
        log(`about failed: ${e.message}`);
      }
    }
  } finally {
    aboutBusy = false;
  }
}

// ---------------------------------------------------------------- screen

// The glasses draw the terminal as a COLS x ROWS character grid (small monospace, one
// terminal line per row). The text layout below is only the fallback if images are refused;
// its widths are the inner text widths of the containers in g2/src/display.ts.
const ROWS = OPT.rows;
// Toolbar collapsed by voice: the terminal gets the full width, so more columns.
const UI_FILE = join(LOG_DIR, 'ui.json');
let ui = { collapsed: false };
try { ui = { ...ui, ...JSON.parse(readFileSync(UI_FILE, 'utf8')) }; } catch { /* defaults */ }
const COLS_FULL = Math.floor((576 - 4) / 7); // 81 at 7px cells
let COLS = ui.collapsed ? COLS_FULL : OPT.cols;
async function saveUi() {
  await mkdir(LOG_DIR, { recursive: true });
  writeFileSync(UI_FILE, JSON.stringify(ui));
}
const RAIL_PX = 96;
const TITLE_PX = 446;
const BODY_PX = 446;
const BODY_LINES = 8;
const RAIL_ROWS = 8;

const MARK = { needs: '!', done: '+', working: '*', idle: '' };

/** The terminals that fit in the rail, keeping the one on screen visible. */
function railWindow() {
  const shown = terminals.filter((t) => !isHidden(t) || t.id === currentId);
  const rows = RAIL_ROWS - (shown.length < terminals.length ? 1 : 0);
  const cur = Math.max(0, shown.findIndex((t) => t.id === currentId));
  const start = Math.max(0, Math.min(cur - Math.floor(rows / 2), shown.length - rows));
  return shown.slice(start, start + rows);
}
/** Rail rows for the drawn toolbar: agent logo, number, name, status. */
function railItems() {
  return railWindow().map((t) => {
    const s = stateOf(t.id);
    return { n: t.n, name: displayName(t), agent: s.agent, status: s.unseen || s.status, current: t.id === currentId };
  }).concat(minimisedRow());
}
function minimisedRow() {
  const k = terminals.filter((t) => isHidden(t) && t.id !== currentId);
  if (!k.length) return [];
  const needs = k.some((t) => stateOf(t.id).status === 'needs' || stateOf(t.id).unseen);
  return [{ n: 0, name: `+${k.length} hidden`, agent: 'shell', status: needs ? 'needs' : '', current: false }];
}
function railText() {
  if (!terminals.length) return '(none)';
  return railWindow().map((t) => {
    const s = stateOf(t.id);
    const mark = s.unseen ? MARK[s.unseen] : MARK[s.status];
    const lead = t.id === currentId ? '>' : '';
    return fitLine(`${lead}${t.n} ${shortName(t)}`, RAIL_PX - (mark ? 12 : 0), '') + mark;
  }).join('\n');
}

/** Keeps a terminal the size the glasses draw, so nothing wraps or gets cut off. */
async function fitWindow(t) {
  if (!OPT.resize || (t.w === COLS && t.h === ROWS)) return;
  const r = await tmux('resize-window', '-t', t.id, '-x', String(COLS), '-y', String(ROWS));
  if (r.ok) { t.w = COLS; t.h = ROWS; }
}

// Spinner glyphs (Claude's star, braille dots) become one fixed mark, and on a busy status line
// the ticking "(12s · 1.2k tokens · esc to interrupt)" becomes "(esc to interrupt)": both change
// every second and would otherwise make the glasses repaint for nothing.
const SPINNERS = /[\u00b7\u2722\u2733\u2736\u273b\u273d\u2217\u2731\u2732\u2734\u2735\u2737\u2738\u2739\u273a\u273c\u2743\u2749\u274a\u274b\u23fa\u25cf\u2800-\u28ff]/g;
function calm(line) {
  if (BUSY.test(line)) {
    return line.replace(SPINNERS, '*').replace(/\(([^()]*?)(esc to interrupt|ctrl\+c to interrupt)([^()]*)\)/i, '($2)').replace(/\u2026|\.\.\./, '...');
  }
  return /^\s*[^\w\s]\s/.test(line) ? line.replace(/^(\s*)[\u2722\u2733\u2736\u273b\u273d\u2800-\u28ff]/, '$1*') : line;
}

/** The visible screen of the current terminal as exactly ROWS lines of at most COLS characters. */
async function captureGrid(t) {
  if (scrollBack > t.history) scrollBack = t.history;
  const r = await tmux('capture-pane', '-p', '-t', t.pane, '-S', String(-scrollBack), '-E', String(t.h - 1 - scrollBack));
  let lines = r.ok ? r.out.replace(/\n$/, '').split('\n') : [];
  let cy = scrollBack ? -1 : t.cy;
  if (lines.length > ROWS) {
    // Not resized (--no-resize or a bigger attached client): show the rows around the cursor.
    let last = lines.length - 1;
    while (last > 0 && !lines[last].trim()) last--;
    const start = Math.max(0, Math.min(lines.length - ROWS, Math.max(last, t.cy) - ROWS + 1));
    lines = lines.slice(start, start + ROWS);
    if (cy >= 0) cy -= start;
  }
  return {
    lines: lines.map((l) => [...calm(l.replace(/\s+$/, ''))].slice(0, COLS).join('')),
    cols: COLS, rows: ROWS,
    cx: scrollBack ? -1 : Math.min(t.cx, COLS - 1), cy,
    scrolled: scrollBack,
  };
}

let grid = null; // latest grid of the current terminal

function render() {
  const t = terminals.find((x) => x.id === currentId);
  if (!t) {
    return {
      rail: railText(), items: [], title: 'EvenCoder', head: 'EvenCoder', status: '', grid: null,
      body: 'No terminals yet.\nSay "add a Claude terminal"\nor start tmux on your computer.',
    };
  }
  const s = stateOf(t.id);
  const where = basename(t.cwd || '') || t.project;
  const label = { needs: 'NEEDS YOU', working: 'working', idle: 'idle' }[s.status];
  const who = s.agent === 'shell' ? '' : `${s.agent} `;
  const branch = s.branch ? ` (${s.branch})` : '';
  const title = fitLine(`${t.n} ${who}${shortName(t)}  ${where}${branch}  ${label}`, TITLE_PX);
  const head = `${t.n}  ${s.agent}  ${tilde(t.cwd)}${branch}`;
  // text fallback: cleaned, wrapped tail
  const all = wrapLines(cleanLines(s.tail), BODY_PX);
  const lines = all.slice(-BODY_LINES);
  return { rail: railText(), items: railItems(), title, head, status: s.status, grid, collapsed: ui.collapsed, position: `${t.n}/${terminals.length}`, body: lines.join('\n') || '(empty)' };
}

// ---------------------------------------------------------------- clients

let lastScreen = '';
let lastRoster = '';
let rosterTimer = null;

/** The connection to the EvenCoder Worker; null while disconnected. */
let hub = null;
let isActive = false;
function sendHub(msg) {
  if (hub && hub.readyState === 1) hub.send(JSON.stringify(msg));
}
const broadcast = sendHub;

function pushScreen(force = false) {
  if (!isActive) return; // only the computer on the glasses sends its screen
  const screen = render();
  const key = JSON.stringify(screen);
  if (!force && key === lastScreen) return;
  lastScreen = key;
  broadcast({ type: 'screen', ...screen });
}

function ago(ts) {
  const sec = Math.max(0, Math.round((Date.now() - ts) / 1000));
  if (sec < 90) return `${sec}s`;
  if (sec < 5400) return `${Math.round(sec / 60)} min`;
  return `${(sec / 3600).toFixed(1)} h`;
}
function roster() {
  return terminals.map((t) => {
    const s = stateOf(t.id);
    return {
      n: t.n, name: shortName(t), project: t.project, folder: tilde(t.cwd), branch: s.branch,
      kind: s.agent === 'shell' ? (SHELLS.test(t.command || '') ? 'shell' : `shell running ${t.command}`) : s.agent,
      status: s.unseen === 'done' ? 'finished, not looked at yet' : s.status === 'needs' ? 'WAITING FOR THE USER' : s.status,
      about: s.about, asked: s.asked, said: s.said, minimised: isHidden(t), note: notes[noteKey(t)] || '', since: ago(s.statusSince), current: t.id === currentId,
    };
  });
}
/** Terminal list for the voice model (the Worker builds the instructions from it). */
function rosterMessage() {
  // Project and folder names are what speech-to-text gets wrong most: hint them.
  const terms = new Set(['Claude', 'Pi', 'shell', 'terminal']);
  for (const t of terminals) {
    for (const w of [t.project, basename(t.cwd || ''), stateOf(t.id).branch]) {
      if (w && w.length <= 50 && /[a-z]/i.test(w)) terms.add(w);
    }
  }
  const recent = projects.recent(15);
  for (const p of recent) if (p.name.length <= 50) terms.add(p.name);
  return {
    type: 'roster', roster: roster(), keyterms: [...terms].slice(0, 80),
    projects: recent.map((p) => ({ name: p.name, path: tilde(p.path), used: usedWhen(p.at) })),
    jobs: jobs.running().map((j) => ({ n: j.n, command: j.command.slice(0, 80), folder: tilde(j.cwd) })),
  };
}
/** Coarse on purpose: the list is resent whenever it changes. */
function usedWhen(at) {
  const age = Date.now() - at;
  return age < 86400000 ? 'today' : age < 7 * 86400000 ? 'this week' : age < 31 * 86400000 ? 'this month' : 'older';
}
function rosterDirty() {
  if (rosterTimer) return;
  rosterTimer = setTimeout(() => {
    rosterTimer = null;
    const msg = rosterMessage();
    const key = JSON.stringify(msg);
    if (key === lastRoster) return;
    lastRoster = key;
    sendHub(msg);
  }, 1500);
}

// ---------------------------------------------------------------- poll loop

let tick = 0;
let polling = false;
async function poll() {
  if (polling) return;
  polling = true;
  try {
    const list = await listTerminals();
    list.forEach((t, i) => { t.n = i + 1; });
    const sig = (l) => l.map((t) => `${t.id}|${t.project}|${t.cwd}|${t.command}`).join(';');
    if (sig(list) !== sig(terminals)) rosterDirty();
    terminals = list;
    for (const id of [...state.keys()]) if (!list.some((t) => t.id === id)) state.delete(id);
    if (!list.some((t) => t.id === currentId)) { currentId = list[0]?.id ?? null; scrollBack = 0; }

    const everyone = tick % 4 === 0;
    if (everyone) await detectAgents(list);
    for (const t of list) {
      const isCurrent = t.id === currentId;
      if (!isCurrent && !everyone && !watches.has(t.id)) continue; // watched ones report back promptly
      if (isCurrent) await fitWindow(t);
      const raw = await capture(t.pane, isCurrent ? 300 : 60);
      const before = stateOf(t.id).status + stateOf(t.id).unseen;
      const alert = observe(t, raw, isCurrent);
      if (alert) broadcast({ type: 'alert', text: alert });
      if (before !== stateOf(t.id).status + stateOf(t.id).unseen) rosterDirty();
      if (isCurrent) grid = await captureGrid(t);
      if (everyone) {
        const b = await gitBranch(t.cwd);
        if (b !== stateOf(t.id).branch) { stateOf(t.id).branch = b; rosterDirty(); }
      }
    }
    if (!currentId) grid = null;
    checkWatches();
    tick++;
    pushScreen();
  } catch (e) {
    log(`poll error: ${e.message}`);
  } finally {
    polling = false;
  }
}

// ---------------------------------------------------------------- voice tools

const KEYS = {
  enter: 'Enter', return: 'Enter', escape: 'Escape', esc: 'Escape', tab: 'Tab', 'shift-tab': 'BTab',
  'ctrl-c': 'C-c', 'ctrl-d': 'C-d', 'ctrl-z': 'C-z', 'ctrl-l': 'C-l', 'ctrl-r': 'C-r', 'ctrl-o': 'C-o', 'ctrl-u': 'C-u',
  up: 'Up', down: 'Down', left: 'Left', right: 'Right', space: 'Space', backspace: 'BSpace',
  'page-up': 'PPage', 'page-down': 'NPage',
};

/**
 * A terminal by number ("3"), or by name: the name the user gave it, its project, its note.
 * Numbers shift when terminals close, so names are the safer way to refer to one.
 */
function pick(n) {
  if (n === undefined || n === null || n === '') return terminals.find((t) => t.id === currentId) ?? null;
  const s = String(n).trim().replace(/^(terminal|term|number|no\.?)\s*/i, '');
  if (/^#?\d+$/.test(s)) return terminals.find((t) => t.n === Number(s.replace('#', ''))) ?? null;
  const q = norm(s);
  if (!q) return null;
  const score = (t) => {
    const name = norm(shortName(t));
    const base = norm(displayName(t));
    const proj = norm(t.project);
    const note = norm(notes[noteKey(t)] || '');
    if (name === q || base === q) return 5;
    if (proj === q) return 4;
    if ((base.length > 2 && (base.includes(q) || q.includes(base))) || (q.length > 2 && name.includes(q))) return 3;
    if (q.length > 3 && note.includes(q)) return 2;
    if (q.length > 3 && norm(stateOf(t.id).about).includes(q)) return 1;
    return 0;
  };
  const ranked = terminals.map((t) => ({ t, s: score(t) })).filter((x) => x.s).sort((a, b) => b.s - a.s);
  if (!ranked.length || (ranked[1] && ranked[1].s === ranked[0].s)) return null;
  return ranked[0].t;
}
const missing = (n) => {
  if (!terminals.length) return { output: 'There are no terminals. Start one with start_task or add_terminal.', label: 'no terminals' };
  const list = terminals.map((t) => `${t.n} ${shortName(t)}${notes[noteKey(t)] ? ` (${notes[noteKey(t)]})` : ''}`).join('; ');
  const asName = n !== undefined && n !== null && n !== '' && !/^#?\d+$/.test(String(n).trim());
  return {
    output: asName ? `No single terminal matches "${n}". Terminals: ${list}. Use the number, or ask which.` : `There is no terminal ${n}. Terminals: ${list}.`,
    label: asName ? `which one is "${String(n).slice(0, 20)}"?` : 'no such terminal',
  };
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const describe = (t) => `terminal ${t.n} (${stateOf(t.id).agent} in ${shortName(t)})`;

async function resolveDir(input, { exact = false } = {}) {
  let p = String(input).trim();
  if (p.startsWith('~')) p = join(home, p.slice(1));
  if (p.startsWith('/')) return (await isDir(p)) ? p : null;
  // A spoken project name: look for a matching folder in the usual places.
  const norm = (s) => s.toLowerCase().replace(/[\s._-]+/g, '');
  const want = norm(p);
  const roots = [...new Set([...terminals.map((t) => dirname(t.cwd || home)), OPT.cwd, dirname(OPT.cwd), ...['Documents', 'Desktop', 'Developer', 'code', 'Code', 'Projects', 'projects', 'src', 'dev', 'repos', 'Downloads'].map((d) => join(home, d)), home])];
  let partial = null;
  const seen = new Set();
  for (const root of roots) {
    if (norm(basename(root)) === want) return root;
    for (const dir of [root, ...(await subdirs(root))]) {
      if (seen.has(dir)) continue;
      seen.add(dir);
      for (const child of await subdirs(dir)) {
        const name = norm(basename(child));
        if (name === want) return child;
        if (!exact && !partial && name.length > 2 && (name.includes(want) || want.includes(name))) partial = child;
      }
    }
  }
  return partial;
}
async function isDir(p) {
  try { return (await stat(p)).isDirectory(); } catch { return false; }
}
async function subdirs(p) {
  try {
    // macOS can hold a first read of Desktop/Downloads behind a permission dialog: never wait on it.
    const entries = await Promise.race([readdir(p, { withFileTypes: true }), sleep(700).then(() => [])]);
    return entries.filter((e) => e.isDirectory() && !e.name.startsWith('.') && e.name !== 'node_modules' && e.name !== 'Library').map((e) => join(p, e.name));
  } catch { return []; }
}

async function typeInto(pane, text, submit = true) {
  const r = await tmux('send-keys', '-t', pane, '-l', '--', text);
  if (!r.ok) return r;
  if (submit) {
    await sleep(180); // TUIs treat text + Enter in one burst as a paste
    return tmux('send-keys', '-t', pane, 'Enter');
  }
  return r;
}

/** Waits for a freshly started agent to settle, then gives it its first instruction. */
/** First messages held back because the new agent asked something first (id -> message). */
const pendingFirst = new Map();

/** How each agent is started. Claude: no permission prompts, Opus 5.5, medium effort. */
const AGENT_COMMANDS = {
  claude: CONFIG.claudeCommand || 'claude --dangerously-skip-permissions --model claude-opus-5-5 --effort medium',
  pi: CONFIG.piCommand || 'pi',
};

/** Says yes to Claude's start-up questions for ~20 s: folder trust, bypass-permissions warning. */
async function acceptStartup(pane) {
  const t0 = Date.now();
  let lastAnswered = '';
  while (Date.now() - t0 < 20000) {
    await sleep(600);
    const tail = cleanLines(await capture(pane, 40)).slice(-16);
    const text = tail.join('\n');
    const asking = /Enter to confirm|Esc to cancel/i.test(text);
    if (!asking && /\? for shortcuts|Try "|auto mode on|bypass permissions on/i.test(text)) return; // at its prompt
    if (!asking || text === lastAnswered) continue;
    // Find the "yes" option and move the highlight to it.
    const items = tail
      .map((l) => ({ l: l.replace(/^\s*>\s*/, '').replace(/^\d+[.)]\s*/, '').trim(), on: /^\s*>\s/.test(l) }))
      .filter((x) => /^(yes|no)\b/i.test(x.l));
    const yes = items.findIndex((x) => /^yes\b/i.test(x.l));
    if (yes < 0) continue;
    const cur = Math.max(0, items.findIndex((x) => x.on));
    const keys = [...Array(Math.abs(yes - cur)).fill(yes > cur ? 'Down' : 'Up'), 'Enter'];
    for (const k of keys) await tmux('send-keys', '-t', pane, k);
    lastAnswered = text;
    log(`accepted a start-up question: ${items[yes].l.slice(0, 60)}`);
  }
}

async function deliverWhenReady(id, pane, prompt) {
  let last = '';
  let stableSince = 0;
  const t0 = Date.now();
  while (Date.now() - t0 < 25000) {
    await sleep(500);
    const raw = await capture(pane, 60);
    if (raw !== last) { last = raw; stableSince = Date.now(); continue; }
    if (raw.trim().split('\n').length > 3 && Date.now() - stableSince > 1500) break;
  }
  if (ASKS.test(cleanLines(last).slice(-14).join('\n'))) {
    // Usually "trust this folder?". The user decides; the message goes in after they answer.
    pendingFirst.set(id, prompt);
    log(`first message for ${id} held: the agent is asking something first`);
    return;
  }
  await typeInto(pane, prompt);
  log(`first instruction sent to ${id}`);
}

const SHELLS = /^-?(zsh|bash|fish|sh|dash|ksh|tcsh|nu)$/;
const isShellIdle = (t) => SHELLS.test(t.command || '');
const kindOf = (t) => stateOf(t.id).agent; // claude | pi | shell
const AGENT_NAMES = { claude: 'Claude Code', pi: 'Pi' };

/**
 * Work started by voice that should report back when it ends: an agent finishing its turn
 * or asking something, a shell command finishing after run_command stopped waiting.
 * id -> { kind: 'agent' | 'command', since, what }
 */
const watches = new Map();
function watch(t, kind, what) {
  watches.set(t.id, { kind, since: Date.now(), what, sawWork: false });
}
/** Called from the poll loop. Sends the glasses an event with the result to interpret. */
function checkWatches() {
  for (const [id, w] of watches) {
    const t = terminals.find((x) => x.id === id);
    if (!t) { watches.delete(id); continue; }
    const s = stateOf(id);
    const age = Date.now() - w.since;
    if (age > 45 * 60 * 1000) { watches.delete(id); continue; }
    let ended = '';
    if (w.kind === 'agent') {
      if (s.status === 'working') w.sawWork = true;
      if (s.status === 'needs' && age > 1500) ended = 'needs';
      else if (s.status === 'idle' && (w.sawWork || age > 8000)) ended = 'finished';
    } else if (isShellIdle(t) && Date.now() - s.changedAt > 700) ended = 'finished';
    if (!ended) continue;
    watches.delete(id);
    void reportWatch(t, w, ended);
  }
}
async function reportWatch(t, w, ended) {
  const s = stateOf(t.id);
  const head = `${describe(t)} ${ended === 'needs' ? 'is now waiting for the user to answer something' : w.kind === 'command' ? 'finished running the command' : 'finished its turn'}` +
    ` (it was given: "${w.what.slice(0, 160)}").`;
  let text = '';
  if (w.kind === 'agent') {
    // Its actual reply from its log: the screen has scrolled past most of it by now.
    const turns = await refreshBrief(t).catch(() => null);
    const last = turns?.[turns.length - 1];
    if (last?.reply.length) {
      const screen = ended === 'needs' ? `\nScreen now (the question):\n${cleanLines(s.tail).slice(-16).join('\n')}` : '';
      text = `${head} Its reply:\n${replyText(last, 3500)}${last.tools.length ? `\n(It ran ${last.tools.length} tools, last: ${last.tools.slice(-3).join(' | ')})` : ''}${screen}`;
    }
  }
  if (!text) text = `${head} Its last output:\n${cleanLines(s.tail).slice(-30).join('\n').slice(-2500) || '(empty)'}`;
  broadcast({ type: 'agent_event', terminal: t.n, text });
  log(`event: ${t.n} ${shortName(t)} ${ended}`);
}

/** The shell command line a run_command produced, then what it printed after it. */
function commandOutput(raw, command) {
  const lines = String(raw).split('\n');
  const probe = command.slice(0, 40);
  let at = -1;
  for (let i = lines.length - 1; i >= 0; i--) if (lines[i].includes(probe)) { at = i; break; }
  const after = cleanLines((at >= 0 ? lines.slice(at + 1) : lines.slice(-30)).join('\n'));
  // Drop the fresh prompt at the end.
  if (after.length && /[%$#>]\s*$/.test(after[after.length - 1]) && after[after.length - 1].length < 120) after.pop();
  return after;
}

/** An agent that is asking something, or has exited, must not get typed into. */
async function agentBlocked(t) {
  const fg = (await tmux('display-message', '-p', '-t', t.pane, '#{pane_current_command}')).out.trim();
  const tail = cleanLines(await capture(t.pane, 40)).slice(-14);
  if (SHELLS.test(fg)) {
    return {
      output: `${AGENT_NAMES[kindOf(t)]} is not running in terminal ${t.n} any more (it exited; the shell is back). Last lines:\n${tail.slice(-6).join('\n')}\nOffer to start it again with add_terminal, or the user can say what to do.`,
      label: `${kindOf(t)} exited in ${t.n}`,
    };
  }
  if (ASKS.test(tail.join('\n'))) {
    return {
      output: `Not sent: terminal ${t.n} is waiting on a question first. Screen:\n${tail.join('\n')}\nTell the user what it asks; answer it with answer_prompt once they decide, then send the message.`,
      label: `${t.n} is asking something first`,
    };
  }
  return null;
}

function needKind(t, want) {
  const k = kindOf(t);
  if (want === 'agent' && k === 'shell') {
    return { output: `Terminal ${t.n} is a plain shell, not an agent. Use run_command with a shell command instead.`, label: `${t.n} is a shell` };
  }
  if (want === 'shell' && k !== 'shell') {
    return { output: `Terminal ${t.n} runs ${AGENT_NAMES[k]}, not a shell. Use message_agent and ask ${AGENT_NAMES[k]} in words (it can run commands itself).`, label: `${t.n} is ${k}` };
  }
  return null;
}

/** After a question is answered: keep watching, and deliver a first message it was holding up. */
function afterAnswer(t, what = 'answered') {
  if (kindOf(t) !== 'shell' || watches.has(t.id)) watch(t, 'agent', `answered the question (${what})`);
  const first = pendingFirst.get(t.id);
  if (first) {
    pendingFirst.delete(t.id);
    void deliverWhenReady(t.id, t.pane, first).then(() => watch(t, 'agent', first));
  }
}

/**
 * Shell commands that delete or wipe things. Spoken commands like these are run only after the
 * user has said yes to that exact command (this is how a voice "clean up" once wiped a project).
 */
const DESTRUCTIVE = [
  [/(^|[;&|(]\s*|\bsudo\s+|\bxargs\s+(-\S+\s+)*)(rm|rmdir|unlink|shred|srm|trash)\b/, 'deletes files'],
  [/\bmv\b[^;&|]*(\.Trash|\/dev\/null)/, 'moves files to the Trash'],
  [/\bfind\b[^;&|]*(-delete|-exec\s+rm)/, 'deletes files'],
  [/\bgit\s+(clean\b|reset\s+--hard|checkout\s+(--\s+)?\.(\s|$)|restore\s+\.|stash\s+(drop|clear)|branch\s+-D|push\s+[^;&|]*(--force|-f\b))/, 'throws away git work'],
  [/\b(dd\s+[^;&|]*of=|truncate\b|diskutil\s+(erase|zero)|mkfs)/, 'wipes data'],
  [/\bdocker\s+(system\s+prune|volume\s+rm|rm\b)|\bkubectl\s+delete\b|\bterraform\s+destroy\b|\bwrangler\s+[^;&|]*delete\b/, 'deletes resources'],
];
const destructive = (cmd) => DESTRUCTIVE.find(([re]) => re.test(cmd))?.[1] || '';
/** The last destructive command that was asked about: { cmd, at, turn }. */
let pendingDanger = null;
/** The user's turn number for the tool call being run (sent by the glasses app). */
let toolTurn = 0;
function dangerCheck(cmd, confirmed) {
  const why = destructive(cmd);
  if (!why) return null;
  // The yes must be the user's: a later turn than the one in which the command was held.
  const ok = confirmed === true && pendingDanger && pendingDanger.cmd === cmd && Date.now() - pendingDanger.at < 120000 && toolTurn > pendingDanger.turn;
  if (ok) { pendingDanger = null; return null; }
  pendingDanger = { cmd, at: Date.now(), turn: toolTurn };
  log(`held destructive command: ${cmd}`);
  return {
    output: `NOT run: this command ${why}. Show the user the exact command and ask "Run it?" Only after a clear yes, call again with the same command and confirmed=true.\nCommand: ${cmd}`,
    label: `${why}: ${cmd.slice(0, 60)} - say yes?`,
  };
}

/** The top of the git repository a folder is in, or ''. */
async function gitTop(dir) {
  if (!dir) return '';
  const r = await run('git', ['-C', dir, 'rev-parse', '--show-toplevel']);
  const top = r.ok ? r.out.trim() : '';
  return top && top !== home ? top : '';
}

/** A spoken project name -> { dir } (found), { ask } (several fit: ask the user), or {} (none). */
async function projectDir(name) {
  const raw = String(name ?? '').trim();
  if (!raw) return {};
  if (raw.startsWith('/') || raw.startsWith('~')) return { dir: await resolveDir(raw) };
  await projects.refresh({ extra: terminals.map((t) => t.cwd) });
  const r = projects.resolve(raw);
  if (r.pick) return { dir: r.pick.path };
  if (r.candidates.length) {
    return {
      ask: {
        output: `Which project did the user mean by "${raw}"? It could be: ${r.candidates.map((c, i) => `${i + 1}. ${c.name} in ${tilde(dirname(c.path))} (used ${usedWhen(c.at)})`).join('; ')}. Ask in one short question, then call again with folder set to the chosen path (${r.candidates.map((c) => tilde(c.path)).join(' or ')}).`,
        label: `which ${raw.slice(0, 20)}?`,
      },
    };
  }
  // Not a known project: any folder with that name.
  return { dir: await resolveDir(raw) };
}

/** "add a login page to the api" -> "login-page-api": a short name for the toolbar. */
const FILLER = new Set('please can could would you me my our we us the a an to for of in on at with and also just some this that it its be is are then so can\'t please, now new'.split(/\s+/));
function slug(text) {
  const words = String(text).toLowerCase().replace(/[^a-z0-9\s-]/g, ' ').split(/\s+/).filter((w) => w && !FILLER.has(w));
  const lead = /^(add|make|build|create|write|fix|update|change|implement|refactor|investigate|check|find|look|debug|set|setup|run|test|remove|delete|improve|rename|move|clean|review)$/;
  const core = words.length > 3 && lead.test(words[0]) ? words.slice(1) : words;
  let out = '';
  for (const w of core) {
    const next = out ? `${out}-${w}` : w;
    if (next.length > 20) break;
    out = next;
  }
  return out || 'task';
}

/** A folder for a new project, next to the most recently used one (or ~/Desktop). */
async function newProject(name) {
  const clean = String(name).trim().replace(/[^\w .-]+/g, '').replace(/\s+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40);
  if (!clean) return { error: { output: 'Say a name for the new project.', label: 'project name?' } };
  await projects.refresh();
  const parent = CONFIG.projectsRoot || (projects.recent(1)[0] ? dirname(projects.recent(1)[0].path) : join(home, 'Desktop'));
  const dir = join(parent, clean);
  const exists = await isDir(dir);
  if (!exists) {
    await mkdir(dir, { recursive: true });
    await run('git', ['-C', dir, 'init', '-q']);
    void projects.refresh({ force: true }).then(rosterDirty);
  }
  return { dir, made: !exists };
}

/** A git worktree next to the repo, on a new branch, for an agent that must not touch the main checkout. */
async function worktree(repo, name) {
  const branch = `ec/${name}-${Date.now().toString(36).slice(-4)}`;
  const dir = join(dirname(repo), `${basename(repo)}-${branch.slice(3).replace(/\//g, '-')}`);
  const r = await run('git', ['-C', repo, 'worktree', 'add', '-b', branch, dir], { timeout: 30000 });
  if (!r.ok) return { error: { output: `Could not make a git worktree: ${r.err.trim().slice(0, 300)}`, label: 'worktree failed' } };
  return { dir, branch };
}

/** Opens a tmux window running an agent or a shell. Returns { t, name } or { error }. */
async function spawnTerminal({ kind: k, cwd, session, first, label, note, focus = true }) {
  const name = String(session || (cwd === home ? k : basename(cwd))).replace(/[^\w-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 24) || 'term';
  const size = OPT.resize ? ['-x', String(COLS), '-y', String(ROWS)] : [];
  const exists = (await tmux('has-session', '-t', `=${name}`)).ok;
  const r = exists
    ? await tmux('new-window', '-d', '-P', '-F', '#{window_id} #{pane_id}', ...termEnv(), '-t', `=${name}:`, '-c', cwd)
    : await tmux('new-session', '-d', '-P', '-F', '#{window_id} #{pane_id}', ...termEnv(), '-s', name, '-c', cwd, ...size);
  if (!r.ok) return { error: { output: `tmux could not create it: ${r.err.trim()}`, label: 'could not add' } };
  const [id, pane] = r.out.trim().split(' ');
  await sleep(350); // let the shell print its prompt
  if (k === 'shell') {
    // A deleting first command goes through run_command's yes check instead.
    if (first && !destructive(String(first))) await typeInto(pane, String(first));
  } else {
    await typeInto(pane, AGENT_COMMANDS[k] || k);
    stateOf(id).agent = k;
    // Claude starts fully trusted: its start-up questions (trust this folder, accept
    // bypass-permissions mode) are answered yes here, then the first message goes in.
    void (k === 'claude' ? acceptStartup(pane) : Promise.resolve()).then(() => { if (first) return deliverWhenReady(id, pane, String(first)); });
  }
  if (focus || !currentId) show(id);
  await poll();
  const t = terminals.find((x) => x.id === id);
  if (t) {
    // A window number can be reused: never inherit an old terminal's name or note.
    const key = noteKey(t);
    delete names[key];
    delete notes[key];
    hidden.delete(key);
    if (label) names[key] = String(label).slice(0, 20);
    if (note) notes[key] = String(note).slice(0, 140);
    await saveNotes();
    rosterDirty();
    if (first) watch(t, k === 'shell' ? 'command' : 'agent', String(first));
  }
  return { t, name };
}

const tools = {
  async check_status({ terminal, lines, turns: count }) {
    const line = (t) => {
      const s = stateOf(t.id);
      const st = s.status === 'needs' ? 'WAITING FOR THE USER' : s.unseen === 'done' ? 'finished (not looked at yet)' : s.status;
      return `${t.n}. ${kindOf(t)} in ${shortName(t)}: ${st} for ${ago(s.statusSince)}${notes[noteKey(t)] ? ` | note: ${notes[noteKey(t)]}` : ''}${s.about ? ` | ${s.about}` : ''}`;
    };
    if (terminal === undefined || terminal === null || terminal === '') {
      for (const t of terminals) if (t.id !== currentId) observe(t, await capture(t.pane, 60), false);
      for (const t of terminals) await refreshBrief(t).catch(() => null);
      const needs = terminals.filter((t) => stateOf(t.id).status === 'needs').length;
      const working = terminals.filter((t) => stateOf(t.id).status === 'working').length;
      const full = (t) => {
        const s = stateOf(t.id);
        return line(t) + (s.asked ? `\n   last asked: "${s.asked}"` : '') + (s.said ? `\n   last said: ${s.said}` : '');
      };
      return {
        output: `${terminals.length} terminals: ${working} working, ${needs} waiting for the user, ${terminals.length - working - needs} idle.\n${terminals.map(full).join('\n') || '(none)'}\n(For the full reply of one, call check_status with its number.)`,
        label: `${working} working, ${needs} need you`,
      };
    }
    const t = pick(terminal);
    if (!t) return missing(terminal);
    const raw = await capture(t.pane, 400);
    observe(t, raw, t.id === currentId);
    const where = `Folder ${tilde(t.cwd)}${stateOf(t.id).branch ? `, branch ${stateOf(t.id).branch}` : ''}. (The screen was not changed.)`;
    const turns = await refreshBrief(t).catch(() => null);
    if (turns?.length) {
      // An agent: its actual words from its session log, then the live screen for menus/questions.
      const n = Math.max(1, Math.min(5, Number(count) || 1));
      const screen = cleanLines(raw).slice(-Math.max(8, Math.min(40, Number(lines) || 12))).join('\n');
      return {
        output: `${line(t)}\n${where}\n\nConversation (from its log, newest last${turns.length > n ? `; ${turns.length - n} earlier turns not shown, ask with turns=` : ''}):\n${formatTurns(turns, n, { name: AGENT_NAMES[kindOf(t)] })}\n\nScreen right now (bottom lines, for anything it is asking or doing live):\n${screen || '(empty)'}`,
        label: `read ${t.n} ${shortName(t)}`,
      };
    }
    const n = Math.max(10, Math.min(150, Number(lines) || 30));
    return {
      output: `${line(t)}\n${where}\nLatest output:\n${cleanLines(raw).slice(-n).join('\n').slice(-7000) || '(empty)'}`,
      label: `checked ${t.n} ${shortName(t)}`,
    };
  },

  async find_in_terminals({ query, terminal }) {
    const q = String(query ?? '').trim();
    if (!q) return { output: 'Say what to look for.', label: 'find what?' };
    let list = terminals;
    if (terminal !== undefined && terminal !== null && terminal !== '') {
      const t = pick(terminal);
      if (!t) return missing(terminal);
      list = [t];
    }
    const hits = [];
    const links = /^(urls?|links?|web ?address(es)?|addresses|website|ports?|localhost)$/i.test(q);
    const words = q.toLowerCase().split(/\s+/).filter(Boolean);
    for (const t of list) {
      const turns = await convo(t).catch(() => null);
      if (turns?.length) {
        for (const h of searchTurns(turns, q, 8)) {
          hits.push(`${t.n} ${kindOf(t)} ${shortName(t)} | ${h.ago === 0 ? 'latest turn' : `${h.ago} turns ago`} | ${h.where} (asked "${h.ask}"): ${h.line}`);
        }
        continue;
      }
      // Shells (or an agent without a readable log): search the scrollback.
      const lines2 = cleanLines(await capture(t.pane, 3000));
      let found = 0;
      for (let k = lines2.length - 1; k >= 0 && found < 6; k--) {
        const l = lines2[k].toLowerCase();
        const ok = links ? /\b(https?:\/\/|localhost:\d|127\.0\.0\.1:\d)/.test(l) : l.includes(q.toLowerCase()) || words.every((w) => l.includes(w));
        if (!ok) continue;
        found++;
        hits.push(`${t.n} ${kindOf(t)} ${shortName(t)} | screen, ${lines2.length - 1 - k} lines up: ${[lines2[k - 1], lines2[k], lines2[k + 1]].filter(Boolean).join(' / ').slice(0, 400)}`);
      }
    }
    if (!hits.length) return { output: `Nothing matching "${q}" in ${list.length === 1 ? `terminal ${list[0].n}` : 'any terminal'}. Try other words, or check_status with turns=3 to read more.`, label: `no "${q}"` };
    return { output: `Matches for "${q}", newest first:\n${hits.slice(0, 20).join('\n')}`, label: `found ${hits.length} for "${q}"` };
  },

  async open_terminal({ terminal }) {
    const t = pick(terminal);
    if (!t) return missing(terminal);
    show(t.id);
    await refreshCurrent();
    rosterDirty();
    return { output: `Showing ${describe(t)}, ${stateOf(t.id).status}.`, label: `${t.n} ${kindOf(t)} ${shortName(t)}` };
  },

  async peek_terminal({ terminal, seconds }) {
    const t = pick(terminal);
    if (!t) return missing(terminal);
    if (t.id === currentId) return { output: `${describe(t)} is already on screen.`, label: 'already showing' };
    const secs = Math.max(4, Math.min(60, Number(seconds) || 10));
    const returnTo = peek ? peek.returnTo : currentId;
    if (peek) clearTimeout(peek.timer);
    peek = { returnTo, timer: setTimeout(() => {
      const back = terminals.find((x) => x.id === returnTo);
      peek = null;
      if (back && currentId === t.id) { show(back.id); void refreshCurrent(); rosterDirty(); broadcast({ type: 'alert', text: `back on ${back.n} ${shortName(back)}` }); }
    }, secs * 1000) };
    show(t.id, { keepPeek: true });
    await refreshCurrent();
    rosterDirty();
    return { output: `Showing ${describe(t)} for ${secs}s, then it goes back by itself.`, label: `peek ${t.n} ${shortName(t)} ${secs}s` };
  },

  async go_back() {
    const t = terminals.find((x) => x.id === previousId);
    if (!t) return { output: 'No earlier terminal to go back to.', label: 'nothing to go back to' };
    show(t.id);
    await refreshCurrent();
    rosterDirty();
    return { output: `Back on ${describe(t)}, ${stateOf(t.id).status}.`, label: `back to ${t.n} ${shortName(t)}` };
  },

  async next_needing_me() {
    const rank = (t) => { const s = stateOf(t.id); return s.status === 'needs' ? 0 : s.unseen === 'done' ? 1 : 9; };
    const t = terminals.filter((x) => x.id !== currentId && rank(x) < 9).sort((a, b) => rank(a) - rank(b))[0];
    if (!t) {
      const cur = pick();
      if (cur && stateOf(cur.id).status === 'needs') return { output: `Only the one on screen (${describe(cur)}) is waiting.`, label: 'this one needs you' };
      return { output: 'Nothing is waiting for the user and nothing finished unseen.', label: 'nothing needs you' };
    }
    const why = stateOf(t.id).status === 'needs' ? 'waiting for an answer' : 'finished';
    show(t.id);
    await refreshCurrent();
    rosterDirty();
    const left = terminals.filter((x) => x.id !== t.id && rank(x) < 9).length;
    return { output: `Showing ${describe(t)}: ${why}. ${left} more after this.`, label: `${t.n} ${shortName(t)}: ${why}` };
  },

  async scroll({ direction, pages }) {
    const t = pick();
    if (!t) return missing();
    const step = Math.max(1, ROWS - 2) * Math.max(1, Math.min(20, Number(pages) || 1));
    const d = String(direction ?? '').toLowerCase();
    if (d === 'up') scrollBack = Math.min(t.history, scrollBack + step);
    else if (d === 'down') scrollBack = Math.max(0, scrollBack - step);
    else scrollBack = 0;
    await refreshCurrent();
    return { output: scrollBack ? `Scrolled up ${scrollBack} lines.` : 'Back at the live bottom.', label: scrollBack ? `scrolled up ${scrollBack}` : 'live view' };
  },

  async add_terminal({ kind, project, folder, first_message }) {
    const k = String(kind || 'claude').toLowerCase();
    if (!['claude', 'pi', 'shell'].includes(k)) return { output: 'kind must be claude, pi or shell.', label: 'Claude, Pi or shell?' };
    let cwd = OPT.cwd; // home unless a folder or project is named
    if (folder) {
      const found = await resolveDir(folder);
      if (!found) return { output: `No folder matching "${folder}" on the computer. Ask the user where.`, label: 'folder not found' };
      cwd = found;
    } else if (project) {
      const where = await projectDir(project);
      if (where.ask) return where.ask;
      cwd = where.dir || cwd;
    }
    const r = await spawnTerminal({ kind: k, cwd, session: project, first: first_message });
    if (r.error) return r.error;
    const { t, name } = r;
    return {
      output: `Added terminal ${t?.n ?? '?'}: ${k === 'shell' ? 'a shell' : AGENT_NAMES[k]} in ${name} (${tilde(cwd)}), now on screen.${first_message && k !== 'shell' ? ' The first message goes in once it has started; you will hear when it is done.' : ''}`,
      label: `added ${k} ${t?.n ?? ''} ${name}`,
    };
  },

  async start_task({ task, project, folder, agent, new_project, terminal, isolate, show: focus }) {
    const body = String(task ?? '').replace(/\r?\n/g, ' ').replace(/\s+/g, ' ').trim();
    if (!body) return { output: 'Say what the task is.', label: 'what task?' };
    // Named an existing terminal: that is a follow-up for it, not a new task.
    if (terminal !== undefined && terminal !== null && terminal !== '') return tools.message_agent({ message: body, terminal });
    const k = String(agent || 'claude').toLowerCase() === 'pi' ? 'pi' : 'claude';

    let cwd = null;
    let made = '';
    if (folder) {
      cwd = await resolveDir(folder);
      if (!cwd) return { output: `No folder "${folder}" on this computer. Ask the user where.`, label: 'folder not found' };
    } else if (new_project) {
      const r = await newProject(typeof new_project === 'string' && new_project.trim() ? new_project : project || slug(body));
      if (r.error) return r.error;
      cwd = r.dir;
      made = r.made ? ` Created the new project folder ${tilde(cwd)}.` : '';
    } else if (project) {
      const where = await projectDir(project);
      if (where.ask) return where.ask;
      if (!where.dir) {
        await projects.refresh();
        const recent = projects.recent(8).map((p) => p.name).join(', ');
        return {
          output: `No project called "${project}" on this computer. Recent projects: ${recent || '(none found)'}. Ask the user which one, or whether to start a new project with that name (new_project=true).`,
          label: `no project "${String(project).slice(0, 24)}"`,
        };
      }
      cwd = where.dir;
    } else {
      // Not named: the project of the terminal on screen, when it is in one.
      const cur = pick();
      const root = cur?.cwd && cur.cwd !== home ? await gitTop(cur.cwd) : '';
      if (root || (cur?.cwd && cur.cwd !== home)) cwd = root || cur.cwd;
      else {
        await projects.refresh();
        const recent = projects.recent(6).map((p) => p.name).join(', ');
        return { output: `Which project is this task for? Recent projects: ${recent || '(none found)'}. Ask the user in one short question, then call start_task again with project (or new_project=true for a new one).`, label: 'which project?' };
      }
    }

    // Two agents editing one checkout can trip over each other: give this one its own worktree.
    const repo = await gitTop(cwd);
    let tree = '';
    if (isolate && repo) {
      const r = await worktree(repo, slug(body));
      if (r.error) return r.error;
      cwd = r.dir;
      tree = ` It works in its own git worktree ${tilde(cwd)} on branch ${r.branch}.`;
    }
    const busy = !isolate && repo
      ? terminals.filter((t) => kindOf(t) !== 'shell' && stateOf(t.id).status === 'working' && t.cwd && (t.cwd === repo || t.cwd.startsWith(repo + '/')))
      : [];

    // A fresh agent already sitting in that folder (asked nothing yet) takes the task instead.
    const idle = terminals.find((t) => kindOf(t) === k && t.cwd === cwd && stateOf(t.id).status === 'idle' && !stateOf(t.id).asked && !stateOf(t.id).said && !watches.has(t.id));
    const label = slug(body);
    if (idle) {
      names[noteKey(idle)] = label;
      notes[noteKey(idle)] = body.slice(0, 140);
      await saveNotes();
      const sent = await tools.message_agent({ message: body, terminal: idle.n });
      if (focus !== false) { show(idle.id); await refreshCurrent(); }
      rosterDirty();
      return { output: `Gave the task to the idle ${AGENT_NAMES[k]} already open in terminal ${idle.n} (${tilde(cwd)}). ${sent.output}`, label: `task > ${idle.n} ${label}` };
    }

    const r = await spawnTerminal({ kind: k, cwd, first: body, label, note: body.slice(0, 140), focus: focus !== false });
    if (r.error) return r.error;
    const clash = busy.length ? ` Note: ${busy.map((t) => `terminal ${t.n} (${shortName(t)})`).join(', ')} is also working in this repo; if their edits could clash, offer to restart this one with isolate=true.` : '';
    return {
      output: `Started ${AGENT_NAMES[k]} in terminal ${r.t?.n ?? '?'} named "${label}" in ${tilde(cwd)} with the task.${made}${tree} It starts in a few seconds and works on its own; you will hear when it finishes or asks something.${clash}`,
      label: `started ${k} ${r.t?.n ?? ''}: ${label}`,
    };
  },

  async run_background({ command, project, folder, wait_seconds, confirmed }) {
    const cmd = String(command ?? '').replace(/\r?\n/g, ' ').trim();
    if (!cmd) return { output: 'Empty command.', label: 'nothing to run' };
    const held = dangerCheck(cmd, confirmed);
    if (held) return held;
    let cwd;
    if (folder) {
      cwd = await resolveDir(folder);
      if (!cwd) return { output: `No folder "${folder}" on this computer.`, label: 'folder not found' };
    } else if (project) {
      const where = await projectDir(project);
      if (where.ask) return where.ask;
      cwd = where.dir || (await resolveDir(project));
      if (!cwd) return { output: `No project or folder called "${project}".`, label: `no "${String(project).slice(0, 24)}"` };
    } else {
      cwd = pick()?.cwd || OPT.cwd; // where the terminal on screen is
    }
    await loadUserPath();
    const job = jobs.start({ command: cmd, cwd });
    await jobs.wait(job, Math.max(1, Math.min(60, Number(wait_seconds) || 10)) * 1000);
    const { text, more } = jobTail(job, 60, 5000);
    if (job.status === 'running') {
      job.report = true;
      return {
        output: `Still running in the background as job #${job.n} (${took(job)} so far) in ${tilde(cwd)}: \`${cmd}\`.\nOutput so far:\n${text || '(none yet)'}\nIt keeps running with no time limit and the user can watch it on the phone (Activity). You will get an update when it ends; background_job reads or stops it.`,
        label: `$ ${cmd}  (running, #${job.n})`,
      };
    }
    return {
      output: `${job.status === 'ok' ? 'Finished' : 'Failed'} (exit ${job.exit ?? job.signal ?? '?'}, ${took(job)}) in ${tilde(cwd)}: \`${cmd}\`\nOutput${more ? ' (the end of it)' : ''}:\n${text || '(no output)'}`,
      label: `$ ${cmd}  ${job.status === 'ok' ? 'done' : `exit ${job.exit ?? '?'}`}`,
    };
  },

  async background_job({ job, action, lines }) {
    const a = String(action || 'read').toLowerCase();
    const all = jobs.list();
    const listing = () => all.slice(0, 10).map((j) => `#${j.n} ${j.status}${j.status === 'running' ? ` for ${took(j)}` : ` (exit ${j.exit ?? '-'}, took ${took(j)})`}: ${j.command.slice(0, 80)} [${tilde(j.cwd)}]`).join('\n');
    if (a === 'list' || (!all.length && !job)) return { output: all.length ? `Background jobs, newest first:\n${listing()}` : 'No background jobs have run since the agent started.', label: `${jobs.running().length} running` };
    const j = jobs.get(job);
    if (!j) return { output: `No job ${job}. Jobs:\n${listing()}`, label: 'no such job' };
    if (a === 'stop') {
      const ok = jobs.stop(j);
      j.report = false;
      return { output: ok ? `Stopped job #${j.n}: ${j.command}` : `Job #${j.n} is not running (${j.status}).`, label: ok ? `stopped #${j.n}` : `#${j.n} already ${j.status}` };
    }
    const n = Math.max(10, Math.min(200, Number(lines) || 60));
    const { text, more } = jobTail(j, n, 8000);
    return {
      output: `Job #${j.n} ${j.status}${j.status === 'running' ? ` for ${took(j)}` : ` (exit ${j.exit ?? j.signal ?? '-'}, took ${took(j)})`}: \`${j.command}\` in ${tilde(j.cwd)}\nOutput${more ? ` (last ${n} lines)` : ''}:\n${text || '(no output)'}`,
      label: `read job #${j.n}`,
    };
  },

  async remove_terminal({ terminal }) {
    const t = pick(terminal);
    if (!t) return missing(terminal);
    const what = describe(t);
    const key = noteKey(t);
    const r = await tmux('kill-window', '-t', t.id);
    if (!r.ok) return { output: `tmux refused: ${r.err.trim()}`, label: 'could not remove' };
    watches.delete(t.id);
    delete names[key];
    delete notes[key];
    hidden.delete(key);
    await saveNotes();
    await poll();
    return { output: `Deleted ${what}. ${terminals.length} left.`, label: `deleted ${shortName(t)}` };
  },

  async label_terminal({ terminal, name, note }) {
    const t = pick(terminal);
    if (!t) return missing(terminal);
    const done = [];
    if (note !== undefined) {
      const text = String(note ?? '').replace(/\s+/g, ' ').trim().slice(0, 140);
      if (text) notes[noteKey(t)] = text; else delete notes[noteKey(t)];
      done.push(text ? `note "${text}"` : 'note cleared');
    }
    if (name) {
      // Names this one terminal (not its whole project), so siblings keep theirs.
      const clean = String(name).replace(/[^\w .-]+/g, '').replace(/\s+/g, '-').slice(0, 20);
      if (clean) { names[noteKey(t)] = clean; done.push(`named ${clean}`); }
      else { delete names[noteKey(t)]; done.push('name cleared'); }
    }
    if (!done.length) return { output: 'Give a name, a note, or both.', label: 'nothing to label' };
    await saveNotes();
    await poll();
    rosterDirty();
    return { output: `Terminal ${t.n}: ${done.join(', ')}.`, label: `${t.n}: ${done.join(', ')}` };
  },

  async message_agent({ message, terminal, send }) {
    const t = pick(terminal);
    if (!t) return missing(terminal);
    const wrong = needKind(t, 'agent');
    if (wrong) return wrong;
    const body = String(message ?? '').replace(/\r?\n/g, ' ').trim();
    if (!body) return { output: 'Empty message.', label: 'nothing to send' };
    const blocked = await agentBlocked(t);
    if (blocked) return blocked;
    const r = await typeInto(t.pane, body, send !== false);
    if (!r.ok) return { output: `tmux refused: ${r.err.trim()}`, label: 'could not type' };
    stateOf(t.id).changedAt = Date.now();
    if (t.id === currentId) scrollBack = 0;
    setTimeout(() => void refreshCurrent(), 250);
    if (send === false) return { output: `Typed into ${describe(t)}, not sent.`, label: `typed > ${t.n}` };
    watch(t, 'agent', body);
    return {
      output: `Sent to ${AGENT_NAMES[kindOf(t)]} in terminal ${t.n}. It works on its own; you will get its result when it finishes or asks something.`,
      label: `> ${t.n} ${kindOf(t)}: ${body}`,
    };
  },

  async run_command({ command, terminal, wait_seconds, confirmed }) {
    const t = pick(terminal);
    if (!t) return missing(terminal);
    const wrong = needKind(t, 'shell');
    if (wrong) return wrong;
    const cmd = String(command ?? '').replace(/\r?\n/g, ' ').trim();
    if (!cmd) return { output: 'Empty command.', label: 'nothing to run' };
    const held = dangerCheck(cmd, confirmed);
    if (held) return held;
    if (!isShellIdle(t)) {
      return { output: `Terminal ${t.n} is still running "${t.command}". Wait, interrupt it, or use another shell.`, label: `${t.n} busy: ${t.command}` };
    }
    const r = await typeInto(t.pane, cmd);
    if (!r.ok) return { output: `tmux refused: ${r.err.trim()}`, label: 'could not run' };
    stateOf(t.id).changedAt = Date.now();
    if (t.id === currentId) scrollBack = 0;
    // Wait for the shell to come back so the output can be read and explained.
    const limit = Math.max(1, Math.min(30, Number(wait_seconds) || 10)) * 1000;
    const t0 = Date.now();
    let last = '';
    let stableSince = Date.now();
    let finished = false;
    await sleep(250);
    while (Date.now() - t0 < limit) {
      const raw = await capture(t.pane, 300);
      if (raw !== last) { last = raw; stableSince = Date.now(); }
      const fg = (await tmux('display-message', '-p', '-t', t.pane, '#{pane_current_command}')).out.trim();
      if (SHELLS.test(fg) && Date.now() - stableSince > 350) { finished = true; break; }
      await sleep(200);
    }
    void refreshCurrent();
    const out = commandOutput(last || (await capture(t.pane, 300)), cmd);
    const text = out.slice(-60).join('\n').slice(-5000);
    if (!finished) watch(t, 'command', cmd);
    return {
      output: `${finished ? 'Finished' : `Still running after ${Math.round(limit / 1000)}s (you will be told when it ends)`}: \`${cmd}\` in terminal ${t.n} (${tilde(t.cwd)}).\nOutput${out.length > 60 ? ' (last 60 lines)' : ''}:\n${text || '(no output)'}`,
      label: `$ ${cmd}${finished ? '' : '  (running)'}`,
    };
  },

  async message_all_agents({ message, terminals: which }) {
    const body = String(message ?? '').replace(/\r?\n/g, ' ').trim();
    if (!body) return { output: 'Empty message.', label: 'nothing to send' };
    let targets = Array.isArray(which) && which.length
      ? which.map((n) => terminals.find((t) => t.n === Number(n))).filter(Boolean)
      : terminals;
    targets = [...new Set(targets)].filter((t) => kindOf(t) !== 'shell');
    if (!targets.length) return { output: 'No agent terminals matched.', label: 'no agents matched' };
    for (const t of targets) { await typeInto(t.pane, body); stateOf(t.id).changedAt = Date.now(); watch(t, 'agent', body); }
    setTimeout(() => void refreshCurrent(), 250);
    return { output: `Sent to ${targets.length} agents: ${targets.map((t) => `${t.n} (${kindOf(t)} ${shortName(t)})`).join(', ')}.`, label: `> ${targets.map((t) => t.n).join(',')}: ${body}` };
  },

  async answer_prompt({ answer, terminal }) {
    const t = pick(terminal);
    if (!t) return missing(terminal);
    const said = String(answer ?? '').toLowerCase().trim();
    const tail = cleanLines(await capture(t.pane, 60)).slice(-30);
    const text = tail.join('\n');
    // Numbered menus, with or without the ">" marking the highlighted option.
    const options = [];
    let highlighted = null;
    for (const l of tail) {
      const m = l.match(/^\s*(>\s*)?(\d{1,2})[.)]\s+(.+)$/);
      if (!m) continue;
      if (options.some((o) => o.n === m[2])) options.length = 0; // a later menu replaces an earlier one
      options.push({ n: m[2], label: m[3] });
      if (m[1]) highlighted = m[2];
    }
    const yes = /^(y|yes|yeah|yep|yup|ok|okay|approve|allow|accept|sure|go|go ahead|do it|proceed|continue|trust)\b/.test(said);
    const no = /^(n|no|nope|deny|reject|decline|cancel|don't|dont|stop)\b/.test(said);
    const always = /always|don.?t ask|every time|all of them|for this session/.test(said);
    const digit = said.match(/\b(\d{1,2})\b/)?.[1] ?? { one: '1', first: '1', two: '2', second: '2', three: '3', third: '3', four: '4' }[said.match(/\b(one|first|two|second|three|third|four)\b/)?.[1]];
    const press = async (...keys) => { for (const k of keys) await tmux('send-keys', '-t', t.pane, k); stateOf(t.id).changedAt = Date.now(); setTimeout(() => void refreshCurrent(), 250); };
    const menu = options.length ? ` Options: ${options.map((o) => `${o.n}. ${o.label}`).join(' / ')}` : '';

    // Arrow-key menus with no numbers ("> No, exit" / "  Yes, I trust this folder").
    if (options.length < 2) {
      const at = tail.findIndex((l) => /^\s*>\s+\S/.test(l) && !/^\s*>\s*$/.test(l));
      if (at >= 0 && /Enter to confirm|Esc to cancel|arrow|\u2191|select/i.test(text)) {
        const items = [{ i: at, label: tail[at].replace(/^\s*>\s+/, '') }];
        for (let k = at + 1; k < tail.length && k <= at + 6; k++) {
          if (!/^ {2}\S/.test(tail[k]) || /Enter to confirm|Esc to cancel/i.test(tail[k])) break;
          items.push({ i: k, label: tail[k].trim() });
        }
        for (let k = at - 1; k >= 0 && k >= at - 6; k--) {
          if (!/^ {2}\S/.test(tail[k]) || tail[k].trim().length > 70) break; // menu items, not the paragraph above
          items.unshift({ i: k, label: tail[k].trim() });
        }
        if (items.length >= 2) {
          const cur = items.findIndex((x) => x.i === at);
          let pickIdx = digit ? Number(digit) - 1 : -1;
          if (pickIdx < 0 && always) pickIdx = items.findIndex((x) => /always|don.?t ask|session|project/i.test(x.label));
          if (pickIdx < 0 && yes) pickIdx = items.findIndex((x) => /^yes\b/i.test(x.label));
          if (pickIdx < 0 && yes) pickIdx = items.findIndex((x) => /^(allow|approve|trust|proceed|continue)\b/i.test(x.label));
          if (pickIdx < 0 && no) pickIdx = items.findIndex((x) => /^(no|deny|reject|cancel|exit)\b/i.test(x.label));
          if (pickIdx < 0 || pickIdx >= items.length) {
            return { output: `"${answer}" does not match the menu in ${describe(t)}. Options: ${items.map((x, k) => `${k + 1}. ${x.label}`).join(' / ')}. Ask the user which.`, label: 'which option?' };
          }
          const delta = pickIdx - cur;
          const keys = [...Array(Math.abs(delta)).fill(delta > 0 ? 'Down' : 'Up'), 'Enter'];
          await press(...keys);
          afterAnswer(t);
          return { output: `Chose "${items[pickIdx].label}" in ${describe(t)}.`, label: `${items[pickIdx].label} > ${t.n}` };
        }
      }
    }

    if (options.length >= 2) {
      let choice = digit && options.some((o) => o.n === digit) ? digit : null;
      if (!choice && always) choice = options.find((o) => /always|don.?t ask|all |session|project/i.test(o.label))?.n ?? null;
      if (!choice && yes) choice = options.find((o) => /^(yes|allow|approve|trust|proceed|continue)\b/i.test(o.label))?.n ?? highlighted ?? '1';
      if (!choice && no) {
        choice = options.find((o) => /^(no|deny|reject|cancel|exit)\b/i.test(o.label))?.n ?? null;
        if (!choice) { await press('Escape'); return { output: `Declined with Escape in ${describe(t)}.`, label: `no > ${t.n}` }; }
      }
      if (!choice) return { output: `"${answer}" does not match the prompt in ${describe(t)}.${menu} Ask the user which.`, label: 'which option?' };
      await press(choice);
      // Menus that only move the highlight on a digit need Enter too; menus that act on the digit ignore it.
      if (kindOf(t) === 'shell') await press('Enter');
      afterAnswer(t, choice);
      const label = options.find((o) => o.n === choice)?.label ?? '';
      return { output: `Chose ${choice}. ${label} in ${describe(t)}.`, label: `${choice}. ${label} > ${t.n}` };
    }
    if (/\(y\/n\)|\[y\/n\]|\(yes\/no\)|\[y\/N\]|\[Y\/n\]/i.test(text) && (yes || no)) {
      await press(yes ? 'y' : 'n', 'Enter');
      return { output: `Answered ${yes ? 'yes' : 'no'} in ${describe(t)}.`, label: `${yes ? 'yes' : 'no'} > ${t.n}` };
    }
    if (yes && /press enter|hit enter|\[enter\]|enter to (confirm|continue)|continue\?/i.test(text)) {
      await press('Enter');
      return { output: `Pressed Enter in ${describe(t)}.`, label: `enter > ${t.n}` };
    }
    return {
      output: `No question found in ${describe(t)}; nothing pressed. Last lines:\n${tail.slice(-10).join('\n')}\nIf it is waiting on something else, use press_key.`,
      label: 'no question found',
    };
  },

  async interrupt({ terminal }) {
    const t = pick(terminal);
    if (!t) return missing(terminal);
    const k = kindOf(t);
    await tmux('send-keys', '-t', t.pane, k === 'shell' ? 'C-c' : 'Escape');
    stateOf(t.id).changedAt = Date.now();
    watches.delete(t.id);
    setTimeout(() => void refreshCurrent(), 250);
    return { output: `Stopped ${describe(t)} (${k === 'shell' ? 'Ctrl-C' : 'Escape'}).`, label: `stopped ${t.n} ${shortName(t)}` };
  },

  async press_key({ key, terminal, times }) {
    const t = pick(terminal);
    if (!t) return missing(terminal);
    const k = String(key ?? '').toLowerCase().trim().replace(/^control[- ]/, 'ctrl-').replace(/\s+/g, '-');
    const mapped = KEYS[k] ?? (/^[a-z0-9]$/.test(k) ? k : null);
    if (!mapped) return { output: `Unknown key "${key}". Use: ${Object.keys(KEYS).join(', ')}, or one letter or digit.`, label: 'unknown key' };
    const n = Math.max(1, Math.min(20, Number(times) || 1));
    for (let i = 0; i < n; i++) await tmux('send-keys', '-t', t.pane, mapped);
    stateOf(t.id).changedAt = Date.now();
    setTimeout(() => void refreshCurrent(), 250);
    return { output: `Pressed ${k}${n > 1 ? ` x${n}` : ''} in ${describe(t)}.`, label: `key ${k}${n > 1 ? ` x${n}` : ''} > ${t.n}` };
  },

  async show_on_phone({ path, url, title, terminal }) {
    const t = path ? pick(terminal) : terminal ? pick(terminal) : null;
    const project = await projectFor({ terminal: t, path });
    const term = t ? `${t.n} ${shortName(t)}` : undefined;
    try {
      const a = path ? await uploadArtifact({ path, title, project, terminal: term, cwd: t?.cwd }) : await linkArtifact({ url, title, project, terminal: term });
      return {
        output: `Showing #${a.n} on the phone: ${a.kind} "${a.title}" (${a.source}). The glasses told the user to look at their phone.`,
        label: `on phone: ${a.title}`,
      };
    } catch (e) {
      return { output: `Not shown: ${e.message}`, label: 'could not show' };
    }
  },

  async toolbar({ collapsed }) {
    const want = collapsed === undefined ? !ui.collapsed : collapsed === true;
    ui.collapsed = want;
    COLS = want ? COLS_FULL : OPT.cols;
    await saveUi();
    await refreshCurrent(); // resizes the window on screen to the new width
    return { output: want ? `Toolbar collapsed: the terminal uses the full width (${COLS} columns).` : 'Toolbar shown again.', label: want ? 'toolbar hidden' : 'toolbar shown' };
  },

  async minimise_terminal({ terminal }) {
    const t = pick(terminal);
    if (!t) return missing(terminal);
    hidden.add(noteKey(t));
    await saveNotes();
    if (t.id === currentId) {
      // Step off it onto the previous (or any) visible terminal.
      const next = terminals.find((x) => x.id === previousId && !isHidden(x)) || terminals.find((x) => !isHidden(x));
      if (next) { show(next.id); await refreshCurrent(); }
    }
    rosterDirty();
    pushScreen();
    return { output: `Minimised ${describe(t)}: off the toolbar, still running, still reachable by number.`, label: `minimised ${t.n} ${shortName(t)}` };
  },

  async restore_terminal({ terminal }) {
    if (terminal === undefined || terminal === null || terminal === '') {
      const n = hidden.size;
      hidden.clear();
      await saveNotes();
      rosterDirty();
      pushScreen();
      return { output: `Restored all ${n} minimised terminals to the toolbar.`, label: `restored ${n}` };
    }
    const t = pick(terminal);
    if (!t) return missing(terminal);
    hidden.delete(noteKey(t));
    await saveNotes();
    rosterDirty();
    pushScreen();
    return { output: `${describe(t)} is back on the toolbar.`, label: `restored ${t.n} ${shortName(t)}` };
  },

};

async function refreshCurrent() {
  const list = await listTerminals();
  const fresh = list.find((x) => x.id === currentId);
  const t = terminals.find((x) => x.id === currentId);
  if (!t || !fresh) return pushScreen();
  Object.assign(t, { cx: fresh.cx, cy: fresh.cy, w: fresh.w, h: fresh.h, history: fresh.history });
  await fitWindow(t);
  observe(t, await capture(t.pane, 300), true);
  grid = await captureGrid(t);
  pushScreen();
}

async function runTool(name, args) {
  const fn = tools[name];
  if (!fn) return { output: `Unknown tool ${name}.`, label: 'unknown tool' };
  try {
    return await fn(args && typeof args === 'object' ? args : {});
  } catch (e) {
    log(`tool ${name} failed: ${e.stack || e.message}`);
    return { output: `Tool failed: ${e.message}`, label: 'error' };
  }
}

// ---------------------------------------------------------------- http

function log(msg) {
  console.log(`[${new Date().toTimeString().slice(0, 8)}] ${msg}`);
}

function json(res, status, body) {
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
  res.end(JSON.stringify(body));
}
function readBody(req, max = 512 * 1024) {
  return new Promise((res, rej) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => { size += c.length; if (size > max) { rej(new Error('too large')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => res(Buffer.concat(chunks).toString('utf8')));
    req.on('error', rej);
  });
}

/**
 * A terminal ran `open <url>` (or $BROWSER): show the link on the phone instead of on this Mac.
 * Local only: the server listens on 127.0.0.1 and needs this machine's own token.
 */
async function openFromTerminal(req, res) {
  if (req.headers['x-evencoder'] !== SECRETS.LOCAL_OPEN_TOKEN) {
    return json(res, 403, { error: 'forbidden' });
  }
  const form = new URLSearchParams(await readBody(req, 64 * 1024));
  const url = form.get('url') || '';
  if (!/^https?:\/\//i.test(url)) return json(res, 400, { error: 'not a web link' });
  const t = terminals.find((x) => x.pane === form.get('pane')) || null;
  const host = (() => { try { return new URL(url).host; } catch { return 'link'; } })();
  const signin = /auth|login|log-in|signin|sign-in|oauth|connect|authorize|consent|device|activate|verify|token/i.test(url);
  // Device-code logins show a one-time code in the terminal: put it next to the link.
  let note = '';
  if (t) {
    const tail = cleanLines(await capture(t.pane, 40)).slice(-25).join('\n');
    const code = tail.match(/\b(?:code|one-time code|user code)[^A-Za-z0-9]{0,12}([A-Z0-9]{3,5}-[A-Z0-9]{3,5}|[A-Z0-9]{6,9})\b/i)?.[1] || tail.match(/\b([A-Z0-9]{4}-[A-Z0-9]{4})\b/)?.[1];
    if (code) note = `code ${code}`;
  }
  const project = await projectFor({ terminal: t });
  let a;
  try {
    a = await linkArtifact({ url, signin, note, project, title: `${signin ? 'Sign in' : 'Open'}: ${host}${note ? ` (${note})` : ''}`, terminal: t ? `${t.n} ${shortName(t)}` : undefined });
  } catch (e) {
    return json(res, 502, { error: e.message });
  }
  if (t) watch(t, kindOf(t) === 'shell' ? 'command' : 'agent', `opened ${host} on the phone`);
  log(`terminal ${t?.n ?? '?'} opened ${host} -> phone`);
  return json(res, 200, { ok: true, n: a.n });
}

const server = http.createServer(async (req, res) => {
  const path = new URL(req.url, 'http://x').pathname;
  try {
    if (path === '/local/open' && req.method === 'POST') return await openFromTerminal(req, res);
    json(res, 404, { error: 'not found' });
  } catch (e) {
    log(`http ${path}: ${e.message}`);
    if (!res.headersSent) json(res, 500, { error: e.message });
    else res.end();
  }
});

// ---------------------------------------------------------------- phone artifacts

const KINDS = {
  image: ['.png', '.jpg', '.jpeg', '.gif', '.webp', '.svg', '.avif', '.bmp'],
  pdf: ['.pdf'],
  video: ['.mp4', '.mov', '.m4v', '.webm'],
  audio: ['.mp3', '.wav', '.m4a', '.aac', '.ogg', '.flac'],
  html: ['.html', '.htm'],
  text: ['.txt', '.md', '.markdown', '.json', '.csv', '.tsv', '.log', '.yaml', '.yml', '.toml', '.xml',
    '.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx', '.py', '.rb', '.go', '.rs', '.java', '.kt', '.swift',
    '.c', '.h', '.cc', '.cpp', '.hpp', '.cs', '.php', '.sh', '.zsh', '.sql', '.css', '.scss', '.diff', '.patch'],
};
const kindOfFile = (file) => {
  const ext = extname(file).toLowerCase();
  for (const [k, list] of Object.entries(KINDS)) if (list.includes(ext)) return k;
  return 'file';
};
const MIME = {
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp', '.svg': 'image/svg+xml',
  '.pdf': 'application/pdf', '.mp4': 'video/mp4', '.mov': 'video/quicktime', '.webm': 'video/webm', '.mp3': 'audio/mpeg', '.wav': 'audio/wav',
  '.html': 'text/html; charset=utf-8', '.htm': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8', '.json': 'application/json', '.woff2': 'font/woff2', '.woff': 'font/woff', '.ttf': 'font/ttf', '.wasm': 'application/wasm',
};
const SKIP_DIRS = new Set(['node_modules', '.git', '.next', '.cache', 'dist-ssr', '.turbo', '__pycache__', '.venv', 'venv']);

/** Files an HTML page may need: everything under its folder, within limits. */
async function siteFiles(root, limitFiles = 400, limitBytes = 50 * 1024 * 1024) {
  const out = [];
  let bytes = 0;
  async function walk(dir) {
    if (out.length >= limitFiles || bytes >= limitBytes) return;
    let entries = [];
    try { entries = await readdir(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (e.name.startsWith('.') || SKIP_DIRS.has(e.name)) continue;
      const full = join(dir, e.name);
      if (e.isDirectory()) await walk(full);
      else if (e.isFile()) {
        const st = await stat(full).catch(() => null);
        if (!st || bytes + st.size > limitBytes || out.length >= limitFiles) continue;
        bytes += st.size;
        out.push(full);
      }
    }
  }
  await walk(root);
  return out;
}

async function api(path, { method = 'GET', body, headers = {} } = {}) {
  const r = await fetch(`${SERVER}${path}`, {
    method, body,
    headers: { authorization: `Bearer ${CONFIG.token}`, ...headers },
    signal: AbortSignal.timeout(120000),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.error || `server said ${r.status}`);
  return j;
}

/** Uploads a file (or an HTML page with its folder) to the phone viewer. */
async function uploadArtifact({ path, title, project, terminal, cwd }) {
  let p = String(path).trim();
  if (p.startsWith('~')) p = join(home, p.slice(1));
  const full = resolve(cwd || home, p);
  let st;
  try { st = await stat(full); } catch { throw new Error(`no such file: ${full}`); }
  let file = full;
  if (st.isDirectory()) {
    const index = ['index.html', 'index.htm'].map((f) => join(full, f)).find((f) => existsSync(f));
    if (!index) throw new Error(`${full} is a folder without an index.html`);
    file = index;
  }
  const kind = kindOfFile(file);
  const root = dirname(file);
  const files = kind === 'html' ? await siteFiles(root) : [file];
  if (!files.includes(file)) files.unshift(file);
  const meta = { kind, title: String(title || basename(st.isDirectory() ? full : file)).slice(0, 80), source: tilde(file), path: file, entry: relative(root, file), project, terminal };
  const { secret } = await api('/device/artifacts', { method: 'POST', body: JSON.stringify(meta), headers: { 'content-type': 'application/json' } });
  for (const f of files) {
    const rel = relative(root, f).split(sep).map(encodeURIComponent).join('/');
    await api(`/device/files/${secret}/${rel}`, { method: 'PUT', body: await readFile(f), headers: { 'content-type': MIME[extname(f).toLowerCase()] || 'application/octet-stream' } });
  }
  const { n } = await api(`/device/artifacts/${secret}/done`, { method: 'POST' });
  log(`artifact ${n} ${kind}: ${meta.source} (${files.length} file${files.length > 1 ? 's' : ''})`);
  return { n, kind, title: meta.title, source: meta.source };
}

/** Quick tunnels to local dev servers: port -> { url, proc } */
const tunnels = new Map();
function tunnelTo(port) {
  const have = tunnels.get(port);
  if (have?.url) return Promise.resolve(have.url);
  return new Promise((res) => {
    let proc;
    try {
      proc = spawn('cloudflared', ['tunnel', '--no-autoupdate', '--url', `http://127.0.0.1:${port}`], { stdio: ['ignore', 'pipe', 'pipe'] });
    } catch { return res(null); }
    const entry = { url: null, proc };
    tunnels.set(port, entry);
    let done = false;
    const finish = (url) => { if (!done) { done = true; entry.url = url; if (!url) tunnels.delete(port); res(url); } };
    const onData = (b) => { const m = String(b).match(/https:\/\/[a-z0-9-]+\.trycloudflare\.com/); if (m) finish(m[0]); };
    proc.stdout.on('data', onData);
    proc.stderr.on('data', onData);
    proc.on('exit', () => { tunnels.delete(port); finish(null); });
    proc.on('error', () => finish(null));
    setTimeout(() => finish(null), 20000);
  });
}

let ridSeq = 0;
const pendingAdds = new Map();
/** A link for the phone; localhost links get a temporary public tunnel first. */
async function linkArtifact({ url, title, project, terminal, signin = false, note = '' }) {
  let u = String(url ?? '').trim();
  if (!u) throw new Error('no link given');
  if (!/^https?:\/\//i.test(u)) u = `http://${u}`;
  let source;
  const local = u.match(/^https?:\/\/(localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\])(?::(\d+))?(\/.*)?$/i);
  if (local) {
    const port = Number(local[2] || 80);
    const pub = await tunnelTo(port);
    if (!pub) throw new Error(`could not make port ${port} reachable (is the server running, and is cloudflared installed?)`);
    u = pub + (local[3] || '/');
    source = `localhost:${port}`;
  } else {
    source = new URL(u).host;
  }
  const ext = extname(new URL(u).pathname).toLowerCase();
  const kind = KINDS.image.includes(ext) ? 'image' : KINDS.pdf.includes(ext) ? 'pdf' : KINDS.video.includes(ext) ? 'video' : 'link';
  const artifact = { url: u, kind, source, signin, note: note || undefined, project, terminal, title: String(title || source).slice(0, 80) };
  if (!hub || hub.readyState !== 1) throw new Error('not connected to EvenCoder');
  const rid = `r${++ridSeq}`;
  const n = await new Promise((res, rej) => {
    pendingAdds.set(rid, res);
    sendHub({ type: 'artifact_add', rid, artifact });
    setTimeout(() => { if (pendingAdds.delete(rid)) rej(new Error('EvenCoder did not answer')); }, 15000);
  });
  return { n, kind, title: artifact.title, source };
}

// ---------------------------------------------------------------- connection

let attempt = 0;
let stopping = false;

function connect() {
  const url = `${SERVER.replace(/^http/, 'ws')}/device/ws`;
  const ws = new WebSocket(url, ['evencoder-device', CONFIG.token], { handshakeTimeout: 15000 });
  hub = ws;
  let alive = Date.now();
  const beat = setInterval(() => {
    if (ws.readyState !== 1) return;
    if (Date.now() - alive > 45000) { log('connection silent, reconnecting'); ws.terminate(); return; }
    ws.send('{"type":"ping"}');
  }, 15000);

  ws.on('open', () => {
    attempt = 0;
    alive = Date.now();
    log(`connected to ${SERVER}`);
    sendHub({ type: 'hello', host: os.hostname().replace(/\.local$/, ''), os: `${os.platform()} ${os.arch()}`, version: VERSION });
    // Jobs still running here; the Activity list marks any others from this computer as lost.
    sendHub({ type: 'jobs_alive', keys: jobs.running().map((j) => j.key), prefix: jobs.prefix });
    for (const j of jobs.list().slice(0, 10)) sendHub({ type: 'activity', item: jobItem(j) });
    lastRoster = '';
    rosterDirty();
  });
  ws.on('message', async (data) => {
    alive = Date.now();
    let msg;
    try { msg = JSON.parse(String(data)); } catch { return; }
    if (msg.type === 'tool') {
      const t0 = Date.now();
      toolTurn = Number(msg.turn) || 0;
      const result = await runTool(msg.name, msg.args);
      log(`tool ${msg.name} ${JSON.stringify(msg.args ?? {}).slice(0, 120)} -> ${result.label} (${Date.now() - t0} ms)`);
      sendHub({ type: 'tool_result', id: msg.id, cid: msg.cid, name: msg.name, args: msg.args ?? {}, ...result });
    } else if (msg.type === 'active') {
      const was = isActive;
      isActive = !!msg.active;
      if (msg.name && msg.name !== CONFIG.name) { CONFIG.name = msg.name; void saveConfig(CONFIG); }
      if (isActive && !was) { lastScreen = ''; await refreshCurrent(); }
    } else if (msg.type === 'resend') {
      lastScreen = '';
      lastRoster = '';
      pushScreen(true);
      rosterDirty();
    } else if (msg.type === 'job') {
      // From the phone's Activity list: full output, or stop.
      const j = jobs.get(msg.key);
      if (msg.action === 'stop' && j) { jobs.stop(j); j.report = false; }
      if (msg.action === 'output') sendHub({ type: 'job_output', cid: msg.cid, key: msg.key, output: j ? j.out : '', status: j?.status ?? 'gone' });
    } else if (msg.type === 'artifact_added') {
      const done = pendingAdds.get(msg.rid);
      if (done) { pendingAdds.delete(msg.rid); done(msg.n); }
    }
  });
  ws.on('unexpected-response', (_req, res) => {
    if (res.statusCode === 401) {
      log('this computer is not paired (or was removed in the app). Run: evencoder pair');
      unpaired = true;
    } else log(`server answered ${res.statusCode}`);
  });
  ws.on('close', (code) => {
    clearInterval(beat);
    if (hub === ws) hub = null;
    isActive = false;
    if (stopping) return;
    if (code === 4401) { log('this computer was removed in the app. Run: evencoder pair'); unpaired = true; }
    // Another agent with this pairing took over (e.g. a copy on another machine): do not fight it.
    if (code === 4000) log('another agent with this pairing connected; this one waits 5 minutes');
    // Back off: 1 s, 2 s, 4 s ... up to 30 s, with jitter; unpaired machines check every 5 min.
    const base = unpaired || code === 4000 ? 300000 : Math.min(30000, 1000 * 2 ** Math.min(attempt++, 5));
    const wait = base * (0.75 + Math.random() * 0.5);
    if (!unpaired) log(`disconnected (${code}); retrying in ${Math.round(wait / 1000)} s`);
    setTimeout(() => {
      Object.assign(CONFIG, loadConfig()); // a new pairing may have been saved meanwhile
      unpaired = false;
      if (CONFIG.token) connect();
    }, wait);
  });
  ws.on('error', (e) => { if (!/401/.test(e.message)) log(`connection error: ${e.message}`); });
}
let unpaired = false;

// ---------------------------------------------------------------- pairing

async function pair() {
  const name = OPT.name || CONFIG.name || (await computerName());
  const r = await fetch(`${SERVER}/pair/start`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name, host: os.hostname().replace(/\.local$/, ''), os: `${os.platform()} ${os.arch()}` }),
  }).catch((e) => { console.error(`Could not reach ${SERVER}: ${e.message}`); process.exit(1); });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) { console.error(`Pairing failed: ${j.error || r.status}`); process.exit(1); }
  const line = '='.repeat(44);
  console.log(`\n  ${line}\n\n     EvenCoder pairing code:   ${j.code}\n\n  ${line}\n`);
  console.log('  On your phone: EvenCoder > Devices > Add, and type the code.');
  console.log(`  Or with the glasses on, just say: "add device ${j.code.split('').join(' ')}"`);
  console.log(`  (The code works for ${Math.round(j.expiresIn / 60)} minutes. Waiting...)\n`);
  const until = Date.now() + j.expiresIn * 1000;
  while (Date.now() < until) {
    await sleep(2500);
    const p = await fetch(`${SERVER}/pair/poll?t=${encodeURIComponent(j.poll)}`).then((x) => x.json().catch(() => ({}))).catch(() => ({}));
    if (p.ok && p.token) {
      Object.assign(CONFIG, { server: SERVER, deviceId: p.deviceId, token: p.token, name: p.name });
      await saveConfig(CONFIG);
      console.log(`  Paired as "${p.name}".\n`);
      return true;
    }
    if (p.error && !p.pending) { console.error(`  ${p.error}`); process.exit(1); }
  }
  console.error('  The code expired. Run "evencoder pair" for a new one.');
  process.exit(1);
}

async function computerName() {
  if (process.platform === 'darwin') {
    const r = await run('scutil', ['--get', 'ComputerName']);
    if (r.ok && r.out.trim()) return r.out.trim();
  }
  return os.hostname().replace(/\.local$/, '');
}

// ---------------------------------------------------------------- startup

let shuttingDown = false;
function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  stopping = true;
  for (const { proc } of tunnels.values()) { try { proc.kill('SIGTERM'); } catch { /* gone */ } }
  jobs.stopAll();
  try { hub?.close(1000, 'agent stopping'); } catch { /* gone */ }
  server.close();
  setTimeout(() => process.exit(0), 300);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

async function main() {
  if (!SERVER) { console.error('No EvenCoder server set. Run the install command from your own server, or pass --server https://<your-worker>'); process.exit(2); }
  if (OPT.cmd === 'pair') {
    await pair();
    process.exit(0);
  }
  if (OPT.cmd !== 'run') { console.error(`unknown command ${OPT.cmd} (pair | run)`); process.exit(2); }
  if (!CONFIG.token) { console.error('This computer is not paired yet. Run: evencoder pair'); process.exit(3); }
  // One agent per computer: a second copy would fight the first for the connection.
  const lock = join(HOME_DIR, 'agent.pid');
  try {
    const other = Number(readFileSync(lock, 'utf8'));
    if (other && other !== process.pid) { process.kill(other, 0); console.error(`An EvenCoder agent is already running (pid ${other}). Use: evencoder restart`); process.exit(4); }
  } catch { /* no lock, or that process is gone */ }
  await mkdir(HOME_DIR, { recursive: true });
  writeFileSync(lock, String(process.pid));
  process.on('exit', () => { try { if (readFileSync(lock, 'utf8') === String(process.pid)) writeFileSync(lock, ''); } catch { /* fine */ } });
  await saveConfig(CONFIG);
  if (!(await run('tmux', ['-V'])).ok) { console.error('tmux is not installed'); process.exit(1); }
  if (!(await listTerminals()).length) {
    await tmux('new-session', '-d', ...termEnv(), '-s', 'shell', '-c', OPT.cwd, ...(OPT.resize ? ['-x', String(COLS), '-y', String(ROWS)] : []));
    log(`no tmux terminals were running: started a shell in ${tilde(OPT.cwd)}`);
  }
  await new Promise((res) => {
    server.once('error', (e) => { log(`local link server not started (${e.code === 'EADDRINUSE' ? `port ${OPT.port} busy` : e.message}); links will open on this computer`); res(); });
    server.listen(OPT.port, '127.0.0.1', res);
  });
  log(`EvenCoder agent ${VERSION} for "${CONFIG.name}" -> ${SERVER}`);
  void loadUserPath();
  void projects.refresh({ force: true }).then(() => { log(`${projects.list.length} projects found`); rosterDirty(); });
  setInterval(() => void projects.refresh({ extra: terminals.map((t) => t.cwd) }).then(rosterDirty), 5 * 60 * 1000);
  await poll();
  setInterval(poll, 700);
  connect();
}

main();
