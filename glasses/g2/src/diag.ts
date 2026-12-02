// Fire-and-forget diagnostics to the hub (glasses/logs/device.log), so problems that only
// happen on real glasses can be read on the computer instead of off the phone screen.
let base = "";
let token = "";
let sent = 0;
const queue: { t: number; event: string; data?: unknown }[] = [];

export function diagConfig(apiBase: string, deviceToken: string): void {
  base = apiBase;
  token = deviceToken;
  flush();
}

export function diag(event: string, data?: unknown): void {
  if (sent + queue.length >= 400) return; // never let logging become the problem
  queue.push({ t: Date.now(), event, data });
  flush();
}

function flush(): void {
  if (!base || !token || !queue.length) return;
  const items = queue.splice(0);
  sent += items.length;
  try {
    void fetch(`${base}/api/log`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ items }),
      keepalive: true,
    }).catch(() => {});
  } catch {
    /* ignore */
  }
}
