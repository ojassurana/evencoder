// The projects on this computer, so "start a task in the api project" finds the right folder.
// Sources, best first:
//   - folders Claude Code and Pi have worked in (their own session logs, with when),
//   - git repositories in the usual places (Desktop, Documents, code, Projects...),
//   - folders the open terminals are in.
// Everything is best effort and cached; a slow or unreadable folder is skipped, never waited on.

import { open, readdir, stat } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import os from 'node:os';

const HOME = os.homedir();
const ROOTS = ['Desktop', 'Documents', 'Developer', 'code', 'Code', 'Projects', 'projects', 'src', 'dev', 'repos', 'work', 'Work', 'GitHub', 'github', 'Sites', 'Downloads'];
const SKIP = new Set(['node_modules', 'Library', 'Applications', 'Pictures', 'Music', 'Movies', 'Public', 'vendor', 'dist', 'build', 'target', '__pycache__', 'venv', '.venv']);
const TTL = 5 * 60 * 1000;
/** Not projects: temporary and app-internal folders, and the top-level folders themselves. */
const NOT_PROJECT = /^(\/private)?\/(tmp|var\/folders)\/|\/Library\/|\/scratchpad(\/|$)|\/scratch-workspaces\//;
const TOP = new Set([HOME, ...ROOTS.map((r) => join(HOME, r))]);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const isDir = async (p) => { try { return (await stat(p)).isDirectory(); } catch { return false; } };

/** Directory entries, but never wait on macOS's privacy prompt for Desktop/Documents. */
async function entries(p) {
  try {
    return await Promise.race([readdir(p, { withFileTypes: true }), sleep(700).then(() => [])]);
  } catch { return []; }
}

/** The repository a folder belongs to (walks up to the nearest .git), else the folder itself. */
async function repoRoot(dir) {
  let d = dir;
  for (let i = 0; i < 6 && d && d !== HOME && d !== '/'; i++) {
    try { await stat(join(d, '.git')); return d; } catch { /* keep walking */ }
    d = dirname(d);
  }
  return dir;
}

async function headOf(file, bytes = 24 * 1024) {
  const fh = await open(file, 'r');
  try {
    const buf = Buffer.alloc(bytes);
    const { bytesRead } = await fh.read(buf, 0, bytes, 0);
    return buf.subarray(0, bytesRead).toString('utf8');
  } finally {
    await fh.close();
  }
}

/** Folders Claude Code has run in, with the time of the latest session in each. */
async function claudeFolders() {
  const base = join(HOME, '.claude', 'projects');
  const out = [];
  for (const e of await entries(base)) {
    if (!e.isDirectory()) continue;
    const dir = join(base, e.name);
    let newest = null;
    for (const f of await entries(dir)) {
      if (!f.isFile() || !f.name.endsWith('.jsonl')) continue;
      const st = await stat(join(dir, f.name)).catch(() => null);
      if (st && (!newest || st.mtimeMs > newest.at)) newest = { file: join(dir, f.name), at: st.mtimeMs };
    }
    if (!newest) continue;
    const head = await headOf(newest.file).catch(() => '');
    const cwd = head.match(/"cwd":"((?:[^"\\]|\\.)+)"/)?.[1]?.replace(/\\(.)/g, '$1');
    if (cwd) out.push({ path: cwd, at: newest.at, source: 'claude' });
  }
  return out;
}

/** Folders Pi has run in: its session folders are named after the path with "/" as "-". */
async function piFolders() {
  const base = join(HOME, '.pi', 'agent', 'sessions');
  const out = [];
  for (const e of await entries(base)) {
    if (!e.isDirectory() || !e.name.startsWith('--')) continue;
    const guess = '/' + e.name.replace(/^--|--$/g, '').replace(/-/g, '/');
    if (!(await isDir(guess))) continue; // a hyphen in a folder name makes this ambiguous: skip those
    const st = await stat(join(base, e.name)).catch(() => null);
    out.push({ path: guess, at: st?.mtimeMs ?? 0, source: 'pi' });
  }
  return out;
}

/** Git repositories up to three levels under the usual places. */
async function gitRepos() {
  const out = [];
  const seen = new Set();
  async function walk(dir, depth) {
    if (seen.has(dir) || out.length > 400) return;
    seen.add(dir);
    const list = await entries(dir);
    if (list.some((e) => e.name === '.git')) {
      const st = await stat(join(dir, '.git', 'index')).catch(() => null) ?? await stat(dir).catch(() => null);
      out.push({ path: dir, at: st?.mtimeMs ?? 0, source: 'git' });
      return; // a repo's own subfolders are not projects
    }
    if (depth <= 0) return;
    for (const e of list) {
      if (!e.isDirectory() || e.name.startsWith('.') || SKIP.has(e.name)) continue;
      await walk(join(dir, e.name), depth - 1);
    }
  }
  for (const r of ROOTS) await walk(join(HOME, r), 2);
  // Repos straight in the home folder (~/myapp).
  for (const e of await entries(HOME)) {
    if (!e.isDirectory() || e.name.startsWith('.') || SKIP.has(e.name) || ROOTS.includes(e.name)) continue;
    const p = join(HOME, e.name);
    if ((await entries(p)).some((x) => x.name === '.git')) {
      const st = await stat(join(p, '.git', 'index')).catch(() => null);
      out.push({ path: p, at: st?.mtimeMs ?? 0, source: 'git' });
    }
  }
  return out;
}

export class Projects {
  constructor() {
    this.list = []; // [{ path, name, at, sources: [] }]
    this.builtAt = 0;
    this.building = null;
  }

  /** Rebuilds the list (at most every few minutes unless forced). `extra` are terminal folders. */
  async refresh({ force = false, extra = [] } = {}) {
    if (this.building) return this.building;
    if (!force && Date.now() - this.builtAt < TTL) { this.addTerminals(extra); return this.list; }
    this.building = (async () => {
      const found = [...(await claudeFolders().catch(() => [])), ...(await piFolders().catch(() => [])), ...(await gitRepos().catch(() => []))];
      const by = new Map();
      for (const f of found) {
        if (!f.path || TOP.has(f.path) || f.path === '/' || !f.path.startsWith('/') || NOT_PROJECT.test(f.path)) continue;
        const root = f.source === 'git' ? f.path : await repoRoot(f.path);
        if (TOP.has(root) || !(await isDir(root))) continue;
        const have = by.get(root);
        if (have) { have.at = Math.max(have.at, f.at); if (!have.sources.includes(f.source)) have.sources.push(f.source); }
        else by.set(root, { path: root, name: basename(root), at: f.at, sources: [f.source] });
      }
      this.list = [...by.values()].sort((a, b) => b.at - a.at);
      this.builtAt = Date.now();
      this.addTerminals(extra);
      return this.list;
    })().finally(() => { this.building = null; });
    return this.building;
  }

  /** Folders open in terminals count as just used. */
  addTerminals(dirs) {
    for (const d of dirs) {
      if (!d || d === HOME || d === '/') continue;
      const have = this.list.find((p) => p.path === d || d.startsWith(p.path + '/'));
      if (have) have.at = Math.max(have.at, Date.now() - 60000);
    }
  }

  /** Most recently used first. */
  recent(n = 15) {
    return this.list.slice(0, n);
  }

  /**
   * Best matches for a spoken project name, scored. Speech gets names wrong ("even coda"),
   * so close spellings count too.
   */
  match(query) {
    const q = norm(query);
    if (!q) return [];
    const qWords = words(query);
    const scored = [];
    const now = Date.now();
    for (const p of this.list) {
      const name = norm(p.name);
      const parent = norm(basename(dirname(p.path)));
      let s = 0;
      if (name === q) s = 100;
      else if (norm(parent + p.name) === q || norm(p.name + parent) === q) s = 92;
      else if (name.length >= 3 && q.length >= 3 && (name.startsWith(q) || q.startsWith(name))) s = 80;
      else if (q.length >= 3 && name.includes(q)) s = 72;
      else if (name.length >= 4 && q.includes(name)) s = 68;
      else if (close(name, q)) s = 76;
      else {
        const pw = new Set([...words(p.name), ...words(basename(dirname(p.path)))]);
        const hit = qWords.filter((w) => w.length > 2 && [...pw].some((x) => x === w || (w.length > 4 && close(x, w)))).length;
        if (hit) s = 40 + Math.round((hit / Math.max(qWords.length, 1)) * 25);
      }
      if (!s) continue;
      // Recently used and real repositories break ties.
      const age = now - p.at;
      s += age < 3600000 ? 10 : age < 86400000 ? 6 : age < 7 * 86400000 ? 3 : 0;
      if (p.sources.includes('git')) s += 3;
      scored.push({ ...p, score: s });
    }
    return scored.sort((a, b) => b.score - a.score || b.at - a.at);
  }

  /**
   * One project for a name, or the candidates when it is not clear which.
   * Returns { pick } or { candidates } (possibly empty).
   */
  resolve(query) {
    const m = this.match(query);
    if (!m.length) return { candidates: [] };
    const [a, b] = m;
    if (a.score >= 60 && (!b || a.score - b.score >= 12 || (a.score >= 100 && b.score < 100))) return { pick: a };
    return { candidates: m.slice(0, 4) };
  }
}

export function norm(s) {
  return String(s ?? '').toLowerCase().replace(/[^a-z0-9]+/g, '');
}
function words(s) {
  // "EvenCoder" -> even coder, "ai-lobang" -> ai lobang
  return String(s ?? '').replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
}
/** Within one or two edits (for longer names) of each other. */
function close(a, b) {
  if (Math.abs(a.length - b.length) > 2 || Math.min(a.length, b.length) < 4) return false;
  const max = Math.max(a.length, b.length) >= 8 ? 2 : 1;
  return lev(a, b) <= max;
}
function lev(a, b) {
  const row = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    let prev = row[0];
    row[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const tmp = row[j];
      row[j] = Math.min(row[j] + 1, row[j - 1] + 1, prev + (a[i - 1] === b[j - 1] ? 0 : 1));
      prev = tmp;
    }
  }
  return row[b.length];
}
