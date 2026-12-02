// Builds everything the Worker serves into ./public:
//   public/g2/        the glasses + phone app
//   public/agent.tgz  the computer agent (one bundled file + helpers, no npm install needed)
//   public/install.sh the one-line installer
import { build } from 'esbuild';
import { execFileSync } from 'node:child_process';
import { cpSync, mkdirSync, rmSync, chmodSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const glasses = resolve(here, '../glasses');
const pub = resolve(here, 'public');
mkdirSync(pub, { recursive: true });

// 1. the app
execFileSync(process.execPath, [resolve(glasses, 'g2/build.mjs'), '--out', resolve(pub, 'g2')], { stdio: 'inherit' });

// 2. the agent
const stage = resolve(here, '.agent-stage');
rmSync(stage, { recursive: true, force: true });
mkdirSync(stage, { recursive: true });
await build({
  entryPoints: [resolve(glasses, 'agent.mjs')],
  outfile: resolve(stage, 'agent.mjs'),
  bundle: true,
  platform: 'node',
  target: 'node20',
  format: 'esm',
  external: ['bufferutil', 'utf-8-validate'],
  // ws is CommonJS: give the ESM bundle a require().
  banner: { js: "import { createRequire as __cr } from 'node:module'; const require = __cr(import.meta.url);" },
  logLevel: 'warning',
});
cpSync(resolve(glasses, 'bin'), resolve(stage, 'bin'), { recursive: true });
mkdirSync(resolve(stage, 'zdot'));
for (const f of ['.zshenv', '.zprofile', '.zshrc', '.zlogin']) cpSync(resolve(glasses, 'zdot', f), resolve(stage, 'zdot', f));
cpSync(resolve(glasses, 'cli/evencoder'), resolve(stage, 'evencoder'));
chmodSync(resolve(stage, 'evencoder'), 0o755);
chmodSync(resolve(stage, 'bin/open'), 0o755);
execFileSync('tar', ['-czf', resolve(pub, 'agent.tgz'), '-C', stage, '.'], { env: { ...process.env, COPYFILE_DISABLE: '1' } });
rmSync(stage, { recursive: true, force: true });

// 3. the installer
cpSync(resolve(glasses, 'cli/install.sh'), resolve(pub, 'install.sh'));
writeFileSync(resolve(pub, 'robots.txt'), 'User-agent: *\nDisallow: /\n');
console.log('built public/: g2/, agent.tgz, install.sh');
