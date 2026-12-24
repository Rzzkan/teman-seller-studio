import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// WAV mono 16-bit kosong berdurasi `sec` detik.
const wav = (sec, rate = 24000) => {
  const n = rate * 2 * sec, h = Buffer.alloc(44);
  h.write('RIFF', 0); h.writeUInt32LE(36 + n, 4); h.write('WAVE', 8); h.write('fmt ', 12);
  h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20); h.writeUInt16LE(1, 22); h.writeUInt32LE(rate, 24);
  h.writeUInt32LE(rate * 2, 28); h.writeUInt16LE(2, 32); h.writeUInt16LE(16, 34); h.write('data', 36); h.writeUInt32LE(n, 40);
  return Buffer.concat([h, Buffer.alloc(n)]);
};
const models = { data: [
  { id: 'gemini-3-8-flash-lite-tts', name: 'Gemini TTS', endpoints: ['audio_speech'], formats: ['wav'], max_input_chars: 2500, voices: ['Kore', 'Puck'], pricing_lines: [{ endpoint: 'audio_speech', unit: '1k_chars', micro_idr: 350000000 }] },
  { id: 'kokoro-tts', name: 'Kokoro TTS', endpoints: ['audio_speech'], formats: ['mp3', 'opus'], pricing_lines: [{ endpoint: 'audio_speech', unit: '1k_chars', micro_idr: 75000000 }] },
  { id: 'gpt-image-2', name: 'GPT Image 2', endpoints: ['images'], modalities: { input: ['text'] }, pricing_lines: [{ endpoint: 'images', unit: 'image', micro_idr: 125000000 }] },
] };
let mock, app, appBase, calls = [];

before(async () => {
  mock = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      if (req.url === '/v1/models') return res.end(JSON.stringify(models));
      const body = JSON.parse(Buffer.concat(chunks).toString() || '{}');
      calls.push({ url: req.url, auth: req.headers.authorization, body });
      if (String(body.input).includes('GAGAL')) return res.end('   ' + JSON.stringify({ error: { message: 'provider gagal', code: 'upstream_error' } }));
      res.setHeader('content-type', 'audio/wav');
      res.end(wav(2));
    });
  });
  await new Promise((r) => mock.listen(0, '127.0.0.1', r));
  process.env.KENARI_BASE_URL = `http://127.0.0.1:${mock.address().port}/v1`;
  process.env.KENARI_API_KEY = 'kn-test';
  process.env.DATA_DIR = mkdtempSync(join(tmpdir(), 'tss-tts-'));
  process.env.ACCESS_TOKEN = 'rahasia';
  process.env.PUBLIC_URL = 'https://studio.example.test';
  process.env.DAILY_BUDGET_IDR = '2000';
  process.env.APPROVAL_THRESHOLD_IDR = '1000';
  const { createApp } = await import('../src/server.js');
  const store = await import('../src/store.js');
  await store.init();
  app = createApp().listen(0, '127.0.0.1');
  await new Promise((r) => app.once('listening', r));
  appBase = `http://127.0.0.1:${app.address().port}`;
});
after(() => { mock.closeAllConnections(); mock.close(); app.closeAllConnections(); app.close(); });

const H = { Authorization: 'Bearer rahasia', 'Content-Type': 'application/json' };
const post = (p, b) => fetch(appBase + p, { method: 'POST', headers: H, body: JSON.stringify(b) });

test('suara: daftar model hanya yang punya endpoint audio_speech, lengkap dengan harga dan suara', async () => {
  const m = await (await fetch(appBase + '/api/speech/models', { headers: H })).json();
  assert.deepEqual(m.map((x) => x.id), ['gemini-3-8-flash-lite-tts', 'kokoro-tts']);
  assert.equal(m[0].pricePer1kCharsIdr, 350);
  assert.equal(m[0].maxInputChars, 2500);
  assert.ok(m[0].voices.includes('Kore'));
});

test('suara: generate menyimpan file bernama sesuai aturan kantor, menghitung biaya, dan bisa diunduh', async () => {
  const text = 'Jual dua puluh satu ribu lima ratus rupiah, yang masuk berapa?';
  const r = await post('/api/speech', { text, title: 'Reels Potongan' });
  assert.equal(r.status, 200);
  const b = await r.json();
  assert.match(b.audio.file, /^\d{4}-\d{2}-\d{2}_Alya_Reels-Potongan_v1\.wav$/);
  assert.equal(b.costIdr, Math.ceil((350 * [...text].length) / 1000));
  assert.equal(b.audio.durationSec, 2);
  assert.equal(calls.at(-1).url, '/v1/audio/speech');
  assert.equal(calls.at(-1).auth, 'Bearer kn-test');
  assert.deepEqual(calls.at(-1).body, { model: 'gemini-3-8-flash-lite-tts', input: text, response_format: 'wav', voice: 'Kore' });
  const f = await fetch(`${appBase}/audio-files/${b.audio.file}?token=rahasia`);
  assert.equal(f.status, 200);
  assert.equal((await f.arrayBuffer()).byteLength, wav(2).length);
  assert.equal((await fetch(`${appBase}/audio-files/${b.audio.file}`)).status, 401);
  assert.equal((await fetch(`${appBase}/audio-files/..%2F..%2Fpackage.json?token=rahasia`)).status, 404);
  const again = await (await post('/api/speech', { text: 'lagi', title: 'Reels Potongan' })).json();
  assert.match(again.audio.file, /_v2\.wav$/);
});

test('suara: tidak muncul di galeri gambar, tapi ada di daftar audio', async () => {
  const gal = await (await fetch(appBase + '/api/gallery?limit=200', { headers: H })).json();
  assert.ok(!gal.some((e) => e.kind === 'speech'));
  const audio = await (await fetch(appBase + '/api/audio', { headers: H })).json();
  assert.ok(audio.length >= 2 && audio.every((e) => e.kind === 'speech'));
});

test('suara: validasi teks, panjang, suara, format', async () => {
  assert.equal((await post('/api/speech', { text: '  ' })).status, 400);
  assert.equal((await post('/api/speech', { text: 'a'.repeat(2501) })).status, 400);
  assert.equal((await post('/api/speech', { text: 'halo', voice: 'Ngawur' })).status, 400);
  assert.equal((await post('/api/speech', { text: 'halo', format: 'mp3' })).status, 400);
});

test('suara: error status-200 dari kenari tidak dihitung biaya', async () => {
  const spent = async () => (await (await fetch(appBase + '/api/config', { headers: H })).json()).spentTodayIdr;
  const s0 = await spent();
  const r = await post('/api/speech', { text: 'GAGAL total' });
  assert.equal(r.status, 500);
  assert.match((await r.json()).error, /provider gagal/);
  assert.equal(await spent(), s0);
});

test('suara: biaya masuk buku biaya bersama; ambang persetujuan dan batas harian berlaku', async () => {
  const put = (b) => fetch(appBase + '/api/settings', { method: 'PUT', headers: H, body: JSON.stringify(b) });
  const cfg = await (await fetch(appBase + '/api/config', { headers: H })).json();
  assert.ok(cfg.spentTodayIdr > 0, 'biaya suara tercatat di total harian');
  try {
    await put({ approvalThresholdIdr: 5 });
    const before = calls.length;
    const r = await post('/api/speech', { text: 'kalimat cukup panjang agar biaya lewat ambang lima rupiah' });
    assert.equal(r.status, 402);
    assert.equal(calls.length, before, 'kenari tidak dipanggil tanpa persetujuan');
    assert.equal((await post('/api/speech', { text: 'kalimat cukup panjang agar biaya lewat ambang lima rupiah', approved: true })).status, 200);
    await put({ dailyBudgetIdr: cfg.spentTodayIdr + 1 });
    const hard = await post('/api/speech', { text: 'kalimat cukup panjang agar biaya lewat batas harian', approved: true });
    assert.equal(hard.status, 402);
    assert.match((await hard.json()).error, /harian/i);
  } finally {
    await put({ approvalThresholdIdr: 1000, dailyBudgetIdr: 2000 });
  }
});

test('suara MCP: tool terdaftar (gambar tetap ada), generate_speech dan tautan publik audio jalan', async () => {
  const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
  const { StreamableHTTPClientTransport } = await import('@modelcontextprotocol/sdk/client/streamableHttp.js');
  const client = new Client({ name: 't', version: '1' });
  await client.connect(new StreamableHTTPClientTransport(new URL(appBase + '/mcp'), { requestInit: { headers: { Authorization: 'Bearer rahasia' } } }));
  const names = (await client.listTools()).tools.map((t) => t.name);
  for (const n of ['generate_image', 'get_image_public_url', 'generate_speech', 'list_speech_models', 'estimate_speech_cost', 'list_audio', 'get_audio_public_url', 'keep_audio']) assert.ok(names.includes(n), n);
  const g = await client.callTool({ name: 'generate_speech', arguments: { text: 'Harga jual dua puluh satu ribu lima ratus rupiah.', title: 'Uji MCP' } });
  assert.ok(!g.isError, JSON.stringify(g));
  const id = g.content[0].text.match(/id: (\w+)/)[1];
  const u = await client.callTool({ name: 'get_audio_public_url', arguments: { id, ttl_minutes: 5 } });
  assert.ok(!u.isError, JSON.stringify(u));
  const url = u.content[0].text.match(/source_url: (\S+)/)[1];
  assert.ok(url.startsWith('https://studio.example.test/p/'));
  const local = url.replace('https://studio.example.test', appBase);
  const ok = await fetch(local); // tanpa token: cukup tanda tangan
  assert.equal(ok.status, 200);
  assert.match(ok.headers.get('content-type'), /audio\/wav/);
  assert.equal((await fetch(local.replace(/sig=./, 'sig=0'))).status, 403);
  assert.equal((await client.callTool({ name: 'generate_speech', arguments: { text: 'a'.repeat(3000) } })).isError, true);
  assert.ok(!(await client.callTool({ name: 'keep_audio', arguments: { id } })).isError);
  await client.close();
});

test('suara: sweep menghapus yang kedaluwarsa, yang ditandai simpan tetap ada', async () => {
  const speech = await import('../src/speech.js');
  const items = await speech.listAudio({ limit: 100 });
  const kept = items.find((e) => e.keep), other = items.find((e) => !e.keep);
  assert.ok(kept && other);
  const r = await speech.sweepAudio({ now: Date.now() + 30 * 86400000 });
  assert.ok(r.deleted >= 1);
  assert.ok(await speech.getAudio(kept.id));
  assert.equal(await speech.getAudio(other.id), null);
  assert.ok(!existsSync(speech.audioPath(other.file)));
});

test('karakter suara: simpan, pakai di generate (arahan di depan teks), terisolasi per klien', async () => {
  const seeded = await (await post('/api/voices/seed', {})).json();
  assert.equal(seeded.added.length, 5);
  const res = await post('/api/voices', { name: 'Ramah', client: 'Toko A', model: 'gemini-3-8-flash-lite-tts', voice: 'Puck', instruction: 'Bacakan ramah:', isDefault: true });
  assert.equal(res.status, 201);
  const preset = await res.json();
  assert.equal(preset.instruction, 'Bacakan ramah');
  assert.equal((await post('/api/voices', { name: 'ramah', client: 'Toko A', model: 'x' })).status, 400, 'nama unik per klien');

  const g = await (await post('/api/speech', { preset: preset.id, text: 'Halo kak' })).json();
  assert.equal(g.audio.voice, 'Puck');
  assert.equal(g.audio.client, 'Toko A');
  assert.equal(g.audio.preset, 'Ramah');
  assert.equal(g.audio.text, 'Halo kak');
  assert.equal(g.audio.chars, 'Bacakan ramah: Halo kak'.length, 'arahan ikut dihitung');
  assert.match(JSON.stringify(calls.at(-1)), /Bacakan ramah: Halo kak/);

  assert.equal((await post('/api/speech', { preset: preset.id, client: 'Toko B', text: 'halo' })).status, 400);

  const s = await (await post(`/api/voices/${preset.id}/sample`, {})).json();
  assert.ok(s.audio.keep);
  const all = await (await fetch(appBase + '/api/voices', { headers: H })).json();
  assert.equal(all.presets.find((p) => p.id === preset.id).sample.id, s.audio.id);
  assert.ok(all.clients.includes('Toko A'));

  assert.equal((await fetch(`${appBase}/api/voices/${preset.id}`, { method: 'DELETE', headers: H })).status, 200);
  assert.equal((await post('/api/speech', { preset: preset.id, text: 'halo' })).status, 404);
});
