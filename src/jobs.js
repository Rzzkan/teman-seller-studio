import { existsSync } from 'node:fs';
import { readFile, writeFile, rename, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { config } from './config.js';

// Job asinkron (video). Disimpan di data/jobs.json supaya tetap ada setelah server restart.
// Status: running -> done | failed. Biaya direservasi di buku biaya saat job dibuat dan dikembalikan jika gagal.
const file = () => join(config.dataDir, 'jobs.json');
const MAX_KEEP = 300;

let chain = Promise.resolve();
const locked = (fn) => (chain = chain.then(fn, fn));

async function read() {
  if (!existsSync(file())) return [];
  try { return JSON.parse(await readFile(file(), 'utf8')); } catch { return []; }
}
async function write(rows) {
  await mkdir(config.dataDir, { recursive: true });
  await writeFile(file() + '.tmp', JSON.stringify(rows.slice(-MAX_KEEP), null, 2));
  await rename(file() + '.tmp', file());
}

export function create(fields) {
  return locked(async () => {
    const rows = await read();
    const now = new Date().toISOString();
    const job = { id: randomUUID().slice(0, 8), kind: 'video', status: 'running', createdAt: now, updatedAt: now, ...fields };
    rows.push(job);
    await write(rows);
    return job;
  });
}

export function update(id, patch) {
  return locked(async () => {
    const rows = await read();
    const job = rows.find((j) => j.id === id);
    if (!job) return null;
    Object.assign(job, patch, { updatedAt: new Date().toISOString() });
    await write(rows);
    return job;
  });
}

export async function get(id) { return (await read()).find((j) => j.id === id) || null; }
export async function list({ status, limit = 50 } = {}) {
  let rows = (await read()).reverse();
  if (status) rows = rows.filter((j) => j.status === status);
  return rows.slice(0, limit);
}
