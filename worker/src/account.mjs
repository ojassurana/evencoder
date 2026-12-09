// One Durable Object holds everything for the owner: paired computers (devices), pairing
// codes, the artifacts shown on the phone, and every live connection - the glasses/phone app
// ("clients") and each computer's agent ("devices"). It routes the app's tool calls to the
// active computer and the computers' screens and events back to the app.
//
// WebSockets use the hibernation API, so nothing important lives only in memory: routing
// data rides in each socket's attachment and the rest is in storage.

import { DurableObject } from 'cloudflare:workers';
import { TOOLS, buildInstructions } from './voice.mjs';

const VOICE_MODEL = 'grok-voice-3.0';
const ACTIVITY_MAX = 150;
/** Tools that change what is on the glasses: aimed at another computer, they bring it on screen. */
const SCREEN_TOOLS = new Set(['open_terminal', 'peek_terminal', 'go_back', 'next_needing_me', 'scroll', 'toolbar']);
/** Tools that change something: each call is listed on the phone's Activity tab. */
const ACTIONS = new Set(['start_task', 'add_terminal', 'remove_terminal', 'message_agent', 'message_all_agents', 'run_command', 'answer_prompt', 'interrupt', 'press_key', 'label_terminal', 'switch_device', 'add_device', 'rename_device', 'remove_device', 'background_job']);
const PAIR_TTL = 10 * 60 * 1000;
const CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';

const rand = (n) => {
  const b = crypto.getRandomValues(new Uint8Array(n));
  return btoa(String.fromCharCode(...b)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
};
const code8 = () => {
  const b = crypto.getRandomValues(new Uint8Array(8));
  const s = [...b].map((x) => CODE_ALPHABET[x % CODE_ALPHABET.length]).join('');
  return `${s.slice(0, 4)}-${s.slice(4)}`;
};
const normCode = (c) => String(c ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '').replace(/O/g, '0');
async function sha(s) {
  const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s));
  return [...new Uint8Array(d)].map((x) => x.toString(16).padStart(2, '0')).join('');
}
const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store', 'access-control-allow-origin': '*' } });

export class Account extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.env = env;
    // Survive hibernation without waking for keep-alive pings.
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('{"type":"ping"}', '{"type":"pong"}'));
  }

  // ------------------------------------------------------------------ storage helpers

  async devices() { return (await this.ctx.storage.get('devices')) ?? {}; }
  async saveDevices(d) { await this.ctx.storage.put('devices', d); }
  async active() { return (await this.ctx.storage.get('active')) ?? null; }
  async artifacts() { return (await this.ctx.storage.get('artifacts')) ?? []; }
  async saveArtifacts(a) { await this.ctx.storage.put('artifacts', a); }
  async focus() { return (await this.ctx.storage.get('focus')) ?? { n: null, commenting: false }; }

  clients() { return this.ctx.getWebSockets('client'); }
  /** The device's live connection (a socket that is closing does not count). */
  deviceSocket(id, except = null) { return this.ctx.getWebSockets(`device:${id}`).find((w) => w !== except && w.readyState === 1) ?? null; }
  send(ws, msg) { try { ws.send(JSON.stringify(msg)); } catch { /* closed */ } }
  toClients(msg) { for (const ws of this.clients()) this.send(ws, msg); }

  /** Devices in a stable order, numbered, with online state. */
  async deviceList() {
    const d = await this.devices();
    const act = await this.active();
    return Object.values(d)
      .sort((a, b) => a.createdAt - b.createdAt)
      .map((x, i) => ({ n: i + 1, id: x.id, name: x.name, host: x.host, os: x.os, online: !!this.deviceSocket(x.id), active: x.id === act, lastSeen: x.lastSeen ?? null, version: x.version ?? '' }));
  }
  async findDevice(ref) {
    const list = await this.deviceList();
    const s = String(ref ?? '').trim().toLowerCase();
    if (!s) return null;
    const n = Number(s);
    if (Number.isInteger(n) && n >= 1) return list.find((d) => d.n === n) ?? null;
    const norm = (x) => x.toLowerCase().replace(/[\s._-]+/g, '');
    return list.find((d) => d.name.toLowerCase() === s) ?? list.find((d) => norm(d.name).includes(norm(s)) || norm(d.host || '').includes(norm(s))) ?? null;
  }

  // ------------------------------------------------------------------ HTTP entry

  async fetch(request) {
    const url = new URL(request.url);
    const p = url.pathname;
    this.serverHost = url.host;
    if (p === '/api/ws') return this.acceptClient(request);
    if (p === '/device/ws') return this.acceptDevice(request);
    if (p === '/pair/start' && request.method === 'POST') return this.pairStart(request);
    if (p === '/pair/poll') return this.pairPoll(url);
    if (p.startsWith('/device/')) {
      const dev = await this.authDevice(request.headers.get('authorization')?.replace(/^Bearer /, '') ?? '');
      if (!dev) return json({ error: 'unauthorized' }, 401);
      if (p === '/device/whoami') return json({ id: dev.id, name: dev.name });
      if (p === '/device/artifacts' && request.method === 'POST') return this.artifactBegin(dev, await request.json());
      const up = p.match(/^\/device\/files\/([\w-]{16,})\/(.+)$/);
      if (up && request.method === 'PUT') return this.artifactFile(dev, up[1], decodeURIComponent(up[2]), request);
      const done = p.match(/^\/device\/artifacts\/([\w-]{16,})\/done$/);
      if (done && request.method === 'POST') return this.artifactDone(dev, done[1]);
    }
    return json({ error: 'not found' }, 404);
  }

  acceptClient(request) {
    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    this.ctx.acceptWebSocket(server, ['client']);
    server.serializeAttachment({ kind: 'client', cid: rand(9) });
    // Greet once accepted (the socket is usable right away).
    this.ctx.waitUntil(this.greetClient(server));
    return new Response(null, { status: 101, webSocket: client, headers: { 'sec-websocket-protocol': 'evencoder' } });
  }

  async greetClient(ws) {
    const act = await this.active();
    const list = await this.deviceList();
    const dev = list.find((d) => d.id === act);
    this.send(ws, { type: 'hello', host: dev?.name ?? 'no computer', voice: !!this.env.XAI_API_KEY });
    this.send(ws, { type: 'devices', items: list, active: act });
    this.send(ws, await this.screenFor(act, list));
    this.send(ws, await this.voiceConfig());
    this.send(ws, await this.artifactSnapshot());
    this.send(ws, { type: 'activity_all', items: await this.activity() });
    if (dev?.online) this.send(this.deviceSocket(dev.id), { type: 'resend' });
  }

  async acceptDevice(request) {
    const offered = (request.headers.get('sec-websocket-protocol') ?? '').split(',').map((s) => s.trim());
    const dev = offered[0] === 'evencoder-device' ? await this.authDevice(offered[1]) : null;
    if (!dev) return new Response('unauthorized', { status: 401 });
    // One connection per device: a reconnect replaces the old one.
    for (const old of this.ctx.getWebSockets(`device:${dev.id}`)) { try { old.close(4000, 'replaced'); } catch { /* gone */ } }
    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    this.ctx.acceptWebSocket(server, [`device:${dev.id}`, 'device']);
    server.serializeAttachment({ kind: 'device', id: dev.id, at: Date.now() });
    if (!(await this.ctx.storage.getAlarm())) await this.ctx.storage.setAlarm(Date.now() + 30000);
    const all = await this.devices();
    const firstTime = !all[dev.id].lastSeen;
    all[dev.id].lastSeen = Date.now();
    await this.saveDevices(all);
    let act = await this.active();
    if (!act || !all[act]) { act = dev.id; await this.ctx.storage.put('active', act); }
    this.ctx.waitUntil((async () => {
      this.send(server, { type: 'active', active: act === dev.id, name: dev.name });
      await this.broadcastDevices();
      this.toClients({ type: 'alert', text: `${dev.name} ${firstTime ? 'connected' : 'is back online'}` });
    })());
    return new Response(null, { status: 101, webSocket: client, headers: { 'sec-websocket-protocol': 'evencoder-device' } });
  }

  async authDevice(token) {
    if (!token) return null;
    const h = await sha(token);
    const all = await this.devices();
    return Object.values(all).find((d) => d.tokenHash === h) ?? null;
  }

  // ------------------------------------------------------------------ pairing

  async pairStart(request) {
    const body = await request.json().catch(() => ({}));
    const pairs = (await this.ctx.storage.get('pairs')) ?? {};
    const now = Date.now();
    for (const [k, v] of Object.entries(pairs)) if (v.expires < now - 60000) delete pairs[k];
    if (Object.keys(pairs).length > 20) return json({ error: 'too many pending pairings, try again in a few minutes' }, 429);
    const code = code8();
    const poll = rand(24);
    pairs[normCode(code)] = {
      code, poll, expires: now + PAIR_TTL, claimed: null,
      name: String(body.name ?? '').slice(0, 40) || 'Computer', host: String(body.host ?? '').slice(0, 80), os: String(body.os ?? '').slice(0, 40),
    };
    await this.ctx.storage.put('pairs', pairs);
    this.toClients({ type: 'alert', text: `A computer is waiting to pair: say "add device ${code}"` });
    return json({ code, poll, expiresIn: PAIR_TTL / 1000 });
  }

  async pairPoll(url) {
    const t = url.searchParams.get('t') ?? '';
    const pairs = (await this.ctx.storage.get('pairs')) ?? {};
    const key = Object.keys(pairs).find((k) => pairs[k].poll === t);
    if (!key) return json({ error: 'unknown or expired pairing' }, 410);
    const p = pairs[key];
    if (p.claimed) {
      delete pairs[key];
      await this.ctx.storage.put('pairs', pairs);
      return json({ ok: true, ...p.claimed });
    }
    if (p.expires < Date.now()) return json({ error: 'pairing code expired' }, 410);
    return json({ pending: true, code: p.code });
  }

  async claim(code, name) {
    const pairs = (await this.ctx.storage.get('pairs')) ?? {};
    const p = pairs[normCode(code)];
    if (!p || p.expires < Date.now()) return { error: 'That code is not valid or has expired. Run the installer again for a new one.' };
    if (p.claimed) return { error: 'That code was already used.' };
    const id = rand(8);
    const token = rand(32);
    const all = await this.devices();
    let finalName = String(name || p.name).slice(0, 40);
    const taken = new Set(Object.values(all).map((d) => d.name.toLowerCase()));
    for (let i = 2; taken.has(finalName.toLowerCase()); i++) finalName = `${String(name || p.name).slice(0, 36)} ${i}`;
    all[id] = { id, name: finalName, host: p.host, os: p.os, tokenHash: await sha(token), createdAt: Date.now(), lastSeen: null };
    await this.saveDevices(all);
    p.claimed = { deviceId: id, token, name: finalName };
    await this.ctx.storage.put('pairs', pairs);
    if (!(await this.active())) await this.ctx.storage.put('active', id);
    await this.broadcastDevices();
    return { device: all[id] };
  }

  // ------------------------------------------------------------------ devices

  async broadcastDevices() {
    const list = await this.deviceList();
    const act = await this.active();
    this.toClients({ type: 'devices', items: list, active: act });
    this.toClients({ type: 'hello', host: list.find((d) => d.id === act)?.name ?? 'no computer', voice: !!this.env.XAI_API_KEY });
    this.toClients(await this.voiceConfig());
  }

  async setActive(id) {
    const prev = await this.active();
    await this.ctx.storage.put('active', id);
    if (prev && prev !== id) { const ws = this.deviceSocket(prev); if (ws) this.send(ws, { type: 'active', active: false }); }
    const ws = this.deviceSocket(id);
    if (ws) this.send(ws, { type: 'active', active: true });
    const list = await this.deviceList();
    this.toClients(await this.screenFor(id, list));
    await this.broadcastDevices();
  }

  /** What the glasses show for a device that has no live screen (offline, or none yet). */
  async screenFor(id, list) {
    const dev = list.find((d) => d.id === id);
    const cached = id ? await this.ctx.storage.get(`screen:${id}`) : null;
    if (dev?.online && cached) return { ...cached, type: 'screen' };
    const msg = !dev
      ? `No computer paired yet.\nOn the computer run:\ncurl -fsSL ${this.serverHost ?? '<your-server>'}/install | bash\nthen say "add device" and the code.`
      : `${dev.name} is offline.\nIt reconnects by itself when it is\nback online. Or say "switch device".`;
    return { type: 'screen', rail: '-', items: [], title: dev?.name ?? 'EvenCoder', head: dev ? `${dev.name}  offline` : 'EvenCoder', status: '', grid: null, body: msg, offline: true };
  }

  // ------------------------------------------------------------------ voice config

  async voiceConfig() {
    const act = await this.active();
    const r = act ? (await this.ctx.storage.get(`roster:${act}`)) ?? { roster: [], keyterms: [] } : { roster: [], keyterms: [] };
    const list = await this.deviceList();
    const online = !!list.find((d) => d.id === act && d.online);
    const arts = await this.artifacts();
    const f = await this.focus();
    const fa = f.n ? arts.find((a) => a.n === f.n) : null;
    const phone = {
      artifacts: arts.slice(-8).reverse().map(describeArtifact),
      total: arts.length,
      focus: fa ? describeArtifact(fa) : '',
      commenting: !!(fa && f.commenting),
    };
    const devices = { list, active: list.find((d) => d.id === act) ?? null };
    // Words speech-to-text gets wrong in this context, plus every terminal and computer name.
    const terms = new Set(['tmux', 'Claude', 'Claude Code', 'Pi', 'Exa', 'EvenCoder', 'git', 'npm', 'Cloudflare', 'Worker', 'localhost', ...(r.keyterms ?? []), ...list.map((d) => d.name)]);
    // The other online computers, so the voice can work on them without switching.
    const others = [];
    for (const d of list) {
      if (d.id === act || !d.online) continue;
      const o = (await this.ctx.storage.get(`roster:${d.id}`)) ?? {};
      others.push({ name: d.name, roster: o.roster ?? [], jobs: o.jobs ?? [], projects: (o.projects ?? []).slice(0, 8) });
      for (const k of (o.keyterms ?? []).slice(0, 30)) terms.add(k);
    }
    return {
      type: 'voice_config', model: VOICE_MODEL, reasoning: this.env.VOICE_REASONING || 'none',
      instructions: buildInstructions(r.online === false ? [] : r.roster ?? [], phone, devices, { projects: r.projects ?? [], jobs: online ? r.jobs ?? [] : [], others }),
      tools: TOOLS, keyterms: [...terms].filter(Boolean).slice(0, 100),
    };
  }

  // ------------------------------------------------------------------ sockets

  async webSocketMessage(ws, data) {
    if (typeof data !== 'string') return;
    let msg;
    try { msg = JSON.parse(data); } catch { return; }
    const att = ws.deserializeAttachment() ?? {};
    if (att.kind === 'device') return this.fromDevice(ws, att.id, msg);
    if (att.kind === 'client') return this.fromClient(ws, att.cid, msg);
  }

  async webSocketClose(ws, code) {
    const att = ws.deserializeAttachment() ?? {};
    if (att.kind !== 'device') return;
    try { ws.close(1000, 'bye'); } catch { /* already closed */ }
    // A replaced connection is not a disconnect.
    if (code === 4000) return;
    const all = await this.devices();
    if (all[att.id]) { all[att.id].lastSeen = Date.now(); await this.saveDevices(all); }
    if (this.deviceSocket(att.id, ws)) return;
    const list = await this.deviceList();
    const act = await this.active();
    if (act === att.id) {
      this.toClients(await this.screenFor(act, list));
      this.toClients({ type: 'alert', text: `${all[att.id]?.name ?? 'computer'} disconnected` });
    }
    await this.broadcastDevices();
  }
  async webSocketError(ws) { await this.webSocketClose(ws, 1006); }

  /**
   * Every 30 s while computers are connected: one that lost its internet sends no goodbye,
   * so a connection with no ping for 50 s is closed and the computer shown offline.
   */
  async alarm() {
    const now = Date.now();
    for (const ws of this.ctx.getWebSockets('device')) {
      const att = ws.deserializeAttachment() ?? {};
      const last = this.ctx.getWebSocketAutoResponseTimestamp(ws)?.getTime() ?? att.at ?? now;
      if (now - last > 50000) {
        try { ws.close(4008, 'no ping'); } catch { /* gone */ }
        await this.webSocketClose(ws, 4008);
      }
    }
    if (this.ctx.getWebSockets('device').some((w) => w.readyState === 1)) await this.ctx.storage.setAlarm(Date.now() + 30000);
  }

  async fromDevice(ws, id, msg) {
    const act = await this.active();
    const all = await this.devices();
    const dev = all[id];
    if (!dev) { try { ws.close(4401, 'unpaired'); } catch { /* gone */ } return; }
    switch (msg.type) {
      case 'hello': {
        let changed = false;
        for (const k of ['host', 'os', 'version']) if (msg[k] && dev[k] !== msg[k]) { dev[k] = String(msg[k]).slice(0, 80); changed = true; }
        if (changed) { await this.saveDevices(all); await this.broadcastDevices(); }
        this.send(ws, { type: 'active', active: act === id, name: dev.name });
        return;
      }
      case 'screen': {
        const screen = { ...msg, device: dev.name, head: `${dev.name}  ${msg.head ?? msg.title ?? ''}`.trim() };
        delete screen.type;
        await this.ctx.storage.put(`screen:${id}`, screen);
        if (id === act) this.toClients({ type: 'screen', ...screen });
        return;
      }
      case 'roster': {
        await this.ctx.storage.put(`roster:${id}`, { roster: msg.roster ?? [], keyterms: msg.keyterms ?? [], projects: msg.projects ?? [], jobs: msg.jobs ?? [] });
        // Every computer's terminals are in the voice instructions, not only the one on the glasses.
        this.toClients(await this.voiceConfig());
        return;
      }
      case 'tool_result': {
        const target = this.clients().find((c) => c.deserializeAttachment()?.cid === msg.cid);
        if (target) this.send(target, { type: 'tool_result', id: msg.id, output: msg.output, label: msg.label });
        if (ACTIONS.has(msg.name)) await this.logAction(msg.name, msg.args ?? {}, msg, dev.name);
        return;
      }
      case 'activity': {
        // A background job started, printed something, or ended.
        const it = msg.item ?? {};
        if (!it.key) return;
        await this.upsertActivity({
          id: `${id}:${it.key}`, kind: 'job', n: it.n, title: String(it.title ?? '').slice(0, 300), detail: String(it.detail ?? '').slice(0, 200),
          status: it.status, at: it.startedAt ?? Date.now(), endedAt: it.endedAt ?? null, exit: it.exit ?? null,
          tail: String(it.tail ?? '').slice(-3000), device: dev.name, deviceId: id,
        });
        return;
      }
      case 'job_output': {
        const target = this.clients().find((c) => c.deserializeAttachment()?.cid === msg.cid);
        if (target) this.send(target, { type: 'job_output', id: `${id}:${msg.key}`, output: String(msg.output ?? '').slice(-400000), status: msg.status });
        return;
      }
      case 'jobs_alive': {
        // The agent restarted: its jobs from before are gone.
        const alive = new Set(msg.keys ?? []);
        const items = await this.activity();
        let changed = false;
        for (const a of items) {
          if (a.kind === 'job' && a.deviceId === id && a.status === 'running' && !alive.has(a.id.slice(id.length + 1)) && !a.id.slice(id.length + 1).startsWith(msg.prefix ?? '\u0000')) {
            a.status = 'lost';
            a.endedAt = Date.now();
            changed = true;
            this.toClients({ type: 'activity', item: a });
          }
        }
        if (changed) await this.ctx.storage.put('activity', items);
        return;
      }
      case 'alert':
        this.toClients({ type: 'alert', text: id === act ? msg.text : `${dev.name}: ${msg.text}` });
        return;
      case 'agent_event':
        this.toClients({ type: 'agent_event', terminal: msg.terminal, title: msg.title, text: id === act ? msg.text : `On ${dev.name}: ${msg.text}` });
        return;
      case 'artifact_add': {
        const a = await this.addArtifact({ ...msg.artifact, deviceId: id, device: dev.name });
        if (msg.rid) this.send(ws, { type: 'artifact_added', rid: msg.rid, n: a.n });
        return;
      }
    }
  }

  async fromClient(ws, cid, msg) {
    switch (msg.type) {
      case 'tool': {
        const result = await this.tool(cid, msg);
        if (result) this.send(ws, { type: 'tool_result', id: msg.id, ...result });
        return;
      }
      case 'comment': await this.comment(msg.n, msg.text, 'you (typed)'); return;
      case 'focus': await this.ctx.storage.put('focus', { n: msg.n ?? null, commenting: !!(msg.n && msg.commenting) }); this.toClients(await this.voiceConfig()); return;
      case 'remove_artifact': await this.removeArtifact(msg.n); return;
      case 'note_add': {
        // Text or a link sent from the phone.
        const a = await this.addNote({ text: msg.text, title: msg.title, project: msg.project, by: 'phone' });
        this.send(ws, { type: 'note_added', n: a?.n ?? null, error: a ? null : 'Nothing to send.' });
        return;
      }
      case 'note_get': {
        const text = (await this.ctx.storage.get(`note:${Number(msg.n)}`)) ?? '';
        this.send(ws, { type: 'note_text', n: Number(msg.n), text });
        return;
      }
      case 'pair_claim': {
        const r = await this.claim(msg.code, msg.name);
        this.send(ws, { type: 'pair_result', ok: !r.error, error: r.error ?? null, name: r.device?.name ?? null });
        return;
      }
      case 'job': {
        // The phone's Activity list: { action: 'output' | 'stop', id: '<device>:<key>' }.
        const items = await this.activity();
        const a = items.find((x) => x.id === msg.id);
        if (!a || a.kind !== 'job') return;
        const sock = this.deviceSocket(a.deviceId);
        if (sock) this.send(sock, { type: 'job', action: msg.action, key: a.id.slice(a.deviceId.length + 1), cid });
        else if (msg.action === 'output') this.send(ws, { type: 'job_output', id: a.id, output: a.tail ?? '', status: a.status, offline: true });
        return;
      }
      case 'device_switch': { const d = await this.findDevice(msg.id); if (d) await this.setActive(d.id); return; }
      case 'device_rename': await this.renameDevice(msg.id, msg.name); return;
      case 'device_remove': await this.removeDevice(msg.id); return;
    }
  }

  // ------------------------------------------------------------------ tools

  /** Runs a tool here, or forwards it to the active computer (returns null: answered later). */
  async tool(cid, msg) {
    const args = msg.args && typeof msg.args === 'object' ? msg.args : {};
    const local = this.localTools[msg.name];
    if (local) {
      let r;
      try { r = await local.call(this, args); } catch (e) { r = { output: `Tool failed: ${e.message}`, label: 'error' }; }
      if (ACTIONS.has(msg.name)) await this.logAction(msg.name, args, r, 'EvenCoder');
      return r;
    }
    if (msg.name === 'show_on_phone' && args.url && !/^(https?:\/\/)?(localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\])([:/]|$)/i.test(args.url) && !args.path) {
      return this.localTools.show_link.call(this, args);
    }
    const act = await this.active();
    const list = await this.deviceList();
    // `device` sends this to another computer without changing the one on the glasses.
    const { device: want, ...rest } = args;
    let dev = list.find((d) => d.id === act);
    if (want !== undefined && want !== null && String(want).trim()) {
      dev = await this.findDevice(want);
      if (!dev) return { output: `No paired computer matches "${want}". Computers: ${list.map((d) => `${d.n}. ${d.name}${d.online ? '' : ' (offline)'}`).join('; ') || 'none'}.`, label: `no computer "${String(want).slice(0, 20)}"` };
    }
    if (!dev) return { output: 'No computer is paired yet. Ask the user to run the installer on a computer and say the code it prints (add_device).', label: 'no computer paired' };
    const ws = this.deviceSocket(dev.id);
    if (!ws) return { output: `${dev.name} is offline, so nothing was done there. It reconnects by itself; or use another computer.`, label: `${dev.name} offline` };
    // Looking at a terminal on another computer: bring that computer onto the glasses first.
    if (dev.id !== act && SCREEN_TOOLS.has(msg.name)) await this.setActive(dev.id);
    this.send(ws, { type: 'tool', id: msg.id, cid, name: msg.name, args: rest, turn: msg.turn ?? 0 });
    return null;
  }

  localTools = {
    async list_devices() {
      const list = await this.deviceList();
      if (!list.length) return { output: 'No computers paired. The installer prints a code to pair one.', label: 'no computers' };
      return { output: list.map((d) => `${d.n}. ${d.name} (${d.os || 'computer'}${d.host ? `, ${d.host}` : ''}) ${d.online ? 'online' : `offline${d.lastSeen ? `, last seen ${new Date(d.lastSeen).toISOString()}` : ''}`}${d.active ? ' - ACTIVE' : ''}`).join('\n'), label: `${list.filter((d) => d.online).length}/${list.length} online` };
    },
    async switch_device({ device }) {
      const d = await this.findDevice(device);
      if (!d) return { output: `No paired computer matches "${device}".`, label: 'no such computer' };
      await this.setActive(d.id);
      return { output: `Now on ${d.name}${d.online ? '' : ' (offline right now; it reconnects by itself)'}.`, label: `on ${d.name}${d.online ? '' : ' (offline)'}` };
    },
    async add_device({ code, name }) {
      const r = await this.claim(code, name);
      if (r.error) return { output: r.error, label: 'code not valid' };
      return { output: `Paired ${r.device.name}. It connects in a few seconds.`, label: `paired ${r.device.name}` };
    },
    async rename_device({ device, name }) {
      const d = await this.findDevice(device);
      if (!d) return { output: `No paired computer matches "${device}".`, label: 'no such computer' };
      await this.renameDevice(d.id, name);
      return { output: `${d.name} is now called ${String(name).slice(0, 40)}.`, label: `renamed to ${String(name).slice(0, 20)}` };
    },
    async remove_device({ device }) {
      const d = await this.findDevice(device);
      if (!d) return { output: `No paired computer matches "${device}".`, label: 'no such computer' };
      await this.removeDevice(d.id);
      return { output: `Unpaired ${d.name}.`, label: `unpaired ${d.name}` };
    },
    async web_search({ query, results }) {
      if (!this.env.EXA_API_KEY) return { output: 'Web search is not set up (no Exa key).', label: 'no Exa key' };
      const q = String(query ?? '').trim();
      if (!q) return { output: 'Empty query.', label: 'nothing to search' };
      const n = Math.max(1, Math.min(8, Number(results) || 5));
      const r = await fetch('https://api.exa.ai/search', {
        method: 'POST',
        headers: { 'x-api-key': this.env.EXA_API_KEY, 'content-type': 'application/json' },
        body: JSON.stringify({ query: q, type: 'auto', numResults: n, contents: { highlights: { numSentences: 3, highlightsPerUrl: 2 }, text: { maxCharacters: 700 } } }),
      });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) return { output: `Search failed (${r.status}): ${JSON.stringify(j).slice(0, 200)}`, label: 'search failed' };
      const items = (j.results ?? []).map((x, i) => {
        const body = (x.highlights?.length ? x.highlights.join(' ... ') : x.text || '').replace(/\s+/g, ' ').slice(0, 700);
        return `${i + 1}. ${x.title || x.url}${x.publishedDate ? ` (${String(x.publishedDate).slice(0, 10)})` : ''}\n${x.url}\n${body}`;
      });
      return { output: items.length ? `Web results for "${q}":\n\n${items.join('\n\n')}` : `No results for "${q}".`, label: `searched: ${q}` };
    },
    async show_link({ url, title }) {
      let u = String(url).trim();
      if (!/^https?:\/\//i.test(u)) u = `https://${u}`;
      let host = 'link';
      try { host = new URL(u).host; } catch { return { output: 'That is not a valid link.', label: 'bad link' }; }
      const ext = (new URL(u).pathname.match(/\.(\w+)$/)?.[1] ?? '').toLowerCase();
      const kind = ['png', 'jpg', 'jpeg', 'gif', 'webp', 'svg', 'avif'].includes(ext) ? 'image' : ext === 'pdf' ? 'pdf' : ['mp4', 'mov', 'webm', 'm4v'].includes(ext) ? 'video' : 'link';
      const a = await this.addArtifact({ url: u, kind, title: title || host, source: host, project: 'web' });
      return { output: `Showing #${a.n} on the phone: ${kind} "${a.title}". The glasses told the user to look at their phone.`, label: `on phone: ${a.title}` };
    },
    async list_artifacts({ project }) {
      const want = String(project ?? '').toLowerCase().replace(/[\s_-]+/g, '');
      let all = await this.artifacts();
      const projects = [...new Set(all.map((a) => a.project || 'other'))];
      if (want) all = all.filter((a) => (a.project || '').toLowerCase().replace(/[\s_-]+/g, '').includes(want));
      if (!all.length) return { output: want ? `Nothing on the phone for project "${project}".` : 'Nothing has been shown on the phone yet.', label: 'no artifacts' };
      return { output: `Projects: ${projects.join(', ')}\nOn the phone (newest first):\n${all.slice().reverse().slice(0, 25).map(describeArtifact).join('\n')}`, label: `${all.length} on phone` };
    },
    async read_comments({ artifact }) {
      const f = await this.focus();
      const n = artifact ?? f.n;
      const a = n ? (await this.artifacts()).find((x) => x.n === Number(n)) : null;
      if (!a) return { output: n ? `There is no artifact #${n}.` : 'No artifact given and none is open on the phone.', label: 'no such artifact' };
      const lines = a.comments.map((c) => `- ${c.by}, ${new Date(c.at).toISOString()}: ${c.text}`);
      const text = a.kind === 'note' ? (await this.ctx.storage.get(`note:${a.n}`)) ?? '' : '';
      return {
        output: `${describeArtifact(a)}${a.path ? `\nFile on ${a.device || 'the computer'}: ${a.path}` : a.url ? `\nURL: ${a.url}` : ''}${text ? `\nFull text:\n${text.slice(0, 12000)}${text.length > 12000 ? '\n[...cut]' : ''}` : ''}\nComments:\n${lines.join('\n') || '(none)'}`,
        label: a.kind === 'note' ? `read note #${a.n}` : `#${a.n}: ${a.comments.length} comments`,
      };
    },
    async save_note({ text, title, project }) {
      const a = await this.addNote({ text, title, project, by: 'voice' });
      if (!a) return { output: 'Nothing to save.', label: 'empty note' };
      return { output: `Saved as #${a.n} on the phone (${a.kind === 'note' ? 'note' : 'link'} "${a.title}", project ${a.project}).`, label: `saved #${a.n}: ${a.title}` };
    },
    async add_comment({ artifact, text }) {
      const f = await this.focus();
      const n = artifact ?? f.n;
      if (!n) return { output: 'Which artifact? None is open on the phone.', label: 'which artifact?' };
      const c = await this.comment(n, text, 'you (voice)');
      if (!c) return { output: `There is no artifact #${n}, or the comment was empty.`, label: 'not saved' };
      return { output: `Comment saved on #${n}.`, label: `comment on #${n}` };
    },
    async remove_artifact({ artifact }) {
      const ok = await this.removeArtifact(artifact);
      return ok ? { output: `Removed #${artifact} from the phone.`, label: `removed #${artifact}` } : { output: `There is no artifact #${artifact}.`, label: 'no such artifact' };
    },
    async mic_off() { return { output: 'Mic is off until the user taps the glasses.', label: 'mic off - tap to talk' }; },
  };

  // ------------------------------------------------------------------ activity

  async activity() { return (await this.ctx.storage.get('activity')) ?? []; }

  async upsertActivity(item) {
    const items = await this.activity();
    const i = items.findIndex((x) => x.id === item.id);
    if (i >= 0) items[i] = { ...items[i], ...item };
    else items.push(item);
    while (items.length > ACTIVITY_MAX) items.shift();
    await this.ctx.storage.put('activity', items);
    this.toClients({ type: 'activity', item: i >= 0 ? items[i] : item });
  }

  /** One line for something the voice did, as the user would describe it. */
  async logAction(name, args, result, device) {
    const a = args ?? {};
    const term = a.terminal !== undefined && a.terminal !== null && a.terminal !== '' ? `terminal ${a.terminal}` : 'the terminal on screen';
    const clip = (x, n = 200) => String(x ?? '').replace(/\s+/g, ' ').trim().slice(0, n);
    const titles = {
      start_task: () => `Task: ${clip(a.task)}`,
      add_terminal: () => `New ${a.kind || 'claude'} terminal${a.folder || a.project ? ` in ${clip(a.folder || a.project, 60)}` : ''}`,
      remove_terminal: () => `Closed ${term}`,
      message_agent: () => `To ${term}: ${clip(a.message)}`,
      message_all_agents: () => `To ${Array.isArray(a.terminals) && a.terminals.length ? `terminals ${a.terminals.join(', ')}` : 'every agent'}: ${clip(a.message)}`,
      run_command: () => `$ ${clip(a.command, 300)}`,
      answer_prompt: () => `Answered "${clip(a.answer, 60)}" in ${term}`,
      interrupt: () => `Stopped ${term}`,
      press_key: () => `Pressed ${clip(a.key, 20)}${Number(a.times) > 1 ? ` x${a.times}` : ''} in ${term}`,
      label_terminal: () => `Labelled ${term}${a.name ? ` "${clip(a.name, 30)}"` : ''}`,
      switch_device: () => `Switched to ${clip(a.device, 40)}`,
      add_device: () => 'Paired a computer',
      rename_device: () => `Renamed ${clip(a.device, 30)} to ${clip(a.name, 30)}`,
      remove_device: () => `Unpaired ${clip(a.device, 40)}`,
      background_job: () => `${a.action === 'stop' ? 'Stopped' : a.action === 'list' ? 'Listed' : 'Read'} background job${a.job ? ` #${a.job}` : 's'}`,
    };
    // Reading a job is not worth a row; stopping one is.
    if (name === 'background_job' && a.action !== 'stop') return;
    const out = String(result?.output ?? '');
    const label = String(result?.label ?? '');
    const status = /^NOT run/.test(out) ? 'held'
      : /\?$/.test(label.trim()) ? 'asked'
        : /^(No |There is no|Not sent|tmux|Could not|Tool failed|Unknown|Empty|error$|.*is offline)|could not|refused|failed|not found|no such|no terminals|is a shell$|is (claude|pi)$|exited|is asking something first|busy|offline/i.test(label) ? 'failed'
          : 'ok';
    await this.upsertActivity({
      id: `a${Date.now().toString(36)}${rand(3)}`, kind: name === 'run_command' ? 'command' : 'action', tool: name,
      title: (titles[name] ?? (() => name))(), detail: label.slice(0, 200), status, at: Date.now(), device,
      // A visible command's output, so the phone can show it too.
      tail: name === 'run_command' ? out.slice(-3000) : '',
    });
  }

  async renameDevice(id, name) {
    const all = await this.devices();
    if (!all[id]) return;
    all[id].name = String(name ?? '').trim().slice(0, 40) || all[id].name;
    await this.saveDevices(all);
    const ws = this.deviceSocket(id);
    if (ws) this.send(ws, { type: 'active', active: (await this.active()) === id, name: all[id].name });
    await this.broadcastDevices();
  }

  async removeDevice(id) {
    const all = await this.devices();
    if (!all[id]) return;
    delete all[id];
    await this.saveDevices(all);
    await this.ctx.storage.delete([`screen:${id}`, `roster:${id}`]);
    for (const ws of this.ctx.getWebSockets(`device:${id}`)) { try { ws.close(4401, 'unpaired'); } catch { /* gone */ } }
    if ((await this.active()) === id) {
      const next = (await this.deviceList())[0];
      await this.ctx.storage.put('active', next?.id ?? null);
      this.toClients(await this.screenFor(next?.id ?? null, await this.deviceList()));
    }
    await this.broadcastDevices();
  }

  // ------------------------------------------------------------------ artifacts

  async artifactSnapshot() {
    const items = await this.artifacts();
    const f = await this.focus();
    return { type: 'artifacts', items: items.map(publicArtifact).reverse(), focus: f.n };
  }

  async addArtifact(fields) {
    const items = await this.artifacts();
    const seq = ((await this.ctx.storage.get('seq')) ?? 0) + 1;
    await this.ctx.storage.put('seq', seq);
    const a = {
      n: seq, createdAt: Date.now(), comments: [], kind: 'file', project: 'other', ...fields,
      title: String(fields.title || fields.source || 'Untitled').slice(0, 80),
    };
    items.push(a);
    while (items.length > 300) {
      const old = items.shift();
      if (old.secret) this.ctx.waitUntil(this.deleteFiles(old.secret));
      if (old.kind === 'note') this.ctx.waitUntil(this.ctx.storage.delete(`note:${old.n}`));
    }
    await this.saveArtifacts(items);
    this.toClients(await this.artifactSnapshot());
    // Things the user sent themselves do not need a "look at your phone".
    if (!fields.quiet) this.toClients({ type: 'artifact_new', n: a.n, title: a.title, kind: a.kind });
    this.toClients(await this.voiceConfig());
    return a;
  }

  /**
   * Text or a link the user sent (from the phone, or said "save this as a note").
   * A single link becomes a link card; anything else a note. Note text lives in its own
   * storage key, so long notes never bloat the artifact list.
   */
  async addNote({ text, title, project, by }) {
    const t = String(text ?? '').replace(/\r\n/g, '\n').trim().slice(0, 100000);
    if (!t) return null;
    const from = by === 'voice' ? 'said to EvenCoder' : 'from your phone';
    const proj = String(project ?? '').trim().slice(0, 40) || 'notes';
    if (/^https?:\/\/\S+$/i.test(t) || /^(www\.)?[a-z0-9-]+(\.[a-z0-9-]+)+(\/\S*)?$/i.test(t)) {
      const u = /^https?:\/\//i.test(t) ? t : `https://${t}`;
      let host = 'link';
      try { host = new URL(u).host; } catch { /* keep as note */ }
      if (host !== 'link') {
        const ext = (new URL(u).pathname.match(/\.(\w+)$/)?.[1] ?? '').toLowerCase();
        const kind = ['png', 'jpg', 'jpeg', 'gif', 'webp', 'svg', 'avif'].includes(ext) ? 'image' : ext === 'pdf' ? 'pdf' : ['mp4', 'mov', 'webm', 'm4v'].includes(ext) ? 'video' : 'link';
        return this.addArtifact({ url: u, kind, title: String(title || host).slice(0, 80), source: `${host} (${from})`, project: proj, quiet: true });
      }
    }
    const firstLine = t.split('\n').find((l) => l.trim())?.trim() ?? 'Note';
    const a = await this.addArtifact({
      kind: 'note', title: String(title || firstLine).slice(0, 80), source: `${t.length.toLocaleString('en')} characters, ${from}`,
      preview: t.slice(0, 280), chars: t.length, project: proj, quiet: true,
    });
    await this.ctx.storage.put(`note:${a.n}`, t);
    return a;
  }

  /** A computer is about to upload files for an artifact: reserve a private folder in R2. */
  async artifactBegin(dev, meta) {
    const secret = rand(18);
    const uploads = (await this.ctx.storage.get('uploads')) ?? {};
    uploads[secret] = { meta, deviceId: dev.id, device: dev.name, at: Date.now(), bytes: 0 };
    await this.ctx.storage.put('uploads', uploads);
    return json({ secret });
  }

  async artifactFile(dev, secret, path, request) {
    const uploads = (await this.ctx.storage.get('uploads')) ?? {};
    const u = uploads[secret];
    if (!u || u.deviceId !== dev.id) return json({ error: 'unknown upload' }, 404);
    if (path.includes('..')) return json({ error: 'bad path' }, 400);
    const len = Number(request.headers.get('content-length') || 0);
    if (u.bytes + len > 60 * 1024 * 1024) return json({ error: 'artifact too large (60 MB max)' }, 413);
    await this.env.FILES.put(`a/${secret}/${path}`, request.body, { httpMetadata: { contentType: request.headers.get('content-type') || 'application/octet-stream' } });
    u.bytes += len;
    await this.ctx.storage.put('uploads', uploads);
    return json({ ok: true });
  }

  async artifactDone(dev, secret) {
    const uploads = (await this.ctx.storage.get('uploads')) ?? {};
    const u = uploads[secret];
    if (!u || u.deviceId !== dev.id) return json({ error: 'unknown upload' }, 404);
    delete uploads[secret];
    for (const [k, v] of Object.entries(uploads)) if (Date.now() - v.at > 3600000) delete uploads[k];
    await this.ctx.storage.put('uploads', uploads);
    const a = await this.addArtifact({ ...u.meta, secret, deviceId: dev.id, device: dev.name });
    return json({ n: a.n });
  }

  async deleteFiles(secret) {
    let cursor;
    do {
      const l = await this.env.FILES.list({ prefix: `a/${secret}/`, cursor });
      if (l.objects.length) await this.env.FILES.delete(l.objects.map((o) => o.key));
      cursor = l.truncated ? l.cursor : undefined;
    } while (cursor);
  }

  async removeArtifact(n) {
    const items = await this.artifacts();
    const a = items.find((x) => x.n === Number(n));
    if (!a) return false;
    await this.saveArtifacts(items.filter((x) => x !== a));
    if (a.secret) this.ctx.waitUntil(this.deleteFiles(a.secret));
    if (a.kind === 'note') await this.ctx.storage.delete(`note:${a.n}`);
    const f = await this.focus();
    if (f.n === a.n) await this.ctx.storage.put('focus', { n: null, commenting: false });
    this.toClients(await this.artifactSnapshot());
    this.toClients(await this.voiceConfig());
    return true;
  }

  async comment(n, text, by) {
    const items = await this.artifacts();
    const a = items.find((x) => x.n === Number(n));
    const t = String(text ?? '').trim().slice(0, 2000);
    if (!a || !t) return null;
    const c = { id: rand(4), text: t, by, at: Date.now() };
    a.comments.push(c);
    await this.saveArtifacts(items);
    const f = await this.focus();
    if (f.n === a.n && f.commenting) await this.ctx.storage.put('focus', { n: a.n, commenting: false });
    this.toClients(await this.artifactSnapshot());
    this.toClients(await this.voiceConfig());
    return c;
  }
}

function describeArtifact(a) {
  return `#${a.n} ${a.signin ? 'sign-in link' : a.kind === 'note' ? 'text note' : a.kind} "${a.title}" [project ${a.project || 'other'}] (${a.source}${a.device ? ` on ${a.device}` : ''}${a.terminal ? `, from terminal ${a.terminal}` : ''})${a.note ? ` ${a.note}` : ''}, ${a.comments.length} comment${a.comments.length === 1 ? '' : 's'}`;
}

function publicArtifact(a) {
  return {
    n: a.n, title: a.title, kind: a.kind, source: a.source, url: a.url ?? null, project: a.project || 'other', note: a.note ?? null, signin: !!a.signin,
    preview: a.kind === 'note' ? a.preview ?? '' : null,
    file: a.secret ? `/f/${a.secret}/${encodeURIComponent(a.entry).replace(/%2F/g, '/')}` : null,
    createdAt: a.createdAt, terminal: a.terminal ? `${a.terminal}${a.device ? ` on ${a.device}` : ''}` : a.device ?? null, comments: a.comments,
  };
}
