import { config } from './config.js';
import { getApiKey } from './secrets.js';

export class KenariError extends Error {
  constructor(message, { status, code } = {}) {
    super(message);
    this.name = 'KenariError';
    this.status = status;
    this.code = code;
  }
}

function authHeaders(key = getApiKey()) {
  if (!key) throw new KenariError('API key kenari belum diisi. Isi di Dashboard > Konfigurasi.', { code: 'no_api_key' });
  return { Authorization: `Bearer ${key}` };
}

// Server kenari bisa mengirim spasi (keepalive) sebelum JSON, dan error bisa datang dengan status 200.
async function readJson(res, { lenient = false } = {}) {
  return parseJson((await res.text()).trim(), res, { lenient });
}

// lenient: body job yang punya `status` (mis. failed + error) dikembalikan apa adanya, bukan dilempar sebagai galat HTTP.
function parseJson(text, res, { lenient = false } = {}) {
  let body;
  try {
    body = text ? JSON.parse(text) : {};
  } catch {
    throw new KenariError(`Respons bukan JSON (HTTP ${res.status}): ${text.slice(0, 200)}`, { status: res.status });
  }
  const err = body.error;
  if (lenient && res.ok && typeof body.status === 'string') return body;
  if (!res.ok || err) {
    const msg = typeof err === 'string' ? err : err?.message || `HTTP ${res.status}`;
    throw new KenariError(msg, { status: res.status, code: err?.code });
  }
  return body;
}

export function detectMime(buf) {
  if (buf.length > 8 && buf[0] === 0x89 && buf[1] === 0x50) return 'image/png';
  if (buf.length > 3 && buf[0] === 0xff && buf[1] === 0xd8) return 'image/jpeg';
  if (buf.length > 12 && buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') return 'image/webp';
  return 'image/png';
}

async function toBuffer(item) {
  if (item.b64_json) return Buffer.from(item.b64_json, 'base64');
  if (item.url?.startsWith('data:')) return Buffer.from(item.url.slice(item.url.indexOf(',') + 1), 'base64');
  if (item.url) {
    const r = await fetch(item.url, { signal: AbortSignal.timeout(60000) });
    if (!r.ok) throw new KenariError(`Gagal mengunduh gambar (HTTP ${r.status})`);
    return Buffer.from(await r.arrayBuffer());
  }
  throw new KenariError('Item gambar kosong dari kenari');
}

async function parseImages(body) {
  const data = body.data || [];
  if (!data.length) throw new KenariError('Kenari tidak mengembalikan gambar');
  return Promise.all(
    data.map(async (item) => {
      const buffer = await toBuffer(item);
      return { buffer, mime: detectMime(buffer), revisedPrompt: item.revised_prompt };
    }),
  );
}

export async function generate({ model, prompt, n = 1, size, background }) {
  const payload = { model, prompt, n, response_format: 'b64_json' };
  if (size) payload.size = size;
  if (background) payload.background = background;
  const res = await fetch(`${config.kenariBaseUrl}/images/generations`, {
    method: 'POST',
    headers: { ...authHeaders(), 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(config.requestTimeoutMs),
  });
  return parseImages(await readJson(res));
}

export async function edit({ model, prompt, images, mask, n = 1, size, quality }) {
  const form = new FormData();
  form.set('model', model);
  form.set('prompt', prompt);
  form.set('n', String(n));
  form.set('response_format', 'b64_json');
  if (size) form.set('size', size);
  if (quality) form.set('quality', quality);
  images.forEach((img, i) => form.append('image', new Blob([img.buffer], { type: img.mime }), `source-${i}.${img.mime.split('/')[1]}`));
  if (mask) form.set('mask', new Blob([mask.buffer], { type: 'image/png' }), 'mask.png');
  const res = await fetch(`${config.kenariBaseUrl}/images/edits`, {
    method: 'POST',
    headers: authHeaders(),
    body: form,
    signal: AbortSignal.timeout(config.requestTimeoutMs),
  });
  return parseImages(await readJson(res));
}

let modelCache = { at: 0, body: null };

async function fetchModelList({ force = false } = {}) {
  if (!force && Date.now() - modelCache.at < 10 * 60 * 1000 && modelCache.body) return modelCache.body;
  const res = await fetch(`${config.kenariBaseUrl}/models`, { signal: AbortSignal.timeout(30000) });
  const body = await readJson(res);
  modelCache = { at: Date.now(), body: body.data || [] };
  return modelCache.body;
}

// Harga di /v1/models berupa micro-IDR (1.000.000 = Rp1). Hanya model dengan endpoint "images".
export async function listImageModels({ force = false } = {}) {
  const models = (await fetchModelList({ force }))
    .filter((m) => Array.isArray(m.endpoints) && m.endpoints.includes('images'))
    .map((m) => ({ id: m.id, name: m.name || m.id, pricePerImageIdr: extractPrice(m), input: m.modalities?.input || [] }));
  return models;
}

function extractPrice(m) {
  if (m.pricing?.free) return 0;
  const line = (m.pricing_lines || []).find((l) => l.unit === 'image' && l.endpoint === 'images');
  if (line && typeof line.micro_idr === 'number') return line.micro_idr / 1_000_000;
  return null; // harga tidak diketahui -> diperlakukan butuh persetujuan
}

// ---- Suara dan video ----
// Satuan harga dinormalisasi ke: per_1k_chars | per_char | per_second | per_minute | per_request.
// Satuan yang tidak dikenali -> null (biaya tidak diketahui, selalu butuh persetujuan Owner).
export function normUnit(unit) {
  const u = String(unit || '').toLowerCase();
  if (/1k|kchar|1000/.test(u) && /char|karakter/.test(u)) return 'per_1k_chars';
  if (/char|karakter/.test(u)) return 'per_char';
  if (/min/.test(u)) return 'per_minute';
  if (/sec|detik/.test(u)) return 'per_second';
  if (/request|call|audio|video|generation|clip/.test(u)) return 'per_request';
  return null;
}

function mediaPrice(m, endpoints) {
  if (m.pricing?.free) return { free: true, unit: 'per_request', idr: 0 };
  const line = (m.pricing_lines || []).find((l) => endpoints.includes(l.endpoint) && typeof l.micro_idr === 'number');
  const unit = line && normUnit(line.unit);
  if (!line || !unit) return null;
  return { free: false, unit, idr: line.micro_idr / 1_000_000 };
}

/** kind: 'speech' | 'video'. Dipilih dari `endpoints` model di /v1/models (nama endpoint diatur lewat env). */
export async function listMediaModels(kind, { force = false } = {}) {
  const endpoints = kind === 'video' ? config.videoEndpoints : config.speechEndpoints;
  return (await fetchModelList({ force }))
    .filter((m) => Array.isArray(m.endpoints) && m.endpoints.some((e) => endpoints.includes(e)))
    .map((m) => ({ id: m.id, name: m.name || m.id, price: mediaPrice(m, endpoints), input: m.modalities?.input || [], voices: Array.isArray(m.voices) ? m.voices : [] }));
}

export function detectAudioMime(buf) {
  if (buf.length > 12 && buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WAVE') return 'audio/wav';
  if (buf.length > 4 && buf.toString('ascii', 0, 4) === 'OggS') return 'audio/ogg';
  if (buf.length > 4 && buf.toString('ascii', 0, 4) === 'fLaC') return 'audio/flac';
  if (buf.length > 3 && (buf.toString('ascii', 0, 3) === 'ID3' || (buf[0] === 0xff && (buf[1] & 0xe0) === 0xe0))) return 'audio/mpeg';
  return null;
}

export function detectVideoMime(buf) {
  if (buf.length > 12 && buf.toString('ascii', 4, 8) === 'ftyp') return 'video/mp4';
  if (buf.length > 4 && buf[0] === 0x1a && buf[1] === 0x45 && buf[2] === 0xdf && buf[3] === 0xa3) return 'video/webm';
  return null;
}

const FORMAT_MIME = { mp3: 'audio/mpeg', wav: 'audio/wav', opus: 'audio/ogg', aac: 'audio/aac', flac: 'audio/flac' };

/** TTS kompatibel OpenAI: POST {base}/audio/speech. Balasan bisa audio biner, atau JSON (b64_json / url / error berstatus 200). */
export async function speech({ model, input, voice, format = 'mp3', speed, instructions }) {
  const payload = { model, input, response_format: format };
  if (voice) payload.voice = voice;
  if (speed) payload.speed = speed;
  if (instructions) payload.instructions = instructions;
  const res = await fetch(`${config.kenariBaseUrl}${config.kenariSpeechPath}`, {
    method: 'POST',
    headers: { ...authHeaders(), 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(config.requestTimeoutMs),
  });
  const ct = res.headers.get('content-type') || '';
  const raw = Buffer.from(await res.arrayBuffer());
  // Error bisa datang dengan status 200 dan tanpa content-type JSON: kenali dari isi (diawali "{" dan bukan audio).
  const looksJson = !detectAudioMime(raw) && raw.toString('utf8', 0, Math.min(raw.length, 32)).trimStart().startsWith('{');
  let buffer;
  if (/json/i.test(ct) || !res.ok || looksJson) {
    const body = parseJson(raw.toString('utf8').trim(), res); // melempar KenariError jika error
    const item = body.data?.[0] || body;
    const b64 = item.b64_json || item.audio || item.audio_base64;
    if (b64) buffer = Buffer.from(b64, 'base64');
    else if (item.url) buffer = await download(item.url);
    else throw new KenariError('Kenari tidak mengembalikan audio');
  } else {
    buffer = raw;
  }
  if (!buffer.length) throw new KenariError('Audio dari kenari kosong');
  return [{ buffer, mime: detectAudioMime(buffer) || res.headers.get('content-type')?.split(';')[0] || FORMAT_MIME[format] || 'audio/mpeg' }];
}

async function download(url) {
  if (url.startsWith('data:')) return Buffer.from(url.slice(url.indexOf(',') + 1), 'base64');
  const r = await fetch(url, { signal: AbortSignal.timeout(300000) });
  if (!r.ok) throw new KenariError(`Gagal mengunduh media (HTTP ${r.status})`);
  return Buffer.from(await r.arrayBuffer());
}

// Status job dari provider -> 'running' | 'done' | 'failed'.
export function normJobStatus(s) {
  const v = String(s || '').toLowerCase();
  if (/^(completed|complete|succeeded|success|done|finished)$/.test(v)) return 'done';
  if (/^(failed|error|cancelled|canceled|rejected|expired)$/.test(v)) return 'failed';
  return 'running';
}

function jobFrom(body) {
  const item = body.data?.[0] && !body.id ? body.data[0] : body;
  return {
    providerId: item.id || item.job_id || item.task_id || body.id,
    status: normJobStatus(item.status ?? body.status ?? (item.url || item.video_url || item.b64_json ? 'done' : 'running')),
    url: item.video_url || item.url || item.output?.url || item.result?.url || null,
    b64: item.b64_json || null,
    error: item.error?.message || (typeof item.error === 'string' ? item.error : null) || item.failure_reason || null,
  };
}

/** Buat job video (asinkron). Mengembalikan { providerId, status, ... }. */
export async function createVideo({ model, prompt, seconds, size, image }) {
  const payload = { model, prompt };
  if (seconds) payload.seconds = seconds;
  if (size) payload.size = size;
  if (image) payload.image = image; // data URI untuk image-to-video
  const res = await fetch(`${config.kenariBaseUrl}${config.kenariVideoPath}`, {
    method: 'POST',
    headers: { ...authHeaders(), 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(config.requestTimeoutMs),
  });
  const job = jobFrom(await readJson(res));
  if (!job.providerId) throw new KenariError('Kenari tidak mengembalikan id job video');
  return job;
}

/** Cek status job. Jika selesai, `media` berisi { buffer, mime } hasil unduhan. */
export async function getVideo(providerId) {
  const res = await fetch(`${config.kenariBaseUrl}${config.kenariVideoPath}/${encodeURIComponent(providerId)}`, {
    headers: authHeaders(),
    signal: AbortSignal.timeout(60000),
  });
  const job = jobFrom(await readJson(res, { lenient: true }));
  if (job.status === 'done') {
    const buffer = job.b64 ? Buffer.from(job.b64, 'base64') : job.url ? await download(job.url) : null;
    if (!buffer?.length) throw new KenariError('Job video selesai tetapi tidak ada file video');
    job.media = { buffer, mime: detectVideoMime(buffer) || 'video/mp4' };
  }
  return job;
}

// Tes key tanpa biaya lewat GET /v1/account/balance (micro-IDR). Key terbatas/bersama ditolak endpoint ini (403)
// tapi tetap sah untuk generate, jadi dilaporkan sebagai 'restricted'.
export async function checkKey(key = getApiKey()) {
  if (!key) return { state: 'none', message: 'API key belum diisi.' };
  try {
    const res = await fetch(`${config.kenariBaseUrl}/account/balance`, { headers: authHeaders(key), signal: AbortSignal.timeout(20000) });
    const b = await readJson(res);
    return {
      state: 'valid',
      balanceIdr: (b.balance_micro_idr ?? 0) / 1_000_000,
      availableIdr: (b.available_micro_idr ?? 0) / 1_000_000,
      message: 'Koneksi berhasil.',
    };
  } catch (e) {
    if (e instanceof KenariError) {
      if (/restricted_key|shared_key/.test(`${e.code} ${e.message}`)) {
        return { state: 'restricted', message: 'Key sah, tetapi key terbatas/bersama tidak boleh membaca saldo. Generate tetap bisa dipakai.' };
      }
      if (e.status === 401) return { state: 'invalid', message: 'Key ditolak kenari (salah atau sudah dicabut).' };
      return { state: 'error', message: e.message };
    }
    return { state: 'error', message: `Tidak bisa menghubungi kenari: ${e.message}` };
  }
}
