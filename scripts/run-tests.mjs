#!/usr/bin/env node
import { build } from 'esbuild';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const outFile = path.resolve(process.cwd(), '.wrangler', 'test-bundle.mjs');
fs.mkdirSync(path.dirname(outFile), { recursive: true });

await build({
  entryPoints: ['tests/lumiere.test.ts'],
  outfile: outFile,
  bundle: true,
  format: 'esm',
  platform: 'node',
  target: 'node24',
  packages: 'external',
  plugins: [
    {
      name: 'cloudflare-workers-test-shim',
      setup(b) {
        b.onResolve({ filter: /^cloudflare:workers$/ }, () => ({
          path: 'cloudflare:workers',
          namespace: 'cf-shim',
        }));
        b.onLoad({ filter: /.*/, namespace: 'cf-shim' }, () => ({
          contents: `
            export class DurableObject {
              constructor(ctx, env) {
                this.ctx = ctx;
                this.env = env;
              }
            }
          `,
          loader: 'js',
        }));
      },
    },
  ],
});

const result = spawnSync(process.execPath, ['--test', outFile], {
  stdio: 'inherit',
});
process.exit(result.status ?? 1);
