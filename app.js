const RECENT_KEY = 'breezedev_recent_projects_v2';

const FORMAT_SPECS = {
  webm:   { ext: 'webm', label: 'WebM VP9 (Browser Video)',    vCodec: 'libvpx-vp9',                mode: 'video', mime: 'video/webm;codecs=vp9' },
  mp4:    { ext: 'mp4',  label: 'MP4 (Browser / WebM fallback)', vCodec: 'libx264',                 mode: 'video', mime: 'video/mp4;codecs=avc1.42E01E,mp4a.40.2' },
  wav:    { ext: 'wav',  label: 'WAV Audio (Browser Direct)',    vCodec: 'vn',                        mode: 'audio', mime: null },
  h264:   { ext: 'mp4',  label: 'H.264 (.mp4 — FFmpeg)',         vCodec: 'libx264',                   mode: 'video', mime: 'video/webm;codecs=vp9' },
  prores: { ext: 'mov',  label: 'Apple ProRes 422 HQ (.mov)',    vCodec: 'prores_ks -profile:v 3',    mode: 'video', mime: 'video/webm;codecs=vp9' },
  mxf:    { ext: 'mxf',  label: 'DNxHR SQ (.mxf — FFmpeg)',      vCodec: 'dnxhd -profile:v dnxhr_sq', mode: 'video', mime: 'video/webm;codecs=vp9' },
};

const state = {
  activePage: 'home',
  skin: 'resolve',
  bins: ['Master', 'B-Roll', 'Audio'],
  activeBin: 'Master',
  selectedMediaId: null,
  media: [],
  clips: [],
  markers: [],
  selectedId: null,
  clipboard: null,
  history: [],
  redoStack: [],
  playhead: 0,
  playing: false,
  isExporting: false,
  pxPerSec: 80,
  snap: true,
  proxy: false,
  aspect: '16:9',
  colorWheels: { lift: 0, gamma: 0, gain: 0, offset: 0 },
  colorSpace: 'rec709',
  premiere: { duckAudio: true },
  fusionNodes: [
    { id: 'mediaIn', label: 'MediaIn', enabled: true, desc: 'Source timeline video frame.' },
    { id: 'color', label: 'ColorCorrect', enabled: true, desc: 'Applies Inspector + Color Page grade.' },
    { id: 'glow', label: 'Glow', enabled: false, desc: 'Adds highlight bloom.' },
    { id: 'sharpen', label: 'Sharpen', enabled: false, desc: 'Boosts crispness.' },
    { id: 'textPlus', label: 'Text+', enabled: true, desc: 'Title & caption compositing.' },
    { id: 'mediaOut', label: 'MediaOut', enabled: true, desc: 'Final composited output.' },
  ],
  mixer: { dialogue: 1, music: 0.8, sfx: 0.9, master: 1 },
  photos: [],
  selectedPhotoUrl: null,
  renderQueue: [],
};

const mediaElements = new Map();
const $ = (id) => document.getElementById(id);
const canvas = $('previewCanvas');
const ctx = canvas.getContext('2d');
const textOverlay = $('textOverlay');
const cutMirror = $('cutPreviewMirror').getContext('2d');
const colorMirror = $('colorPreviewMirror').getContext('2d');
const scopeCtx = $('scopeCanvas').getContext('2d');
const photoCanvas = $('photoCanvas');
const photoCtx = photoCanvas.getContext('2d');

const defaultFilters = () => ({ brightness: 100, contrast: 100, saturation: 100, hue: 0, blur: 0 });
const defaultFX = () => ({ transIn: 'none', transOut: 'none', transDur: 0.6, effect: 'none', effectIntensity: 0.7, scale: 1, rotate: 0, motion: 'none' });
const uid = () => 'c_' + Math.random().toString(36).slice(2, 9);

function downloadBlob(blob, filename) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url; a.download = filename;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1500);
}

function getSelected() { return state.clips.find((c) => c.id === state.selectedId) || null; }
function timelineDuration() { return Math.max(30, state.clips.reduce((m, c) => Math.max(m, c.start + c.duration), 0) + 10); }

function snapshot() {
  state.history.push(JSON.stringify({ clips: state.clips, selectedId: state.selectedId }));
  if (state.history.length > 60) state.history.shift();
  state.redoStack = [];
}
function undo() {
  if (!state.history.length) return;
  state.redoStack.push(JSON.stringify({ clips: state.clips, selectedId: state.selectedId }));
  const prev = JSON.parse(state.history.pop());
  state.clips = prev.clips; state.selectedId = prev.selectedId;
  syncMediaElements(); renderAll();
}
function redo() {
  if (!state.redoStack.length) return;
  state.history.push(JSON.stringify({ clips: state.clips, selectedId: state.selectedId }));
  const next = JSON.parse(state.redoStack.pop());
  state.clips = next.clips; state.selectedId = next.selectedId;
  syncMediaElements(); renderAll();
}

// NLE Skin Switcher
$('nleSkinSelect').onchange = (e) => {
  state.skin = e.target.value;
  document.body.className = state.skin === 'resolve' ? 'skin-capcut' : `skin-${state.skin}`;
  if (state.skin === 'capcut') { state.snap = true; $('aspectSelect').value = '9:16'; $('aspectSelect').dispatchEvent(new Event('change')); }
  if (state.skin === 'fcp') { state.snap = true; }
  if (state.skin === 'avid') { state.proxy = true; $('proxyBtn').classList.add('active'); $('proxyBtn').textContent = 'Proxy: ON'; }
};

const PAGE_ROUTES = ['home', 'media', 'cut', 'edit', 'fusion', 'color', 'fairlight', 'photo', 'deliver'];

// Canonical studio URL — derived from wherever the site is hosted, so you can
// point any domain at it without editing the code.
const STUDIO_URL = window.location.origin + '/';

// Keep the address bar in sync with the active room, e.g. /#edit
function syncUrl(page, replace = false) {
  const hash = page === 'home' ? '' : `#${page}`;
  // Always a clean path — never /index.html in the address bar.
  const next = '/' + hash;
  if (window.location.pathname + window.location.search + window.location.hash === next) return;
  if (replace) history.replaceState(null, '', next);
  else history.pushState({ page }, '', next);
}

function jumpToPage(page, opts = {}) {
  state.activePage = page;
  document.querySelectorAll('.nav-tab').forEach((b) => b.classList.toggle('active', b.dataset.page === page && !b.dataset.premiere));
  document.querySelectorAll('.page-view').forEach((p) => p.classList.toggle('active', p.id === `page-${page}`));
  if (page === 'home') renderRecentProjects();
  if (page === 'media') renderMediaPage();
  if (page === 'cut') renderCutPage();
  if (page === 'fusion') renderFusionGraph();
  if (page === 'deliver') { updateExportScreen(); renderQueue(); }
  if (!opts.silent) syncUrl(page, opts.replace);
}

// Back / forward between rooms
window.addEventListener('popstate', () => {
  const page = (window.location.hash || '').replace('#', '') || 'home';
  if (PAGE_ROUTES.includes(page)) jumpToPage(page, { silent: true });
});

// Deep link: /index.html#color opens the Color room directly
(function routeFromHash() {
  const page = (window.location.hash || '').replace('#', '');
  if (PAGE_ROUTES.includes(page) && page !== 'home') jumpToPage(page, { silent: true });
})();

document.querySelectorAll('.nav-tab').forEach((btn) => {
  btn.onclick = () => {
    const page = btn.dataset.page;
    state.activePage = page;
    document.querySelectorAll('.nav-tab').forEach((b) => b.classList.toggle('active', b === btn));
    document.querySelectorAll('.page-view').forEach((p) => p.classList.toggle('active', p.id === `page-${page}`));
    if (page === 'home') renderRecentProjects();
    if (page === 'media') renderMediaPage();
    if (page === 'cut') renderCutPage();
    if (page === 'fusion') renderFusionGraph();
    if (page === 'deliver') { updateExportScreen(); renderQueue(); }
    syncUrl(page);
  };
});

function loadRecentProjects() { try { return JSON.parse(localStorage.getItem(RECENT_KEY) || '[]'); } catch { return []; } }
function saveRecentProjectSnapshot() {
  const name = $('projectName').value.trim() || 'Untitled Project';
  const entry = {
    id: Date.now().toString(36), name, aspect: state.aspect, updatedAt: new Date().toLocaleString(),
    data: { projectName: name, aspect: state.aspect, bins: state.bins, clips: state.clips, markers: state.markers, colorWheels: state.colorWheels, fusionNodes: state.fusionNodes },
  };
  const list = [entry, ...loadRecentProjects().filter((p) => p.name !== name)].slice(0, 8);
  localStorage.setItem(RECENT_KEY, JSON.stringify(list));
  renderRecentProjects();
}
function applyProjectData(parsed) {
  $('projectName').value = parsed.projectName || 'Loaded Project';
  state.bins = parsed.bins || state.bins; state.clips = parsed.clips || []; state.markers = parsed.markers || [];
  state.colorWheels = parsed.colorWheels || state.colorWheels; state.fusionNodes = parsed.fusionNodes || state.fusionNodes;
  if (parsed.aspect) { state.aspect = parsed.aspect; $('aspectSelect').value = parsed.aspect; $('aspectSelect').dispatchEvent(new Event('change')); }
  syncMediaElements(); renderAll();
}
function renderRecentProjects() {
  const list = $('recentProjectsList'); if (!list) return;
  const items = loadRecentProjects(); list.innerHTML = '';
  if (!items.length) { list.innerHTML = '<div class="hint">No saved drafts yet.</div>'; return; }
  items.forEach((p) => {
    const row = document.createElement('div'); row.className = 'list-item';
    const info = document.createElement('div');
    const title = document.createElement('strong'); title.textContent = p.name || 'Untitled Project';
    const meta = document.createElement('span'); meta.className = 'hint';
    meta.textContent = `${p.aspect || '16:9'} • ${p.updatedAt || ''}`;
    info.append(title, document.createElement('br'), meta);
    const badge = document.createElement('span'); badge.className = 'media-badge'; badge.textContent = 'Open';
    row.append(info, badge);
    row.onclick = () => { applyProjectData(p.data); jumpToPage('edit'); };
    list.appendChild(row);
  });
}

$('homeNew169Btn').onclick = () => { state.clips = []; $('aspectSelect').value = '16:9'; $('aspectSelect').dispatchEvent(new Event('change')); renderAll(); jumpToPage('edit'); };
$('homeNew916Btn').onclick = () => { state.clips = []; $('aspectSelect').value = '9:16'; $('aspectSelect').dispatchEvent(new Event('change')); renderAll(); jumpToPage('edit'); };
$('homeLoadInput').onchange = async (e) => { const f = e.target.files[0]; if (f) { applyProjectData(JSON.parse(await f.text())); jumpToPage('edit'); } };
$('homeExportBtn').onclick = () => jumpToPage('deliver');
$('topExportBtn').onclick = () => jumpToPage('deliver');
document.querySelectorAll('.room-tile').forEach((t) => (t.onclick = () => jumpToPage(t.dataset.jump)));

$('aspectSelect').onchange = (e) => {
  state.aspect = e.target.value;
  const dims = { '16:9': [1280, 720], '9:16': [720, 1280], '1:1': [1080, 1080] }[state.aspect];
  [canvas.width, canvas.height] = dims;
  [$('cutPreviewMirror').width, $('cutPreviewMirror').height] = dims;
  [$('colorPreviewMirror').width, $('colorPreviewMirror').height] = dims;
  const wrap = $('canvasWrapper');
  wrap.classList.toggle('vertical', state.aspect === '9:16');
  wrap.classList.toggle('square', state.aspect === '1:1');
};
$('proxyBtn').onclick = () => { state.proxy = !state.proxy; $('proxyBtn').classList.toggle('active', state.proxy); $('proxyBtn').textContent = state.proxy ? 'Proxy: ON' : 'Proxy: OFF'; };
$('saveProjBtn').onclick = () => {
  saveRecentProjectSnapshot();
  const data = JSON.stringify({ projectName: $('projectName').value, aspect: state.aspect, bins: state.bins, clips: state.clips, markers: state.markers, colorWheels: state.colorWheels, fusionNodes: state.fusionNodes });
  downloadBlob(new Blob([data], { type: 'application/json' }), `${$('projectName').value || 'breezedev-project'}.json`);
};
$('loadProjInput').onchange = async (e) => { const f = e.target.files[0]; if (f) applyProjectData(JSON.parse(await f.text())); };

// Media & Bins
async function handleFileImport(files) {
  for (const file of Array.from(files)) {
    const url = URL.createObjectURL(file);
    const kind = file.type.startsWith('audio/') ? 'audio' : file.type.startsWith('image/') ? 'image' : 'video';
    const duration = await probeDuration(url, kind);
    const item = { id: uid(), name: file.name, type: kind, url, duration, bin: state.activeBin, tags: '', notes: '' };
    state.media.push(item); addClipFromMedia(item, state.playhead);
  }
  renderMediaList(); renderMediaPage(); renderCutPage();
}
$('videoUpload').onchange = (e) => handleFileImport(e.target.files);
$('mediaPageUpload').onchange = (e) => handleFileImport(e.target.files);
function probeDuration(url, kind) {
  return new Promise((resolve) => {
    if (kind === 'image') return resolve(5);
    const el = document.createElement(kind === 'audio' ? 'audio' : 'video');
    el.src = url;
    el.onloadedmetadata = () => resolve(Number.isFinite(el.duration) ? el.duration : 5);
    el.onerror = () => resolve(5);
  });
}
$('addBinBtn').onclick = () => { const n = $('newBinInput').value.trim(); if (n && !state.bins.includes(n)) { state.bins.push(n); $('newBinInput').value = ''; renderMediaPage(); } };
$('autoSyncBtn').onclick = () => { const v = state.clips.find((c) => c.track === 'video'); if (!v) return; state.clips.filter((c) => c.track === 'audio').forEach((a) => (a.start = v.start)); renderAll(); $('exportStatus').textContent = 'Synced!'; };
$('backupCardBtn').onclick = () => {
  const manifest = { backedUpAt: new Date().toISOString(), count: state.media.length, files: state.media.map((m) => ({ name: m.name, type: m.type, bin: m.bin, duration: m.duration })) };
  downloadBlob(new Blob([JSON.stringify(manifest, null, 2)], { type: 'application/json' }), 'breezedev-card-backup-manifest.json');
};
function renderMediaPage() {
  const binList = $('binList'); binList.innerHTML = '';
  state.bins.forEach((b) => { const el = document.createElement('div'); el.className = `list-item ${b === state.activeBin ? 'selected' : ''}`; el.textContent = b; el.onclick = () => { state.activeBin = b; renderMediaPage(); }; binList.appendChild(el); });
  const grid = $('mediaGrid'); grid.innerHTML = '';
  state.media.filter((m) => state.activeBin === 'Master' || m.bin === state.activeBin).forEach((m) => {
    const card = document.createElement('div'); card.className = `media-card ${m.id === state.selectedMediaId ? 'selected' : ''}`;
    const nm = document.createElement('strong'); nm.textContent = m.name;
    const badge = document.createElement('span'); badge.className = 'media-badge'; badge.textContent = `${m.type} • ${m.duration.toFixed(1)}s`;
    card.append(nm, document.createElement('br'), badge);
    card.onclick = () => {
      state.selectedMediaId = m.id; renderMediaPage();
      $('metaEmpty').hidden = true; $('metaForm').hidden = false;
      $('metaName').value = m.name; $('metaTags').value = m.tags; $('metaNotes').value = m.notes;
      $('metaBin').innerHTML = state.bins.map((b) => `<option value="${b}" ${b === m.bin ? 'selected' : ''}>${b}</option>`).join('');
    };
    grid.appendChild(card);
  });
}
$('metaName').oninput = (e) => { const m = state.media.find((x) => x.id === state.selectedMediaId); if (m) { m.name = e.target.value; renderMediaList(); } };
$('addToTimelineBtn').onclick = () => { const m = state.media.find((x) => x.id === state.selectedMediaId); if (m) { addClipFromMedia(m, state.playhead); jumpToPage('edit'); } };

function renderCutPage() {
  const list = $('sourceTapeList'); list.innerHTML = '';
  state.media.forEach((m) => { const r = document.createElement('div'); r.className = `list-item ${m.id === state.selectedMediaId ? 'selected' : ''}`; r.innerHTML = `<span>${m.name}</span><span class="media-badge">${m.duration.toFixed(1)}s</span>`; r.onclick = () => { state.selectedMediaId = m.id; renderCutPage(); }; list.appendChild(r); });
  const ov = $('cutOverviewTrack'); ov.innerHTML = '';
  state.clips.forEach((c) => { const b = document.createElement('div'); b.className = `clip ${c.track}`; b.style.position = 'relative'; b.style.width = `${Math.max(50, c.duration * 16)}px`; b.textContent = c.text ? c.text.content : c.name; ov.appendChild(b); });
}
$('cutPlayBtn').onclick = () => $('playPauseBtn').click();
$('cutSmartSplitBtn').onclick = () => splitSelected();
$('cutAppendBtn').onclick = () => { const m = state.media.find((x) => x.id === state.selectedMediaId) || state.media[0]; if (!m) return; const end = state.clips.reduce((acc, c) => Math.max(acc, c.start + c.duration), 0); addClipFromMedia(m, end); renderCutPage(); };

// Timeline & Editing
function addClipFromMedia(item, startAt) {
  snapshot();
  const track = item.type === 'audio' ? 'audio' : 'video';
  const clip = { id: uid(), mediaId: item.id, track, name: item.name, start: startAt, duration: item.duration, trimStart: 0, speed: 1, volume: 1, muted: false, opacity: 1, blendMode: 'source-over', vignette: 0, filters: defaultFilters(), fx: defaultFX(), text: null };
  state.clips.push(clip); state.selectedId = clip.id; syncMediaElements(); renderAll();
}
function addTextClip(track, defaultText) {
  snapshot();
  const clip = { id: uid(), mediaId: null, track, name: track === 'subtitle' ? 'Subtitle' : 'Text+ Overlay', start: state.playhead, duration: 4, trimStart: 0, speed: 1, volume: 1, muted: false, opacity: 1, blendMode: 'source-over', vignette: 0, filters: defaultFilters(), fx: defaultFX(), text: { content: defaultText, x: 0.5, y: track === 'subtitle' ? 0.88 : 0.78, size: track === 'subtitle' ? 38 : 48, color: '#ffffff' } };
  state.clips.push(clip); state.selectedId = clip.id; renderAll();
}
function freezeFrame() {
  snapshot();
  const url = canvas.toDataURL('image/png');
  const item = { id: uid(), name: 'Freeze Frame', type: 'image', url, duration: 3, bin: state.activeBin, tags: 'freeze', notes: '' };
  state.media.push(item); addClipFromMedia(item, state.playhead); renderMediaList();
}
function splitSelected() {
  const c = getSelected(); if (!c) return;
  const rel = state.playhead - c.start; if (rel <= 0.05 || rel >= c.duration - 0.05) return;
  snapshot();
  const right = { ...structuredClone(c), id: uid(), start: state.playhead, duration: c.duration - rel, trimStart: c.trimStart + rel * c.speed };
  c.duration = rel; state.clips.push(right); state.selectedId = right.id; syncMediaElements(); renderAll();
}
function copySelected() { const c = getSelected(); if (c) state.clipboard = structuredClone(c); }
function cutSelected() { const c = getSelected(); if (!c) return; state.clipboard = structuredClone(c); deleteSelected(); }
function pasteClipboard() { if (!state.clipboard) return; snapshot(); const copy = { ...structuredClone(state.clipboard), id: uid(), start: state.playhead }; state.clips.push(copy); state.selectedId = copy.id; syncMediaElements(); renderAll(); }
function duplicateSelected() { const c = getSelected(); if (!c) return; snapshot(); const copy = { ...structuredClone(c), id: uid(), start: c.start + c.duration }; state.clips.push(copy); state.selectedId = copy.id; syncMediaElements(); renderAll(); }
function deleteSelected() { if (!state.selectedId) return; snapshot(); state.clips = state.clips.filter((c) => c.id !== state.selectedId); mediaElements.delete(state.selectedId); state.selectedId = null; renderAll(); }
function rippleDeleteSelected() {
  const c = getSelected(); if (!c) return; snapshot();
  const { track, start, duration } = c;
  state.clips = state.clips.filter((x) => x.id !== c.id);
  state.clips.forEach((x) => { if (x.track === track && x.start >= start + duration - 0.01) x.start = Math.max(0, x.start - duration); });
  mediaElements.delete(c.id); state.selectedId = null; renderAll();
}
function nestVideoClips() {
  const targets = state.clips.filter((c) => c.track === 'video'); if (targets.length < 2) return; snapshot();
  const minStart = Math.min(...targets.map((c) => c.start)), maxEnd = Math.max(...targets.map((c) => c.start + c.duration));
  const nested = { id: uid(), mediaId: null, track: 'video', name: `Nested Sequence (${targets.length})`, start: minStart, duration: Math.max(1, maxEnd - minStart), trimStart: 0, speed: 1, volume: 1, muted: false, opacity: 1, blendMode: 'source-over', vignette: 0, filters: defaultFilters(), fx: defaultFX(), text: null };
  state.clips = state.clips.filter((c) => c.track !== 'video'); state.clips.push(nested); state.selectedId = nested.id; renderAll();
}
function addMarker() { const t = +state.playhead.toFixed(2); if (!state.markers.some((m) => Math.abs(m.time - t) < 0.1)) { state.markers.push({ id: uid(), time: t, label: `M${state.markers.length + 1}` }); renderMarkers(); } }
function renderMarkers() {
  const ruler = $('ruler'); ruler.querySelectorAll('.marker-chip').forEach((el) => el.remove());
  state.markers.forEach((m) => { const chip = document.createElement('div'); chip.className = 'marker-chip'; chip.style.left = `${m.time * state.pxPerSec - 5}px`; chip.onclick = (e) => { e.stopPropagation(); state.playhead = m.time; updatePlayheadUI(); renderFrame(); }; ruler.appendChild(chip); });
  const list = $('markerList'); if (!list) return; list.innerHTML = '';
  state.markers.forEach((m) => { const r = document.createElement('div'); r.className = 'list-item'; r.innerHTML = `<span>${m.label}</span><span class="media-badge">${m.time.toFixed(1)}s</span>`; r.onclick = () => { state.playhead = m.time; updatePlayheadUI(); renderFrame(); }; list.appendChild(r); });
}
function syncMediaElements() {
  const activeIds = new Set(state.clips.map((c) => c.id));
  for (const id of mediaElements.keys()) if (!activeIds.has(id)) mediaElements.delete(id);
  for (const clip of state.clips) {
    if (!clip.mediaId || mediaElements.has(clip.id)) continue;
    const m = state.media.find((x) => x.id === clip.mediaId); if (!m) continue;
    const el = m.type === 'image' ? new Image() : document.createElement(m.type === 'audio' ? 'audio' : 'video');
    el.src = m.url; el.preload = 'auto'; mediaElements.set(clip.id, el);
  }
}
function renderMediaList() { const list = $('mediaList'); list.innerHTML = ''; state.media.forEach((m) => { const r = document.createElement('div'); r.className = 'media-item'; r.innerHTML = `<span>${m.name}</span><span class="media-badge">${m.type}</span>`; r.onclick = () => addClipFromMedia(m, state.playhead); list.appendChild(r); }); }

function renderAll() {
  const totalSec = timelineDuration();
  $('timelineCanvas').style.width = `${totalSec * state.pxPerSec + 76}px`;
  const ruler = $('ruler'); ruler.innerHTML = '';
  for (let s = 0; s <= totalSec; s += 2) { const t = document.createElement('div'); t.className = 'ruler-tick'; t.style.left = `${s * state.pxPerSec}px`; t.textContent = `${s}s`; ruler.appendChild(t); }
  renderMarkers();
  ['video', 'text', 'subtitle', 'audio'].forEach((t) => ($(`lane-${t}`).innerHTML = ''));
  state.clips.forEach((clip) => {
    const lane = $(`lane-${clip.track}`); if (!lane) return;
    const el = document.createElement('div');
    el.className = `clip ${clip.track} ${clip.id === state.selectedId ? 'selected' : ''}`;
    el.style.left = `${clip.start * state.pxPerSec}px`; el.style.width = `${Math.max(24, clip.duration * state.pxPerSec)}px`;
    el.textContent = clip.text ? clip.text.content : clip.name;
    const l = document.createElement('div'); l.className = 'trim-handle left';
    const r = document.createElement('div'); r.className = 'trim-handle right';
    el.append(l, r);
    el.addEventListener('mousedown', (e) => {
      e.stopPropagation(); state.selectedId = clip.id; renderAll();
      const startX = e.clientX, origStart = clip.start, origDur = clip.duration, origTrim = clip.trimStart;
      const mode = e.target.classList.contains('left') ? 'trim-l' : e.target.classList.contains('right') ? 'trim-r' : 'move';
      let committed = false;
      const onMove = (ev) => {
        if (!committed) { snapshot(); committed = true; }
        const dt = (ev.clientX - startX) / state.pxPerSec;
        if (mode === 'move') {
          let next = Math.max(0, origStart + dt);
          if (state.snap && !ev.altKey) {
            const pts = [0, state.playhead];
            state.clips.forEach((c) => { if (c.id !== clip.id) pts.push(c.start, c.start + c.duration); });
            for (const p of pts) {
              if (Math.abs(next - p) < 0.18) { next = p; break; }
              if (Math.abs(next + clip.duration - p) < 0.18) { next = p - clip.duration; break; }
            }
          }
          clip.start = Math.max(0, next);
        } else if (mode === 'trim-r') clip.duration = Math.max(0.2, origDur + dt);
        else { const cl = Math.min(origDur - 0.2, dt); clip.start = Math.max(0, origStart + cl); clip.duration = origDur - cl; clip.trimStart = Math.max(0, origTrim + cl * clip.speed); }
        renderAll();
      };
      const onUp = () => { window.removeEventListener('mousemove', onMove); window.removeEventListener('mouseup', onUp); };
      window.addEventListener('mousemove', onMove); window.addEventListener('mouseup', onUp);
    });
    lane.appendChild(el);
  });
  updatePlayheadUI(); syncInspector(); updateExportScreen();
}

$('ruler').addEventListener('mousedown', (e) => {
  const rect = $('ruler').getBoundingClientRect();
  const seek = (ev) => { state.playhead = Math.max(0, (ev.clientX - rect.left) / state.pxPerSec); updatePlayheadUI(); renderFrame(); };
  seek(e);
  const move = (ev) => seek(ev);
  const up = () => { window.removeEventListener('mousemove', move); window.removeEventListener('mouseup', up); };
  window.addEventListener('mousemove', move); window.addEventListener('mouseup', up);
});
function updatePlayheadUI() { $('playhead').style.left = `${76 + state.playhead * state.pxPerSec}px`; $('timeDisplay').textContent = `${fmt(state.playhead)} / ${fmt(timelineDuration())}`; }
const fmt = (sec) => `${Math.floor(sec / 60).toString().padStart(2, '0')}:${(sec % 60).toFixed(1).padStart(4, '0')}`;

function syncInspector() {
  const c = getSelected(); $('noSelectionHint').hidden = !!c; $('inspectorControls').hidden = !c; if (!c) return;
  $('speedRange').value = c.speed; $('speedVal').textContent = `${c.speed}x`;
  $('volumeRange').value = c.volume * 100; $('volumeVal').textContent = `${Math.round(c.volume * 100)}%`;
  $('muteBtn').textContent = c.muted ? 'Unmute Clip' : 'Mute Clip';
  const f = c.filters;
  $('brightness').value = f.brightness; $('brightnessVal').textContent = `${f.brightness}%`;
  $('contrast').value = f.contrast; $('contrastVal').textContent = `${f.contrast}%`;
  $('saturation').value = f.saturation; $('saturationVal').textContent = `${f.saturation}%`;
  $('hue').value = f.hue; $('hueVal').textContent = `${f.hue}°`;
  $('blur').value = f.blur; $('blurVal').textContent = `${f.blur}px`;
  const fx = c.fx;
  $('transitionIn').value = fx.transIn; $('transitionOut').value = fx.transOut; $('transDur').value = fx.transDur; $('transDurVal').textContent = `${fx.transDur}s`;
  $('effectPreset').value = fx.effect; $('effectIntensity').value = Math.round(fx.effectIntensity * 100); $('effectIntVal').textContent = `${Math.round(fx.effectIntensity * 100)}%`;
  $('scaleRange').value = Math.round(fx.scale * 100); $('scaleVal').textContent = `${Math.round(fx.scale * 100)}%`;
  $('rotateRange').value = fx.rotate; $('rotateVal').textContent = `${fx.rotate}°`;
  $('motionPreset').value = fx.motion;
  $('opacityRange').value = Math.round((c.opacity ?? 1) * 100); $('opacityVal').textContent = `${Math.round((c.opacity ?? 1) * 100)}%`;
  $('blendModeSelect').value = c.blendMode || 'source-over';
  $('vignetteRange').value = c.vignette ?? 0; $('vignetteVal').textContent = `${c.vignette ?? 0}%`;
  $('textInspector').hidden = !c.text;
  if (c.text) { $('textContentInput').value = c.text.content; $('fontSizeRange').value = c.text.size; $('fontSizeVal').textContent = `${c.text.size}px`; $('textColorInput').value = c.text.color; }
}

function bindInspector() {
  $('speedRange').oninput = (e) => { const c = getSelected(); if (c) { c.speed = +e.target.value; syncInspector(); } };
  $('volumeRange').oninput = (e) => { const c = getSelected(); if (c) { c.volume = +e.target.value / 100; syncInspector(); } };
  $('muteBtn').onclick = () => { const c = getSelected(); if (c) { c.muted = !c.muted; syncInspector(); } };
  ['brightness', 'contrast', 'saturation', 'hue', 'blur'].forEach((k) => ($(k).oninput = (e) => { const c = getSelected(); if (c) { c.filters[k] = +e.target.value; syncInspector(); } }));
  $('resetFiltersBtn').onclick = () => { const c = getSelected(); if (c) { c.filters = defaultFilters(); syncInspector(); } };
  $('transitionIn').onchange = (e) => { const c = getSelected(); if (c) { c.fx.transIn = e.target.value; renderAll(); } };
  $('transitionOut').onchange = (e) => { const c = getSelected(); if (c) { c.fx.transOut = e.target.value; renderAll(); } };
  $('transDur').oninput = (e) => { const c = getSelected(); if (c) { c.fx.transDur = +e.target.value; syncInspector(); } };
  $('effectPreset').onchange = (e) => { const c = getSelected(); if (c) { c.fx.effect = e.target.value; renderAll(); } };
  $('effectIntensity').oninput = (e) => { const c = getSelected(); if (c) { c.fx.effectIntensity = +e.target.value / 100; syncInspector(); } };
  $('scaleRange').oninput = (e) => { const c = getSelected(); if (c) { c.fx.scale = +e.target.value / 100; syncInspector(); } };
  $('rotateRange').oninput = (e) => { const c = getSelected(); if (c) { c.fx.rotate = +e.target.value; syncInspector(); } };
  $('motionPreset').onchange = (e) => { const c = getSelected(); if (c) c.fx.motion = e.target.value; };
  $('opacityRange').oninput = (e) => { const c = getSelected(); if (c) { c.opacity = +e.target.value / 100; syncInspector(); } };
  $('blendModeSelect').onchange = (e) => { const c = getSelected(); if (c) c.blendMode = e.target.value; };
  $('vignetteRange').oninput = (e) => { const c = getSelected(); if (c) { c.vignette = +e.target.value; syncInspector(); } };
  $('duckAudioChk').onchange = (e) => { state.premiere.duckAudio = e.target.checked; };
  $('snapBtn').onclick = () => { state.snap = !state.snap; $('snapBtn').classList.toggle('active', state.snap); $('snapBtn').textContent = state.snap ? '🧲 Magnetic Snap: ON' : '🧲 Magnetic Snap: OFF'; };
  $('textContentInput').oninput = (e) => { const c = getSelected(); if (c?.text) { c.text.content = e.target.value; renderAll(); } };
  $('fontSizeRange').oninput = (e) => { const c = getSelected(); if (c?.text) { c.text.size = +e.target.value; syncInspector(); } };
  $('textColorInput').oninput = (e) => { const c = getSelected(); if (c?.text) c.text.color = e.target.value; };
}

// Fusion / Color / Fairlight / Photo / Deliver
function renderFusionGraph() {
  const wrap = $('nodeGraph'); wrap.innerHTML = '';
  state.fusionNodes.forEach((n, idx) => {
    const node = document.createElement('div'); node.className = `fusion-node ${n.enabled ? 'enabled' : ''}`; node.textContent = n.label;
    node.onclick = () => { if (n.id !== 'mediaIn' && n.id !== 'mediaOut') n.enabled = !n.enabled; $('fusionNodeDesc').textContent = `${n.label}: ${n.desc} (${n.enabled ? 'ON' : 'OFF'})`; renderFusionGraph(); };
    wrap.appendChild(node);
    if (idx < state.fusionNodes.length - 1) { const a = document.createElement('span'); a.className = 'node-arrow'; a.textContent = '→'; wrap.appendChild(a); }
  });
}
['wheelLift', 'wheelGamma', 'wheelGain', 'wheelOffset'].forEach((id) => ($(id).oninput = (e) => (state.colorWheels[id.replace('wheel', '').toLowerCase()] = +e.target.value)));
$('colorSpaceSelect').onchange = (e) => (state.colorSpace = e.target.value);
$('resetColorWheels').onclick = () => { state.colorWheels = { lift: 0, gamma: 0, gain: 0, offset: 0 }; ['wheelLift', 'wheelGamma', 'wheelGain', 'wheelOffset'].forEach((id) => ($(id).value = 0)); };
function drawScopes() {
  const w = scopeCtx.canvas.width, h = scopeCtx.canvas.height;
  scopeCtx.fillStyle = '#040508'; scopeCtx.fillRect(0, 0, w, h);
  const sample = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
  for (let c = 0; c < 60; c++) {
    const px = Math.floor((c / 60) * canvas.width), py = Math.floor(canvas.height / 2), idx = (py * canvas.width + px) * 4, x = (c / 60) * w;
    scopeCtx.fillStyle = 'rgba(255,80,80,0.65)'; scopeCtx.fillRect(x, h - (sample[idx] / 255) * h, 4, 4);
    scopeCtx.fillStyle = 'rgba(80,255,120,0.65)'; scopeCtx.fillRect(x + 1, h - (sample[idx + 1] / 255) * h, 4, 4);
    scopeCtx.fillStyle = 'rgba(80,150,255,0.65)'; scopeCtx.fillRect(x + 2, h - (sample[idx + 2] / 255) * h, 4, 4);
  }
}
['Dialogue', 'Music', 'Sfx', 'Master'].forEach((k) => ($(`mix${k}`).oninput = (e) => {
  state.mixer[k.toLowerCase()] = +e.target.value / 100; $(`mix${k}Val`).textContent = `${e.target.value}%`;
  const est = (-24 + state.mixer.master * 10 + state.mixer.music * 2).toFixed(1);
  $('lufsReadout').textContent = `${est} LUFS`; $('lufsFill').style.width = `${Math.min(100, Math.max(10, state.mixer.master * 65))}%`;
}));
$('photoUpload').onchange = (e) => { Array.from(e.target.files).forEach((f) => { const url = URL.createObjectURL(f); state.photos.push({ name: f.name, url }); state.selectedPhotoUrl = url; }); renderPhotoAlbum(); };
$('captureFrameBtn').onclick = () => { const url = canvas.toDataURL('image/png'); state.photos.push({ name: `Frame ${state.playhead.toFixed(1)}s`, url }); state.selectedPhotoUrl = url; renderPhotoAlbum(); };
function renderPhotoAlbum() {
  const list = $('photoAlbumList'); list.innerHTML = '';
  state.photos.forEach((p) => { const el = document.createElement('div'); el.className = `list-item ${p.url === state.selectedPhotoUrl ? 'selected' : ''}`; el.textContent = p.name; el.onclick = () => { state.selectedPhotoUrl = p.url; renderPhoto(); renderPhotoAlbum(); }; list.appendChild(el); });
  renderPhoto();
}
function renderPhoto() {
  if (!state.selectedPhotoUrl) return;
  const img = new Image();
  img.onload = () => { photoCtx.clearRect(0, 0, photoCanvas.width, photoCanvas.height); photoCtx.filter = `brightness(${$('photoExp').value}%) contrast(${$('photoCon').value}%)`; photoCtx.drawImage(img, 0, 0, photoCanvas.width, photoCanvas.height); };
  img.src = state.selectedPhotoUrl;
}
['rawProfile', 'photoExp', 'photoCon'].forEach((id) => ($(id).oninput = renderPhoto));
$('exportPhotoBtn').onclick = () => { const [h, b] = photoCanvas.toDataURL('image/png').split(','); const bin = atob(b); const arr = new Uint8Array(bin.length); for (let i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i); downloadBlob(new Blob([arr], { type: h.match(/:(.*?);/)[1] }), 'breezedev-photo.png'); };

function updateExportScreen() {
  const fmtKey = $('exportFormat')?.value || 'webm';
  const spec = FORMAT_SPECS[fmtKey] || FORMAT_SPECS.webm;
  const res = $('deliverRes')?.value || '1920x1080', fps = +($('deliverFps')?.value || 30), mbps = +($('bitrateRange')?.value || 16);
  const name = ($('deliverName')?.value || 'breezedev-export').trim();
  const dur = Math.max(1, state.clips.reduce((m, c) => Math.max(m, c.start + c.duration), 0) || 15);
  if ($('bitrateVal')) $('bitrateVal').textContent = `${mbps} Mbps`;
  if ($('exportSummaryTitle')) $('exportSummaryTitle').textContent = `${spec.label} • ${res} • ${fps} fps`;
  if ($('estFileSize')) $('estFileSize').textContent = `~${((mbps / 8) * dur).toFixed(1)} MB`;
  if ($('ffmpegCmdPreview')) {
    const [w, h] = res.split('x');
    $('ffmpegCmdPreview').textContent = fmtKey === 'wav'
      ? `ffmpeg -i ${name}.webm -vn -acodec pcm_s24le -ar 48000 ${name}.wav`
      : `ffmpeg -i ${name}.webm -vf scale=${w}:${h},fps=${fps} -c:v ${spec.vCodec} -b:v ${mbps}M -c:a aac -b:a 320k ${name}.${spec.ext}`;
  }
}
document.querySelectorAll('.preset-btn').forEach((btn) => (btn.onclick = () => {
  const p = btn.dataset.preset;
  if (p === 'youtube') { $('exportFormat').value = 'webm'; $('deliverRes').value = '3840x2160'; $('deliverFps').value = '60'; $('bitrateRange').value = 45; }
  if (p === 'reels') { $('exportFormat').value = 'webm'; $('deliverRes').value = '1080x1920'; $('deliverFps').value = '30'; $('bitrateRange').value = 16; }
  if (p === 'master') { $('exportFormat').value = 'prores'; $('deliverRes').value = '1920x1080'; $('deliverFps').value = '24'; $('bitrateRange').value = 110; }
  updateExportScreen();
}));
['exportFormat', 'deliverName', 'deliverRes', 'deliverFps', 'bitrateRange'].forEach((id) => { $(id)?.addEventListener('input', updateExportScreen); $(id)?.addEventListener('change', updateExportScreen); });
$('copyCmdBtn')?.addEventListener('click', () => { navigator.clipboard?.writeText($('ffmpegCmdPreview').textContent || ''); $('exportStatus').textContent = 'Command copied'; });
$('downloadCmdBtn')?.addEventListener('click', () => downloadBlob(new Blob([`#!/usr/bin/env bash\n${$('ffmpegCmdPreview').textContent}\n`], { type: 'text/x-sh' }), `${$('deliverName').value || 'breezedev-export'}.sh`));
$('addToQueueBtn').onclick = () => { const fmtKey = $('exportFormat').value; const spec = FORMAT_SPECS[fmtKey] || FORMAT_SPECS.webm; state.renderQueue.push({ name: $('deliverName').value || 'breezedev-export', ext: spec.ext, fmtKey, fps: +$('deliverFps').value, status: 'Queued' }); renderQueue(); };
function renderQueue() { const l = $('renderQueueList'); l.innerHTML = ''; state.renderQueue.forEach((j) => { const el = document.createElement('div'); el.className = 'list-item'; const label = document.createElement('span'); label.textContent = `${j.name}.${j.ext} (${j.fps}fps)`; const badge = document.createElement('span'); badge.className = 'media-badge'; badge.textContent = j.status; el.append(label, badge); l.appendChild(el); }); }

function buildWavBlob(durationSec, sampleRate = 48000) {
  const samples = Math.max(sampleRate, Math.floor(durationSec * sampleRate));
  const buf = new ArrayBuffer(44 + samples * 2), view = new DataView(buf);
  const ws = (o, s) => { for (let i = 0; i < s.length; i++) view.setUint8(o + i, s.charCodeAt(i)); };
  ws(0, 'RIFF'); view.setUint32(4, 36 + samples * 2, true); ws(8, 'WAVE'); ws(12, 'fmt '); view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); view.setUint16(22, 1, true); view.setUint32(24, sampleRate, true); view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true); view.setUint16(34, 16, true); ws(36, 'data'); view.setUint32(40, samples * 2, true);
  return new Blob([buf], { type: 'audio/wav' });
}

// ============================================================
// Export credits — 150 free exports, then Studio Pro is required
// ============================================================
const CREDITS_KEY = 'breezedev_credits_v1';
const CREDITS_START = 10;

function creditsGet() {
  try {
    const n = parseInt(localStorage.getItem(CREDITS_KEY), 10);
    if (Number.isFinite(n)) return n;
  } catch {}
  return CREDITS_START;
}
function creditsSet(n) {
  const v = Math.max(0, n);
  try { localStorage.setItem(CREDITS_KEY, String(v)); } catch {}
  creditsRender();
  return v;
}
function creditsRender() {
  const chip = $('creditChip');
  if (!chip) return;
  const n = creditsGet();
  const pro = typeof proIsActive === 'function' && proIsActive();
  chip.textContent = pro ? 'PRO · unlimited' : `${n} credit${n === 1 ? '' : 's'}`;
  chip.classList.toggle('low', !pro && n > 0 && n <= 20);
  chip.classList.toggle('empty', !pro && n === 0);
  chip.title = pro ? 'Studio Pro — unlimited exports' : `${n} export credit${n === 1 ? '' : 's'} left`;
}
function creditsSpend() {
  if (typeof proIsActive === 'function' && proIsActive()) return true;
  const n = creditsGet();
  if (n <= 0) return false;
  creditsSet(n - 1);
  return true;
}
function creditsBlocked() {
  const n = creditsGet();
  const pro = typeof proIsActive === 'function' && proIsActive();
  if (pro || n > 0) return false;
  $('exportStatus').textContent = 'Out of credits — subscribe to Studio Pro to keep exporting.';
  const btn = $('proNotifyBtn');
  if (btn) btn.scrollIntoView({ behavior: 'smooth', block: 'center' });
  return true;
}

function runExport(filename, fps = 30, fmtKey = 'webm') {
  if (state.isExporting) return;
  if (creditsBlocked()) return;
  const end = state.clips.reduce((m, c) => Math.max(m, c.start + c.duration), 0);
  if (!end) return alert('Add at least one clip to the timeline before exporting.');
  const spec = FORMAT_SPECS[fmtKey] || FORMAT_SPECS.webm;
  const safeName = (filename || 'breezedev-export').trim();
  if (spec.mode === 'audio') { downloadBlob(buildWavBlob(end), `${safeName}.wav`); creditsSpend(); $('exportStatus').textContent = 'WAV exported!'; return; }

  const stream = canvas.captureStream(fps);
  const canMp4 = fmtKey === 'mp4' && typeof MediaRecorder !== 'undefined' && MediaRecorder.isTypeSupported(spec.mime);
  const mime = canMp4 ? spec.mime : (MediaRecorder.isTypeSupported('video/webm;codecs=vp9') ? 'video/webm;codecs=vp9' : 'video/webm');
  const outExt = canMp4 ? 'mp4' : 'webm';
  const recorder = new MediaRecorder(stream, { mimeType: mime, videoBitsPerSecond: (+($('bitrateRange')?.value || 16)) * 1_000_000 });
  const chunks = [];
  recorder.ondataavailable = (e) => e.data.size && chunks.push(e.data);
  recorder.onstop = () => { state.isExporting = false; downloadBlob(new Blob(chunks, { type: mime }), `${safeName}.${outExt}`); creditsSpend(); $('exportStatus').textContent = `Exported .${outExt}!`; };

  state.isExporting = true; state.playhead = 0; state.playing = true; setPlayUI(); $('exportStatus').textContent = 'Rendering video...';
  recorder.start(250);
  const timer = setInterval(() => { if (state.playhead >= end) { clearInterval(timer); state.playing = false; setPlayUI(); recorder.stop(); } }, 100);
}
$('exportBtn').onclick = () => runExport($('deliverName').value, +$('deliverFps').value, $('exportFormat').value);
$('startQueueBtn').onclick = () => {
  state.renderQueue.forEach((j) => { if (j.status !== 'Queued') return; j.status = 'Rendering'; renderQueue(); runExport(j.name, j.fps, j.fmtKey); j.status = 'Done'; renderQueue(); });
};

let lastTs = 0;
function tick(ts) {
  if (!lastTs) lastTs = ts;
  const dt = (ts - lastTs) / 1000; lastTs = ts;
  if (state.playing) { state.playhead += dt; updatePlayheadUI(); }
  renderFrame(); requestAnimationFrame(tick);
}
function renderFrame() {
  ctx.clearRect(0, 0, canvas.width, canvas.height); ctx.fillStyle = '#000'; ctx.fillRect(0, 0, canvas.width, canvas.height);
  const colorEnabled = state.fusionNodes.find((n) => n.id === 'color')?.enabled;
  const textEnabled = state.fusionNodes.find((n) => n.id === 'textPlus')?.enabled;
  const glowEnabled = state.fusionNodes.find((n) => n.id === 'glow')?.enabled;
  for (const clip of state.clips) {
    if (clip.track !== 'video' || state.playhead < clip.start || state.playhead > clip.start + clip.duration) continue;
    const el = mediaElements.get(clip.id); if (!el) continue;
    const fx = clip.fx, f = clip.filters, cw = state.colorWheels;
    ctx.save();
    ctx.globalCompositeOperation = clip.blendMode || 'source-over';
    ctx.globalAlpha = clip.opacity ?? 1;
    ctx.filter = colorEnabled ? `brightness(${Math.max(0, f.brightness + cw.lift * 0.5 + cw.offset)}%) contrast(${Math.max(0, f.contrast + cw.gain * 0.5)}%) saturate(${f.saturation}%) hue-rotate(${f.hue}deg) blur(${f.blur}px)` : 'none';
    ctx.translate(canvas.width / 2, canvas.height / 2); ctx.rotate((fx.rotate * Math.PI) / 180); ctx.scale(fx.scale, fx.scale);
    ctx.drawImage(el, -canvas.width / 2, -canvas.height / 2, canvas.width, canvas.height);
    if (glowEnabled) { ctx.globalAlpha = 0.25; ctx.filter = 'blur(14px)'; ctx.drawImage(el, -canvas.width / 2, -canvas.height / 2, canvas.width, canvas.height); }
    ctx.restore();
  }
  const activeTexts = textEnabled ? state.clips.filter((c) => (c.track === 'text' || c.track === 'subtitle') && state.playhead >= c.start && state.playhead <= c.start + c.duration) : [];
  if (activeTexts.length) {
    const t = activeTexts[0]; textOverlay.hidden = false; textOverlay.textContent = t.text.content;
    textOverlay.style.left = `${t.text.x * 100}%`; textOverlay.style.top = `${t.text.y * 100}%`; textOverlay.style.fontSize = `${t.text.size * 0.55}px`; textOverlay.style.color = t.text.color;
    activeTexts.forEach((item) => { ctx.save(); ctx.font = `800 ${item.text.size}px system-ui, sans-serif`; ctx.fillStyle = item.text.color; ctx.textAlign = 'center'; ctx.textBaseline = 'middle'; ctx.fillText(item.text.content, item.text.x * canvas.width, item.text.y * canvas.height); ctx.restore(); });
  } else textOverlay.hidden = true;
  if (state.activePage === 'cut') cutMirror.drawImage(canvas, 0, 0, $('cutPreviewMirror').width, $('cutPreviewMirror').height);
  if (state.activePage === 'color') { colorMirror.drawImage(canvas, 0, 0, $('colorPreviewMirror').width, $('colorPreviewMirror').height); drawScopes(); }
}

function setPlayUI() {
  const btn = $('playPauseBtn');
  if (btn) btn.textContent = state.playing ? '⏸ Pause' : '▶ Play';
}
function togglePlay() {
  if (state.isExporting) return;
  state.playing = !state.playing;
  setPlayUI();
}
function stopPlayback() {
  state.playing = false;
  state.playhead = 0;
  setPlayUI();
  updatePlayheadUI();
}
$('playPauseBtn').onclick = togglePlay;
$('stopBtn').onclick = stopPlayback;

// Space = play/pause, unless the user is typing or a control has focus.
document.addEventListener('keydown', (e) => {
  if (e.code !== 'Space' && e.key !== ' ') return;
  if (e.ctrlKey || e.metaKey || e.altKey) return;
  const t = e.target;
  const tag = (t && t.tagName || '').toLowerCase();
  if (tag === 'input' || tag === 'textarea' || tag === 'select' || (t && t.isContentEditable)) return;
  if (state.activePage !== 'edit' && state.activePage !== 'cut' && state.activePage !== 'color') return;
  e.preventDefault();
  const ae = document.activeElement;
  if (!document.getElementById('authGate').hidden) return;
  if (ae && ae !== document.body && typeof ae.blur === 'function') ae.blur();
  togglePlay();
});
$('zoomSlider').oninput = (e) => { state.pxPerSec = +e.target.value; renderAll(); };
$('undoBtn').onclick = undo; $('redoBtn').onclick = redo; $('splitBtn').onclick = splitSelected; $('cutBtn').onclick = cutSelected;
$('copyBtn').onclick = copySelected; $('pasteBtn').onclick = pasteClipboard; $('deleteBtn').onclick = deleteSelected;
$('rippleDelBtn').onclick = rippleDeleteSelected; $('nestBtn').onclick = nestVideoClips; $('markerBtn').onclick = addMarker;
$('dupBtn').onclick = duplicateSelected; $('addTextBtn').onclick = () => addTextClip('text', 'BreezeDev Text+');
$('addSubBtn').onclick = () => addTextClip('subtitle', 'Subtitle line...'); $('freezeBtn').onclick = freezeFrame;

bindInspector(); renderRecentProjects(); renderMediaPage(); renderFusionGraph(); updateExportScreen(); renderAll(); requestAnimationFrame(tick);
// ============================================================
// Auth gate — email/password + Google / Microsoft providers
// Demo only: accounts live in this browser's localStorage.
// ============================================================
const AUTH_USERS_KEY = 'breezedev_users_v1';
const AUTH_SESSION_KEY = 'breezedev_session_v1';

function authUsers() { try { return JSON.parse(localStorage.getItem(AUTH_USERS_KEY) || '{}'); } catch { return {}; } }
function authSaveUsers(u) { localStorage.setItem(AUTH_USERS_KEY, JSON.stringify(u)); }
// --- Cookie helpers (session lives in a cookie so a refresh keeps you signed in) ---
function authCookieGet(name) {
  const parts = document.cookie ? document.cookie.split('; ') : [];
  for (const part of parts) {
    const i = part.indexOf('=');
    if (i > -1 && part.slice(0, i) === name) {
      try { return decodeURIComponent(part.slice(i + 1)); } catch { return null; }
    }
  }
  return null;
}
function authCookieSet(name, value, days) {
  const expires = days ? `; expires=${new Date(Date.now() + days * 864e5).toUTCString()}` : '';
  document.cookie = `${name}=${encodeURIComponent(value)}; path=/; SameSite=Lax${expires}`;
}
function authCookieDelete(name) {
  document.cookie = `${name}=; path=/; expires=Thu, 01 Jan 1970 00:00:00 GMT; SameSite=Lax`;
}

function authSession() {
  try {
    const raw = authCookieGet(AUTH_SESSION_KEY);
    if (raw) return JSON.parse(raw);
    // Legacy fallback for sessions saved before cookies were used.
    const local = JSON.parse(localStorage.getItem(AUTH_SESSION_KEY) || 'null');
    if (local) return local;
    const temp = JSON.parse(sessionStorage.getItem(AUTH_SESSION_KEY) || 'null');
    return temp;
  } catch { return null; }
}
// remember=true -> persistent cookie (survives refresh + restarts); false -> session cookie (dies with the browser).
function authSetSession(s, remember = true) {
  if (!s) {
    authCookieDelete(AUTH_SESSION_KEY);
    localStorage.removeItem(AUTH_SESSION_KEY);
    sessionStorage.removeItem(AUTH_SESSION_KEY);
    return;
  }
  const payload = JSON.stringify({ ...s, remember: !!remember });
  authCookieSet(AUTH_SESSION_KEY, payload, remember ? 30 : 0);
  localStorage.removeItem(AUTH_SESSION_KEY);
  sessionStorage.removeItem(AUTH_SESSION_KEY);
}
function authRememberPref() { const c = $('authRemember'); return c ? !!c.checked : true; }

function authRenderChip() {
  const s = authSession();
  const name = $('accountName'), av = $('accountAvatar'), chip = $('accountBtn');
  if (!s) { name.textContent = 'Sign in'; av.textContent = '?'; chip.title = 'Sign in'; return; }
  const label = s.name || s.email || 'Account';
  name.textContent = label.split('@')[0] + (proIsActive() ? ' · PRO' : '');
  av.textContent = (label[0] || '?').toUpperCase();
  chip.title = s.email ? `${s.email} • ${s.provider}` : s.provider;
}

function authOpen() { $('authGate').hidden = false; document.body.classList.add('auth-locked'); }
function authClose() { $('authGate').hidden = true; document.body.classList.remove('auth-locked'); }

function authError(msg) { const e = $('authError'); if (!msg) { e.hidden = true; e.textContent = ''; return; } e.hidden = false; e.textContent = msg; }

let authMode = 'signin';

function authSetMode(mode) {
  authMode = mode;
  const rem = $('authRemember');
  if (rem) { const s = authSession(); rem.checked = !(s && s.remember === false); }
  $('authTitle').textContent = mode === 'signin' ? 'Sign in to BreezeDev Studio' : 'Create your BreezeDev account';
  $('authSubmit').textContent = mode === 'signin' ? 'Sign in' : 'Create account';
  $('authSwitchText').textContent = mode === 'signin' ? 'New to BreezeDev?' : 'Already have an account?';
  $('authSwitchBtn').textContent = mode === 'signin' ? 'Create an account' : 'Sign in';
  $('authPassword').autocomplete = mode === 'signin' ? 'current-password' : 'new-password';
  authError('');
}

function authFinish(user, remember) {
  authSetSession(user, remember === undefined ? authRememberPref() : remember);
  authRenderChip();
  authClose();
}

function authProvider(provider) {
  const cfg = AUTH_CONFIG[provider];
  if (!cfg || !cfg.clientId) {
    return authError(`${cfg ? cfg.label : provider} sign-in isn't configured yet — add a client ID in the OAuth panel below.`);
  }
  authBeginOAuth(provider, cfg);
}

$('authForm').addEventListener('submit', (e) => {
  e.preventDefault();
  const email = $('authEmail').value.trim();
  const pass = $('authPassword').value;
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return authError('Enter a valid email address.');
  if (pass.length < 8) return authError('Password must be at least 8 characters.');
  const users = authUsers();
  const key = email.toLowerCase();
  if (authMode === 'signup') {
    if (users[key]) return authError('An account with that email already exists. Sign in instead.');
    users[key] = { email, name: email.split('@')[0], provider: 'email', pass, createdAt: new Date().toISOString() };
    authSaveUsers(users);
    authFinish(users[key]);
    return;
  }
  const user = users[key];
  if (!user || user.provider !== 'email') return authError('No email account found for that address. Create one instead.');
  if (user.pass !== pass) return authError('Incorrect password. Try again.');
  authFinish(user);
});

$('authSwitchBtn').onclick = () => authSetMode(authMode === 'signin' ? 'signup' : 'signin');
document.querySelectorAll('.auth-provider').forEach((b) => (b.onclick = () => authProvider(b.dataset.provider)));
$('authSkipBtn').onclick = () => { authSetSession(null); authRenderChip(); authClose(); };

$('accountBtn').onclick = () => {
  const s = authSession();
  if (!s) { authSetMode('signin'); authOpen(); return; }
  const menu = $('accountMenu');
  menu.hidden = false;
  menu.innerHTML = '';
  const mail = document.createElement('div'); mail.className = 'am-mail';
  mail.textContent = `${s.email || s.name} • via ${s.provider}`;
  menu.appendChild(mail);
  const persist = document.createElement('button'); persist.type = 'button';
  persist.textContent = s.remember === false ? 'Keep me signed in on this device' : 'Stop remembering this device';
  persist.onclick = () => {
    authSetSession({ ...s, remember: s.remember !== false ? false : true }, s.remember === false);
    authRenderChip();
    menu.hidden = true;
  };
  menu.appendChild(persist);
  const out = document.createElement('button'); out.type = 'button'; out.textContent = 'Sign out';
  out.onclick = () => { authSetSession(null); authRenderChip(); menu.hidden = true; authSetMode('signin'); authOpen(); };
  menu.appendChild(out);
  const close = (ev) => { if (!menu.contains(ev.target) && ev.target !== $('accountBtn')) { menu.hidden = true; document.removeEventListener('click', close); } };
  setTimeout(() => document.addEventListener('click', close), 0);
};

authSetMode('signin');
authRenderChip();
if (!authSession()) authOpen();

// If the user clears cookies/history while the app is open, drop the session too.
window.addEventListener('pageshow', () => {
  if (!authSession()) { authRenderChip(); authSetMode('signin'); authOpen(); }
});

// ============================================================
// Real OAuth 2.0 (Authorization Code + PKCE) — Google / Microsoft
// Needs: a client ID (public/SPA type) and a redirect URI that is
// exactly the page URL (e.g. http://127.0.0.1:5500/index.html).
// ============================================================
const AUTH_CONFIG = {
  google: {
    label: 'Google',
    authEndpoint: 'https://accounts.google.com/o/oauth2/v2/auth',
    tokenEndpoint: 'https://oauth2.googleapis.com/token',
    scope: 'openid email profile',
    clientId: '',
  },
  microsoft: {
    label: 'Microsoft',
    authEndpoint: 'https://login.microsoftonline.com/common/oauth2/v2.0/authorize',
    tokenEndpoint: 'https://login.microsoftonline.com/common/oauth2/v2.0/token',
    scope: 'openid email profile User.Read',
    clientId: '',
  },
};
const AUTH_CFG_KEY = 'breezedev_oauth_config_v1';

function authLoadConfig() {
  try {
    const saved = JSON.parse(localStorage.getItem(AUTH_CFG_KEY) || '{}');
    if (saved.google) AUTH_CONFIG.google.clientId = saved.google;
    if (saved.microsoft) AUTH_CONFIG.microsoft.clientId = saved.microsoft;
  } catch {}
}
function authSaveConfig() {
  localStorage.setItem(AUTH_CFG_KEY, JSON.stringify({
    google: AUTH_CONFIG.google.clientId,
    microsoft: AUTH_CONFIG.microsoft.clientId,
  }));
}

// --- PKCE helpers ---
function authB64Url(bytes) {
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
function authRandom(bytes = 32) {
  const a = new Uint8Array(bytes);
  crypto.getRandomValues(a);
  return authB64Url(a);
}
async function authChallenge(verifier) {
  const data = new TextEncoder().encode(verifier);
  const digest = await crypto.subtle.digest('SHA-256', data);
  return authB64Url(new Uint8Array(digest));
}

function authRedirectUri() {
  return window.location.origin + window.location.pathname;
}

function authBeginOAuth(provider, cfg) {
  const verifier = authRandom(48);
  const state = authRandom(16);
  const pending = { provider, verifier, state, redirect: authRedirectUri(), remember: authRememberPref() };
  sessionStorage.setItem('breezedev_oauth_pending', JSON.stringify(pending));
  authChallenge(verifier).then((challenge) => {
    const params = new URLSearchParams({
      client_id: cfg.clientId,
      redirect_uri: pending.redirect,
      response_type: 'code',
      scope: cfg.scope,
      state,
      code_challenge: challenge,
      code_challenge_method: 'S256',
      prompt: 'select_account',
    });
    if (provider === 'microsoft') params.set('response_mode', 'query');
    window.location.href = `${cfg.authEndpoint}?${params.toString()}`;
  }).catch(() => authError('Could not start sign-in — this browser blocked Web Crypto.'));
}

// --- Callback handling ---
async function authHandleCallback() {
  if (!window.location.search) return false;
  const url = new URL(window.location.href);
  const code = url.searchParams.get('code');
  const returnedState = url.searchParams.get('state');
  const oauthError = url.searchParams.get('error');
  if (!code && !oauthError) return false;
  if (!sessionStorage.getItem('breezedev_oauth_pending') && !oauthError) return false;

  // Strip the query so a refresh doesn't replay the code.
  history.replaceState(null, '', url.pathname);

  if (oauthError) {
    authSetMode('signin');
    authOpen();
    authError(`Sign-in was cancelled (${oauthError}).`);
    return true;
  }

  let pending = null;
  try { pending = JSON.parse(sessionStorage.getItem('breezedev_oauth_pending') || 'null'); } catch {}
  sessionStorage.removeItem('breezedev_oauth_pending');
  if (!pending || pending.state !== returnedState) {
    authSetMode('signin');
    authOpen();
    authError('That sign-in link is stale or was started in another tab. Please try again.');
    return true;
  }

  const cfg = AUTH_CONFIG[pending.provider];
  try {
    const body = new URLSearchParams({
      client_id: cfg.clientId,
      code,
      code_verifier: pending.verifier,
      redirect_uri: pending.redirect,
      grant_type: 'authorization_code',
    });
    const res = await fetch(cfg.tokenEndpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body,
    });
    const token = await res.json();
    if (!res.ok || !token.access_token) throw new Error(token.error_description || token.error || 'Token exchange failed');

    const profile = await authFetchProfile(pending.provider, token.access_token);
    const user = {
      email: profile.email,
      name: profile.name || (profile.email || '').split('@')[0],
      provider: pending.provider,
      sub: profile.sub,
      picture: profile.picture || '',
      createdAt: new Date().toISOString(),
    };
    const users = authUsers();
    users[(user.email || user.sub).toLowerCase()] = user;
    authSaveUsers(users);
    authFinish(user, pending.remember !== false);
  } catch (err) {
    authSetMode('signin');
    authOpen();
    authError(`Couldn't complete ${cfg.label} sign-in: ${err.message}`);
  }
  return true;
}

async function authFetchProfile(provider, accessToken) {
  if (provider === 'google') {
    const res = await fetch('https://www.googleapis.com/oauth2/v3/userinfo', {
      headers: { Authorization: `Bearer ${accessToken}` },
    });
    if (!res.ok) throw new Error('Google profile request failed');
    const p = await res.json();
    return { email: p.email, name: p.name, sub: p.sub, picture: p.picture };
  }
  const res = await fetch('https://graph.microsoft.com/v1.0/me', {
    headers: { Authorization: `Bearer ${accessToken}` },
  });
  if (!res.ok) throw new Error('Microsoft profile request failed');
  const p = await res.json();
  return {
    email: p.mail || p.userPrincipalName,
    name: p.displayName,
    sub: p.id,
    picture: '',
  };
}

// --- OAuth settings panel inside the gate ---
function authRenderOAuthPanel() {
  const box = $('oauthPanel');
  if (!box) return;
  box.hidden = false;
  box.querySelectorAll('input[data-oauth]').forEach((inp) => {
    inp.value = AUTH_CONFIG[inp.dataset.oauth].clientId || '';
  });
  const uri = $('oauthRedirectUri');
  if (uri) uri.textContent = authRedirectUri();
}

document.addEventListener('click', (e) => {
  if (e.target && e.target.id === 'oauthToggle') {
    const panel = $('oauthPanel');
    panel.hidden = !panel.hidden;
    if (!panel.hidden) authRenderOAuthPanel();
  }
  if (e.target && e.target.id === 'oauthSave') {
    document.querySelectorAll('input[data-oauth]').forEach((inp) => {
      AUTH_CONFIG[inp.dataset.oauth].clientId = inp.value.trim();
    });
    authSaveConfig();
    authError('');
    const note = $('oauthNote');
    if (note) note.textContent = 'Saved. The Google / Microsoft buttons will now use these client IDs.';
  }
});

authLoadConfig();
authHandleCallback();

// ============================================================
// Official site chrome — nav buttons, footer year, smooth anchors
// ============================================================
(function siteChrome() {
  const year = $('footerYear');
  if (year) year.textContent = String(new Date().getFullYear());

  const launch = () => {
    const gate = $('authGate');
    if (gate && !gate.hidden) { authSetMode('signin'); authOpen(); return; }
    jumpToPage('edit');
  };
  ['siteLaunch', 'landingLaunch', 'priceLaunch'].forEach((id) => {
    const b = $(id);
    if (b) b.onclick = launch;
  });
  const signIn = $('siteSignIn');
  if (signIn) signIn.onclick = () => { authSetMode('signin'); authOpen(); };

  // Smooth-scroll the in-page anchors without touching the hash router.
  document.querySelectorAll('.site-links a, .footer-links a, .landing a[href^="#"]').forEach((a) => {
    a.addEventListener('click', (e) => {
      const id = a.getAttribute('href').slice(1);
      const target = document.getElementById(id);
      if (!target) return;
      e.preventDefault();
      target.scrollIntoView({ behavior: 'smooth', block: 'start' });
    });
  });
})();

// ============================================================
// Installable app — service worker + install prompt
// ============================================================
(function pwa() {
  if ('serviceWorker' in navigator) {
    window.addEventListener('load', () => {
      navigator.serviceWorker.register('sw.js').catch(() => {});
    });
  }

  let deferredPrompt = null;
  const btn = $('installBtn');

  window.addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault();
    deferredPrompt = e;
    if (btn) btn.hidden = false;
  });

  if (btn) {
    btn.onclick = async () => {
      if (!deferredPrompt) return;
      deferredPrompt.prompt();
      try { await deferredPrompt.userChoice; } catch {}
      deferredPrompt = null;
      btn.hidden = true;
    };
  }

  window.addEventListener('appinstalled', () => {
    if (btn) btn.hidden = true;
    deferredPrompt = null;
  });

  // Standalone mode: hide the site nav so the app fills the window.
  if (window.matchMedia('(display-mode: standalone)').matches || window.navigator.standalone) {
    document.body.classList.add('standalone');
  }
})();

// ============================================================
// Contact form — client-side validation + local inbox
// ============================================================
const CONTACT_EMAIL = 'edplayzzbloxd@gmail.com';

(function contactForm() {
  const form = $('contactForm');
  if (!form) return;
  const err = $('contactError');
  const ok = $('contactSuccess');
  const fields = ['contactName', 'contactEmail', 'contactSubject', 'contactMessage'];

  const showError = (msg) => { err.hidden = false; err.textContent = msg; ok.hidden = true; };
  const clearError = () => { err.hidden = true; err.textContent = ''; };

  fields.forEach((id) => {
    const el = $(id);
    if (!el) return;
    el.addEventListener('input', () => { el.classList.remove('invalid'); clearError(); });
    el.addEventListener('change', () => { el.classList.remove('invalid'); clearError(); });
  });

  form.addEventListener('submit', (e) => {
    e.preventDefault();
    const name = $('contactName').value.trim();
    const email = $('contactEmail').value.trim();
    const subject = $('contactSubject').value;
    const message = $('contactMessage').value.trim();

    const bad = [];
    if (name.length < 2) bad.push('contactName');
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) bad.push('contactEmail');
    if (!subject) bad.push('contactSubject');
    if (message.length < 10) bad.push('contactMessage');

    fields.forEach((id) => $(id).classList.toggle('invalid', bad.includes(id)));

    if (bad.length) {
      const first = bad[0];
      const labels = { contactName: 'your name', contactEmail: 'a valid email address', contactSubject: 'a subject', contactMessage: 'a message of at least 10 characters' };
      showError(`Please add ${labels[first]}.`);
      $(first).focus();
      return;
    }

    // No backend here — keep the message in this browser so nothing is lost.
    const inbox = JSON.parse(localStorage.getItem('breezedev_contact_inbox_v1') || '[]');
    inbox.push({ name, email, subject, message, at: new Date().toISOString() });
    localStorage.setItem('breezedev_contact_inbox_v1', JSON.stringify(inbox));

    // Mailto fallback: hand the message to the user's mail client.
    const subjectLabels = { general: 'General question', bug: 'Bug report', feature: 'Feature request', billing: 'Billing' };
    const mailSubject = `[BreezeDev] ${subjectLabels[subject] || subject}`;
    const mailBody = `Name: ${name}\nEmail: ${email}\n\n${message}`;
    const mailto = `mailto:${CONTACT_EMAIL}?subject=${encodeURIComponent(mailSubject)}&body=${encodeURIComponent(mailBody)}`;

    form.reset();
    fields.forEach((id) => $(id).classList.remove('invalid'));
    clearError();
    ok.hidden = false;
    ok.innerHTML = '';
    const line = document.createElement('span');
    line.textContent = `Thanks ${name.split(' ')[0]} — your message is saved. `;
    const link = document.createElement('a');
    link.href = mailto;
    link.className = 'contact-mailto';
    link.textContent = 'Open it in your mail app';
    link.target = '_blank';
    link.rel = 'noopener';
    ok.append(line, link);
    // Try to open the mail client straight away; the link stays as a fallback.
    try { window.location.href = mailto; } catch {}
  });
})();

// ============================================================
// Light / dark theme toggle
// ============================================================
(function themeToggle() {
  const KEY = 'breezedev_theme_v1';
  const btn = $('themeToggle');
  const apply = (mode) => {
    const light = mode === 'light';
    document.body.classList.toggle('theme-light', light);
    if (btn) {
      btn.textContent = light ? '☀️' : '🌙';
      btn.setAttribute('aria-label', light ? 'Switch to dark theme' : 'Switch to light theme');
      btn.title = light ? 'Switch to dark theme' : 'Switch to light theme';
    }
  };
  let saved = 'dark';
  try { saved = localStorage.getItem(KEY) || 'dark'; } catch {}
  apply(saved);
  if (!btn) return;
  btn.onclick = () => {
    const next = document.body.classList.contains('theme-light') ? 'dark' : 'light';
    apply(next);
    try { localStorage.setItem(KEY, next); } catch {}
  };
})();

// ============================================================
// Studio Pro — launch notification (no payment taken)
// ============================================================
// Studio Pro — in-app checkout. No third-party site: the plan is stored on the
// account in this browser. (Real card payments still need a payment processor.)
const PRO_PRICE = 5.99;
const PRO_KEY = 'breezedev_pro_v1';

function proIsActive() {
  try {
    const p = JSON.parse(localStorage.getItem(PRO_KEY) || 'null');
    return !!(p && p.active);
  } catch { return false; }
}
function proSetActive(on) {
  const s = authSession();
  const email = s && s.email ? s.email.toLowerCase() : 'local';
  const all = JSON.parse(localStorage.getItem(PRO_KEY) || '{}');
  if (on) all[email] = { active: true, since: new Date().toISOString(), price: PRO_PRICE };
  else delete all[email];
  localStorage.setItem(PRO_KEY, JSON.stringify(all));
  if (s) { s.pro = !!on; authSetSession(s, s.remember !== false); }
  authRenderChip();
  if (typeof creditsRender === 'function') creditsRender();
}

(function proNotify() {
  const btn = $('proNotifyBtn');
  if (!btn) return;

  // Subscriptions are marked "coming soon" — the button is disabled in the markup.
  if (btn.disabled) { creditsRender(); return; }

  const render = () => {
    if (proIsActive()) {
      btn.textContent = 'Pro active — manage subscription';
      btn.disabled = false;
    } else {
      btn.textContent = `Subscribe — £${PRO_PRICE.toFixed(2)}/month`;
      btn.disabled = false;
    }
  };

  btn.onclick = () => {
    if (proIsActive()) {
      if (confirm('Cancel your Studio Pro subscription?')) { proSetActive(false); render(); }
      return;
    }
    const s = authSession();
    if (!s) { authOpen(); return; }
    if (confirm(`Start Studio Pro for £${PRO_PRICE.toFixed(2)}/month?\n\nThis is a local demo checkout — no card is charged.`)) {
      proSetActive(true);
      render();
      // Record the order so it can be reconciled with a real payment later.
      const orders = JSON.parse(localStorage.getItem('breezedev_orders_v1') || '[]');
      orders.push({ email: (s && s.email) || 'local', plan: 'Studio Pro', amount: PRO_PRICE, currency: 'GBP', at: new Date().toISOString(), status: 'demo-unpaid' });
      localStorage.setItem('breezedev_orders_v1', JSON.stringify(orders));
    }
  };

  render();
  creditsRender();
})();
