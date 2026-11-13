# Suara (TTS) dan Video: fondasi v0.2

Penulis: Raka (koordinator) · Status: fondasi backend siap, UI belum · Tanggal: 2026-11-13

## Yang sudah ada di kode
| Bagian | Isi |
|---|---|
| `src/kenari.js` | `listMediaModels('speech'\|'video')`, `speech()` (TTS), `createVideo()` / `getVideo()` (job), normalisasi satuan harga |
| `src/service.js` | `estimateMedia`, `generateSpeech`, `createVideoJob`, `refreshJob`, `startJobWorker`; penjaga budget dan persetujuan dipakai bersama dengan gambar |
| `src/jobs.js` | Penyimpan job asinkron di `data/jobs.json` (tetap ada setelah restart) |
| `src/store.js` | Satu galeri untuk semua media: `mediaKind` = image / audio / video; `addLedger` untuk reservasi dan pengembalian biaya |
| REST | `GET /api/models?kind=speech\|video`, `GET /api/estimate?kind=...`, `POST /api/speech`, `POST /api/video` (202), `GET /api/jobs`, `GET /api/jobs/:id`, `GET /api/gallery?kind=audio\|video\|all` |
| MCP | `list_speech_models`, `generate_speech`, `list_video_models`, `generate_video`, `get_video_job`; `list_gallery` punya `kind` |
| Tes | `test/media.test.js` (11 tes, server kenari tiruan) |

## Aturan yang sama dengan gambar
- Biaya melewati ambang butuh `approved=true` dari Owner; batas harian/mingguan/bulanan dan per klien adalah batas keras.
- Biaya TTS dihitung dari jumlah karakter, video dari durasi, sesuai satuan harga model. Satuan tidak dikenal = biaya tidak diketahui = selalu butuh persetujuan.
- **Video**: biaya direservasi di buku biaya saat job diterima, dikembalikan otomatis jika job gagal atau melewati `VIDEO_JOB_TIMEOUT_MS`. Hasil masuk galeri saat selesai.
- Tidak ada model cadangan otomatis untuk suara/video (mengganti suara diam-diam mengubah hasil, dan video mahal). Model default dipilih Owner; kosong = ditolak dengan daftar model yang tersedia.
- Retensi 7 hari, `keep_image`, tautan publik bertanda tangan (`get_image_public_url`) berlaku juga untuk audio/video.
- Galeri gambar default tidak berubah: audio/video hanya muncul dengan `kind`.
- Default penamaan file: audio `YYYY-MM-DD_Alya_Judul_v1_01.mp3`, video `..._Kenzo_...mp4`.

## PENTING: asumsi yang belum diverifikasi
Dokumentasi kenari untuk suara dan video tidak bisa dibaca saat fondasi ini dibuat, jadi kontrak API-nya diasumsikan dan semuanya bisa diubah lewat `.env`:
1. TTS = `POST {base}/audio/speech` kompatibel OpenAI (`model`, `input`, `voice`, `response_format`, `speed`, `instructions`). Balasan audio biner, atau JSON berisi `b64_json` / `url`.
2. Video = `POST {base}/videos/generations` membuat job (balasan memuat `id`), `GET .../{id}` mengecek status. Status dinormalisasi: completed/succeeded/done = selesai; failed/error/cancelled = gagal; lainnya = berjalan. Hasil dibaca dari `video_url` / `url` / `b64_json`.
3. Model suara/video dikenali dari `endpoints` di `GET /v1/models` (`KENARI_SPEECH_ENDPOINTS`, `KENARI_VIDEO_ENDPOINTS`) dan harganya dari `pricing_lines` (satuan: per 1000 karakter, per karakter, per detik, per menit, per permintaan).

Cara memverifikasi (butuh API key kenari, tidak mengeluarkan uang sampai langkah 4):
1. `curl https://kenari.id/v1/models` lalu lihat model berendpoint selain `images`: catat nama endpoint, `pricing_lines`, dan daftar suara.
2. Sesuaikan `KENARI_*` di `.env`, jalankan `list_speech_models` dan `list_video_models` dari Claude; harga harus tampil.
3. `estimate_cost` lewat `GET /api/estimate?kind=speech&model=...&chars=500`; cocokkan dengan tarif kenari.
4. Uji satu TTS pendek dan satu video 1-2 detik dengan persetujuan Owner. Jika bentuk request/balasan berbeda, ubah hanya `speech()`, `createVideo()`, `getVideo()`, `jobFrom()` di `src/kenari.js` dan sesuaikan `test/media.test.js`.

## Langkah pengembangan berikutnya (usulan urutan)
1. Verifikasi API kenari (di atas), pilih model default dan suara Bahasa Indonesia, isi di Dashboard (pengaturan sudah ada di API: `defaultSpeechModel`, `defaultVoice`, `defaultVideoModel`, `maxSpeechChars`, `maxVideoSeconds`).
2. UI web: tab **Suara** (naskah, pilih suara, estimasi, pemutar audio) dan tab **Video** (prompt, durasi, gambar awal dari galeri, daftar job + progres), galeri berfilter jenis. Jalankan `npm run build:css` setelah menambah kelas Tailwind.
3. Alur konten: naskah Alya -> `generate_speech` (voice sesuai arahan Vina) -> `generate_video` per adegan -> gabung audio + video (butuh ffmpeg di image Docker, belum ada) -> Bita.
4. Batas karakter per permintaan memaksa naskah panjang dipecah per adegan; tambahkan pemecah naskah otomatis dan penggabung audio.
5. Pertimbangkan webhook dari provider (bila kenari menyediakan) menggantikan polling, dan batas jumlah job berjalan bersamaan.
6. Kloning suara (aplikasi Teman Suara di temanseller.com) adalah proyek terpisah; Studio hanya memakai suara bawaan model sampai ada keputusan.

## Perlu persetujuan Owner
- Memakai API key kenari untuk uji suara/video pertama (mengeluarkan uang).
- Memilih model default suara dan video.
- Deploy versi ini ke VPS (aturan kantor: tidak ada deploy tanpa Owner). Tidak ada perubahan skema yang merusak: `data/` lama tetap terbaca, entri lama dianggap gambar.
