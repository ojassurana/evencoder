// Reads what a coding agent actually said, from its own session log, instead of scraping the
// terminal screen (where replies scroll away and the input box, spinners and status bar crowd
// out the answer).
//   Claude Code: ~/.claude/sessions/<pid>.json names the session; its log is
//                ~/.claude/projects/<cwd with non-alphanumerics as '-'>/<sessionId>.jsonl
//   Pi:          ~/.pi/agent/sessions/--<cwd with '/' as '-'>--/<newest>.jsonl
// Everything here is best effort: no log -> null, and callers fall back to the screen.

import { open, readFile, readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';
import os from 'node:os';

const HOME = os.homedir();
const TAIL_BYTES = 3 * 1024 * 1024;

async function readTail(file, bytes = TAIL_BYTES) {
  const fh = await open(file, 'r');
  try {
    const { size } = await fh.stat();
    const start = Math.max(0, size - bytes);
    const buf = Buffer.alloc(size - start);
    await fh.read(buf, 0, buf.length, start);
    const text = buf.toString('utf8');
    return start ? text.slice(text.indexOf('\n') + 1) : text; // drop the partial first line
  } finally {
    await fh.close();
  }
}

function parseLines(text) {
  const out = [];
  for (const line of text.split('\n')) {
    if (!line) continue;
    try { out.push(JSON.parse(line)); } catch { /* partial or odd line */ }
  }
  return out;
}

const cache = new Map(); // file -> { mtimeMs, size, turns }

async function cached(file, parse) {
  const st = await stat(file);
  const hit = cache.get(file);
  if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) return hit.turns;
  const turns = parse(parseLines(await readTail(file)));
  cache.set(file, { mtimeMs: st.mtimeMs, size: st.size, turns });
  if (cache.size > 40) cache.delete(cache.keys().next().value);
  return turns;
}

/** One line saying what a tool call did, e.g. "Bash: npm test" or "Edit: src/app.ts". */
function toolLine(name, input) {
  const i = input && typeof input === 'object' ? input : {};
  const what = i.command ?? i.cmd ?? i.file_path ?? i.path ?? i.url ?? i.pattern ?? i.query ?? i.description ?? i.prompt ?? '';
  return `${name}${what ? `: ${String(what).replace(/\s+/g, ' ').slice(0, 100)}` : ''}`;
}

// Claude Code wraps slash commands, hook output and reminders as "user" messages.
const NOT_THE_USER = /^\s*(<command-(name|message|args)>|<local-command-(stdout|stderr|caveat)>|<system-reminder>|<user-prompt-submit-hook>|Caveat: |\[Request interrupted)/;

/**
 * A conversation as turns: { ask, reply, tools, at } - what the user typed, everything the
 * agent wrote back in words, and the tools it ran in between.
 */
function claudeTurns(entries) {
  const turns = [];
  let cur = null;
  const start = (ask, at) => { cur = { ask, reply: [], tools: [], at }; turns.push(cur); };
  for (const e of entries) {
    if (e.isSidechain) continue; // subagents
    const m = e.message;
    if (!m) continue;
    if (e.type === 'user' && !e.isMeta) {
      const c = m.content;
      const text = typeof c === 'string' ? c : Array.isArray(c) ? c.filter((b) => b.type === 'text').map((b) => b.text).join('\n') : '';
      if (text.trim() && !NOT_THE_USER.test(text)) start(text.trim(), e.timestamp);
      else if (/<command-name>/.test(text)) start(text.match(/<command-name>([^<]*)/)?.[1]?.trim() || '(command)', e.timestamp);
      continue;
    }
    if (e.type === 'assistant' && Array.isArray(m.content)) {
      if (!cur) start('(earlier)', e.timestamp);
      for (const b of m.content) {
        if (b.type === 'text' && b.text?.trim()) cur.reply.push(b.text.trim());
        else if (b.type === 'tool_use') cur.tools.push(toolLine(b.name, b.input));
      }
      cur.at = e.timestamp || cur.at;
    }
  }
  return turns;
}

function piTurns(entries) {
  const turns = [];
  let cur = null;
  for (const e of entries) {
    if (e.type !== 'message' || !e.message) continue;
    const m = e.message;
    const blocks = Array.isArray(m.content) ? m.content : [{ type: 'text', text: String(m.content ?? '') }];
    if (m.role === 'user') {
      const text = blocks.filter((b) => b.type === 'text').map((b) => b.text).join('\n').trim();
      if (text) { cur = { ask: text, reply: [], tools: [], at: e.timestamp }; turns.push(cur); }
    } else if (m.role === 'assistant') {
      if (!cur) { cur = { ask: '(earlier)', reply: [], tools: [], at: e.timestamp }; turns.push(cur); }
      for (const b of blocks) {
        if (b.type === 'text' && b.text?.trim()) cur.reply.push(b.text.trim());
        else if (b.type === 'toolCall') cur.tools.push(toolLine(b.name, b.arguments));
      }
      cur.at = e.timestamp || cur.at;
    }
  }
  return turns;
}

async function claudeLogFile(pid, cwd) {
  let sessionId = '';
  let dir = cwd;
  if (pid) {
    try {
      const j = JSON.parse(await readFile(join(HOME, '.claude', 'sessions', `${pid}.json`), 'utf8'));
      sessionId = j.sessionId || '';
      dir = j.cwd || cwd;
    } catch { /* older Claude Code, or not started yet */ }
  }
  const projects = join(HOME, '.claude', 'projects');
  const folder = join(projects, String(dir || '').replace(/[^a-zA-Z0-9]/g, '-'));
  if (sessionId) {
    const direct = join(folder, `${sessionId}.jsonl`);
    if (await stat(direct).then(() => true, () => false)) return direct;
    for (const d of await readdir(projects).catch(() => [])) {
      const f = join(projects, d, `${sessionId}.jsonl`);
      if (await stat(f).then(() => true, () => false)) return f;
    }
  }
  return newest(folder);
}

async function newest(folder) {
  const names = (await readdir(folder).catch(() => [])).filter((n) => n.endsWith('.jsonl'));
  let best = null;
  for (const n of names) {
    const st = await stat(join(folder, n)).catch(() => null);
    if (st && (!best || st.mtimeMs > best.m)) best = { f: join(folder, n), m: st.mtimeMs };
  }
  return best?.f ?? null;
}

/**
 * The agent's conversation in a terminal, or null when no log is found.
 * `agent` is 'claude' | 'pi'; `pid` the agent's process id (Claude); `cwd` the terminal folder.
 */
export async function agentTurns({ agent, pid, cwd }) {
  try {
    if (agent === 'claude') {
      const f = await claudeLogFile(pid, cwd);
      return f ? await cached(f, claudeTurns) : null;
    }
    if (agent === 'pi') {
      const f = await newest(join(HOME, '.pi', 'agent', 'sessions', `-${String(cwd || '/').replace(/\//g, '-')}--`));
      return f ? await cached(f, piTurns) : null;
    }
  } catch { /* unreadable log: fall back to the screen */ }
  return null;
}

const one = (s, n) => String(s ?? '').replace(/\s+/g, ' ').trim().slice(0, n);

/** Last reply as plain text, keeping the end (where the answer and any links are). */
export function replyText(turn, max = 4000) {
  const text = turn.reply.join('\n\n');
  return text.length > max ? `...${text.slice(-max)}` : text;
}

/** Turns -> text for the voice model: newest last, the newest in full. */
export function formatTurns(turns, count = 1, { name = 'The agent' } = {}) {
  const pick = turns.slice(-Math.max(1, count));
  return pick.map((t, i) => {
    const last = i === pick.length - 1;
    const reply = t.reply.length ? replyText(t, last ? 4000 : 1200) : '(no reply in words yet)';
    const tools = t.tools.length ? `\nTools it ran (${t.tools.length}): ${t.tools.slice(-6).join(' | ')}` : '';
    return `User asked: "${one(t.ask, last ? 600 : 240)}"${tools}\n${name} replied:\n${reply}`;
  }).join('\n\n---\n\n');
}

/** Short fields for the terminal list: what the user last asked and how the agent answered. */
export function brief(turns) {
  const t = turns?.[turns.length - 1];
  if (!t) return { asked: '', said: '' };
  return { asked: one(t.ask, 90), said: one(t.reply[t.reply.length - 1] ?? '', 140) };
}

const URLISH = /\b(?:https?:\/\/|localhost:\d|127\.0\.0\.1:\d)[^\s)>\]"'`]*/gi;
const IS_URL = new RegExp(URLISH.source, 'i');
const WANTS_LINKS = /^(urls?|links?|web ?address(es)?|addresses|website|ports?|localhost)$/i;

/**
 * Finds `query` in agent conversations: words in any order within one line. "url"/"link"
 * finds web addresses. Returns [{ turn index, where, line, ask }], newest first.
 */
export function searchTurns(turns, query, max = 10) {
  const q = String(query ?? '').trim();
  if (!q) return [];
  const links = WANTS_LINKS.test(q);
  const words = q.toLowerCase().split(/\s+/).filter(Boolean);
  const hit = (line) => {
    if (links) return IS_URL.test(line);
    const l = line.toLowerCase();
    return l.includes(q.toLowerCase()) || words.every((w) => l.includes(w));
  };
  const out = [];
  const seen = new Set();
  for (let i = turns.length - 1; i >= 0 && out.length < max; i--) {
    const t = turns[i];
    const sources = [
      ['agent said', t.reply.join('\n')],
      ['user asked', t.ask],
      ['tool', t.tools.join('\n')],
    ];
    for (const [where, text] of sources) {
      const lines = text.split('\n');
      for (let k = lines.length - 1; k >= 0 && out.length < max; k--) {
        if (!hit(lines[k])) continue;
        // Replies get a line either side for context; tool calls are one line each.
        const ctx = where === 'tool' ? lines[k] : [lines[k - 1], lines[k], lines[k + 1]].filter((x) => x?.trim()).join(' / ');
        const line = one(ctx, 400);
        if (seen.has(line)) continue;
        seen.add(line);
        out.push({ ago: turns.length - 1 - i, where, line, ask: one(t.ask, 80) });
      }
    }
  }
  return out;
}
