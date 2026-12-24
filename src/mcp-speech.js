// Tool MCP suara (TTS), ditambahkan di atas server MCP gambar tanpa mengubah mcp.js.
import { readFile } from 'node:fs/promises';
import { z } from 'zod';
import { config } from './config.js';
import { buildMcpServer } from './mcp.js';
import { ApprovalRequired } from './service.js';
import { signedUrl } from './share.js';
import * as speech from './speech.js';
import * as voices from './voices.js';

const baseUrl = () => config.publicUrl || `http://${config.host === '0.0.0.0' ? 'localhost' : config.host}:${config.port}`;
const text = (t) => ({ type: 'text', text: t });
const fail = (t) => ({ isError: true, content: [text(t)] });

function wrap(fn) {
  return async (args) => {
    try {
      return await fn(args);
    } catch (e) {
      if (e instanceof ApprovalRequired) return fail(`${e.message}\nEstimasi: ${JSON.stringify(e.details)}`);
      return fail(`Gagal: ${e.message}`);
    }
  };
}

const line = (e) => `${e.id} | ${e.file} | ${e.durationSec ? e.durationSec + ' dtk' : 'durasi ?'} | ${e.chars} karakter | ${e.client ? 'klien: ' + e.client : 'Teman Seller'} | ${e.model}${e.voice ? '/' + e.voice : ''} | Rp${e.costIdr} | ${e.keep ? 'DISIMPAN (tidak dihapus otomatis)' : 'dihapus ' + e.expiresAt.slice(0, 10)}`;

export function registerSpeechTools(server) {
  server.registerTool(
    'list_speech_models',
    { description: 'Daftar model suara (text-to-speech) kenari.id: harga per 1.000 karakter (Rupiah), pilihan suara, format, dan batas panjang teks.', inputSchema: {} },
    wrap(async () => {
      const models = await speech.listSpeechModels({ force: true });
      return { content: [text(models.length ? models.map((m) => `${m.id} | ${m.name} | ${m.pricePer1kCharsIdr === null ? 'harga ?' : 'Rp' + m.pricePer1kCharsIdr + '/1000 karakter'} | maks ${m.maxInputChars ?? '?'} karakter | format: ${m.formats.join(',') || '?'} | suara: ${m.voices.join(', ') || '(bawaan model)'}`).join('\n') : 'Tidak ada model suara di kenari.')] };
    }),
  );

  server.registerTool(
    'estimate_speech_cost',
    { description: 'Hitung estimasi biaya suara + sisa budget sebelum generate_speech. Tidak mengeluarkan uang.', inputSchema: { text: z.string().optional().describe('Teks yang akan diucapkan (dihitung jumlah karakternya).'), chars: z.number().int().min(0).optional().describe('Atau isi jumlah karakter langsung.'), model: z.string().optional(), client: z.string().max(60).optional(), preset: z.string().optional().describe('Nama atau id karakter suara.'), instruction: z.string().max(500).optional() } },
    wrap(async (a) => ({ content: [text(JSON.stringify(await speech.estimateSpeech(a), null, 2))] })),
  );

  server.registerTool(
    'generate_speech',
    {
      description:
        'Ubah teks (naskah dubbing/voice over) menjadi suara lewat kenari.id. Hasil disimpan di Studio (sementara 7 hari kecuali keep=true). Mengeluarkan uang: jika biaya melewati ambang, butuh persetujuan Owner (approved=true). Naskah panjang: pecah per adegan (batas karakter per model, lihat list_speech_models).',
      inputSchema: {
        text: z.string().min(1).describe('Teks yang diucapkan, bahasa Indonesia. Tulis angka dan Rp dalam kata agar terbaca benar (mis. "dua puluh satu ribu lima ratus rupiah").'),
        preset: z.string().optional().describe('Nama atau id karakter suara tersimpan (lihat list_voice_presets). Mengisi model, suara, dan arahan.'),
        instruction: z.string().max(500).optional().describe('Arahan cara baca, ditulis di depan teks (ikut dihitung biayanya). Contoh: "Bacakan santai dan hangat".'),
        model: z.string().optional().describe(`ID model suara. Default ${speech.DEFAULT_TTS_MODEL}. Lihat list_speech_models.`),
        voice: z.string().optional().describe('Nama suara sesuai model (mis. Kore, Puck untuk Gemini TTS). Kosong = default.'),
        format: z.string().optional().describe('wav, mp3, opus, aac, atau flac sesuai dukungan model.'),
        title: z.string().optional().describe('Judul singkat untuk nama file (YYYY-MM-DD_Role_Judul-Singkat_v1).'),
        role: z.string().optional().describe('Nama peran pembuat untuk nama file, default Alya.'),
        client: z.string().max(60).optional().describe('Nama klien layanan kelola konten. Kosong = Teman Seller sendiri; biaya dihitung per klien.'),
        keep: z.boolean().optional().describe('true = tidak dihapus otomatis setelah masa simpan.'),
        approved: z.boolean().optional().describe('Isi true HANYA setelah Owner (Aditya) menyetujui biaya yang melewati ambang.'),
        return_audio: z.boolean().optional().describe('Kirim audio langsung di respons (default false; file besar). Untuk mengambil file, pakai get_audio_public_url.'),
      },
    },
    wrap(async (a) => {
      const r = await speech.generateSpeech({ ...a, source: 'mcp' });
      const e = r.audio;
      const content = [text(`Selesai: ${e.file}\nid: ${e.id}\nDurasi: ${e.durationSec ? e.durationSec + ' detik' : '(tidak diketahui untuk format ini)'} | ${e.chars} karakter | ${e.model}${e.voice ? '/' + e.voice : ''} | biaya Rp${r.costIdr}\nBerikutnya: get_audio_public_url(id="${e.id}") untuk tautan unduh. Jangan menayangkan tanpa persetujuan Owner.`)];
      if (a.return_audio) {
        const buf = await readFile(speech.audioPath(e.file));
        content.push({ type: 'audio', data: buf.toString('base64'), mimeType: e.mime });
      }
      return { content };
    }),
  );

  server.registerTool(
    'list_voice_presets',
    { description: 'Daftar karakter suara tersimpan (preset model + suara + arahan cara baca). Pakai namanya di parameter preset pada generate_speech.', inputSchema: { client: z.string().max(60).optional().describe('Filter satu klien. Isi "-" untuk hanya milik Teman Seller sendiri.') } },
    wrap(async ({ client }) => {
      const items = voices.list(client === undefined ? undefined : client === '-' ? '' : client);
      return { content: [text(items.length ? items.map((p) => `${p.name}${p.isDefault ? ' (default)' : ''} | ${p.client ? 'klien: ' + p.client : 'Teman Seller'} | ${p.model}/${p.voice || 'bawaan'} | ${p.instruction || '(tanpa arahan)'} | id: ${p.id}`).join('\n') : 'Belum ada karakter suara.')] };
    }),
  );

  server.registerTool(
    'save_voice_preset',
    {
      description: 'Simpan karakter suara baru, atau ubah yang sudah ada jika id diisi. Tidak mengeluarkan uang.',
      inputSchema: { id: z.string().optional(), name: z.string().max(60).optional(), model: z.string().optional(), voice: z.string().optional(), instruction: z.string().max(500).optional(), notes: z.string().max(500).optional(), client: z.string().max(60).optional().describe('Hanya saat membuat baru.'), isDefault: z.boolean().optional() },
    },
    wrap(async ({ id, ...a }) => {
      const p = id ? voices.update(id, a, 'claude') : voices.create({ model: speech.DEFAULT_TTS_MODEL, ...a }, 'claude');
      return { content: [text(`Tersimpan: ${p.name} (${p.model}/${p.voice || 'bawaan'}) id: ${p.id}`)] };
    }),
  );

  server.registerTool(
    'list_audio',
    { description: 'Lihat suara yang sudah dibuat (terbaru dulu), bisa dicari lewat kata kunci.', inputSchema: { query: z.string().optional(), limit: z.number().int().min(1).max(100).optional(), client: z.string().max(60).optional().describe('Filter satu klien. Isi "-" untuk hanya milik Teman Seller sendiri.') } },
    wrap(async ({ query, limit, client }) => {
      const items = await speech.listAudio({ query, limit: limit ?? 20, client: client === undefined ? undefined : client === '-' ? '' : client });
      return { content: [text(items.length ? items.map(line).join('\n') : 'Belum ada audio.')] };
    }),
  );

  server.registerTool(
    'get_audio_public_url',
    {
      description: 'Buat tautan HTTPS publik sementara (bertanda tangan) untuk satu audio agar bisa diunduh/dipasang ke video. Berlaku paling lama 24 jam dan tidak melewati masa simpan audio.',
      inputSchema: { id: z.string(), ttl_minutes: z.number().int().min(1).max(1440).optional().describe('Masa berlaku tautan, default 60 menit.') },
    },
    wrap(async ({ id, ttl_minutes }) => {
      const e = await speech.getAudio(id);
      if (!e) throw new Error('id tidak ditemukan atau audio sudah dihapus (masa simpan habis)');
      const s = await signedUrl(e, { ttlMinutes: ttl_minutes ?? 60 });
      return { content: [text(`source_url: ${s.url}\nTautan berlaku sampai: ${s.expiresAt}\nFile: ${e.file} (${e.mime})`)] };
    }),
  );

  server.registerTool(
    'keep_audio',
    { description: 'Tandai audio agar TIDAK dihapus otomatis setelah masa simpan, atau lepas tandanya (keep=false; hitung mundur mulai saat itu).', inputSchema: { id: z.string(), keep: z.boolean().optional().describe('Default true.') } },
    wrap(async ({ id, keep }) => {
      const e = await speech.setKeepAudio(id, keep ?? true);
      if (!e) throw new Error('id tidak ditemukan atau audio sudah dihapus');
      return { content: [text(e.keep ? `${e.file} ditandai simpan.` : `${e.file} dilepas dari tanda simpan; dihapus permanen ${e.expiresAt}.`)] };
    }),
  );
  return server;
}

// Server MCP lengkap: tool gambar (mcp.js) + tool suara.
export const buildFullMcpServer = () => registerSpeechTools(buildMcpServer());
