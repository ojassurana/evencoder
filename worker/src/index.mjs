// EvenCoder Worker: the one public endpoint of an EvenCoder server.
//
//   /g2/...               the glasses + phone app (static)
//   /install              the one-line installer for a computer (curl ... | bash)
//   /agent.tgz            the computer agent it installs
//   /pair/start|poll      pairing: a computer gets a code, the user enters it in the app
//   /api/ws, /api/...     the app (user token)
//   /device/ws, /device/  each computer's agent (its own device token)
//   /f/<secret>/<path>    files shown on the phone (R2)
//
// Keys (xAI, Exa) and the user token are Worker secrets; computers never hold them.

import { Account } from './account.mjs';
export { Account };

const CORS = {
  'access-control-allow-origin': '*',
  'access-control-allow-headers': 'authorization, content-type',
  'access-control-allow-methods': 'GET, POST, PUT, OPTIONS',
  'access-control-max-age': '86400',
};
const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store', ...CORS } });

function safeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || !a || a.length !== b.length) return false;
  let x = 0;
  for (let i = 0; i < a.length; i++) x |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return x === 0;
}

const MIME = {
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', svg: 'image/svg+xml', avif: 'image/avif',
  pdf: 'application/pdf', mp4: 'video/mp4', mov: 'video/quicktime', m4v: 'video/mp4', webm: 'video/webm',
  mp3: 'audio/mpeg', wav: 'audio/wav', m4a: 'audio/mp4', ogg: 'audio/ogg',
  html: 'text/html; charset=utf-8', htm: 'text/html; charset=utf-8', css: 'text/css; charset=utf-8', js: 'text/javascript; charset=utf-8',
  mjs: 'text/javascript; charset=utf-8', json: 'application/json', woff2: 'font/woff2', woff: 'font/woff', ttf: 'font/ttf', ico: 'image/x-icon', wasm: 'application/wasm',
};

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const p = url.pathname;
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });
    const account = () => env.ACCOUNT.get(env.ACCOUNT.idFromName('owner'));

    if (p === '/' ) return Response.redirect(`${url.origin}/g2/`, 302);
    if (p === '/health') return json({ ok: true, app: 'evencoder' });
    if (p === '/install' || p === '/install.sh') {
      const r = await env.ASSETS.fetch(new Request(`${url.origin}/install.sh`));
      // The installer talks back to whichever address it was fetched from.
      const script = (await r.text()).replaceAll('__EVENCODER_SERVER__', url.origin);
      return new Response(script, { headers: { 'content-type': 'text/x-shellscript; charset=utf-8', 'cache-control': 'no-cache' } });
    }

    // Computers pairing and connecting.
    if (p === '/pair/start' || p === '/pair/poll' || p.startsWith('/device/')) {
      if (p === '/device/summary') return summary(request, env, account);
      return account().fetch(request);
    }

    // Files shown on the phone. The secret in the path is the access check.
    const f = p.match(/^\/f\/([\w-]{16,})\/(.+)$/);
    if (f && (request.method === 'GET' || request.method === 'HEAD')) {
      const key = `a/${f[1]}/${decodeURIComponent(f[2])}`;
      const ranged = request.headers.has('range');
      const obj = await env.FILES.get(key, { ...(ranged ? { range: request.headers } : {}), onlyIf: request.headers });
      if (!obj) return new Response('not found', { status: 404 });
      const headers = new Headers({ ...CORS, 'cache-control': 'private, max-age=300', 'accept-ranges': 'bytes' });
      obj.writeHttpMetadata(headers);
      const ext = key.split('.').pop().toLowerCase();
      if (MIME[ext]) headers.set('content-type', MIME[ext]);
      headers.set('etag', obj.httpEtag);
      if (!('body' in obj)) return new Response(null, { status: 304, headers });
      // ?dl=1: save the file instead of showing it.
      if (url.searchParams.has('dl')) {
        const name = decodeURIComponent(f[2]).split('/').pop().replace(/["\\\r\n]/g, '_');
        headers.set('content-disposition', `attachment; filename="${name}"; filename*=UTF-8''${encodeURIComponent(name)}`);
      }
      if (ranged && obj.range) {
        const { offset = 0, length = obj.size - offset } = obj.range;
        headers.set('content-range', `bytes ${offset}-${offset + length - 1}/${obj.size}`);
        return new Response(obj.body, { status: 206, headers });
      }
      return new Response(obj.body, { headers });
    }

    // The app.
    if (p.startsWith('/api/')) {
      if (p === '/api/ws') {
        const offered = (request.headers.get('sec-websocket-protocol') ?? '').split(',').map((s) => s.trim());
        if (offered[0] !== 'evencoder' || !safeEqual(offered[1], env.USER_TOKEN)) return new Response('unauthorized', { status: 401 });
        return account().fetch(request);
      }
      const token = request.headers.get('authorization')?.replace(/^Bearer /, '') ?? '';
      if (!safeEqual(token, env.USER_TOKEN)) return json({ error: 'unauthorized' }, 401);
      if (p === '/api/voice-token' && request.method === 'POST') return voiceToken(env);
      if (p === '/api/log' && request.method === 'POST') {
        const body = await request.json().catch(() => ({}));
        for (const i of (body.items ?? []).slice(0, 100)) console.log('device', JSON.stringify(i).slice(0, 2000));
        return json({ ok: true });
      }
      return json({ error: 'not found' }, 404);
    }

    if (p === '/g2') return Response.redirect(`${url.origin}/g2/`, 302);
    return env.ASSETS.fetch(request);
  },
};

async function voiceToken(env) {
  if (!env.XAI_API_KEY) return json({ error: 'XAI_API_KEY is not set on the Worker' }, 500);
  const r = await fetch('https://api.x.ai/v1/realtime/client_secrets', {
    method: 'POST',
    headers: { authorization: `Bearer ${env.XAI_API_KEY}`, 'content-type': 'application/json' },
    body: JSON.stringify({ expires_after: { seconds: 300 } }),
  });
  const j = await r.json().catch(() => ({}));
  const token = j.value ?? j.client_secret?.value ?? j.client_secret ?? j.token ?? j.secret;
  if (!r.ok || typeof token !== 'string') return json({ error: `xAI token request failed (${r.status})` }, 502);
  return json({ token, model: 'grok-voice-3.0', url: 'wss://api.x.ai/v1/realtime' });
}

/** One-line "what is going on in this terminal" for a computer's agent (keeps the xAI key here). */
async function summary(request, env, account) {
  // Authenticate through the account (it knows the device tokens).
  const check = await account().fetch(new Request(new URL('/device/whoami', request.url), { headers: { authorization: request.headers.get('authorization') ?? '' } }));
  if (!check.ok) return json({ error: 'unauthorized' }, 401);
  if (!env.XAI_API_KEY) return json({ error: 'no key' }, 500);
  const { text } = await request.json().catch(() => ({}));
  const r = await fetch('https://api.x.ai/v1/chat/completions', {
    method: 'POST',
    headers: { authorization: `Bearer ${env.XAI_API_KEY}`, 'content-type': 'application/json' },
    body: JSON.stringify({
      model: env.TEXT_MODEL || 'grok-4.20-0309-non-reasoning',
      max_tokens: 40,
      temperature: 0,
      messages: [
        { role: 'system', content: 'You label terminal sessions. Given the latest terminal output, reply with ONE line of at most 10 words saying what is going on in it right now (task, state, any error or question waiting). Plain ASCII, no quotes, no trailing period.' },
        { role: 'user', content: String(text ?? '').slice(-3500) },
      ],
    }),
  });
  const j = await r.json().catch(() => ({}));
  return json({ text: String(j.choices?.[0]?.message?.content ?? '').split('\n')[0].trim().slice(0, 90) }, r.ok ? 200 : 502);
}
