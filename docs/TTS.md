# Suara (text-to-speech) di Teman Seller Studio

Studio memakai endpoint kenari.id `POST /v1/audio/speech` (kompatibel OpenAI) dengan API key yang sama seperti gambar. Tidak ada kunci atau konfigurasi baru.

## Model (per 4 Des 2026, harga dibaca langsung dari `GET /v1/models`)
| Model | Harga | Catatan |
|---|---|---|
| `gemini-3-8-flash-lite-tts` (default) | Rp350 per 1.000 karakter | 30 suara, format wav, maks 2.500 karakter per permintaan |
| `kokoro-tts` | Rp75 per 1.000 karakter | mp3/opus/aac/flac; dukungan Bahasa Indonesia belum dipastikan, tes dulu |

Ganti model bawaan lewat env `DEFAULT_TTS_MODEL` (opsional).

## MCP (Claude)
- `list_speech_models`: model, harga, suara, format, batas karakter.
- `estimate_speech_cost`: estimasi biaya + sisa budget (tidak mengeluarkan uang).
- `generate_speech`: `text` wajib; opsi `model`, `voice`, `format`, `title`, `role` (default Alya), `client`, `keep`, `approved`, `return_audio`.
- `list_audio`, `keep_audio`, `get_audio_public_url` (tautan HTTPS bertanda tangan, maks 24 jam; dipakai mengunduh audio untuk dipasang ke video).

## REST (butuh login web atau bearer token)
`GET /api/speech/models`, `GET /api/speech/estimate?model=&chars=`, `POST /api/speech`, `GET /api/audio`, `PUT /api/audio/:id/keep`, `POST /api/audio/share`, file: `GET /audio-files/:file?token=`.

## Aturan yang sama dengan gambar
- Penjaga biaya: batas harian/mingguan/bulanan/klien adalah batas keras; biaya di atas `APPROVAL_THRESHOLD_IDR` butuh `approved=true` setelah Owner setuju. Biaya suara masuk `data/ledger.jsonl` yang sama.
- Gagal dari kenari (termasuk error berstatus 200) tidak dicatat sebagai biaya.
- Audio sementara: dihapus setelah `RETENTION_DAYS` (default 7) kecuali `keep=true`. Berkas di `data/audio/`, indeks `data/audio.json`.
- Audio tidak tampil di galeri gambar.

## Tips naskah
Tulis angka dan "Rp" dalam kata ("dua puluh satu ribu lima ratus rupiah") supaya terbaca benar. Pecah naskah panjang per adegan; satu file per adegan memudahkan penyelarasan dengan video.

## Menu "Suara" (web) dan Karakter Suara
Menu **Suara** di dashboard: buat voice over, simpan **karakter suara** (model + suara dasar + arahan cara baca + catatan, per klien, satu default per klien), buat contoh suara, dan lihat riwayat.
- Disimpan di tabel `voice_presets` (`data/studio.db`, ikut volume `./data`). Hapus = hapus lunak.
- kenari tidak menyediakan cloning suara. Arahan cara baca ditulis di depan teks sesuai dokumentasi kenari, jadi **ikut dihitung sebagai karakter berbayar**.
- Karakter milik satu klien tidak bisa dipakai untuk klien lain.
- MCP: `list_voice_presets`, `save_voice_preset`, serta parameter `preset` / `instruction` pada `generate_speech` dan `estimate_speech_cost`.
