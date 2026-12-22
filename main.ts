// Sandbox entrypoint (Node 22, stdlib only): copies PREDICTED.json to /output.
// Live trading runs outside the sandbox via node/bot.mjs; no secrets here.
import { copyFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
const BOT_DIR = process.env.MAKEFUN_BOT_DIR ?? '/bot';
const OUTPUT_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
mkdirSync(OUTPUT_DIR, { recursive: true });
copyFileSync(join(BOT_DIR, 'PREDICTED.json'), join(OUTPUT_DIR, 'PREDICTED.json'));
