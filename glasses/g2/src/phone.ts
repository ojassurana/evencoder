// The phone side: a viewer for things the agents made, with comments. Everything here is also
// reachable by voice (show_on_phone, read_comments, add_comment...), the screen is just a view.
// The Activity tab lists every command and action the voice ran, with live output.

import type { ActivityItem } from "./protocol";

export interface Comment { id: string; text: string; by: string; at: number }
export interface Artifact {
  n: number;
  title: string;
  kind: "image" | "pdf" | "video" | "audio" | "html" | "text" | "link" | "file" | "note";
  source: string;
  url: string | null;
  file: string | null;
  createdAt: number;
  terminal: string | null;
  comments: Comment[];
  project: string;
  /** e.g. "code ABCD-1234" for device sign-ins */
  note: string | null;
  signin: boolean;
  /** Start of a text note (the full text is fetched when it is opened). */
  preview: string | null;
}

interface PhoneHost {
  base: string;
  send(msg: Record<string, unknown>): void;
  /** "Speak a comment": make sure the mic is on. */
  wantMic(): void;
}

const $ = (id: string) => document.getElementById(id) as HTMLElement;
const ICONS: Record<string, string> = {
  pdf: '<path d="M7 3h7l5 5v13H7z"/><path d="M14 3v5h5"/><path d="M9.5 15h5M9.5 18h3"/>',
  video: '<rect x="3" y="6" width="13" height="12" rx="2"/><path d="M16 10l5-3v10l-5-3z"/>',
  audio: '<path d="M9 18V6l10-2v12"/><circle cx="6.5" cy="18" r="2.5"/><circle cx="16.5" cy="16" r="2.5"/>',
  html: '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M3 9h18M7 6.5h.01M10 6.5h.01"/>',
  text: '<path d="M7 3h7l5 5v13H7z"/><path d="M14 3v5h5"/><path d="M9.5 12h6M9.5 15h6M9.5 18h4"/>',
  link: '<path d="M10 14a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7l-1 1"/><path d="M14 10a4 4 0 0 0-5.7 0l-3 3a4 4 0 0 0 5.7 5.7l1-1"/>',
  file: '<path d="M7 3h7l5 5v13H7z"/><path d="M14 3v5h5"/>',
  image: '<rect x="3" y="4" width="18" height="16" rx="2"/><circle cx="9" cy="10" r="2"/><path d="M21 16l-5-5-9 9"/>',
  note: '<path d="M5 4h14v12l-4 4H5z"/><path d="M15 20v-4h4"/><path d="M8.5 9h7M8.5 12.5h5"/>',
  download: '<path d="M12 4v11"/><path d="M7.5 10.5L12 15l4.5-4.5"/><path d="M5 19h14"/>',
  term: '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M7 9l3 3-3 3"/><path d="M12.5 15H17"/>',
  task: '<path d="M12 3l1.8 4.7L18.5 9.5l-4.7 1.8L12 16l-1.8-4.7L5.5 9.5l4.7-1.8z"/><path d="M18.5 15.5l.8 2 2 .8-2 .8-.8 2-.8-2-2-.8 2-.8z"/>',
  msg: '<path d="M4 5h16v11H9l-5 4z"/>',
  key: '<rect x="3" y="7" width="18" height="10" rx="2"/><path d="M7 11h.01M11 11h.01M15 11h.01M17 11h.01M8 14h8"/>',
  stop: '<rect x="6" y="6" width="12" height="12" rx="2"/>',
  device: '<rect x="3" y="5" width="18" height="12" rx="2"/><path d="M8 21h8M12 17v4"/>',
  dot: '<circle cx="12" cy="12" r="3.5"/>',
};
const ACT_ICON: Record<string, string> = {
  start_task: "task", add_terminal: "task", message_agent: "msg", message_all_agents: "msg", answer_prompt: "key", press_key: "key",
  interrupt: "stop", remove_terminal: "stop", background_job: "stop", switch_device: "device", add_device: "device", rename_device: "device", remove_device: "device",
};
const STATUS: Record<string, string> = { running: "running", ok: "done", failed: "failed", stopped: "stopped", held: "needs yes", asked: "asked you", lost: "lost" };
const icon = (k: string) =>
  `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ICONS[k] ?? ICONS.file}</svg>`;

function ago(ts: number): string {
  const s = Math.max(0, Math.round((Date.now() - ts) / 1000));
  if (s < 60) return "just now";
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86400) return `${Math.round(s / 3600)} h ago`;
  return new Date(ts).toLocaleDateString();
}
const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
function dur(ms: number): string {
  if (ms < 1000) return `${Math.max(0, ms)} ms`;
  if (ms < 60000) return `${(ms / 1000).toFixed(ms < 10000 ? 1 : 0)} s`;
  if (ms < 3600000) return `${Math.floor(ms / 60000)} min ${Math.round((ms % 60000) / 1000)} s`;
  return `${(ms / 3600000).toFixed(1)} h`;
}

export interface Device {
  n: number; id: string; name: string; host: string; os: string; online: boolean; active: boolean; lastSeen: number | null; version: string;
}

export class Phone {
  /** Paired computers (kept for the header and switching). */
  devices: Device[] = [];
  private items: Artifact[] = [];
  private open: number | null = null;
  private fresh = new Set<number>();
  private speaking = false;
  private commentsAtSpeak = 0;
  /** Project filter; null = all. */
  private project: string | null = null;
  /** Full text of notes fetched so far. */
  private noteTexts = new Map<number, string>();
  private noteWaiters = new Map<number, ((t: string) => void)[]>();
  /** Activity rows, by id; which are opened up; full output fetched for finished jobs. */
  private acts = new Map<string, ActivityItem>();
  private actOpen = new Set<string>();
  private actFull = new Map<string, string>();
  private actTimer: ReturnType<typeof setInterval> | undefined;
  private tabNow: "artifacts" | "activity" | "devices" | "glasses" = "artifacts";

  constructor(private host: PhoneHost) {
    $("install-cmd").textContent = `curl -fsSL ${host.base}/install | bash`;
    document.querySelectorAll<HTMLButtonElement>(".tabs button").forEach((b) =>
      b.addEventListener("click", () => this.tab(b.dataset.tab as "artifacts" | "activity" | "devices" | "glasses")),
    );
    $("v-back").addEventListener("click", () => this.close());
    $("pair").addEventListener("submit", (e) => {
      e.preventDefault();
      const code = ($("pair-code") as HTMLInputElement).value.trim();
      if (!code) return;
      $("pair-msg").textContent = "Adding...";
      this.host.send({ type: "pair_claim", code });
    });
    $("v-download").addEventListener("click", () => {
      const a = this.current();
      if (a) void this.download(a);
    });
    $("send-note").addEventListener("submit", (e) => {
      e.preventDefault();
      const box = $("note-text") as HTMLTextAreaElement;
      const text = box.value.trim();
      if (!text) return;
      $("note-msg").textContent = "Sending...";
      this.host.send({ type: "note_add", text, project: ($("note-project") as HTMLSelectElement).value });
    });
    $("v-delete").addEventListener("click", () => {
      if (this.open !== null) this.host.send({ type: "remove_artifact", n: this.open });
      this.close();
    });
    $("v-form").addEventListener("submit", (e) => {
      e.preventDefault();
      const input = $("v-text") as HTMLInputElement;
      const text = input.value.trim();
      if (!text || this.open === null) return;
      this.host.send({ type: "comment", n: this.open, text });
      input.value = "";
    });
    $("v-speak").addEventListener("click", () => {
      if (this.open === null) return;
      this.speaking = !this.speaking;
      this.commentsAtSpeak = this.current()?.comments.length ?? 0;
      this.host.send({ type: "focus", n: this.open, commenting: this.speaking });
      if (this.speaking) this.host.wantMic();
      this.renderSpeak();
    });
  }

  private current(): Artifact | undefined {
    return this.items.find((a) => a.n === this.open);
  }

  tab(which: "artifacts" | "activity" | "devices" | "glasses"): void {
    this.tabNow = which;
    document.querySelectorAll<HTMLButtonElement>(".tabs button").forEach((b) => b.setAttribute("aria-selected", String(b.dataset.tab === which)));
    $("tab-artifacts").hidden = which !== "artifacts";
    $("tab-activity").hidden = which !== "activity";
    $("tab-devices").hidden = which !== "devices";
    $("tab-glasses").hidden = which !== "glasses";
    if (which === "activity") this.renderActivity();
  }

  // ---- activity: what the voice ran

  activityAll(items: ActivityItem[]): void {
    this.acts = new Map(items.map((a) => [a.id, a]));
    this.renderActivity();
  }

  activityOne(item: ActivityItem): void {
    const had = this.acts.get(item.id);
    this.acts.set(item.id, item);
    // Something new the voice started: open it, so its output shows without a tap.
    if (!had && (item.kind === "job" || item.kind === "command")) this.actOpen.add(item.id);
    if (had?.status === "running" && item.status !== "running") this.actFull.delete(item.id);
    while (this.acts.size > 200) this.acts.delete(this.acts.keys().next().value!);
    this.renderActivity();
  }

  jobOutput(id: string, output: string, status: string): void {
    this.actFull.set(id, output || "(no output)");
    const a = this.acts.get(id);
    if (a && status && status !== "gone") a.status = status;
    this.renderActivity();
  }

  runningJobs(): number {
    let n = 0;
    for (const a of this.acts.values()) if (a.kind === "job" && a.status === "running") n++;
    return n;
  }

  private renderActivity(): void {
    const items = [...this.acts.values()].sort((a, b) => b.at - a.at);
    const running = this.runningJobs();
    const count = $("acount");
    count.textContent = String(running || items.length);
    count.classList.toggle("live", running > 0);
    // Running jobs tick their timers while the tab is open.
    clearInterval(this.actTimer);
    if (running && this.tabNow === "activity") this.actTimer = setInterval(() => this.renderActivity(), 1000);
    if (this.tabNow !== "activity") return;
    $("act-empty").hidden = items.length > 0;
    const box = $("activity");
    // Keep the reading position inside output boxes across re-renders.
    const scrolls = new Map<string, { top: number; atEnd: boolean }>();
    box.querySelectorAll<HTMLElement>(".act").forEach((el) => {
      const pre = el.querySelector("pre");
      if (pre) scrolls.set(el.dataset.id!, { top: pre.scrollTop, atEnd: pre.scrollTop + pre.clientHeight >= pre.scrollHeight - 4 });
    });
    box.innerHTML = "";
    for (const a of items) box.appendChild(this.actRow(a, scrolls.get(a.id)));
  }

  private actRow(a: ActivityItem, scroll?: { top: number; atEnd: boolean }): HTMLElement {
    const el = document.createElement("div");
    const open = this.actOpen.has(a.id);
    el.className = `act s-${a.status}${open ? " open" : ""}`;
    el.dataset.id = a.id;
    const isCmd = a.kind === "job" || a.kind === "command";
    const ic = isCmd ? "term" : ACT_ICON[a.tool ?? ""] ?? "dot";
    const ran = a.kind === "job" ? (a.status === "running" ? `running ${dur(Date.now() - a.at)}` : a.endedAt ? dur(a.endedAt - a.at) : "") : "";
    const where = a.kind === "job" ? a.detail ?? "" : "";
    const meta = [a.device, where, ago(a.at), ran].filter(Boolean).map((x) => esc(String(x))).join(" &middot; ");
    const badge = a.status === "failed" && a.exit !== null && a.exit !== undefined ? `exit ${a.exit}` : STATUS[a.status] ?? a.status;
    const sub = a.kind !== "job" && a.detail ? `<small class="ad">${esc(a.detail)}</small>` : "";
    const hasOut = isCmd && (a.tail || this.actFull.has(a.id) || a.status === "running");
    el.innerHTML = `<span class="ai">${icon(ic)}</span><div class="ab"><div class="at${isCmd ? " mono" : ""}">${esc(a.title)}</div>${sub}<small class="am">${meta}</small></div><span class="ast">${esc(badge)}</span>`;
    if (open && hasOut) {
      const body = document.createElement("div");
      body.className = "abody";
      const pre = document.createElement("pre");
      pre.textContent = this.actFull.get(a.id) ?? (a.tail || (a.status === "running" ? "(no output yet)" : "(no output)"));
      body.appendChild(pre);
      const btns = document.createElement("div");
      btns.className = "abtns";
      if (a.kind === "job" && a.status === "running") {
        const stop = document.createElement("button");
        stop.type = "button";
        stop.className = "stop";
        stop.textContent = "Stop";
        stop.addEventListener("click", (e) => { e.stopPropagation(); stop.textContent = "Stopping..."; this.host.send({ type: "job", action: "stop", id: a.id }); });
        btns.appendChild(stop);
      }
      if (a.kind === "job" && !this.actFull.has(a.id)) {
        const full = document.createElement("button");
        full.type = "button";
        full.textContent = "Full output";
        full.addEventListener("click", (e) => { e.stopPropagation(); full.textContent = "Loading..."; this.host.send({ type: "job", action: "output", id: a.id }); });
        btns.appendChild(full);
      }
      const copy = document.createElement("button");
      copy.type = "button";
      copy.textContent = "Copy";
      copy.addEventListener("click", async (e) => {
        e.stopPropagation();
        try { await navigator.clipboard.writeText(`${a.title}\n${pre.textContent ?? ""}`); copy.textContent = "Copied"; } catch { copy.textContent = "Copy blocked"; }
        setTimeout(() => { copy.textContent = "Copy"; }, 1500);
      });
      btns.appendChild(copy);
      body.appendChild(btns);
      body.addEventListener("click", (e) => e.stopPropagation());
      el.appendChild(body);
      requestAnimationFrame(() => {
        // Follow live output unless the user scrolled up to read.
        if (!scroll || scroll.atEnd) pre.scrollTop = pre.scrollHeight;
        else pre.scrollTop = scroll.top;
      });
    }
    if (hasOut) {
      el.setAttribute("role", "button");
      el.tabIndex = 0;
      const toggle = () => { if (this.actOpen.has(a.id)) this.actOpen.delete(a.id); else this.actOpen.add(a.id); this.renderActivity(); };
      el.addEventListener("click", toggle);
      el.addEventListener("keydown", (e) => { if (e.key === "Enter") toggle(); });
    }
    return el;
  }

  /** Paired computers, from the Worker. */
  setDevices(items: Device[]): void {
    this.devices = items;
    $("dcount").textContent = String(items.length);
    const box = $("devices");
    box.innerHTML = "";
    if (!items.length) {
      box.innerHTML = '<div id="empty" style="display:block"><b>No computers yet</b>Run the command below on a computer, then add the code it prints.</div>';
      return;
    }
    for (const d of items) {
      const row = document.createElement("div");
      row.className = "dev" + (d.active ? " active" : "");
      const seen = d.online ? "online" : d.lastSeen ? `offline, last seen ${ago(d.lastSeen)}` : "offline";
      row.innerHTML = `<div><b><span class="on${d.online ? " yes" : ""}"></span><span class="n">${esc(d.name)}</span>${d.active ? '<span class="badge">on glasses</span>' : ""}</b><small>${esc(seen)}${d.os ? ` &middot; ${esc(d.os)}` : ""}${d.host ? ` &middot; ${esc(d.host)}` : ""}</small></div><div class="acts">${d.active ? "" : '<button type="button" class="use">Use</button>'}<button type="button" class="ren" aria-label="Rename ${esc(d.name)}">Rename</button><button type="button" class="rm" aria-label="Remove ${esc(d.name)}">&times;</button></div>`;
      row.querySelector(".use")?.addEventListener("click", () => this.host.send({ type: "device_switch", id: d.id }));
      row.querySelector(".ren")!.addEventListener("click", () => {
        const name = prompt("Name for this computer", d.name);
        if (name && name.trim()) this.host.send({ type: "device_rename", id: d.id, name: name.trim() });
      });
      row.querySelector(".rm")!.addEventListener("click", () => {
        if (confirm(`Remove ${d.name}? It stops taking commands until it is paired again.`)) this.host.send({ type: "device_remove", id: d.id });
      });
      box.appendChild(row);
    }
  }

  pairResult(ok: boolean, error: string | null, name: string | null): void {
    $("pair-msg").textContent = ok ? `Added ${name}. It connects in a few seconds.` : error ?? "That did not work.";
    if (ok) ($("pair-code") as HTMLInputElement).value = "";
  }

  /** Full list from the hub. */
  update(items: Artifact[]): void {
    this.items = items;
    this.render();
    const cur = this.current();
    if (this.open !== null && !cur) this.close();
    else if (cur) {
      // A spoken comment landed: stop listening for one.
      if (this.speaking && cur.comments.length > this.commentsAtSpeak) {
        this.speaking = false;
        this.renderSpeak();
      }
      this.renderComments(cur);
    }
  }

  /** The Worker saved what was sent from the box. */
  noteAdded(n: number | null, error: string | null): void {
    $("note-msg").textContent = error ?? "Sent";
    if (n !== null) {
      ($("note-text") as HTMLTextAreaElement).value = "";
      this.fresh.add(n);
      this.render();
      setTimeout(() => { if ($("note-msg").textContent === "Sent") $("note-msg").textContent = ""; }, 2500);
    }
  }

  /** Full text of a note, from the Worker. */
  noteText(n: number, text: string): void {
    this.noteTexts.set(n, text);
    for (const w of this.noteWaiters.get(n) ?? []) w(text);
    this.noteWaiters.delete(n);
  }

  private fetchNote(n: number): Promise<string> {
    const have = this.noteTexts.get(n);
    if (have !== undefined) return Promise.resolve(have);
    return new Promise((res) => {
      const list = this.noteWaiters.get(n) ?? [];
      list.push(res);
      this.noteWaiters.set(n, list);
      if (list.length === 1) this.host.send({ type: "note_get", n });
    });
  }

  private canDownload(a: Artifact): boolean {
    return !!a.file || a.kind === "note";
  }

  private fileName(a: Artifact): string {
    if (a.kind === "note") return `${a.title.replace(/[^\w .-]+/g, "").trim().slice(0, 50) || "note"}.txt`;
    return decodeURIComponent((a.file ?? "").split("/").pop() || "file");
  }

  /**
   * Saves an artifact to the phone. The share sheet ("Save to Files", "Save Image", AirDrop)
   * where the app allows it, else a normal download, else the browser.
   */
  private async download(a: Artifact): Promise<void> {
    const name = this.fileName(a);
    const btn = $("v-download");
    const label = btn.textContent;
    btn.textContent = "Saving...";
    try {
      const blob = a.kind === "note"
        ? new Blob([await this.fetchNote(a.n)], { type: "text/plain;charset=utf-8" })
        : await fetch(this.src(a)).then((r) => { if (!r.ok) throw new Error(`HTTP ${r.status}`); return r.blob(); });
      const file = new File([blob], name, { type: blob.type || "application/octet-stream" });
      const nav = navigator as Navigator & { canShare?: (d: ShareData) => boolean };
      if (nav.canShare?.({ files: [file] })) {
        await navigator.share({ files: [file], title: a.title });
        return;
      }
      const u = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = u;
      link.download = name;
      document.body.appendChild(link);
      link.click();
      link.remove();
      setTimeout(() => URL.revokeObjectURL(u), 60000);
    } catch (e) {
      if ((e as Error)?.name === "AbortError") return; // closed the share sheet
      if (a.file) window.open(`${this.src(a)}?dl=1`, "_blank");
    } finally {
      btn.textContent = label;
    }
  }

  /** Project chips and the list, grouped by project. */
  private render(): void {
    const items = this.items;
    $("count").textContent = String(items.length);
    $("empty").hidden = items.length > 0;
    const projects = [...new Set(items.map((a) => a.project))];
    // The send box offers every project the list has, plus "notes".
    const sel = $("note-project") as HTMLSelectElement;
    const keep = sel.value || "notes";
    const opts = ["notes", ...projects.filter((p) => p !== "notes")];
    if (sel.options.length !== opts.length || [...sel.options].some((o, i) => o.value !== opts[i])) {
      sel.innerHTML = opts.map((p) => `<option value="${esc(p)}">${esc(p)}</option>`).join("");
      sel.value = opts.includes(keep) ? keep : "notes";
    }
    if (this.project && !projects.includes(this.project)) this.project = null;
    const chips = $("chips");
    chips.hidden = projects.length < 2;
    chips.innerHTML = "";
    for (const p of [null, ...projects]) {
      const c = document.createElement("button");
      c.type = "button";
      c.textContent = p === null ? `All ${items.length}` : `${p} ${items.filter((a) => a.project === p).length}`;
      c.setAttribute("aria-pressed", String(this.project === p));
      c.addEventListener("click", () => { this.project = p; this.render(); });
      chips.appendChild(c);
    }
    const list = $("list");
    list.innerHTML = "";
    const shown = this.project ? items.filter((a) => a.project === this.project) : items;
    const groups = this.project || projects.length < 2 ? [[this.project ?? "", shown] as const] : projects.map((p) => [p, shown.filter((a) => a.project === p)] as const);
    for (const [name, group] of groups) {
      if (name && groups.length > 1) {
        const h = document.createElement("h3");
        h.className = "proj";
        h.textContent = name;
        list.appendChild(h);
      }
      for (const a of group) list.appendChild(this.card(a));
    }
  }

  private card(a: Artifact): HTMLElement {
    const b = document.createElement("div");
    b.className = "card" + (this.fresh.has(a.n) ? " new" : "") + (a.signin ? " signin" : "");
    b.setAttribute("role", "button");
    b.tabIndex = 0;
    const thumb = a.kind === "image" ? `<span class="thumb" style="background-image:url('${esc(this.src(a))}')"></span>` : `<span class="thumb">${icon(a.kind)}</span>`;
    const kind = a.signin ? "sign in" : a.kind;
    const sub = a.kind === "note" && a.preview ? a.preview.replace(/\s+/g, " ") : a.source;
    const dl = this.canDownload(a) ? `<button class="dl" type="button" aria-label="Download ${esc(a.title)}">${icon("download")}</button>` : "";
    b.innerHTML = `${thumb}<span><b>${esc(a.title)}</b><small>${esc(sub)}</small><span class="meta"><span class="pill">${kind}</span>#${a.n} &middot; ${ago(a.createdAt)}${a.comments.length ? ` &middot; ${a.comments.length} comment${a.comments.length > 1 ? "s" : ""}` : ""}</span></span><span class="btns">${dl}<button class="del" type="button" aria-label="Delete ${esc(a.title)}">&times;</button></span>`;
    b.querySelector(".dl")?.addEventListener("click", (e) => {
      e.stopPropagation();
      void this.download(a);
    });
    b.addEventListener("click", () => this.show(a.n));
    b.addEventListener("keydown", (e) => { if (e.key === "Enter") this.show(a.n); });
    b.querySelector(".del")!.addEventListener("click", (e) => {
      e.stopPropagation();
      this.items = this.items.filter((x) => x.n !== a.n); // feels instant; the hub confirms with a new list
      this.render();
      this.host.send({ type: "remove_artifact", n: a.n });
    });
    return b;
  }

  /** A new artifact was just sent to the phone: open it straight away. */
  arrived(n: number): void {
    this.fresh.add(n);
    this.tab("artifacts");
    this.show(n);
  }

  private src(a: Artifact): string {
    return a.file ? this.host.base + a.file : a.url ?? "";
  }

  show(n: number): void {
    const a = this.items.find((x) => x.n === n);
    if (!a) return;
    this.open = n;
    this.fresh.delete(n);
    this.speaking = false;
    this.host.send({ type: "focus", n, commenting: false });
    $("v-title").textContent = a.title;
    $("v-meta").textContent = `#${a.n} · ${a.project} · ${a.signin ? "sign in" : a.kind} · ${a.source}${a.terminal ? ` · from ${a.terminal}` : ""}`;
    const url = this.src(a);
    const open = $("v-open") as HTMLAnchorElement;
    open.href = url;
    open.hidden = !url;
    $("v-download").hidden = !this.canDownload(a);
    const body = $("v-body");
    const hint = $("v-hint");
    hint.hidden = true;
    body.innerHTML = "";
    if (a.signin) {
      // Sign-in pages usually refuse to load inside another page: open them for real.
      const code = a.note?.match(/code\s+(\S+)/i)?.[1];
      const box = document.createElement("div");
      box.className = "signin-box";
      box.innerHTML = `<p>A terminal${a.terminal ? ` (${esc(a.terminal)})` : ""} wants you to sign in.${code ? " Enter this code when asked:" : ""}</p>${code ? `<div class="code">${esc(code)}</div>` : ""}<a class="go" href="${esc(url)}" target="_blank" rel="noopener">Open sign-in page</a><button type="button">Try inside the app</button><span class="url">${esc(url)}</span>`;
      box.querySelector("button")!.addEventListener("click", () => {
        const f = document.createElement("iframe");
        f.src = url;
        f.title = a.title;
        body.innerHTML = "";
        body.appendChild(f);
      });
      body.appendChild(box);
      this.renderComments(a);
      this.renderSpeak();
      $("viewer").hidden = false;
      return;
    }
    switch (a.kind) {
      case "note": {
        const box = document.createElement("div");
        box.className = "note-view";
        const pre = document.createElement("pre");
        pre.textContent = a.preview ?? "";
        const copy = document.createElement("button");
        copy.type = "button";
        copy.className = "copy";
        copy.textContent = "Copy text";
        box.append(pre, copy);
        body.appendChild(box);
        void this.fetchNote(a.n).then((t) => { if (this.open === a.n) pre.textContent = t; });
        copy.addEventListener("click", async () => {
          const t = await this.fetchNote(a.n);
          try { await navigator.clipboard.writeText(t); copy.textContent = "Copied"; }
          catch {
            // Clipboard blocked: select the text so the system copy menu can take it.
            const r = document.createRange();
            r.selectNodeContents(pre);
            getSelection()?.removeAllRanges();
            getSelection()?.addRange(r);
            copy.textContent = "Selected - use Copy";
          }
          setTimeout(() => { copy.textContent = "Copy text"; }, 2000);
        });
        break;
      }
      case "image": {
        const img = document.createElement("img");
        img.src = url;
        img.alt = a.title;
        body.appendChild(img);
        break;
      }
      case "video": {
        const v = document.createElement("video");
        v.src = url;
        v.controls = true;
        v.playsInline = true;
        v.preload = "metadata";
        body.appendChild(v);
        break;
      }
      case "audio": {
        const au = document.createElement("audio");
        au.src = url;
        au.controls = true;
        body.appendChild(au);
        break;
      }
      case "text": {
        const pre = document.createElement("pre");
        pre.textContent = "Loading...";
        body.appendChild(pre);
        fetch(url).then((r) => r.text()).then((t) => { pre.textContent = t.length > 200000 ? t.slice(0, 200000) + "\n..." : t; }).catch(() => { pre.textContent = "Could not load the file."; });
        break;
      }
      case "pdf":
      case "html":
      case "link": {
        const f = document.createElement("iframe");
        f.src = url;
        f.title = a.title;
        if (a.kind !== "pdf") f.setAttribute("sandbox", "allow-scripts allow-same-origin allow-forms allow-popups");
        body.appendChild(f);
        if (a.kind === "link") {
          hint.textContent = "Some sites refuse to show inside the app. Use Open if it stays blank.";
          hint.hidden = false;
        }
        break;
      }
      default:
        body.innerHTML = `<pre>This file type has no preview. Use Open to download it.\n\n${esc(a.source)}</pre>`;
    }
    this.renderComments(a);
    this.renderSpeak();
    $("viewer").hidden = false;
  }

  close(): void {
    if (this.open !== null) this.host.send({ type: "focus", n: null, commenting: false });
    this.open = null;
    this.speaking = false;
    $("v-body").innerHTML = ""; // stops video and audio
    $("viewer").hidden = true;
  }

  private renderComments(a: Artifact): void {
    const ol = $("v-comments");
    ol.innerHTML = a.comments.length
      ? a.comments.map((c) => `<li><small>${esc(c.by)} &middot; ${ago(c.at)}</small>${esc(c.text)}</li>`).join("")
      : '<li class="none">No comments yet. Type one, or tap Speak and say it.</li>';
  }

  private renderSpeak(): void {
    const b = $("v-speak");
    b.dataset.active = String(this.speaking);
    b.textContent = this.speaking ? "Listening for your comment... (tap to cancel)" : "Speak a comment";
  }
}
