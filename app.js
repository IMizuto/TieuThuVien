/* Tiểu Thư Viện — Step 1 App Shell (Warm Folio + Circular theme reveal #219) */
(() => {
  const THEME_KEY = 'ttv.theme';
  const PREF_KEY = 'ttv.prefs';
  const META_COLORS = { light: '#F5EFE1', sepia: '#E9DEC5', dark: '#120D08' };
  const reduceMotion = () => window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;

  const toastEl = document.getElementById('toast');
  let toastTimer = null;

  function showToast(msg) {
    if (!toastEl) return;
    toastEl.textContent = msg;
    toastEl.classList.add('is-show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => toastEl.classList.remove('is-show'), 2600);
  }

  function applyTheme(theme) {
    const valid = ['light', 'sepia', 'dark'].includes(theme) ? theme : 'light';
    document.documentElement.setAttribute('data-theme', valid);
    const meta = document.getElementById('meta-theme-color');
    if (meta) meta.setAttribute('content', META_COLORS[valid]);
    document.querySelectorAll('[data-theme-set]').forEach((btn) => {
      btn.setAttribute('aria-pressed', String(btn.dataset.themeSet === valid));
    });
    try { localStorage.setItem(THEME_KEY, valid); } catch (_) {}
  }

  function switchThemeWithReveal(theme, originBtn) {
    if (reduceMotion() || !document.startViewTransition || !originBtn) {
      applyTheme(theme);
      return;
    }
    const rect = originBtn.getBoundingClientRect();
    const x = rect.left + rect.width / 2;
    const y = rect.top + rect.height / 2;
    const endRadius = Math.hypot(
      Math.max(x, window.innerWidth - x),
      Math.max(y, window.innerHeight - y)
    );
    const transition = document.startViewTransition(() => applyTheme(theme));
    transition.ready.then(() => {
      document.documentElement.animate(
        {
          clipPath: [
            `circle(0px at ${x}px ${y}px)`,
            `circle(${endRadius}px at ${x}px ${y}px)`
          ]
        },
        { duration: 420, easing: 'cubic-bezier(0.2, 0.8, 0.2, 1)', pseudoElement: '::view-transition-new(root)' }
      );
    }).catch(() => {});
  }

  function switchTab(tabId) {
    document.querySelectorAll('.view').forEach((v) => {
      v.classList.toggle('is-active', v.id === `view-${tabId}`);
    });
    document.querySelectorAll('.tab-btn').forEach((b) => {
      b.setAttribute('aria-selected', String(b.dataset.tab === tabId));
    });
    window.scrollTo({ top: 0, behavior: reduceMotion() ? 'auto' : 'smooth' });
  }

  function initPrefs() {
    let saved = {};
    try { saved = JSON.parse(localStorage.getItem(PREF_KEY) || '{}'); } catch (_) {}
    const provider = document.getElementById('pref-provider');
    const fontSize = document.getElementById('pref-fontsize');
    if (provider && saved.provider) provider.value = saved.provider;
    if (fontSize && saved.fontSize) fontSize.value = saved.fontSize;

    const persist = () => {
      const next = {
        provider: provider ? provider.value : 'free',
        fontSize: fontSize ? fontSize.value : '18'
      };
      try { localStorage.setItem(PREF_KEY, JSON.stringify(next)); } catch (_) {}
      showToast('Đã lưu cài đặt cục bộ');
    };
    if (provider) provider.addEventListener('change', persist);
    if (fontSize) fontSize.addEventListener('change', persist);
  }

  function handleFiles(files) {
    if (!files || !files.length) return;
    const f = files[0];
    const mb = (f.size / (1024 * 1024)).toFixed(2);
    const info = document.getElementById('picked-info');
    if (info) {
      info.textContent = `Đã nhận: ${f.name} (${mb} MB). Bước 2 sẽ mở đọc trực tiếp và lưu vào IndexedDB.`;
    }
    showToast(`Đã chọn ${f.name}`);
  }

  function initDropZone() {
    const pickBtn = document.getElementById('btn-pick-file');
    const input = document.getElementById('file-input');
    const zone = document.getElementById('drop-zone');
    if (pickBtn && input) pickBtn.addEventListener('click', () => input.click());
    if (input) input.addEventListener('change', () => handleFiles(input.files));
    if (zone) {
      ['dragenter', 'dragover'].forEach((evt) => {
        zone.addEventListener(evt, (e) => { e.preventDefault(); zone.classList.add('is-drag'); });
      });
      ['dragleave', 'drop'].forEach((evt) => {
        zone.addEventListener(evt, (e) => { e.preventDefault(); zone.classList.remove('is-drag'); });
      });
      zone.addEventListener('drop', (e) => handleFiles(e.dataTransfer && e.dataTransfer.files));
    }
  }

  function setChip(id, text, ok) {
    const el = document.getElementById(id);
    if (!el) return;
    el.textContent = text;
    el.classList.toggle('chip--ok', Boolean(ok));
  }

  async function checkHealth() {
    const mode = document.getElementById('backend-mode');
    const hServer = document.getElementById('health-server');
    const hTts = document.getElementById('health-tts');
    const hOcr = document.getElementById('health-ocr');
    try {
      const res = await fetch('./api/health', { cache: 'no-store' });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      if (mode) mode.textContent = `Python ${data.python}`;
      if (hServer) hServer.textContent = `Sẵn sàng tại ${location.host}`;
      setChip('chip-server', 'Online', true);
      if (hTts) hTts.textContent = data.edge_tts ? 'edge-tts sẵn sàng (giọng Neural)' : 'Chưa cài edge-tts — dùng Web Speech API';
      setChip('chip-tts', data.edge_tts ? 'Neural' : 'Fallback', data.edge_tts);
      if (hOcr) hOcr.textContent = data.rapidocr ? 'RapidOCR (ONNX CPU) sẵn sàng' : 'Chưa cài RapidOCR — fallback Tesseract.js';
      setChip('chip-ocr', data.rapidocr ? 'ONNX' : 'Browser', data.rapidocr);
    } catch (_) {
      if (mode) mode.textContent = 'Chế độ tĩnh';
      if (hServer) hServer.textContent = 'Chưa bật server.py (vẫn đọc offline được ở Bước 2)';
      setChip('chip-server', 'Tĩnh', false);
      setChip('chip-tts', 'Web Speech', false);
      setChip('chip-ocr', 'Tesseract', false);
    }
  }

  // Boot
  let savedTheme = 'light';
  try { savedTheme = localStorage.getItem(THEME_KEY) || 'light'; } catch (_) {}
  applyTheme(savedTheme);

  document.querySelectorAll('[data-theme-set]').forEach((btn) => {
    btn.addEventListener('click', () => switchThemeWithReveal(btn.dataset.themeSet, btn));
  });
  document.querySelectorAll('[data-tab]').forEach((btn) => {
    btn.addEventListener('click', () => switchTab(btn.dataset.tab));
  });
  document.querySelectorAll('[data-tab-jump]').forEach((btn) => {
    btn.addEventListener('click', () => switchTab(btn.dataset.tabJump));
  });

  initPrefs();
  initDropZone();
  checkHealth();

  if ('serviceWorker' in navigator && location.protocol.startsWith('http')) {
    navigator.serviceWorker.register('./sw.js').catch(() => {});
  }
})();
