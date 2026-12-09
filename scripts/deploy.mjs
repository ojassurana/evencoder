// Deploys the Worker. Optional settings come from the environment or .secrets.env:
//   PUBLIC_HOSTNAME        serve it on your own domain (a zone in your Cloudflare account)
//                          instead of the default *.workers.dev address
//   CLOUDFLARE_ACCOUNT_ID  which account to deploy to, if you have more than one
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
let file = '';
try { file = readFileSync(resolve(root, '.secrets.env'), 'utf8'); } catch { /* optional */ }
const get = (k) => (process.env[k] || file.match(new RegExp(`^${k}=(.+)$`, 'm'))?.[1] || '').trim();

const host = get('PUBLIC_HOSTNAME');
const account = get('CLOUDFLARE_ACCOUNT_ID');
const args = ['wrangler', 'deploy', ...(host ? ['--domain', host] : []), ...process.argv.slice(2)];
const r = spawnSync('npx', args, {
  cwd: root,
  stdio: 'inherit',
  env: { ...process.env, ...(account ? { CLOUDFLARE_ACCOUNT_ID: account } : {}) },
});
process.exit(r.status ?? 1);
