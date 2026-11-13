import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { readFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Suara (TTS) dan video dengan server kenari tiruan. Endpoint suara/video ASLI kenari belum diverifikasi;
// tes ini mengunci perilaku di sisi Studio (biaya, persetujuan, penyimpanan, job) terhadap kontrak yang diasumsikan.
const models = JSON.parse(readFileSync(new URL('./fixtures/models.json', import.meta.url), 'utf8'));
const MP3 = Buffer.concat([Buffer.from('ID3'), Buffer.alloc(64, 1)]);
const MP4 = Buffer.concat([Buffer.alloc(4), Buffer.from('ftypisom'), Buffer.alloc(64, 2)]);
let mock, app, appBase, calls = [], jobs = {}, seq = 0, failNextJob = false, state;

before(async () => {
  mock = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString();
      if (req.url === '/v1/models') return res.end(JSON.stringify(models));
      if (req.url === '/v1/audio/speech') {
        calls.push({ url: req.url, body: JSON.parse(body) });
        if (JSON.parse(body).input.includes('RUSAK')) return res.end(JSON.stringify({ error: { message: 'tts gagal', code: 'upstream_error' } }));
        res.setHeader('content-type', 'audio/mpeg');
        return res.end(MP3);
      }
      if (req.url === '/v1/videos/generations' && req.method === 'POST') {
        calls.push({ url: req.url, body: JSON.parse(body) });
        const id = `vid-${++seq}`;
        jobs[id] = { polls: 0, fail: failNextJob };
        failNextJob = false;
        return res.end(JSON.stringify({ id, status: 'queued' }));
      }
      const m = req.url.match(/^\/v1\/videos\/generations\/(.+)$/);
      if (m) {
        const j = jobs[m[1]];
        j.polls++;
        if (j.fail) return res.end(JSON.stringify({ id: m[1], status: 'failed', error: { message: 'render gagal' } }));
        if (j.polls < 2) return res.end(JSON.stringify({ id: m[1], status: 'in_progress' }));
        return res.end(JSON.stringify({ id: m[1], status: 'succeeded', video_url: `http://127.0.0.1:${mock.address().port}/out/${m[1]}.mp4` }));
      }
      if (req.url.startsWith('/out/')) { res.setHeader('content-type', 'video/mp4'); return res.end(MP4); }
      res.statusCode = 404;
      res.end('{}');
    });
  });
  await new Promise((r) => mock.listen(0, '127.0.0.1', r));
  process.env.KENARI_BASE_URL = `http://127.0.0.1:${mock.address().port}/v1`;
  process.env.KENARI_API_KEY = 'kn-test';
  process.env.DATA_DIR = mkdtempSync(join(tmpdir(), 'tss-media-'));
  process.env.ACCESS_TOKEN = 'rahasia';
  process.env.ADMIN_PASSWORD = '';
  process.env.DAILY_BUDGET_IDR = '1000';
  process.env.APPROVAL_THRESHOLD_IDR = '50';
  const { createApp } = await import('../src/server.js');
  state = { service: await import('../src/service.js'), store: await import('../src/store.js') };
  await state.store.init();
  app = createApp().listen(0, '127.0.0.1');
  await new Promise((r) => app.once('listening', r));
  appBase = `http://127.0.0.1:${app.address().port}`;
});
after(() => { mock.closeAllConnections(); mock.close(); app.closeAllConnections(); app.close(); });

const H = { Authorization: 'Bearer rahasia', 'Content-Type': 'application/json' };
const api = (method, p, b) => fetch(appBase + p, { method, headers: H, body: b ? JSON.stringify(b) : undefined });
const spentToday = async () => (await (await api('GET', '/api/config')).json()).spentTodayIdr;
async function waitJob(id) {
  for (let i = 0; i < 6; i++) {
    const j = await (await api('GET', `/api/jobs/${id}`)).json();
    if (j.status !== 'running') return j;
  }
  throw new Error('job tidak selesai');
}

test('daftar model suara dan video memuat harga dengan satuan; satuan tak dikenal = harga tidak diketahui', async () => {
  const s = await (await api('GET', '/api/models?kind=speech')).json();
  assert.deepEqual(s.map((m) => m.id), ['tts-test']);
  assert.deepEqual(s[0].price, { free: false, unit: 'per_1k_chars', idr: 15 });
  assert.deepEqual(s[0].voices, ['suara-a', 'suara-b']);
  const v = await (await api('GET', '/api/models?kind=video')).json();
  assert.equal(v.find((m) => m.id === 'video-test').price.unit, 'per_second');
  assert.equal(v.find((m) => m.id === 'video-misterius').price, null);
  assert.equal((await api('GET', '/api/models?kind=tidakada')).status, 400);
  const img = await (await api('GET', '/api/models')).json();
  assert.ok(img.every((m) => !['tts-test', 'video-test'].includes(m.id)), 'model gambar tidak tercampur');
});

test('estimasi biaya suara per 1000 karakter dan video per detik', async () => {
  const s = await (await api('GET', '/api/estimate?kind=speech&model=tts-test&chars=2000')).json();
  assert.equal(s.totalIdr, 30);
  assert.equal(s.needsApproval, false);
  const v = await (await api('GET', '/api/estimate?kind=video&model=video-test&seconds=8')).json();
  assert.equal(v.totalIdr, 80);
  assert.equal(v.needsApproval, true);
  const u = await (await api('GET', '/api/estimate?kind=video&model=video-misterius&seconds=3')).json();
  assert.equal(u.totalIdr, null);
  assert.equal(u.needsApproval, true);
  assert.equal((await api('GET', '/api/estimate?kind=speech&chars=100')).status, 400, 'model belum dipilih Owner');
});

test('TTS: simpan audio mp3 di galeri (bukan galeri gambar), biaya tercatat, request memuat voice', async () => {
  const before = await spentToday();
  const r = await api('POST', '/api/speech', { text: 'Halo kak, stok kebaya sudah ready ya.', model: 'tts-test', voice: 'suara-a', title: 'Sapaan Toko' });
  assert.equal(r.status, 200, await r.clone().text());
  const body = await r.json();
  assert.match(body.images[0].file, /^\d{4}-\d{2}-\d{2}_Alya_Sapaan-Toko_v1_01\.mp3$/);
  assert.equal(body.images[0].mediaKind, 'audio');
  assert.equal(body.images[0].voice, 'suara-a');
  assert.equal(body.costIdr, 1); // 37 karakter x Rp15/1000, dibulatkan ke atas
  assert.equal(calls.at(-1).body.voice, 'suara-a');
  assert.equal(calls.at(-1).body.response_format, 'mp3');
  assert.equal(await spentToday(), before + 1);
  const f = await fetch(`${appBase}/files/${body.images[0].file}`, { headers: H });
  assert.equal(f.status, 200);
  assert.equal(f.headers.get('content-type'), 'audio/mpeg');
  const images = await (await api('GET', '/api/gallery')).json();
  assert.ok(!images.some((e) => e.file.endsWith('.mp3')), 'galeri gambar default tidak menampilkan audio');
  const audio = await (await api('GET', '/api/gallery?kind=audio')).json();
  assert.equal(audio.length, 1);
});

test('TTS: batas karakter, format, model belum dipilih, dan gagal dari kenari tidak dicatat sebagai biaya', async () => {
  assert.equal((await api('POST', '/api/speech', { text: 'a'.repeat(4001), model: 'tts-test' })).status, 400);
  assert.equal((await api('POST', '/api/speech', { text: 'halo', model: 'tts-test', format: 'exe' })).status, 400);
  assert.equal((await api('POST', '/api/speech', { text: 'halo' })).status, 400, 'tanpa model dan tanpa default');
  const before = await spentToday();
  const bad = await api('POST', '/api/speech', { text: 'naskah RUSAK', model: 'tts-test' });
  assert.ok(bad.status >= 400);
  assert.equal(await spentToday(), before);
});

test('TTS: biaya di atas ambang butuh approved=true dan tidak memanggil kenari sebelum disetujui', async () => {
  const text = 'a'.repeat(4000); // 4 x Rp15 = Rp60 > ambang Rp50
  const n = calls.length;
  const r = await api('POST', '/api/speech', { text, model: 'tts-test' });
  assert.equal(r.status, 402);
  assert.equal(calls.length, n);
  assert.equal((await api('POST', '/api/speech', { text, model: 'tts-test', approved: true })).status, 200);
});

test('model default suara dari pengaturan Owner dipakai bila model tidak diisi', async () => {
  const put = await api('PUT', '/api/settings', { defaultSpeechModel: 'tts-test', defaultVoice: 'suara-b' });
  assert.equal(put.status, 200);
  const r = await api('POST', '/api/speech', { text: 'Promo gajian dimulai.' });
  assert.equal(r.status, 200);
  assert.equal(calls.at(-1).body.model, 'tts-test');
  assert.equal(calls.at(-1).body.voice, 'suara-b');
  assert.equal((await api('PUT', '/api/settings', { defaultVideoModel: 'nama salah!' })).status, 400);
});

test('video: job asinkron, biaya direservasi sekali lalu video masuk galeri saat selesai', async () => {
  const before = await spentToday();
  const r = await api('POST', '/api/video', { prompt: 'kebaya batik berputar pelan', model: 'video-test', seconds: 5, title: 'Kebaya Putar' });
  assert.equal(r.status, 202, await r.clone().text());
  const job = await r.json();
  assert.equal(job.status, 'running');
  assert.equal(job.costIdr, 50);
  assert.equal(await spentToday(), before + 50, 'reservasi di buku biaya');
  const done = await waitJob(job.id);
  assert.equal(done.status, 'done');
  assert.match(done.file, /^\d{4}-\d{2}-\d{2}_Kenzo_Kebaya-Putar_v1_01\.mp4$/);
  assert.equal(await spentToday(), before + 50, 'tidak dihitung dua kali');
  const vids = await (await api('GET', '/api/gallery?kind=video')).json();
  assert.equal(vids[0].mediaKind, 'video');
  assert.equal(vids[0].durationSec, 5);
  assert.equal((await fetch(`${appBase}/files/${done.file}`, { headers: H })).headers.get('content-type'), 'video/mp4');
  assert.equal((await api('GET', '/api/jobs')).status, 200);
});

test('video: job gagal mengembalikan biaya', async () => {
  const before = await spentToday();
  failNextJob = true;
  const job = await (await api('POST', '/api/video', { prompt: 'adegan gagal render', model: 'video-test', seconds: 4, approved: true })).json();
  assert.equal(await spentToday(), before + 40);
  const done = await waitJob(job.id);
  assert.equal(done.status, 'failed');
  assert.equal(done.refunded, true);
  assert.match(done.error, /render gagal/);
  assert.equal(await spentToday(), before, 'biaya dikembalikan');
});

test('video: batas durasi, satuan harga tak dikenal, dan batas budget harian menahan sebelum memanggil kenari', async () => {
  const n = calls.length;
  assert.equal((await api('POST', '/api/video', { prompt: 'terlalu panjang', model: 'video-test', seconds: 11 })).status, 400);
  assert.equal((await api('POST', '/api/video', { prompt: 'harga misterius', model: 'video-misterius', seconds: 3 })).status, 402);
  await api('PUT', '/api/settings', { dailyBudgetIdr: 100 });
  const r = await api('POST', '/api/video', { prompt: 'melebihi budget', model: 'video-test', seconds: 10, approved: true });
  assert.equal(r.status, 402);
  assert.match((await r.json()).error, /Batas budget harian/);
  assert.equal(calls.length, n, 'kenari tidak dipanggil');
  await api('PUT', '/api/settings', { dailyBudgetIdr: 1000 });
});

test('image-to-video memakai gambar dari galeri; audio/video tidak bisa jadi sumber edit gambar', async () => {
  const { store } = state;
  const [img] = await store.saveBatch({ images: [{ buffer: Buffer.from('iVBORw0KGgo=', 'base64'), mime: 'image/png' }], meta: { kind: 'generate', prompt: 'maskot', costIdr: 0, model: 'x' } });
  const job = await (await api('POST', '/api/video', { prompt: 'maskot melambai', model: 'video-test', seconds: 2, imageId: img.id })).json();
  assert.match(calls.at(-1).body.image, /^data:image\/png;base64,/);
  await waitJob(job.id);
  const audio = (await (await api('GET', '/api/gallery?kind=audio')).json())[0];
  assert.equal((await api('POST', '/api/edit', { sourceId: audio.id, prompt: 'ubah' })).status, 404);
  assert.equal((await api('POST', '/api/video', { prompt: 'x', model: 'video-test', seconds: 2, imageId: audio.id })).status, 400);
});

test('MCP: generate_speech, generate_video + get_video_job, list_gallery kind', async () => {
  const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
  const { StreamableHTTPClientTransport } = await import('@modelcontextprotocol/sdk/client/streamableHttp.js');
  const client = new Client({ name: 't', version: '1' });
  await client.connect(new StreamableHTTPClientTransport(new URL(appBase + '/mcp'), { requestInit: { headers: { Authorization: 'Bearer rahasia' } } }));
  const call = async (name, args) => { const r = await client.callTool({ name, arguments: args }); return { err: r.isError, text: r.content[0].text, content: r.content }; };
  const tools = (await client.listTools()).tools.map((t) => t.name);
  for (const t of ['generate_speech', 'generate_video', 'get_video_job', 'list_speech_models', 'list_video_models']) assert.ok(tools.includes(t), t);
  assert.match((await call('list_speech_models', {})).text, /tts-test .*Rp15 per_1k_chars.*suara-a/);
  const sp = await call('generate_speech', { text: 'Terima kasih sudah belanja.', model: 'tts-test', title: 'Terima Kasih', return_audio: true });
  assert.ok(!sp.err, sp.text);
  assert.match(sp.text, /\.mp3/);
  assert.equal(sp.content.at(-1).type, 'audio');
  const gv = await call('generate_video', { prompt: 'produk berputar di atas meja kayu', model: 'video-test', seconds: 3, title: 'Produk Putar' });
  assert.ok(!gv.err, gv.text);
  const id = gv.text.match(/Job video (\w+)/)[1];
  let st;
  for (let i = 0; i < 4; i++) { st = await call('get_video_job', { job_id: id }); if (/Selesai/.test(st.text)) break; }
  assert.match(st.text, /Selesai: .*\.mp4/);
  assert.match((await call('get_video_job', {})).text, new RegExp(id));
  assert.match((await call('list_gallery', { kind: 'video' })).text, /Produk-Putar/);
  const expensive = await call('generate_video', { prompt: 'video mahal sekali', model: 'video-test', seconds: 9 });
  assert.ok(expensive.err);
  assert.match(expensive.text, /persetujuan Owner/);
  const gi = await call('get_image', { id: (await (await api('GET', '/api/gallery?kind=audio')).json())[0].id });
  assert.match(gi.text, /\(audio\)/);
});
