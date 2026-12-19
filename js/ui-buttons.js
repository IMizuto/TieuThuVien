/* Tiểu Thư Viện — Interactive controllers for selected Lucian UX/UI Prompt components
 * MIT License (c) 2026 Seokwoooo · https://lucianlabs.dev/uxui-prompt/
 * #010 Split action, #003 Hold to delete, #012 Bookmark ribbon, #450 Back-to-top ring, #416 Jelly thumb.
 */

const isReducedMotion = () =>
  window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;

/** #416 — Jelly thumb for a segmented button group (e.g., Sáng / Sepia / Tối). */
export function initJellySegmented(container, onSelect) {
  if (!container) return { sync: () => {} };
  container.classList.add('u416-tl');
  let thumb = container.querySelector('.u416-th');
  if (!thumb) {
    thumb = document.createElement('span');
    thumb.className = 'u416-th';
    thumb.setAttribute('aria-hidden', 'true');
    container.prepend(thumb);
  }
  const buttons = Array.from(container.querySelectorAll('button[data-theme-set]'));
  let currentIndex = Math.max(0, buttons.findIndex((b) => b.getAttribute('aria-pressed') === 'true'));

  function positionThumb(index, dir, instant = false) {
    const btn = buttons[index];
    if (!btn) return;
    const width = container.clientWidth;
    if (instant || isReducedMotion()) {
      thumb.style.transition = 'none';
    } else {
      thumb.style.transition = '';
      thumb.style.setProperty('--tl', dir > 0 ? '0.62s' : '0.38s');
      thumb.style.setProperty('--tr', dir > 0 ? '0.38s' : '0.62s');
    }
    thumb.style.setProperty('--l', `${btn.offsetLeft}px`);
    thumb.style.setProperty('--r', `${Math.max(3, width - btn.offsetLeft - btn.offsetWidth)}px`);
    if (instant || isReducedMotion()) {
      void thumb.offsetWidth;
      thumb.style.transition = '';
    }
  }

  function sync(activeValue, instant = false) {
    const idx = buttons.findIndex((b) => b.dataset.themeSet === activeValue);
    if (idx === -1) return;
    const dir = idx >= currentIndex ? 1 : -1;
    currentIndex = idx;
    positionThumb(idx, dir, instant);
  }

  buttons.forEach((btn, idx) => {
    btn.addEventListener('click', () => {
      const dir = idx >= currentIndex ? 1 : -1;
      currentIndex = idx;
      positionThumb(idx, dir);
      if (onSelect) onSelect(btn.dataset.themeSet, btn);
    });
  });

  container.addEventListener('keydown', (e) => {
    const n = buttons.length;
    let to = null;
    if (e.key === 'ArrowRight') to = (currentIndex + 1) % n;
    else if (e.key === 'ArrowLeft') to = (currentIndex - 1 + n) % n;
    else if (e.key === 'Home') to = 0;
    else if (e.key === 'End') to = n - 1;
    if (to === null) return;
    e.preventDefault();
    buttons[to].focus();
    buttons[to].click();
  });

  window.addEventListener('resize', () => positionThumb(currentIndex, 1, true));
  requestAnimationFrame(() => positionThumb(currentIndex, 1, true));

  return { sync };
}

/** #010 — Split action button with rolling label & option menu. */
export function initSplitAction(root, onAction) {
  if (!root) return { flashState: () => {} };
  const main = root.querySelector('.u010-main');
  const labs = root.querySelector('.u010-labs');
  const caret = root.querySelector('.u010-caret');
  const live = root.querySelector('.u010-live');
  const opts = Array.from(root.querySelectorAll('.u010-opt'));
  let cur = opts[0];
  let resetTimer = null;

  function roll(text) {
    const old = labs.lastElementChild;
    if (!old || old.textContent === text) return;
    const s = document.createElement('span');
    s.textContent = text;
    s.style.position = 'absolute';
    s.style.left = '0';
    s.style.top = '0';
    s.style.transform = 'translateY(100%)';
    s.style.opacity = '0';
    labs.appendChild(s);
    void s.offsetWidth;
    s.style.transform = 'none';
    s.style.opacity = '1';
    old.style.transform = 'translateY(-100%)';
    old.style.opacity = '0';
    setTimeout(() => {
      old.remove();
      s.style.position = '';
    }, isReducedMotion() ? 0 : 460);
  }

  function setOpen(open, focusFirst = false) {
    root.dataset.open = open ? '1' : '0';
    caret.setAttribute('aria-expanded', String(open));
    opts.forEach((o) => { o.tabIndex = open ? 0 : -1; });
    if (open && focusFirst && cur) setTimeout(() => cur.focus({ preventScroll: true }), 20);
  }

  function flashState(state, text) {
    clearTimeout(resetTimer);
    root.dataset.state = state;
    if (text) {
      roll(text);
      if (live) live.textContent = text;
    }
    if (state === 'done') {
      resetTimer = setTimeout(() => {
        root.dataset.state = 'idle';
        if (cur) roll(cur.dataset.mode);
      }, isReducedMotion() ? 500 : 1500);
    } else if (state === 'idle' && cur) {
      roll(cur.dataset.mode);
    }
  }

  setOpen(false);
  caret.addEventListener('click', () => setOpen(root.dataset.open !== '1', true));
  opts.forEach((opt, i) => {
    opt.addEventListener('click', () => {
      cur = opt;
      opts.forEach((x) => x.setAttribute('aria-checked', String(x === opt)));
      roll(opt.dataset.mode);
      setOpen(false);
      if (opt.dataset.action) onAction(opt.dataset.action, { flashState });
    });
    opt.addEventListener('keydown', (e) => {
      const d = e.key === 'ArrowDown' ? 1 : e.key === 'ArrowUp' ? -1 : 0;
      if (d) {
        e.preventDefault();
        opts[(i + d + opts.length) % opts.length].focus();
      }
    });
  });

  root.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && root.dataset.open === '1') {
      e.preventDefault();
      setOpen(false);
      caret.focus({ preventScroll: true });
    }
  });
  document.addEventListener('pointerdown', (e) => {
    if (root.dataset.open === '1' && !root.contains(e.target)) setOpen(false);
  });

  main.addEventListener('click', () => {
    if (root.dataset.state === 'busy') return;
    setOpen(false);
    if (cur && onAction) onAction(cur.dataset.action, { flashState });
  });

  return { flashState };
}

/** #003 — Bind hold-to-delete behavior to a button (safe against accidental taps). */
export function bindHoldToDelete(btn, onConfirm, holdMs = 850) {
  if (!btn) return;
  let p = 0;
  let raf = 0;
  let last = 0;
  let holding = false;
  let fired = false;

  const setP = (v) => {
    p = v;
    btn.style.setProperty('--p', v.toFixed(4));
  };

  function tick(now) {
    if (!btn.isConnected) return;
    const dt = now - (last || now);
    last = now;
    if (holding) setP(Math.min(1, p + dt / holdMs));
    else setP(Math.max(0, p - dt / (holdMs / 2.6)));
    if (p >= 1 && holding && !fired) {
      fired = true;
      holding = false;
      btn.classList.remove('is-holding');
      raf = 0;
      last = 0;
      if (onConfirm) onConfirm();
      return;
    }
    if (holding || p > 0) raf = requestAnimationFrame(tick);
    else {
      raf = 0;
      last = 0;
    }
  }

  function start() {
    if (fired) return;
    holding = true;
    btn.classList.add('is-holding');
    if (!raf) {
      last = 0;
      raf = requestAnimationFrame(tick);
    }
  }

  function stop() {
    holding = false;
    btn.classList.remove('is-holding');
    if (!raf && p > 0) raf = requestAnimationFrame(tick);
  }

  btn.addEventListener('pointerdown', (e) => {
    if (e.button === 0) {
      try { btn.setPointerCapture(e.pointerId); } catch (_) {}
      start();
    }
  });
  btn.addEventListener('pointerup', stop);
  btn.addEventListener('pointercancel', stop);
  btn.addEventListener('lostpointercapture', stop);
  btn.addEventListener('contextmenu', (e) => e.preventDefault());
  btn.addEventListener('keydown', (e) => {
    if ((e.key === ' ' || e.key === 'Enter') && !e.repeat) {
      e.preventDefault();
      start();
    }
  });
  btn.addEventListener('keyup', (e) => {
    if (e.key === ' ' || e.key === 'Enter') stop();
  });
  btn.addEventListener('blur', stop);
  btn.addEventListener('click', (e) => e.preventDefault());
}

/** #012 — Bookmark ribbon toggle button controller. */
export function initBookmarkRibbon(root, onToggle) {
  if (!root) return { setState: () => {} };
  const btn = root.querySelector('.u012-btn');
  const num = root.querySelector('.u012-num');
  let burstTimer = null;

  function setState(active, count = 0) {
    root.classList.toggle('is-on', Boolean(active));
    btn.setAttribute('aria-pressed', String(Boolean(active)));
    btn.setAttribute('aria-label', active ? 'Gỡ dấu trang hiện tại' : 'Đánh dấu trang hiện tại');
    if (num) num.textContent = String(count);
  }

  btn.addEventListener('click', async () => {
    if (!onToggle) return;
    const result = await onToggle();
    if (!result) return;
    setState(result.active, result.count);
    root.classList.remove('is-burst');
    clearTimeout(burstTimer);
    if (result.active && !isReducedMotion()) {
      void root.offsetWidth;
      root.classList.add('is-burst');
      burstTimer = setTimeout(() => root.classList.remove('is-burst'), 750);
    }
  });

  return { setState };
}

/** #450 — Back-to-top button with SVG reading progress ring. */
export function initBackToTop(btn, onScrollTop) {
  if (!btn) return { setProgress: () => {}, setVisible: () => {} };

  function setProgress(ratio) {
    const clamped = Math.max(0, Math.min(1, Number(ratio) || 0));
    btn.style.setProperty('--p', clamped.toFixed(3));
  }

  function setVisible(visible) {
    btn.classList.toggle('is-hide', !visible);
  }

  btn.addEventListener('click', () => {
    if (!isReducedMotion()) {
      btn.classList.remove('is-fly');
      void btn.offsetWidth;
      btn.classList.add('is-fly');
      setTimeout(() => btn.classList.remove('is-fly'), 650);
    }
    if (onScrollTop) onScrollTop();
    else window.scrollTo({ top: 0, behavior: isReducedMotion() ? 'auto' : 'smooth' });
  });

  setVisible(false);
  return { setProgress, setVisible };
}
