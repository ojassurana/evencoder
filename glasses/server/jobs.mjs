// Background commands for the voice (run_background): run without a terminal, keep their
// output, report when they end. There is no time limit; the user can stop one at any time.
// Every job is mirrored to the phone's Activity tab through `onChange`.

import { spawn, execFile } from 'node:child_process';
import os from 'node:os';

const KEEP = 512 * 1024; // output kept per job (the end of it)
const MAX_JOBS = 40;
// eslint-disable-next-line no-control-regex
const ANSI = /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07]*(\x07|\x1b\\)|\x1b[()][A-Z0-9]|\r(?!\n)/g;

/** The PATH an interactive shell gets (nvm, bun, pyenv...), read once; the service's own is minimal. */
let userPath = null;
export function loadUserPath(shell = process.env.SHELL || '/bin/zsh') {
  if (userPath) return Promise.resolve(userPath);
  return new Promise((res) => {
    execFile(shell, ['-ilc', 'printf "%s" "$PATH"'], { timeout: 6000, env: { ...process.env, TERM: 'dumb' } }, (err, out) => {
      const p = String(out ?? '').trim().split('\n').pop();
      userPath = !err && p && p.includes('/') ? p : process.env.PATH;
      res(userPath);
    });
  });
}

export class Jobs {
  /**
   * @param {{ onChange: (job) => void, onEnd: (job) => void, env?: Record<string,string> }} o
   */
  constructor({ onChange, onEnd, env = {}, pathPrefix = '' }) {
    this.jobs = new Map();
    this.seq = 0;
    // Keys stay unique across agent restarts (the phone keeps older jobs in its list).
    this.prefix = `j${Date.now().toString(36)}-`;
    this.pathPrefix = pathPrefix;
    this.onChange = onChange;
    this.onEnd = onEnd;
    this.env = env;
  }

  start({ command, cwd }) {
    const n = ++this.seq;
    const shell = process.env.SHELL || '/bin/zsh';
    const job = {
      n, key: `${this.prefix}${n}`, command, cwd, startedAt: Date.now(), endedAt: null, exit: null, signal: null,
      status: 'running', out: '', cut: false, proc: null, waiters: [], sentAt: 0, timer: null,
    };
    let proc;
    try {
      proc = spawn(shell, ['-lc', command], {
        cwd, detached: true, stdio: ['ignore', 'pipe', 'pipe'],
        env: {
          ...process.env, ...this.env, PATH: [this.pathPrefix, userPath || process.env.PATH].filter(Boolean).join(':'),
          // Nothing may wait for a person at a keyboard, page output or paint colours.
          TERM: 'dumb', NO_COLOR: '1', FORCE_COLOR: '0', PAGER: 'cat', GIT_PAGER: 'cat', GIT_TERMINAL_PROMPT: '0', HOMEBREW_NO_AUTO_UPDATE: '1',
        },
      });
    } catch (e) {
      job.status = 'failed';
      job.out = `could not start: ${e.message}`;
      job.endedAt = Date.now();
      this.add(job);
      this.onChange(job);
      return job;
    }
    job.proc = proc;
    this.add(job);
    const take = (b) => {
      job.out += String(b).replace(ANSI, '');
      if (job.out.length > KEEP) { job.out = job.out.slice(-Math.floor(KEEP * 0.8)); job.cut = true; }
      this.changed(job);
    };
    proc.stdout.on('data', take);
    proc.stderr.on('data', take);
    proc.on('error', (e) => { job.out += `\n${e.message}`; });
    proc.on('close', (code, signal) => {
      job.exit = code;
      job.signal = signal;
      job.endedAt = Date.now();
      if (job.status === 'running') job.status = code === 0 ? 'ok' : 'failed';
      job.proc = null;
      clearTimeout(job.timer);
      this.onChange(job);
      for (const w of job.waiters.splice(0)) w(job);
      this.onEnd(job);
    });
    this.onChange(job);
    return job;
  }

  add(job) {
    this.jobs.set(job.key, job);
    // Forget the oldest finished jobs.
    for (const [k, j] of this.jobs) {
      if (this.jobs.size <= MAX_JOBS) break;
      if (j.status !== 'running') this.jobs.delete(k);
    }
  }

  /** Output changes are passed on at most about once a second. */
  changed(job) {
    if (job.timer) return;
    const wait = Math.max(0, 1000 - (Date.now() - job.sentAt));
    job.timer = setTimeout(() => { job.timer = null; job.sentAt = Date.now(); if (job.status === 'running') this.onChange(job); }, wait);
  }

  /** Resolves when the job ends, or after `ms` with the job still running. */
  wait(job, ms) {
    if (job.status !== 'running') return Promise.resolve(job);
    return new Promise((res) => {
      const t = setTimeout(() => { job.waiters = job.waiters.filter((w) => w !== done); res(job); }, ms);
      const done = (j) => { clearTimeout(t); res(j); };
      job.waiters.push(done);
    });
  }

  get(ref) {
    if (ref === undefined || ref === null || ref === '') return [...this.jobs.values()].pop() ?? null;
    const s = String(ref);
    if (this.jobs.has(s)) return this.jobs.get(s);
    const n = Number(s.replace(/^#?j?/i, ''));
    return [...this.jobs.values()].find((j) => j.n === n) ?? null;
  }

  list() {
    return [...this.jobs.values()].reverse();
  }

  running() {
    return [...this.jobs.values()].filter((j) => j.status === 'running');
  }

  /** Stops a job and everything it started (its whole process group). */
  stop(job) {
    if (!job || job.status !== 'running' || !job.proc) return false;
    job.status = 'stopped';
    const pid = job.proc.pid;
    try { process.kill(-pid, 'SIGTERM'); } catch { try { job.proc.kill('SIGTERM'); } catch { /* gone */ } }
    setTimeout(() => { if (job.proc) { try { process.kill(-pid, 'SIGKILL'); } catch { /* gone */ } } }, 3000);
    return true;
  }

  stopAll() {
    for (const j of this.running()) this.stop(j);
  }
}

/** The last `lines` lines of a job's output. */
export function tail(job, lines = 60, chars = 5000) {
  const all = job.out.replace(/\s+$/, '').split('\n');
  const text = all.slice(-lines).join('\n').slice(-chars);
  return { text, more: all.length > lines || job.cut };
}

export function took(job) {
  const ms = (job.endedAt ?? Date.now()) - job.startedAt;
  if (ms < 1000) return `${ms} ms`;
  if (ms < 90000) return `${(ms / 1000).toFixed(ms < 10000 ? 1 : 0)} s`;
  if (ms < 5400000) return `${Math.round(ms / 60000)} min`;
  return `${(ms / 3600000).toFixed(1)} h`;
}

export const SHELL_NAME = (process.env.SHELL || 'zsh').split('/').pop() + ` on ${os.platform() === 'darwin' ? 'macOS' : os.platform()}`;
