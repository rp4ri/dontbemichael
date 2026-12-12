#!/usr/bin/env node
/** Compila live.tsx a tools/cyborg-adapter/dist/index.html (reusa buildLab del studio-lab). */
import { buildLab } from '../studio-lab/build.mjs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const here = path.dirname(fileURLToPath(import.meta.url));
const html = await buildLab(path.join(here, 'dist/index.html'), { entry: '../cyborg-adapter/live.tsx', title: 'Cyborg' });
console.log(`cyborg live: dist/index.html (${(html.length / 1048576).toFixed(1)} MB)`);
