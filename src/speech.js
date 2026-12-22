// Text-to-speech (suara) lewat kenari.id: POST /v1/audio/speech (kompatibel OpenAI).
// Alur sama dengan gambar: estimasi biaya, penjaga budget + persetujuan Owner, buku biaya bersama (ledger.jsonl),
// simpan sementara (retensi sama dengan gambar, bisa ditandai simpan), tautan publik bertanda tangan.
import { mkdir, readFile, writeFile, rename, rm, appendFile, readdir, stat } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join, basename } from 'node:path';
import { randomUUID } from 'node:crypto';
import { config } from './config.js';
import { getApiKey } from './secrets.js';
import { KenariError } from './kenari.js';
import { ApprovalRequired } from './service.js';
import * as settings from './settings.js';
import * as store from './store.js';
import * as styles from './styles.js';
import * as voices from './voices.js';
import * as log from './log.js';

export const DEFAULT_TTS_MODEL = process.env.DEFAULT_TTS_MODEL || 'gemini-3-8-flash-lite-tts';
const PREFERRED_VOICE = 'Kore';

const audioDir = () => join(config.dataDir, 'audio');
const indexFile = () => join(config.dataDir, 'audio.json');
const ledgerFile = () => join(config.dataDir, 'ledger.jsonl');
const EXT = { 'audio/wav': 'wav', 'audio/mpeg': 'mp3', 'audio/ogg': 'ogg', 'audio/aac': 'aac', 'audio/flac': 'flac', 'audio/opus': 'opus' };
const MIME_BY_FORMAT = { wav: 'audio/wav', mp3: 'audio/mpeg', opus: 'audio/ogg', aac: 'audio/aac', flac: 'audio/flac', ogg: 'audio/ogg' };

function authHeaders() {
  const key = getApiKey();
  if (!key) throw new KenariError('API key kenari belum diisi. Isi di Dashboard > Konfigurasi.', { code: 'no_api_key' });
  return { Authorization: `Bearer ${key}` };
}

// Server kenari bisa mengirim spasi (keepalive) sebelum JSON, dan error bisa datang dengan status 200.
function parseJsonText(text, status) {
  const t = text.trim();
  try {
    return t ? JSON.parse(t) : {};
  } catch {
    throw new KenariError(`Respons bukan JSON (HTTP ${status}): ${t.slice(0, 200)}`, { status });
  }
}
function throwIfError(body, res) {
  const err = body?.error;
  if (!res.ok || err) {
    const msg = typeof err === 'string' ? err : err?.message || `HTTP ${res.status}`;
    throw new KenariError(msg, { status: res.status, code: err?.code });
  }
}

export function detectAudioMime(buf, format) {
  if (buf.length > 12 && buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WAVE') return 'audio/wav';
  if (buf.length > 4 && buf.toString('ascii', 0, 4) === 'OggS') return 'audio/ogg';
  if (buf.length > 4 && buf.toString('ascii', 0, 4) === 'fLaC') return 'audio/flac';
  if (buf.length > 3 && (buf.toString('ascii', 0, 3) === 'ID3' || (buf[0] === 0xff && (buf[1] & 0xe0) === 0xe0))) return 'audio/mpeg';
  return MIME_BY_FORMAT[format] || 'audio/mpeg';
}

// Durasi WAV (detik) dari header; format lain: null.
export function wavSeconds(buf) {
  if (buf.length < 44 || buf.toString('ascii', 0, 4) !== 'RIFF') return null;
  let off = 12, byteRate = 0;
  while (off + 8 <= buf.length) {
    const id = buf.toString('ascii', off, off + 4);
    let size = buf.readUInt32LE(off + 4);
    if (id === 'fmt ') byteRate = buf.readUInt32LE(off + 16);
    if (id === 'data') {
      if (size === 0xffffffff || off + 8 + size > buf.length) size = buf.length - off - 8;
      return byteRate ? Math.round((size / byteRate) * 100) / 100 : null;
    }
    off += 8 + size + (size % 2);
  }
  return null;
}

async function parseAudio(res, format) {
  const ct = (res.headers.get('content-type') || '').toLowerCase();
  const buf = Buffer.from(await res.arrayBuffer());
  // Error kenari bisa datang berstatus 200 tanpa content-type (diawali spasi keepalive): intip byte pertama, audio tidak pernah diawali '{'.
  const looksJson = buf.toString('utf8', 0, 64).trimStart().startsWith('{');
  if (res.ok && buf.length > 44 && !looksJson && !ct.includes('json') && !ct.startsWith('text/')) {
    return { buffer: buf, mime: detectAudioMime(buf, format) };
  }
  const body = parseJsonText(buf.toString('utf8'), res.status);
  throwIfError(body, res);
  const b64 = body.audio || body.b64_json || body.data?.[0]?.b64_json || body.data?.[0]?.audio;
  if (!b64) throw new KenariError('Kenari tidak mengembalikan audio');
  const out = Buffer.from(b64, 'base64');
  return { buffer: out, mime: detectAudioMime(out, format) };
}

async function callSpeech({ model, input, voice, format }) {
  const payload = { model, input, response_format: format };
  if (voice) payload.voice = voice;
  const res = await fetch(`${config.kenariBaseUrl}/audio/speech`, {
    method: 'POST',
    headers: { ...authHeaders(), 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(config.requestTimeoutMs),
  });
  return parseAudio(res, format);
}

let modelCache = { at: 0, models: [] };

// Harga di /v1/models berupa micro-IDR per 1.000 karakter. Hanya model dengan endpoint "audio_speech".
// Harga tidak terbaca = null -> diperlakukan butuh persetujuan Owner.
function priceOf(m) {
  if (m.pricing?.free) return 0;
  const line = (m.pricing_lines || []).find((l) => l.endpoint === 'audio_speech');
  if (line && typeof line.micro_idr === 'number' && /1k_?chars/i.test(String(line.unit))) return line.micro_idr / 1_000_000;
  return null;
}

export async function listSpeechModels({ force = false } = {}) {
  if (!force && Date.now() - modelCache.at < 10 * 60 * 1000 && modelCache.models.length) return modelCache.models;
  const res = await fetch(`${config.kenariBaseUrl}/models`, { signal: AbortSignal.timeout(30000) });
  const body = parseJsonText(await res.text(), res.status);
  throwIfError(body, res);
  const models = (body.data || [])
    .filter((m) => Array.isArray(m.endpoints) && m.endpoints.includes('audio_speech'))
    .map((m) => ({
      id: m.id,
      name: m.name || m.id,
      pricePer1kCharsIdr: priceOf(m),
      voices: (Array.isArray(m.voices) ? m.voices : []).map((v) => (typeof v === 'string' ? v : v?.id || v?.name)).filter(Boolean),
      formats: Array.isArray(m.formats) ? m.formats : [],
      maxInputChars: Number(m.max_input_chars) || null,
    }));
  modelCache = { at: Date.now(), models };
  return models;
}

const remain = (limit, spent) => (limit > 0 ? Math.max(0, limit - spent) : null);
const charCount = (text) => [...String(text || '')].length;

// Gabungkan karakter suara (preset) dengan isian langsung; isian langsung selalu menang.
function applyPreset({ preset, model, voice, instruction, client }) {
  client = styles.normClient(client);
  const p = preset ? voices.resolve(preset, client) : null;
  if (p) {
    client ||= p.client;
    if (!model || model === p.model) {
      model = p.model;
      voice ||= p.voice || undefined;
    }
    instruction ??= p.instruction;
  }
  return { model: model || DEFAULT_TTS_MODEL, voice, instruction: voices.cleanInstruction(instruction), client, presetName: p?.name || null };
}
// kenari tidak punya field instruksi: arahan cara baca ditulis di depan teks (ikut dihitung biayanya).
const withInstruction = (instruction, text) => (instruction && text ? `${instruction}: ${text}` : text);

export async function estimateSpeech(args) {
  const st = await settings.get();
  const { model, instruction, client } = applyPreset(args);
  const { text = '', chars } = args;
  const m = (await listSpeechModels()).find((x) => x.id === model);
  if (!m) throw new Error(`Model suara "${model}" tidak ditemukan. Pakai list_speech_models untuk melihat daftar.`);
  const extra = instruction ? charCount(instruction) + 2 : 0;
  const n = chars !== undefined && chars !== '' ? Math.max(0, Math.floor(Number(chars) || 0)) + extra : charCount(withInstruction(instruction, String(text || '').trim()));
  const totalIdr = m.pricePer1kCharsIdr === null ? null : Math.ceil((m.pricePer1kCharsIdr * n) / 1000);
  const u = await store.usage();
  const cl = client;
  const cu = cl ? await store.usage(cl) : null;
  return {
    client: cl || null,
    spentClientTodayIdr: cu?.today ?? null,
    spentClientMonthIdr: cu?.month ?? null,
    clientDailyBudgetIdr: st.clientDailyBudgetIdr,
    clientMonthlyBudgetIdr: st.clientMonthlyBudgetIdr,
    model,
    chars: n,
    maxInputChars: m.maxInputChars,
    pricePer1kCharsIdr: m.pricePer1kCharsIdr,
    totalIdr,
    spentTodayIdr: u.today,
    spentWeekIdr: u.week,
    spentMonthIdr: u.month,
    dailyBudgetIdr: st.dailyBudgetIdr,
    weeklyBudgetIdr: st.weeklyBudgetIdr,
    monthlyBudgetIdr: st.monthlyBudgetIdr,
    remainingTodayIdr: remain(st.dailyBudgetIdr, u.today),
    remainingWeekIdr: remain(st.weeklyBudgetIdr, u.week),
    remainingMonthIdr: remain(st.monthlyBudgetIdr, u.month),
    needsApproval: totalIdr === null || totalIdr > st.approvalThresholdIdr,
    approvalThresholdIdr: st.approvalThresholdIdr,
  };
}

// Penjaga biaya yang sama dengan gambar: batas budget keras + persetujuan Owner untuk biaya di atas ambang.
function guard(est, approved) {
  for (const [label, limit, spent] of [
    ['harian', est.dailyBudgetIdr, est.spentTodayIdr],
    ['mingguan', est.weeklyBudgetIdr, est.spentWeekIdr],
    ['bulanan', est.monthlyBudgetIdr, est.spentMonthIdr],
    ...(est.client ? [
      [`harian klien ${est.client}`, est.clientDailyBudgetIdr, est.spentClientTodayIdr],
      [`bulanan klien ${est.client}`, est.clientMonthlyBudgetIdr, est.spentClientMonthIdr],
    ] : []),
  ]) {
    if (limit > 0 && est.totalIdr !== null && est.totalIdr > 0 && spent + est.totalIdr > limit) {
      throw new ApprovalRequired(
        `Batas budget ${label} Rp${limit} terlampaui (terpakai Rp${spent}, permintaan ini Rp${est.totalIdr}). Owner dapat menaikkannya di Dashboard > Batas Biaya.`,
        est,
      );
    }
  }
  if (est.needsApproval && !approved) {
    throw new ApprovalRequired(
      `Biaya ${est.totalIdr === null ? 'tidak diketahui' : 'Rp' + est.totalIdr} melewati ambang persetujuan Rp${est.approvalThresholdIdr}. Minta persetujuan Owner (Aditya), lalu ulangi dengan approved=true.`,
      est,
    );
  }
}

// ---- Penyimpanan (data/audio + data/audio.json), tulis diserialisasi ----
let chain = Promise.resolve();
const locked = (fn) => (chain = chain.then(fn, fn));

async function readIndex() {
  if (!existsSync(indexFile())) return [];
  return JSON.parse(await readFile(indexFile(), 'utf8'));
}
async function writeIndex(entries) {
  const tmp = indexFile() + '.tmp';
  await writeFile(tmp, JSON.stringify(entries, null, 2));
  await rename(tmp, indexFile());
}

export const audioPath = (file) => join(audioDir(), basename(file)); // basename mencegah path traversal

function saveAudio({ audio, meta }) {
  return locked(async () => {
    await mkdir(audioDir(), { recursive: true });
    const entries = await readIndex();
    const date = store.wibDate();
    const role = store.slugify(meta.role || 'Alya', 20);
    const title = store.slugify(meta.title || meta.text.slice(0, 40));
    const prefix = `${date}_${role}_${title}`;
    let version = 1;
    while (entries.some((e) => e.file.startsWith(`${prefix}_v${version}.`))) version++;
    const file = `${prefix}_v${version}.${EXT[audio.mime] || 'mp3'}`;
    await writeFile(audioPath(file), audio.buffer);
    const entry = {
      id: randomUUID().slice(0, 8),
      file,
      mime: audio.mime,
      createdAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + config.retentionDays * 86400000).toISOString(),
      date,
      kind: 'speech',
      model: meta.model,
      voice: meta.voice || null,
      format: meta.format,
      text: meta.text,
      chars: meta.chars ?? charCount(meta.text),
      preset: meta.preset || null,
      instruction: meta.instruction || null,
      durationSec: audio.mime === 'audio/wav' ? wavSeconds(audio.buffer) : null,
      title: meta.title || null,
      source: meta.source || 'web',
      client: meta.client || '',
      keep: Boolean(meta.keep),
      costIdr: meta.costIdr,
      batch: `${prefix}_v${version}`,
    };
    entries.push(entry);
    await writeIndex(entries);
    // Buku biaya bersama dengan gambar, jadi batas harian/mingguan/bulanan menghitung suara juga.
    if (meta.costIdr > 0) await appendFile(ledgerFile(), JSON.stringify({ at: entry.createdAt, date, costIdr: meta.costIdr, model: meta.model, batch: entry.batch, client: meta.client || '' }) + '\n');
    return store.withExpiry(entry);
  });
}

export async function generateSpeech({ text, preset, instruction, model, voice, format, title, role, client = '', keep = false, approved = false, source = 'web' }) {
  text = String(text || '').trim();
  if (!text) {
    const e = new Error('text wajib diisi');
    e.status = 400;
    throw e;
  }
  let presetName;
  ({ model, voice, instruction, client, presetName } = applyPreset({ preset, model, voice, instruction, client }));
  const input = withInstruction(instruction, text);
  const est = await estimateSpeech({ text, instruction, model, client });
  const m = (await listSpeechModels()).find((x) => x.id === model);
  if (m.maxInputChars && est.chars > m.maxInputChars) {
    const e = new Error(`Teks terlalu panjang: ${est.chars} karakter, maksimal ${m.maxInputChars} untuk ${model}. Pecah per kalimat atau per adegan.`);
    e.status = 400;
    throw e;
  }
  if (voice && m.voices.length && !m.voices.includes(voice)) {
    const e = new Error(`Suara "${voice}" tidak ada di ${model}. Pilihan: ${m.voices.join(', ')}`);
    e.status = 400;
    throw e;
  }
  voice ||= m.voices.length ? (m.voices.includes(PREFERRED_VOICE) ? PREFERRED_VOICE : m.voices[0]) : undefined;
  format ||= m.formats.includes('mp3') || !m.formats.length ? 'mp3' : m.formats[0];
  if (m.formats.length && !m.formats.includes(format)) {
    const e = new Error(`Format "${format}" tidak didukung ${model}. Pilihan: ${m.formats.join(', ')}`);
    e.status = 400;
    throw e;
  }
  guard(est, approved);
  const t0 = Date.now();
  let audio;
  try {
    audio = await callSpeech({ model, input, voice, format });
  } catch (e) {
    try { log.record({ kind: 'speech', source, model, status: 'error', ms: Date.now() - t0, code: e.code, httpStatus: e.status, message: e.message }); } catch { /* log best-effort */ }
    throw e; // gagal dari kenari tidak dicatat sebagai biaya
  }
  try { log.record({ kind: 'speech', source, model, status: 'ok', ms: Date.now() - t0, chars: est.chars }); } catch { /* log best-effort */ }
  const costIdr = est.totalIdr ?? 0;
  const entry = await saveAudio({ audio, meta: { text, model, voice, format, title, role, source, client, keep, costIdr, chars: est.chars, preset: presetName, instruction } });
  return { audio: entry, costIdr, estimate: est };
}

// ---- Baca, daftar, tanda simpan, retensi ----
export async function getAudio(id) {
  const e = (await readIndex()).find((x) => x.id === id);
  if (!e || store.isExpired(e)) return null;
  return store.withExpiry(e);
}

export async function listAudio({ limit = 20, query, client } = {}) {
  let entries = (await readIndex()).filter((e) => !store.isExpired(e)).map(store.withExpiry).reverse();
  if (client !== undefined) entries = entries.filter((e) => String(e.client || '').trim().toLowerCase() === String(client || '').trim().toLowerCase());
  if (query) {
    const q = query.toLowerCase();
    entries = entries.filter((e) => `${e.title} ${e.text} ${e.file}`.toLowerCase().includes(q));
  }
  return entries.slice(0, limit);
}

export function setKeepAudio(id, keep) {
  return locked(async () => {
    const entries = await readIndex();
    const e = entries.find((x) => x.id === id);
    if (!e || store.isExpired(e)) return null;
    e.keep = Boolean(keep);
    if (!e.keep) e.expiresAt = new Date(Date.now() + config.retentionDays * 86400000).toISOString();
    await writeIndex(entries);
    return store.withExpiry(e);
  });
}

export function sweepAudio({ now = Date.now() } = {}) {
  return locked(async () => {
    if (!existsSync(indexFile())) return { deleted: 0 };
    const entries = await readIndex();
    const live = [], gone = [];
    for (const e of entries) (store.isExpired(e, now) ? gone : live).push(e);
    for (const e of gone) await rm(audioPath(e.file), { force: true });
    if (gone.length) {
      await writeIndex(live);
      await appendFile(join(config.dataDir, 'deleted.log'), gone.map((e) => JSON.stringify({ id: e.id, file: e.file, kind: 'speech', createdAt: e.createdAt, deletedAt: new Date(now).toISOString() })).join('\n') + '\n');
    }
    return { deleted: gone.length };
  });
}

export function startSweeper(intervalMs = 3600000) {
  const run = () => sweepAudio().then((r) => r.deleted && console.log(`Retensi: ${r.deleted} audio dihapus permanen`)).catch((e) => console.error('sweep audio gagal', e.message));
  run();
  const t = setInterval(run, intervalMs);
  t.unref();
  return t;
}
