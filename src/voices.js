// "Karakter Suara": preset suara yang disimpan (model + suara + arahan cara baca), per klien, di data/studio.db.
// kenari.id tidak punya cloning suara; karakter = gabungan suara bawaan model dan arahan yang ditulis di depan teks.
import { mkdirSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { config } from './config.js';
import { normClient } from './styles.js';

const MAX_PRESETS = 150, MAX_INSTRUCTION = 500;
const bad = (msg, status = 400) => Object.assign(new Error(msg), { status });

export const STARTER_PRESETS = [
  ['Santai Ngobrol', 'Orus', 'Bacakan santai dan tenang seperti bapak muda Jogja bercerita sambil bekerja, jeda wajar, hangat, sedikit geli, jangan seperti penyiar'],
  ['Hangat Reflektif', 'Orus', 'Bacakan pelan dan hangat seperti obrolan pagi sambil ngopi, jeda agak panjang, nada turun lembut di akhir kalimat'],
  ['Humor Kalem', 'Orus', 'Bacakan datar dan kering dengan humor kalem, beri jeda sejenak sebelum punchline, tanpa tertawa dan tidak berlebihan'],
  ['Edukasi Per Langkah', 'Orus', 'Bacakan jelas dan stabil seperti teman yang menunjukkan langkah demi langkah, angka penting sedikit ditekan, jangan seperti guru'],
  ['Lirih Slow Living', 'Orus', 'Bacakan dekat dan lirih, intonasi minim, jeda lapang, seperti berbisik santai di pagi hari'],
];

let cached;
function db() {
  const path = join(config.dataDir, 'studio.db');
  if (cached?.path === path) return cached.db;
  mkdirSync(config.dataDir, { recursive: true });
  const d = new DatabaseSync(path);
  d.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA busy_timeout = 5000;
    CREATE TABLE IF NOT EXISTS voice_presets (
      id TEXT PRIMARY KEY, client TEXT NOT NULL DEFAULT '', name TEXT NOT NULL, model TEXT NOT NULL, voice TEXT NOT NULL DEFAULT '',
      instruction TEXT NOT NULL DEFAULT '', notes TEXT NOT NULL DEFAULT '', is_default INTEGER NOT NULL DEFAULT 0,
      sample_audio_id TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL, updated_at TEXT NOT NULL, updated_by TEXT NOT NULL DEFAULT 'web', deleted_at TEXT
    );
    CREATE UNIQUE INDEX IF NOT EXISTS voice_name_client_live ON voice_presets (lower(client), lower(name)) WHERE deleted_at IS NULL;
  `);
  cached = { path, db: d };
  return d;
}

const now = () => new Date().toISOString();
const toPreset = (r) => ({ id: r.id, client: r.client, name: r.name, model: r.model, voice: r.voice, instruction: r.instruction, notes: r.notes, isDefault: Boolean(r.is_default), sampleAudioId: r.sample_audio_id || null, updatedAt: r.updated_at, updatedBy: r.updated_by });
const sameClient = (a, b) => normClient(a).toLowerCase() === normClient(b).toLowerCase();
const row = (id) => db().prepare('SELECT * FROM voice_presets WHERE id = ? AND deleted_at IS NULL').get(id);

// list() = semua; list('') = milik Teman Seller; list('Toko A') = milik klien itu.
export function list(client) {
  const all = db().prepare('SELECT * FROM voice_presets WHERE deleted_at IS NULL ORDER BY client, is_default DESC, rowid').all().map(toPreset);
  return client === undefined ? all : all.filter((p) => sameClient(p.client, client));
}
export const clients = () => [...new Set(list().map((p) => p.client).filter(Boolean))];

// Cari lewat id, atau nama dalam lingkup klien. Karakter suara satu klien tidak boleh dipakai untuk klien lain.
export function resolve(ref, client = '') {
  const r = String(ref || '').trim();
  const p = list().find((x) => x.id === r) || list(client).find((x) => x.name.toLowerCase() === r.toLowerCase());
  if (!p) throw bad(`Karakter suara "${r}" tidak ditemukan${client ? ` untuk klien ${client}` : ''}`, 404);
  if (client && !sameClient(p.client, client)) throw bad(`Karakter suara "${p.name}" milik ${p.client || 'Teman Seller'}, tidak bisa dipakai untuk klien ${client}`);
  return p;
}

export function cleanInstruction(v) {
  const t = String(v ?? '').trim().replace(/\s+/g, ' ').replace(/[:\s]+$/, '');
  if (t.length > MAX_INSTRUCTION) throw bad(`Arahan cara baca maksimal ${MAX_INSTRUCTION} karakter`);
  return t;
}

function fields(p) {
  const out = {
    name: String(p.name ?? '').trim(),
    model: String(p.model ?? '').trim(),
    voice: String(p.voice ?? '').trim(),
    instruction: cleanInstruction(p.instruction),
    notes: String(p.notes ?? '').trim(),
  };
  if (!out.name || out.name.length > 60) throw bad('Nama karakter wajib diisi (maksimal 60 karakter)');
  if (!out.model) throw bad('Model suara wajib dipilih');
  if (out.notes.length > 500) throw bad('Catatan maksimal 500 karakter');
  return out;
}

const taken = (name, client, exceptId = '') => list(client).some((p) => p.id !== exceptId && p.name.toLowerCase() === name.toLowerCase());
function onlyDefault(id, client) {
  for (const p of list(client)) db().prepare('UPDATE voice_presets SET is_default = ? WHERE id = ?').run(p.id === id ? 1 : 0, p.id);
}

export function create(input, actor = 'web') {
  const f = fields(input);
  const client = normClient(input.client);
  if (list().length >= MAX_PRESETS) throw bad(`Maksimal ${MAX_PRESETS} karakter suara`);
  if (taken(f.name, client)) throw bad(`Karakter "${f.name}" sudah ada`);
  const id = randomUUID();
  db().prepare('INSERT INTO voice_presets (id, client, name, model, voice, instruction, notes, created_at, updated_at, updated_by) VALUES (?,?,?,?,?,?,?,?,?,?)')
    .run(id, client, f.name, f.model, f.voice, f.instruction, f.notes, now(), now(), actor);
  if (input.isDefault) onlyDefault(id, client);
  return toPreset(row(id));
}

// Klien tidak bisa dipindah setelah dibuat.
export function update(id, input, actor = 'web') {
  const cur = row(id);
  if (!cur) throw bad('Karakter suara tidak ditemukan', 404);
  const f = fields({ ...toPreset(cur), ...input });
  if (taken(f.name, cur.client, id)) throw bad(`Karakter "${f.name}" sudah ada`);
  db().prepare('UPDATE voice_presets SET name=?, model=?, voice=?, instruction=?, notes=?, updated_at=?, updated_by=? WHERE id=?')
    .run(f.name, f.model, f.voice, f.instruction, f.notes, now(), actor, id);
  if (input.isDefault === true) onlyDefault(id, cur.client);
  else if (input.isDefault === false) db().prepare('UPDATE voice_presets SET is_default = 0 WHERE id = ?').run(id);
  return toPreset(row(id));
}

// Hapus lunak: baris tetap ada di database.
export function remove(id, actor = 'web') {
  if (!row(id)) throw bad('Karakter suara tidak ditemukan', 404);
  db().prepare('UPDATE voice_presets SET deleted_at = ?, is_default = 0, updated_by = ? WHERE id = ?').run(now(), actor, id);
}

export function setSample(id, audioId) {
  db().prepare('UPDATE voice_presets SET sample_audio_id = ? WHERE id = ?').run(audioId, id);
  return toPreset(row(id));
}

export function seed(model, actor = 'web') {
  const added = [];
  for (const [name, voice, instruction] of STARTER_PRESETS) {
    if (taken(name, '')) continue;
    create({ name, model, voice, instruction }, actor);
    added.push(name);
  }
  return { added };
}
