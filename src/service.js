import * as kenari from './kenari.js';
import * as store from './store.js';
import * as settings from './settings.js';
import * as log from './log.js';
import * as styles from './styles.js';
import * as jobs from './jobs.js';
import { config } from './config.js';

const bad = (m) => Object.assign(new Error(m), { status: 400 });

export class ApprovalRequired extends Error {
  constructor(message, details) {
    super(message);
    this.name = 'ApprovalRequired';
    this.details = details;
  }
}

async function priceOf(model) {
  const models = await kenari.listImageModels();
  const m = models.find((x) => x.id === model);
  if (!m) throw new Error(`Model gambar "${model}" tidak ditemukan. Pakai list_image_models untuk melihat daftar.`);
  return m.pricePerImageIdr;
}

export const clampN = (n, max) => Math.min(max, Math.max(1, Math.floor(Number(n) || 1)));
const remain = (limit, spent) => (limit > 0 ? Math.max(0, limit - spent) : null); // null = tanpa batas

// Sisa budget + batas, dipakai bersama oleh estimasi gambar, suara, dan video.
async function budgetInfo(st, client) {
  const u = await store.usage();
  const cl = styles.normClient(client);
  const cu = cl ? await store.usage(cl) : null;
  return {
    client: cl || null,
    spentClientTodayIdr: cu?.today ?? null,
    spentClientMonthIdr: cu?.month ?? null,
    clientDailyBudgetIdr: st.clientDailyBudgetIdr,
    clientMonthlyBudgetIdr: st.clientMonthlyBudgetIdr,
    spentTodayIdr: u.today,
    spentWeekIdr: u.week,
    spentMonthIdr: u.month,
    dailyBudgetIdr: st.dailyBudgetIdr,
    weeklyBudgetIdr: st.weeklyBudgetIdr,
    monthlyBudgetIdr: st.monthlyBudgetIdr,
    remainingTodayIdr: remain(st.dailyBudgetIdr, u.today),
    remainingWeekIdr: remain(st.weeklyBudgetIdr, u.week),
    remainingMonthIdr: remain(st.monthlyBudgetIdr, u.month),
    approvalThresholdIdr: st.approvalThresholdIdr,
  };
}

export async function estimate({ model, n = 1, client = '' }) {
  const st = await settings.get();
  model ||= st.defaultModel;
  const price = await priceOf(model);
  const count = clampN(n, st.maxN);
  const totalIdr = price === null ? null : price * count;
  return {
    ...(await budgetInfo(st, client)),
    kind: 'image',
    model,
    n: count,
    pricePerImageIdr: price,
    totalIdr,
    needsApproval: totalIdr === null || totalIdr > st.approvalThresholdIdr,
  };
}

// Biaya suara/video menurut satuan harga model. Satuan tidak dikenal/harga tidak ada -> null (butuh persetujuan Owner).
export function costFor(price, { chars = 0, seconds = 0 }) {
  if (!price) return null;
  if (price.free) return 0;
  const raw = { per_1k_chars: price.idr * chars / 1000, per_char: price.idr * chars, per_second: price.idr * seconds, per_minute: price.idr * seconds / 60, per_request: price.idr }[price.unit];
  return raw === undefined ? null : Math.ceil(raw);
}

/** Estimasi biaya suara (kind='speech', chars) atau video (kind='video', seconds). Tidak mengeluarkan uang. */
export async function estimateMedia({ kind, model, chars = 0, seconds = 0, client = '' }) {
  const st = await settings.get();
  model ||= kind === 'video' ? st.defaultVideoModel : st.defaultSpeechModel;
  const label = kind === 'video' ? 'video' : 'suara';
  const models = await kenari.listMediaModels(kind);
  if (!model) throw bad(`Model ${label} belum dipilih. Owner memilihnya di Dashboard > Konfigurasi, atau isi parameter model. Model tersedia: ${models.map((m) => m.id).join(', ') || '(kenari belum menampilkan model ' + label + ')'}`);
  const m = models.find((x) => x.id === model);
  if (!m) throw bad(`Model ${label} "${model}" tidak ditemukan. Model tersedia: ${models.map((x) => x.id).join(', ') || '(tidak ada)'}`);
  const totalIdr = costFor(m.price, { chars, seconds });
  return {
    ...(await budgetInfo(st, client)),
    kind,
    model,
    chars: kind === 'speech' ? chars : undefined,
    seconds: kind === 'video' ? seconds : undefined,
    priceUnit: m.price?.unit ?? null,
    pricePerUnitIdr: m.price?.idr ?? null,
    totalIdr,
    needsApproval: totalIdr === null || totalIdr > st.approvalThresholdIdr,
  };
}

// Penjaga biaya: aturan kantor menyatakan pengeluaran uang butuh persetujuan Owner.
async function guard(est, approved) {
  for (const [label, limit, spent] of [
    ['harian', est.dailyBudgetIdr, est.spentTodayIdr],
    ['mingguan', est.weeklyBudgetIdr, est.spentWeekIdr],
    ['bulanan', est.monthlyBudgetIdr, est.spentMonthIdr],
    ...(est.client ? [
      [`harian klien ${est.client}`, est.clientDailyBudgetIdr, est.spentClientTodayIdr],
      [`bulanan klien ${est.client}`, est.clientMonthlyBudgetIdr, est.spentClientMonthIdr],
    ] : []),
  ]) {
    if (limit > 0 && est.totalIdr !== null && est.totalIdr > 0 && spent + est.totalIdr > limit) { // model gratis tidak memakai budget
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

// Style Guide: gaya dasar + (opsional) gaya terpilih. `style` = id atau nama; kosong = hanya gaya dasar.
function withStyle(prompt, useStyle, style, client) {
  if (!useStyle) return { prompt, used: [] };
  const { text, used } = styles.compose(style, client);
  return { prompt: text ? `${prompt}\n\n${text}` : prompt, used };
}

// Jalankan dengan model utama; jika gagal (gangguan kenari, model bermasalah, dll.) coba model cadangan berurutan.
// Setiap model cadangan tetap lewat penjaga biaya yang sama (batas budget + persetujuan Owner), jadi tidak ada
// pengeluaran tersembunyi: cadangan yang lebih mahal dari yang disetujui dilewati dan dicatat di log.
// 401/403 (key salah/dilarang) tidak memicu cadangan karena model lain tidak akan menolong.
async function withFallback({ kind, source, model, n, approved, client, call, estimator, fallbacks }) {
  const st = await settings.get();
  estimator ||= (m) => estimate({ model: m, n, client });
  const primaryEst = await estimator(model);
  const primary = primaryEst.model;
  const chain = [primary, ...(fallbacks ?? st.fallbackModels).filter((m) => m !== primary)];
  const failures = [];
  for (const [i, m] of chain.entries()) {
    let est = primaryEst;
    if (i > 0) {
      try {
        est = await estimator(m);
        // persetujuan Owner hanya berlaku untuk biaya yang disetujui: cadangan yang lebih mahal butuh persetujuan baru
        await guard(est, approved && est.totalIdr !== null && primaryEst.totalIdr !== null && est.totalIdr <= primaryEst.totalIdr);
      } catch (e) {
        log.record({ kind, source, model: m, status: 'skipped', fallbackFrom: primary, message: e.message });
        failures.push(`${m}: dilewati (${e.message})`);
        continue;
      }
    } else {
      await guard(est, approved);
    }
    const t0 = Date.now();
    try {
      const images = await call(m, est);
      log.record({ kind, source, model: m, status: 'ok', ms: Date.now() - t0, fallbackFrom: i > 0 ? primary : undefined, images: images.length });
      return { images, est, model: m, fallbackFrom: i > 0 ? primary : undefined, failures };
    } catch (e) {
      log.record({ kind, source, model: m, status: 'error', ms: Date.now() - t0, code: e.code, httpStatus: e.status, fallbackFrom: i > 0 ? primary : undefined, message: e.message });
      failures.push(`${m}: ${e.message}`);
      if (e.status === 401 || e.status === 403 || e.code === 'no_api_key') throw e;
      if (i === chain.length - 1) {
        if (chain.length === 1) throw e; // tanpa cadangan: pesan asli
        const err = new Error(`Semua model gagal. ${failures.join(' | ')}`);
        err.status = e.status;
        throw err;
      }
    }
  }
  const err = new Error(`Tidak ada model yang bisa dipakai. ${failures.join(' | ')}`);
  err.status = 502;
  throw err;
}

function finish({ images, est, model, fallbackFrom, failures }, saveMeta) {
  const costIdr = est.kind && est.kind !== 'image' ? est.totalIdr ?? 0 : est.pricePerImageIdr === null ? 0 : est.pricePerImageIdr * images.length;
  return store.saveBatch({ images, meta: { ...saveMeta, model, costIdr } }).then((saved) => ({
    images: saved, costIdr, estimate: est, modelUsed: model, fallbackFrom: fallbackFrom || null, failures,
  }));
}

export async function generateImages({ prompt, model, n = 1, size, background, title, role, useStyle = true, style, client = '', approved = false, source = 'web' }) {
  if (!prompt?.trim()) throw new Error('prompt wajib diisi');
  client = styles.normClient(client);
  const { prompt: finalPrompt, used } = withStyle(prompt, useStyle, style, client);
  const r = await withFallback({ kind: 'generate', source, model, n, approved, client, call: (m, est) => kenari.generate({ model: m, prompt: finalPrompt, n: est.n, size, background }) });
  return finish(r, { kind: 'generate', prompt, finalPrompt, title, role, size, source, client, style: used.join(' + ') || null });
}

export async function editImages({ prompt, sources, mask, model, n = 1, size, quality, title, role, useStyle = false, style, client = '', approved = false, source = 'web' }) {
  if (!prompt?.trim()) throw new Error('prompt wajib diisi');
  if (!sources?.length) throw new Error('minimal satu gambar sumber');
  client = styles.normClient(client);
  const { prompt: finalPrompt, used } = withStyle(prompt, useStyle, style, client);
  const r = await withFallback({ kind: 'edit', source, model, n, approved, client, call: (m, est) => kenari.edit({ model: m, prompt: finalPrompt, images: sources, mask, n: est.n, size, quality }) });
  return finish(r, { kind: 'edit', prompt, finalPrompt, title, role, size, source, client, style: used.join(' + ') || null });
}

// ---------------------------------------------------------------- Suara (TTS)
const VOICE_RE = /^[A-Za-z0-9._:-]{1,60}$/;
export const SPEECH_FORMATS = ['mp3', 'wav', 'opus', 'aac', 'flac'];

/** Teks -> suara. Satu permintaan = satu file audio di galeri (mediaKind 'audio'). Tanpa model cadangan: mengganti suara diam-diam mengubah hasil. */
export async function generateSpeech({ text, model, voice, format = 'mp3', speed, instructions, title, role, client = '', approved = false, source = 'web' }) {
  text = String(text || '').trim();
  if (!text) throw bad('teks wajib diisi');
  const st = await settings.get();
  if (text.length > st.maxSpeechChars) throw bad(`Teks ${text.length} karakter melebihi batas ${st.maxSpeechChars} per permintaan. Pecah per adegan/paragraf, atau Owner menaikkan batas di Dashboard.`);
  if (!SPEECH_FORMATS.includes(format)) throw bad(`format harus salah satu: ${SPEECH_FORMATS.join(', ')}`);
  voice ||= st.defaultVoice || undefined;
  if (voice && !VOICE_RE.test(voice)) throw bad('voice tidak valid');
  if (speed !== undefined && !(Number(speed) >= 0.25 && Number(speed) <= 4)) throw bad('speed harus 0.25 sampai 4');
  client = styles.normClient(client);
  const r = await withFallback({
    kind: 'speech', source, model, approved, client, fallbacks: [],
    estimator: (m) => estimateMedia({ kind: 'speech', model: m, chars: text.length, client }),
    call: (m) => kenari.speech({ model: m, input: text, voice, format, speed: speed ? Number(speed) : undefined, instructions }),
  });
  return finish(r, { kind: 'speech', mediaKind: 'audio', prompt: text, finalPrompt: text, title, role, source, client, voice });
}

// ---------------------------------------------------------------- Video (job asinkron)
/**
 * Buat job video. Biaya dihitung dari durasi, dicek penjaga budget/persetujuan, lalu DIRESERVASI di buku biaya
 * saat job diterima provider; dikembalikan otomatis jika job gagal/kedaluwarsa. Hasil disimpan ke galeri saat selesai
 * (lihat refreshJob; dipanggil oleh pekerja latar dan oleh pengecekan status).
 */
export async function createVideoJob({ prompt, model, seconds, size, imageId, title, role, client = '', approved = false, source = 'web' }) {
  if (!prompt?.trim()) throw bad('prompt wajib diisi');
  const st = await settings.get();
  seconds = Math.floor(Number(seconds) || 5);
  if (seconds < 1 || seconds > st.maxVideoSeconds) throw bad(`durasi harus 1 sampai ${st.maxVideoSeconds} detik (batas diatur Owner di Dashboard)`);
  client = styles.normClient(client);
  const est = await estimateMedia({ kind: 'video', model, seconds, client });
  await guard(est, approved);
  let image;
  if (imageId) {
    const e = await store.getImage(imageId);
    if (!e || e.mediaKind !== 'image') throw bad(`imageId ${imageId} bukan gambar di galeri`);
    image = `data:${e.mime};base64,${(await store.readImageFile(e.file)).toString('base64')}`;
  }
  const t0 = Date.now();
  let pj;
  try {
    pj = await kenari.createVideo({ model: est.model, prompt, seconds, size, image });
  } catch (e) {
    log.record({ kind: 'video', source, model: est.model, status: 'error', ms: Date.now() - t0, code: e.code, httpStatus: e.status, message: e.message });
    throw e;
  }
  log.record({ kind: 'video', source, model: est.model, status: 'ok', ms: Date.now() - t0, note: 'job dibuat' });
  const costIdr = est.totalIdr ?? 0;
  const batch = `video-job-${pj.providerId}`;
  if (costIdr > 0) await store.addLedger({ costIdr, model: est.model, client, batch, note: 'reservasi biaya video' });
  const job = await jobs.create({ providerId: pj.providerId, model: est.model, prompt, seconds, size: size || null, title: title || null, role: role || null, client, source, costIdr, estimate: est });
  return pj.status === 'running' ? job : refreshJob(job.id); // sebagian provider langsung selesai
}

const refreshing = new Set();

/** Cek status ke provider dan selesaikan job: simpan video ke galeri (done) atau kembalikan biaya (failed). */
export async function refreshJob(id) {
  let job = await jobs.get(id);
  if (!job || job.status !== 'running' || refreshing.has(id)) return job;
  refreshing.add(id);
  try {
    const timedOut = Date.now() - new Date(job.createdAt).getTime() > config.videoJobTimeoutMs;
    let pj;
    try {
      pj = await kenari.getVideo(job.providerId);
    } catch (e) {
      if (!timedOut) return job; // gangguan sementara: coba lagi nanti
      pj = { status: 'failed', error: `Tidak bisa mengecek job sampai batas waktu: ${e.message}` };
    }
    if (pj.status === 'running' && timedOut) pj = { status: 'failed', error: 'Melewati batas waktu job video' };
    if (pj.status === 'running') return job;
    if (pj.status === 'done') {
      const [saved] = await store.saveBatch({
        images: [pj.media],
        meta: { kind: 'video', mediaKind: 'video', prompt: job.prompt, finalPrompt: job.prompt, title: job.title, role: job.role || undefined, size: job.size, source: job.source, client: job.client, model: job.model, costIdr: job.costIdr, ledger: false, durationSec: job.seconds },
      });
      log.record({ kind: 'video', source: job.source, model: job.model, status: 'ok', note: 'job selesai' });
      return jobs.update(id, { status: 'done', mediaId: saved.id, file: saved.file });
    }
    if (job.costIdr > 0) await store.addLedger({ costIdr: -job.costIdr, model: job.model, client: job.client, batch: `video-job-${job.providerId}`, note: 'pengembalian biaya: job video gagal' });
    log.record({ kind: 'video', source: job.source, model: job.model, status: 'error', message: pj.error || 'job video gagal' });
    return jobs.update(id, { status: 'failed', error: pj.error || 'Job video gagal di provider', refunded: job.costIdr > 0 });
  } finally {
    refreshing.delete(id);
  }
}

export async function getJob(id) { return refreshJob(id); }
export async function listJobs(opts) { return jobs.list(opts); }

/** Pekerja latar: cek semua job yang masih berjalan. Aman dipanggil berulang; job tersimpan di disk jadi lanjut setelah restart. */
export function startJobWorker(intervalMs = config.videoPollMs) {
  const run = async () => { for (const j of await jobs.list({ status: 'running', limit: 100 })) await refreshJob(j.id).catch((e) => console.error('job video', j.id, e.message)); };
  const t = setInterval(() => run().catch(() => {}), intervalMs);
  t.unref();
  return t;
}
