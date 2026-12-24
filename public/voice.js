// Menu "Suara": buat voice over, kelola karakter suara, dan riwayat audio.
const $ = (s) => document.querySelector(s);
let h, models = [], presets = [], clients = [], editingId = null, timer;

const el = (tag, className, textContent) => Object.assign(document.createElement(tag), { className: className || '', textContent: textContent || '' });
const option = (value, label) => Object.assign(document.createElement('option'), { value, textContent: label });
const button = (label, onclick, className = 'btn-ghost !px-3 !py-1.5') => Object.assign(el('button', className, label), { type: 'button', onclick });
const same = (a, b) => (a || '').toLowerCase() === (b || '').toLowerCase();
const say = (text, ok) => { const m = $('#v-msg'); m.className = `mt-3 text-sm ${ok === true ? 'text-success' : ok === false ? 'text-danger' : ''}`; m.textContent = text; };
const send = (path, method, body) => h.api(path, { method, body: JSON.stringify(body || {}) });

function player(a) {
  const p = Object.assign(document.createElement('audio'), { controls: true, preload: 'none', src: `/audio-files/${encodeURIComponent(a.file)}${h.tq()}` });
  p.className = 'mt-2 w-full';
  return p;
}

const form = () => ({ model: $('#v-model').value, voice: $('#v-voice').value, instruction: $('#v-instruction').value });

function fillVoices(selected) {
  const m = models.find((x) => x.id === $('#v-model').value);
  const list = m?.voices || [];
  $('#v-voice').replaceChildren(...(list.length ? list.map((v) => option(v, v)) : [option('', '(bawaan model)')]));
  if (list.includes(selected)) $('#v-voice').value = selected;
}

function usePreset(id) {
  const p = presets.find((x) => x.id === id);
  editingId = p?.id || null;
  $('#v-preset').value = editingId || '';
  if (p) {
    $('#v-model').value = p.model;
    fillVoices(p.voice);
    $('#v-instruction').value = p.instruction;
  }
  $('#v-save-as').textContent = p ? 'Simpan perubahan karakter' : 'Simpan sebagai karakter';
  estimate();
}

function fillPresetSelect() {
  const mine = presets.filter((p) => same(p.client, $('#v-client').value));
  $('#v-preset').replaceChildren(option('', 'Tanpa karakter (atur manual)'), ...mine.map((p) => option(p.id, p.name + (p.isDefault ? ' (default)' : ''))));
  usePreset(mine.some((p) => p.id === editingId) ? editingId : mine.find((p) => p.isDefault)?.id || '');
}

function presetCard(p) {
  const card = el('div', 'rounded-lg border border-stroke p-3 text-sm dark:border-strokedark');
  const top = el('div', 'flex flex-wrap items-center gap-2');
  top.append(el('span', 'min-w-0 flex-1 truncate font-medium text-bodydark dark:text-white', p.name));
  if (p.isDefault) top.append(el('span', 'rounded-full bg-primary px-2 py-0.5 text-[10px] font-medium text-white', 'Default'));
  card.append(top, el('div', 'mt-1 text-xs', `${p.voice || 'suara bawaan'} · ${p.model}`), el('div', 'mt-1 line-clamp-2 text-xs opacity-70', p.instruction || '(tanpa arahan)'));
  if (p.sample) card.append(player(p.sample));
  const row = el('div', 'mt-2 flex flex-wrap gap-2');
  row.append(
    button('Pakai', () => { usePreset(p.id); $('#v-text').focus(); }),
    button(p.sample ? 'Buat ulang contoh' : 'Buat contoh suara', () => sample(p)),
  );
  if (!p.isDefault) row.append(button('Jadikan default', async () => { await send(`/voices/${p.id}`, 'PUT', { isDefault: true }); loadVoice(); }));
  row.append(button('Hapus', async () => {
    if (!confirm(`Hapus karakter "${p.name}"?`)) return;
    await send(`/voices/${p.id}`, 'DELETE');
    loadVoice();
  }));
  card.append(row);
  return card;
}

function renderPresets() {
  const client = $('#v-client').value;
  const rows = presets.filter((p) => same(p.client, client)).map(presetCard);
  $('#v-presets').replaceChildren(...rows);
  if (!rows.length) $('#v-presets').textContent = 'Belum ada karakter. Atur suara di kiri lalu klik "Simpan sebagai karakter".';
  $('#v-seed').hidden = Boolean(client);
}

async function sample(p) {
  say(`Membuat contoh suara "${p.name}" (berbayar, sekitar puluhan rupiah)…`);
  try {
    const r = await send(`/voices/${p.id}/sample`, 'POST', { approved: $('#v-appr').checked });
    say(`Contoh "${p.name}" siap, biaya ${h.rp(r.costIdr)}.`, true);
    await loadVoice();
    h.refreshConfig().catch(() => {});
  } catch (e) { say(e.message, false); }
}

function historyItem(a) {
  const d = el('div', 'rounded-lg border border-stroke p-3 text-sm dark:border-strokedark');
  d.append(el('div', 'break-all text-xs font-medium text-bodydark dark:text-white', a.file));
  const info = [a.client && `Klien ${a.client}`, a.preset, a.voice, a.durationSec && `${a.durationSec} dtk`, h.rp(a.costIdr), a.keep ? 'disimpan permanen' : `dihapus ${a.expiresAt.slice(0, 10)}`];
  d.append(el('div', 'mt-1 text-xs', info.filter(Boolean).join(' · ')), el('div', 'mt-1 line-clamp-2 text-xs opacity-70', a.text), player(a));
  const row = el('div', 'mt-2 flex flex-wrap items-center gap-2');
  const dl = Object.assign(el('a', 'btn-ghost !px-3 !py-1.5', 'Unduh'), { href: `/audio-files/${encodeURIComponent(a.file)}${h.tq()}`, download: a.file });
  const note = el('span', 'text-xs');
  row.append(
    dl,
    button(a.keep ? 'Lepas simpan' : 'Simpan permanen', async () => { await send(`/audio/${a.id}/keep`, 'PUT', { keep: !a.keep }); loadHistory(); }),
    button('Salin tautan publik (60 menit)', async () => {
      try { const r = await send('/audio/share', 'POST', { id: a.id, ttlMinutes: 60 }); await h.copy(r.url, note, 'Tautan disalin'); } catch (e) { note.textContent = e.message; }
    }),
    note,
  );
  d.append(row);
  return d;
}

async function loadHistory() {
  const client = $('#v-client').value || '-';
  const items = await h.api(`/audio?limit=30&client=${encodeURIComponent(client)}&q=${encodeURIComponent($('#v-q').value)}`);
  $('#v-history').replaceChildren(...items.map(historyItem));
  if (!items.length) $('#v-history').textContent = 'Belum ada suara.';
}

function estimate() {
  clearTimeout(timer);
  timer = setTimeout(async () => {
    const text = $('#v-text').value.trim(), model = $('#v-model').value;
    const max = models.find((m) => m.id === model)?.maxInputChars;
    $('#v-count').textContent = `${[...text].length} karakter naskah${max ? ` (maks ${max} termasuk arahan)` : ''}`;
    if (!model) return;
    try {
      const q = new URLSearchParams({ model, chars: [...text].length, client: $('#v-client').value, instruction: $('#v-instruction').value });
      const e = await h.api(`/speech/estimate?${q}`);
      $('#v-est').textContent = `Estimasi: ${e.chars} karakter = ${h.rp(e.totalIdr)}.` + (e.needsApproval ? ' Butuh persetujuan Owner.' : '');
      $('#v-appr-wrap').hidden = !e.needsApproval;
    } catch (e) { $('#v-est').textContent = e.message; }
  }, 300);
}

export async function loadVoice() {
  try {
    if (!models.length) {
      models = await h.api('/speech/models');
      $('#v-model').replaceChildren(...models.map((m) => option(m.id, `${m.name} (${m.pricePer1kCharsIdr === null ? 'harga ?' : h.rp(m.pricePer1kCharsIdr)}/1000 karakter)`)));
      fillVoices('Orus');
    }
    ({ presets, clients } = await h.api('/voices'));
    const keep = $('#v-client').value;
    $('#v-client').replaceChildren(option('', 'Teman Seller (internal)'), ...clients.map((c) => option(c, c)));
    if (clients.includes(keep)) $('#v-client').value = keep;
    fillPresetSelect();
    renderPresets();
    await loadHistory();
  } catch (e) { say(e.message, false); }
}

async function savePreset() {
  const cur = presets.find((p) => p.id === editingId);
  try {
    let saved;
    if (cur) saved = await send(`/voices/${cur.id}`, 'PUT', form());
    else {
      const name = prompt('Nama karakter suara:');
      if (!name) return;
      saved = await send('/voices', 'POST', { ...form(), name, client: $('#v-client').value });
    }
    editingId = saved.id;
    await loadVoice();
    say(`Karakter "${saved.name}" tersimpan.`, true);
  } catch (e) { say(e.message, false); }
}

async function generate() {
  const btn = $('#v-go');
  btn.disabled = true;
  say('Memproses…');
  try {
    const r = await send('/speech', 'POST', { ...form(), preset: editingId || undefined, text: $('#v-text').value, title: $('#v-title').value || undefined, client: $('#v-client').value || undefined, keep: $('#v-keep').checked, approved: $('#v-appr').checked });
    say(`Selesai, biaya ${h.rp(r.costIdr)}. Ada di Riwayat suara di bawah.`, true);
    $('#v-appr').checked = false;
    await loadHistory();
  } catch (e) { say(e.message, false); }
  finally { btn.disabled = false; h.refreshConfig().catch(() => {}); estimate(); }
}

export function initVoice(helpers) {
  h = helpers;
  $('#v-client').onchange = () => { editingId = null; fillPresetSelect(); renderPresets(); loadHistory(); };
  $('#v-preset').onchange = () => usePreset($('#v-preset').value);
  $('#v-model').onchange = () => { fillVoices(); estimate(); };
  $('#v-text').oninput = $('#v-instruction').oninput = estimate;
  $('#v-q').oninput = () => loadHistory();
  $('#v-go').onclick = generate;
  $('#v-save-as').onclick = savePreset;
  $('#v-seed').onclick = async () => {
    const r = await send('/voices/seed', 'POST');
    say(r.added.length ? `${r.added.length} karakter ditambahkan.` : 'Karakter awal sudah ada.', true);
    loadVoice();
  };
}
