import { isIP } from 'node:net';
import { lookup } from 'node:dns/promises';
import * as kenari from './kenari.js';
import * as store from './store.js';

export const MAX_REFERENCE_BYTES = 10 * 1024 * 1024; // 10 MB per gambar
export const MAX_REFERENCES = 4;

const isPrivateIp = (ip) => {
  if (ip.includes(':')) return ip === '::1' || /^f[cd]/i.test(ip) || /^fe80/i.test(ip) || /^::ffff:(10\.|127\.|192\.168\.|169\.254\.|172\.(1[6-9]|2\d|3[01])\.)/i.test(ip);
  const [a, b] = ip.split('.').map(Number);
  return a === 10 || a === 127 || a === 0 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
};

// Hanya https ke host publik (cegah SSRF ke jaringan internal VPS).
export async function assertPublicHttps(urlStr) {
  let u;
  try { u = new URL(urlStr); } catch { throw new Error('URL referensi tidak valid'); }
  if (u.protocol !== 'https:') throw new Error('URL referensi harus https');
  const host = u.hostname.replace(/^\[|\]$/g, '');
  const ips = isIP(host) ? [host] : (await lookup(host, { all: true })).map((r) => r.address);
  if (!ips.length || ips.some(isPrivateIp)) throw new Error('URL referensi mengarah ke alamat non-publik');
  return u;
}

function validate(buffer) {
  if (!buffer.length) throw new Error('Gambar referensi kosong');
  if (buffer.length > MAX_REFERENCE_BYTES) throw new Error(`Gambar referensi melebihi ${MAX_REFERENCE_BYTES / 1024 / 1024} MB`);
  const png = buffer[0] === 0x89 && buffer[1] === 0x50;
  const jpg = buffer[0] === 0xff && buffer[1] === 0xd8;
  const webp = buffer.length > 12 && buffer.toString('ascii', 0, 4) === 'RIFF' && buffer.toString('ascii', 8, 12) === 'WEBP';
  if (!png && !jpg && !webp) throw new Error('Format referensi harus PNG, JPEG, atau WebP');
  return { buffer, mime: kenari.detectMime(buffer) };
}

export function fromBase64(b64) {
  return validate(Buffer.from(String(b64).replace(/^data:[^,]+,/, ''), 'base64'));
}

export async function fromUrl(urlStr, { fetchImpl = fetch } = {}) {
  let current = await assertPublicHttps(urlStr);
  for (let hop = 0; hop < 3; hop++) { // redirect manual agar tiap lompatan diperiksa
    const r = await fetchImpl(current, { redirect: 'manual', signal: AbortSignal.timeout(30000) });
    if (r.status >= 300 && r.status < 400 && r.headers.get('location')) {
      current = await assertPublicHttps(new URL(r.headers.get('location'), current).toString());
      continue;
    }
    if (!r.ok) throw new Error(`Gagal mengunduh referensi (HTTP ${r.status})`);
    const len = Number(r.headers.get('content-length') || 0);
    if (len > MAX_REFERENCE_BYTES) throw new Error('Gambar referensi terlalu besar');
    return validate(Buffer.from(await r.arrayBuffer()));
  }
  throw new Error('Terlalu banyak redirect pada URL referensi');
}

// Simpan satu referensi ke galeri (biaya 0, ikut retensi 7 hari kecuali di-keep) agar bisa dipakai ulang lewat id.
export async function saveReference({ image, title, role, client = '', source = 'mcp' }) {
  const [saved] = await store.saveBatch({
    images: [image],
    meta: { kind: 'reference', prompt: `Referensi produk: ${title || 'Referensi'}`, title: title || 'Referensi', role: role || 'Dito', client, source, model: 'upload', costIdr: 0 },
  });
  return saved;
}

// Gabungkan referensi dari galeri (reference_ids), URL, dan base64 menjadi daftar sumber untuk kenari.edit.
export async function resolveReferences({ ids = [], urls = [], base64 = [] }) {
  const total = ids.length + urls.length + base64.length;
  if (total > MAX_REFERENCES) throw new Error(`Maksimal ${MAX_REFERENCES} gambar referensi per permintaan`);
  const out = [];
  for (const id of ids) {
    const e = await store.getImage(id);
    if (!e) throw new Error(`reference_id ${id} tidak ada di galeri`);
    out.push({ buffer: await store.readImageFile(e.file), mime: e.mime });
  }
  for (const u of urls) out.push(await fromUrl(u));
  for (const b of base64) out.push(fromBase64(b));
  return out;
}
