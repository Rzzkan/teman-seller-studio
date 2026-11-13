import { existsSync } from 'node:fs';
import { resolve } from 'node:path';

const root = resolve(import.meta.dirname, '..');
if (existsSync(resolve(root, '.env'))) process.loadEnvFile(resolve(root, '.env'));

const num = (v, d) => (v !== undefined && v !== '' && !Number.isNaN(Number(v)) ? Number(v) : d);

export const config = {
  root,
  port: num(process.env.PORT, 3400),
  host: process.env.HOST || '127.0.0.1',
  kenariBaseUrl: (process.env.KENARI_BASE_URL || 'https://kenari.id/v1').replace(/\/$/, ''),
  kenariApiKey: process.env.KENARI_API_KEY || '',
  accessToken: process.env.ACCESS_TOKEN || '', // token mesin: dipakai /mcp dan klien API
  // Opsional: rahasia di URL konektor Claude, /mcp/<rahasia>. Hanya membuka MCP (bukan web/API). Min. 24 karakter.
  mcpPathSecret: process.env.MCP_PATH_SECRET || '',
  adminUser: process.env.ADMIN_USER || 'admin', // login web dashboard
  adminPassword: process.env.ADMIN_PASSWORD || '',
  sessionHours: num(process.env.SESSION_HOURS, 168),
  defaultModel: process.env.DEFAULT_MODEL || 'gpt-image-2',
  // Model cadangan (urut), dipakai otomatis jika model utama gagal. Daftar dipisah koma. Bisa diubah di Dashboard > Konfigurasi.
  fallbackModels: (process.env.FALLBACK_MODELS || '').split(',').map((x) => x.trim()).filter(Boolean),
  dataDir: resolve(root, process.env.DATA_DIR || 'data'),
  // Aturan kantor: pengeluaran uang butuh persetujuan Owner.
  // Nilai awal batas biaya. Bisa diubah di Dashboard > Batas Biaya (disimpan di data/settings.json). 0 = tanpa batas.
  dailyBudgetIdr: num(process.env.DAILY_BUDGET_IDR, 5000),
  weeklyBudgetIdr: num(process.env.WEEKLY_BUDGET_IDR, 0),
  monthlyBudgetIdr: num(process.env.MONTHLY_BUDGET_IDR, 0),
  approvalThresholdIdr: num(process.env.APPROVAL_THRESHOLD_IDR, 1000),
  maxN: num(process.env.MAX_N, 5),
  requestTimeoutMs: num(process.env.REQUEST_TIMEOUT_MS, 300000),
  publicUrl: (process.env.PUBLIC_URL || '').replace(/\/$/, ''),
  // Kebijakan Owner: gambar bersifat sementara, dihapus permanen setelah RETENTION_DAYS.
  retentionDays: num(process.env.RETENTION_DAYS, 7),
  signingSecret: process.env.SIGNING_SECRET || '',
  // ---- Suara (TTS) dan video. BELUM diverifikasi ke API kenari asli: path dan nama endpoint bisa diubah lewat env. ----
  kenariSpeechPath: process.env.KENARI_SPEECH_PATH || '/audio/speech', // kompatibel OpenAI: POST {base}/audio/speech
  kenariVideoPath: process.env.KENARI_VIDEO_PATH || '/videos/generations', // POST membuat job, GET {path}/{id} mengecek status
  // Nama `endpoints` di GET /v1/models yang dianggap model suara / video (dipisah koma).
  speechEndpoints: (process.env.KENARI_SPEECH_ENDPOINTS || 'audio.speech,speech,audio,tts').split(',').map((x) => x.trim()).filter(Boolean),
  videoEndpoints: (process.env.KENARI_VIDEO_ENDPOINTS || 'videos,video').split(',').map((x) => x.trim()).filter(Boolean),
  videoPollMs: num(process.env.VIDEO_POLL_MS, 10000),
  videoJobTimeoutMs: num(process.env.VIDEO_JOB_TIMEOUT_MS, 30 * 60 * 1000),
};
