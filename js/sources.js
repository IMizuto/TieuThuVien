/* Tiểu Thư Viện — Declarative JSON/CSS External Sources & URL Extractor (Phase 7 · Step 7.2)
 *
 * Security & privacy compliance:
 *  - ZERO `eval()` / `new Function()` / arbitrary JS execution. Only declarative JSON + CSS selectors.
 *  - HTTPS-only URLs, strict HTML sanitizer (removes scripts, styles, iframes, inline event handlers).
 *  - Preserves `<ruby>`/`<rt>` for Japanese reading display while stripping `<rt>`/`<rp>` for clean translation text.
 *  - Does NOT attempt to bypass CAPTCHA/Cloudflare/paywalls.
 */

import { listSources, saveSource, saveSourcesBulk, deleteSource } from './db.js';

export const ALLOWED_CHARSETS = ['auto', 'utf-8', 'shift_jis', 'euc-jp', 'gbk', 'gb18030'];
const ALLOWED_LANGS = ['auto', 'ja', 'zh', 'en', 'vi', 'ko'];
const FORBIDDEN_CODE_KEYS = new Set(['js', 'script', 'code', 'eval', 'exec', 'handler', 'function', 'plugin']);
export const MAX_WEB_TOC = 2000;
export const MAX_TOC_PAGES = 15;
export const MAX_SEARCH_RESULTS = 40;

const SAFE_HTML_TAGS = new Set([
  'P', 'DIV', 'BR', 'HR', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6',
  'EM', 'STRONG', 'B', 'I', 'U', 'S', 'BLOCKQUOTE', 'UL', 'OL', 'LI',
  'SPAN', 'A', 'IMG', 'PRE', 'CODE', 'SUP', 'SUB', 'RUBY', 'RB', 'RT', 'RP'
]);

const DROP_ENTIRE_TAGS = new Set([
  'SCRIPT', 'STYLE', 'IFRAME', 'FRAME', 'FRAMESET', 'OBJECT', 'EMBED',
  'NOSCRIPT', 'TEMPLATE', 'FORM', 'INPUT', 'TEXTAREA', 'SELECT', 'BUTTON',
  'SVG', 'CANVAS', 'AUDIO', 'VIDEO', 'SOURCE', 'META', 'LINK', 'HEAD', 'TITLE'
]);

const DEFAULT_REMOVE_SELECTORS = [
  'script', 'style', 'noscript', 'iframe', 'form', 'nav', 'header', 'footer',
  'aside', '.sidebar', '.comment', '.comments', '#comments', '.advertisement',
  '.ads', '.ad-container', '.share', '.social', '.breadcrumb', '.cookie-banner',
  '.popup', '.modal', '[role="navigation"]', '[aria-hidden="true"]'
];

/** Built-in declarative JSON source presets (no executable JS). */
export const BUILTIN_SOURCES = [
  {
    id: 'builtin-syosetu',
    builtin: true,
    name: 'Syosetu (Nhật)',
    lang: 'ja',
    charset: 'utf-8',
    homeUrl: 'https://ncode.syosetu.com/',
    hostPatterns: ['ncode.syosetu.com', 'novel18.syosetu.com', 'yomou.syosetu.com'],
    sampleUrl: 'https://ncode.syosetu.com/',
    notes: 'Light novel / web novel tiếng Nhật. Bảo toàn furigana (<ruby>) khi đọc và tự lọc <rt> khi dịch AI.',
    selectors: {
      title: '.p-novel__title, .novel_subtitle, h1',
      author: '.p-novel__author a, .novel_writername a, .novel_writername',
      description: '#novel_ex, .p-novel__summary',
      cover: 'meta[property="og:image"], .p-novel__img img',
      content: '.p-novel__body .p-novel__text, #novel_honbun',
      toc: '.p-eplist__sublist a, .novel_sublist2 .subtitle a',
      tocTitle: '.p-novel__title, .novel_title',
      tocNext: '.c-pager__item--next, a.novelview_pager-next',
      prev: '.c-pager__item--before, a[rel="prev"]',
      next: '.c-pager__item--next, a[rel="next"]',
      remove: ['.p-novel__text--preface', '.p-novel__text--afterword', '.p-novel__number', '.novel_bn']
    },
    search: {
      urlTemplate: 'https://yomou.syosetu.com/search.php?word={query}',
      items: '.searchkekka_box',
      title: '.novel_h a.tl',
      url: '.novel_h a.tl',
      author: '.novel_h a[href*="mypage.syosetu.com"]',
      cover: '',
      desc: '.ex'
    }
  },
  {
    id: 'builtin-kakuyomu',
    builtin: true,
    name: 'Kakuyomu (Nhật)',
    lang: 'ja',
    charset: 'utf-8',
    homeUrl: 'https://kakuyomu.jp/',
    hostPatterns: ['kakuyomu.jp'],
    sampleUrl: 'https://kakuyomu.jp/',
    notes: 'Web novel tiếng Nhật (Kadokawa). Tự tách nội dung chương và giữ <ruby>.',
    selectors: {
      title: '.widget-episodeTitle, h1',
      author: '[itemprop="author"] a, .widget-workCard-authorLabel',
      description: '#introduction, .widget-work-introduction',
      cover: 'meta[property="og:image"]',
      content: '.widget-episodeBody, .js-episode-body',
      toc: '.widget-toc-episode a, a[href*="/episodes/"]',
      tocTitle: '#workTitle, h1',
      tocNext: 'a[rel="next"]',
      prev: '#contentMain-readPreviousEpisode, a[rel="prev"]',
      next: '#contentMain-readNextEpisode, a[rel="next"]',
      remove: ['.widget-episodeFooter', '.widget-toc-episode-datePublished']
    },
    search: {
      urlTemplate: 'https://kakuyomu.jp/search?q={query}',
      items: '[class*="WorkCard_workCard"], .widget-work',
      title: 'h3 a, .widget-workCard-titleLabel',
      url: 'h3 a, a[href*="/works/"]',
      author: '[class*="author"] a, .widget-workCard-authorLabel',
      cover: '',
      desc: '[class*="introduction"], .widget-workCard-introduction'
    }
  },
  {
    id: 'builtin-qidian',
    builtin: true,
    name: 'Qidian — Khởi Điểm (Trung · Công khai)',
    lang: 'zh',
    charset: 'utf-8',
    homeUrl: 'https://www.qidian.com/',
    hostPatterns: ['qidian.com', 'www.qidian.com', 'book.qidian.com', 'read.qidian.com', 'm.qidian.com'],
    sampleUrl: 'https://www.qidian.com/',
    notes: 'Chỉ hỗ trợ chương miễn phí/công khai (không vượt chương VIP/đăng nhập). Giữ trọn Dịch AI v2, Glossary & từ điển Hán-Việt offline.',
    selectors: {
      title: '.text-head .content-wrap, .j_chapterName, h1',
      author: '.writer, .info-author a, .book-info .writer',
      description: '.book-intro p, .intro, #book-intro-detail',
      cover: '#bookImg img, .book-img img, meta[property="og:image"]',
      content: '.read-content, main .content, #content',
      toc: '.volume-wrap .cf li a, .catalog-volume .volume-chapters a, #j-catalogWrap li a',
      tocTitle: '.book-info h1 em, .book-info h1, h1',
      tocNext: 'a.lbf-pagination-next, a[rel="next"]',
      prev: '#j_chapterPrev, a[rel="prev"]',
      next: '#j_chapterNext, a[rel="next"]',
      remove: ['.admire-wrap', '.guide-box', '.read-btn-box', '.review-count', '.ad-box']
    },
    search: {
      urlTemplate: 'https://www.qidian.com/so/{query}.html',
      items: '#result-list li, .book-img-text li, .res-book-item',
      title: 'h3 a, h2 a, .book-mid-info h2 a',
      url: 'h3 a, h2 a, .book-mid-info h2 a',
      author: '.author a.name, .author a',
      cover: '.book-img-box img, img',
      desc: '.intro'
    }
  },
  {
    id: 'builtin-wikisource-zh',
    builtin: true,
    name: 'Wikisource Trung (Cổ điển · Công khai)',
    lang: 'zh',
    charset: 'utf-8',
    homeUrl: 'https://zh.wikisource.org/',
    hostPatterns: ['zh.wikisource.org'],
    sampleUrl: 'https://zh.wikisource.org/wiki/Wikisource:%E9%A6%96%E9%A1%B5',
    notes: 'Kho văn bản cổ điển tiếng Trung miễn phí bản quyền (Public Domain). Kết hợp mượt với từ điển Hán-Việt & Dịch AI v2.',
    selectors: {
      title: '#firstHeading, h1',
      author: '.ws-author, #ws-author, .author a',
      description: '.ws-summary, .headertemplate',
      cover: 'meta[property="og:image"], .mw-parser-output img',
      content: '#mw-content-text .mw-parser-output, #mw-content-text',
      toc: '#mw-content-text .mw-parser-output ul li a, .toc a',
      tocTitle: '#firstHeading, h1',
      tocNext: '',
      prev: '.ws-prev a, #headerprevious a, a[rel="prev"]',
      next: '.ws-next a, #headernext a, a[rel="next"]',
      remove: ['.mw-editsection', '.mw-jump-link', '.navbox', '.noprint', '.printfooter', '#catlinks']
    },
    search: {
      urlTemplate: 'https://zh.wikisource.org/w/index.php?search={query}&fulltext=1',
      items: '.mw-search-result',
      title: '.mw-search-result-heading a',
      url: '.mw-search-result-heading a',
      author: '',
      cover: '',
      desc: '.searchresult'
    }
  },
  {
    id: 'builtin-wikisource-en',
    builtin: true,
    name: 'Wikisource Anh (Public Domain)',
    lang: 'en',
    charset: 'utf-8',
    homeUrl: 'https://en.wikisource.org/',
    hostPatterns: ['en.wikisource.org'],
    sampleUrl: 'https://en.wikisource.org/wiki/Main_Page',
    notes: 'Kho sách và tư liệu tiếng Anh miễn phí bản quyền (Public Domain), ổn định và không chặn bot lịch sự.',
    selectors: {
      title: '#firstHeading, h1',
      author: '#header_author_text a, .gen_header_author a',
      description: '#header_notes_text, .headertemplate',
      cover: 'meta[property="og:image"], .mw-parser-output img',
      content: '#mw-content-text .mw-parser-output, #mw-content-text',
      toc: '#mw-content-text .mw-parser-output ul li a, .toc a',
      tocTitle: '#firstHeading, h1',
      tocNext: '',
      prev: '#headerprevious a, .gen_header_backlink a, a[rel="prev"]',
      next: '#headernext a, .gen_header_forelink a, a[rel="next"]',
      remove: ['.mw-editsection', '.mw-jump-link', '.navbox', '.noprint', '.printfooter', '#catlinks', '#headerContainer']
    },
    search: {
      urlTemplate: 'https://en.wikisource.org/w/index.php?search={query}&fulltext=1',
      items: '.mw-search-result',
      title: '.mw-search-result-heading a',
      url: '.mw-search-result-heading a',
      author: '',
      cover: '',
      desc: '.searchresult'
    }
  },
  {
    id: 'builtin-zh-raw-template',
    builtin: true,
    name: 'Mẫu truyện Trung (RAW JSON)',
    lang: 'zh',
    charset: 'auto',
    homeUrl: 'https://example.com/',
    hostPatterns: [],
    sampleUrl: '',
    notes: 'Mẫu khai báo sẵn cho trang chữ Trung UTF-8 / GBK / GB18030 (nhân bản & sửa tên miền + CSS selector để dùng với nguồn hợp pháp của bạn). Kết hợp từ điển Hán-Việt offline.',
    selectors: {
      title: 'h1, .bookname h1, .chapter-title',
      author: '.author, .info p a',
      description: '#intro, .intro, .book-desc',
      cover: '#fmimg img, .book-img img, meta[property="og:image"]',
      content: '#content, .content, .read-content, article',
      toc: '#list a, .chapter-list a, .catalog a',
      tocTitle: 'h1, #info h1',
      tocNext: '.index-container a.next, a[rel="next"]',
      prev: 'a[rel="prev"], .prev a, #prev',
      next: 'a[rel="next"], .next a, #next',
      remove: ['.ad', '.ads', '.bottem1', '.bottem2', '.read-tip']
    }
  },
  {
    id: 'builtin-royalroad',
    builtin: true,
    name: 'Royal Road (Anh)',
    lang: 'en',
    charset: 'utf-8',
    homeUrl: 'https://www.royalroad.com/',
    hostPatterns: ['royalroad.com', 'www.royalroad.com'],
    sampleUrl: 'https://www.royalroad.com/',
    notes: 'Tiểu thuyết mạng tiếng Anh (LitRPG/Progression Fantasy). Một số thời điểm có thể bật Cloudflare.',
    selectors: {
      title: '.fic-header h1, h1',
      author: '.fic-header h4 a, h4[property="name"] a',
      description: '.description .hidden-content, .description',
      cover: '.fic-header .thumbnail, meta[property="og:image"]',
      content: '.chapter-inner.chapter-content, .chapter-content',
      toc: '#chapters tbody tr td:first-child a',
      tocTitle: '.fic-title h1, h1',
      tocNext: '.pagination a[rel="next"]',
      prev: 'a[rel="prev"]',
      next: 'a[rel="next"]',
      remove: ['.portlet-title', '.author-note-portlet', '.chapter-nav']
    },
    search: {
      urlTemplate: 'https://www.royalroad.com/fictions/search?title={query}',
      items: '.fiction-list-item',
      title: '.fiction-title a',
      url: '.fiction-title a',
      author: '.author',
      cover: 'figure img',
      desc: '.description'
    }
  },
  {
    id: 'builtin-gutenberg',
    builtin: true,
    name: 'Project Gutenberg (Anh · Public Domain)',
    lang: 'en',
    charset: 'utf-8',
    homeUrl: 'https://www.gutenberg.org/',
    hostPatterns: ['gutenberg.org', 'www.gutenberg.org'],
    sampleUrl: 'https://www.gutenberg.org/',
    notes: 'Kho sách kinh điển miễn phí bản quyền (Public Domain) — đọc và dịch song ngữ rất ổn định.',
    selectors: {
      title: 'h1, #pg-header-authlist',
      author: '[itemprop="creator"], .author',
      description: '.summary, #bibrec',
      cover: 'img.cover-art, meta[property="og:image"]',
      content: 'body',
      toc: 'table a[href^="#"], .toc a',
      tocTitle: 'h1',
      tocNext: '',
      prev: 'a[rel="prev"]',
      next: 'a[rel="next"]',
      remove: ['#pg-header', '#pg-footer', '.pg-boilerplate']
    },
    search: {
      urlTemplate: 'https://www.gutenberg.org/ebooks/search/?query={query}',
      items: 'li.booklink',
      title: '.title',
      url: 'a.link',
      author: '.subtitle',
      cover: 'img.bookthumb',
      desc: '.extra'
    }
  },
  {
    id: 'builtin-ao3',
    builtin: true,
    name: 'Archive of Our Own (Anh)',
    lang: 'en',
    charset: 'utf-8',
    homeUrl: 'https://archiveofourown.org/',
    hostPatterns: ['archiveofourown.org'],
    sampleUrl: 'https://archiveofourown.org/',
    notes: 'Kho tác phẩm cộng đồng tiếng Anh (AO3). Tự tách phần thân và bỏ ghi chú điều hướng.',
    selectors: {
      title: '#workskin .title, .chapter .title, h2.heading',
      author: 'a[rel="author"], .byline a',
      description: '.summary .userstuff',
      cover: 'meta[property="og:image"]',
      content: '#chapters .userstuff[role="article"], .userstuff',
      toc: '#chapter_index option, .chapter.index a',
      tocTitle: '#workskin h2.title',
      tocNext: 'li.next a, a[rel="next"]',
      prev: '.chapter.previous a, a[rel="prev"]',
      next: '.chapter.next a, a[rel="next"]',
      remove: ['.landmark.heading', '.notes.module', '.end.notes']
    },
    search: {
      urlTemplate: 'https://archiveofourown.org/works/search?work_search%5Bquery%5D={query}',
      items: 'li.work.blurb',
      title: 'h4.heading a:first-of-type',
      url: 'h4.heading a:first-of-type',
      author: 'a[rel="author"]',
      cover: '',
      desc: 'blockquote.summary'
    }
  }
];

export function resolveSafeHttpsUrl(rawHref, baseUrl = '') {
  const s = String(rawHref || '').trim();
  if (!s || /^(javascript|data|vbscript|blob|file):/i.test(s)) return '';
  try {
    const resolved = baseUrl ? new URL(s, baseUrl) : new URL(s);
    if (resolved.protocol !== 'https:' && resolved.protocol !== 'http:') return '';
    // Upgrade http:// same-host links safely? Keep strict HTTPS only for security compliance.
    if (resolved.protocol !== 'https:') return '';
    return resolved.href;
  } catch (_) {
    return '';
  }
}

export function normalizeSourceHost(urlStr) {
  try {
    const u = new URL(String(urlStr || '').trim());
    return u.hostname.toLowerCase().replace(/^www\./, '');
  } catch (_) {
    return '';
  }
}

export function validateSourceDef(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('Định nghĩa nguồn phải là đối tượng JSON hợp lệ');
  }
  for (const key of Object.keys(raw)) {
    if (FORBIDDEN_CODE_KEYS.has(key.toLowerCase())) {
      throw new Error(`Từ chối trường "${key}" — chỉ cho phép nguồn khai báo JSON thuần (không chạy mã JS)`);
    }
  }
  const name = String(raw.name || '').trim();
  if (!name) throw new Error('Nguồn thiếu tên hiển thị (name)');

  const idRaw = String(raw.id || '').trim().toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '');
  const id = idRaw || `src-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;

  const langRaw = String(raw.lang || 'auto').trim().toLowerCase();
  const lang = ALLOWED_LANGS.includes(langRaw) ? langRaw : 'auto';

  const charsetRaw = String(raw.charset || 'auto').trim().toLowerCase().replace('-', '_');
  const charset = charsetRaw === 'euc_jp'
    ? 'euc-jp'
    : charsetRaw === 'utf_8'
      ? 'utf-8'
      : ALLOWED_CHARSETS.includes(charsetRaw) ? charsetRaw : 'auto';

  let homeUrl = '';
  if (raw.homeUrl) {
    homeUrl = resolveSafeHttpsUrl(raw.homeUrl);
    if (!homeUrl) throw new Error('homeUrl của nguồn phải là địa chỉ HTTPS hợp lệ');
  }

  const hostPatterns = Array.isArray(raw.hostPatterns)
    ? Array.from(new Set(raw.hostPatterns.map((h) => String(h || '').trim().toLowerCase()).filter(Boolean)))
    : (homeUrl ? [normalizeSourceHost(homeUrl)].filter(Boolean) : []);

  const selRaw = (raw.selectors && typeof raw.selectors === 'object' && !Array.isArray(raw.selectors))
    ? raw.selectors
    : {};
  for (const key of Object.keys(selRaw)) {
    if (FORBIDDEN_CODE_KEYS.has(key.toLowerCase())) {
      throw new Error(`Từ chối trường selector "${key}" không an toàn`);
    }
  }
  const cleanSel = (v) => String(v || '').trim().slice(0, 300);
  const removeList = Array.isArray(selRaw.remove)
    ? selRaw.remove.map((s) => cleanSel(s)).filter(Boolean).slice(0, 40)
    : [];

  let search = null;
  if (raw.search !== undefined && raw.search !== null) {
    if (typeof raw.search !== 'object' || Array.isArray(raw.search)) {
      throw new Error('Cấu hình search phải là đối tượng JSON hợp lệ');
    }
    for (const key of Object.keys(raw.search)) {
      if (FORBIDDEN_CODE_KEYS.has(key.toLowerCase())) {
        throw new Error(`Từ chối trường search."${key}" — không cho phép chạy mã JS`);
      }
    }
    const urlTemplate = String(raw.search.urlTemplate || '').trim().slice(0, 400);
    const itemsSel = cleanSel(raw.search.items);
    if (urlTemplate) {
      if (/^(javascript|data|vbscript|file|blob):/i.test(urlTemplate)) {
        throw new Error('search.urlTemplate không được dùng giao thức nguy hiểm');
      }
      if (!urlTemplate.includes('{query}')) {
        throw new Error('search.urlTemplate phải chứa chỗ giữ chỗ {query}');
      }
      const probeUrl = resolveSafeHttpsUrl(urlTemplate.replaceAll('{query}', 'test'));
      if (!probeUrl) {
        throw new Error('search.urlTemplate phải là mẫu URL HTTPS hợp lệ');
      }
      if (!itemsSel) {
        throw new Error('Cấu hình tìm kiếm thiếu selector items');
      }
      search = {
        urlTemplate,
        items: itemsSel,
        title: cleanSel(raw.search.title),
        url: cleanSel(raw.search.url),
        author: cleanSel(raw.search.author),
        cover: cleanSel(raw.search.cover),
        desc: cleanSel(raw.search.desc)
      };
    }
  }

  return {
    id,
    builtin: Boolean(raw.builtin && id.startsWith('builtin-')),
    name: name.slice(0, 80),
    lang,
    charset,
    homeUrl,
    sampleUrl: resolveSafeHttpsUrl(raw.sampleUrl || '') || '',
    hostPatterns: hostPatterns.slice(0, 20),
    notes: String(raw.notes || '').trim().slice(0, 300),
    selectors: {
      title: cleanSel(selRaw.title),
      author: cleanSel(selRaw.author),
      description: cleanSel(selRaw.description),
      cover: cleanSel(selRaw.cover),
      content: cleanSel(selRaw.content),
      toc: cleanSel(selRaw.toc),
      tocTitle: cleanSel(selRaw.tocTitle),
      tocNext: cleanSel(selRaw.tocNext),
      prev: cleanSel(selRaw.prev),
      next: cleanSel(selRaw.next),
      remove: removeList
    },
    ...(search ? { search } : {})
  };
}

export async function getAllSources() {
  const custom = await listSources().catch(() => []);
  const byId = new Map();
  for (const b of BUILTIN_SOURCES) byId.set(b.id, b);
  for (const c of custom) {
    try {
      const valid = validateSourceDef(c);
      byId.set(valid.id, { ...valid, builtin: false });
    } catch (_) {}
  }
  return Array.from(byId.values());
}

export async function saveCustomSource(raw) {
  const valid = validateSourceDef({ ...raw, builtin: false });
  return saveSource(valid);
}

export async function removeCustomSource(id) {
  if (!id || String(id).startsWith('builtin-')) {
    throw new Error('Không thể xóa nguồn mẫu tích hợp sẵn');
  }
  await deleteSource(id);
}

export function parseSourcesJson(jsonText) {
  const parsed = JSON.parse(String(jsonText || ''));
  const items = Array.isArray(parsed)
    ? parsed
    : Array.isArray(parsed?.sources)
      ? parsed.sources
      : [parsed];
  if (!items.length) throw new Error('Tệp JSON không chứa nguồn nào');
  return items.map((item) => validateSourceDef({ ...item, builtin: false }));
}

export async function importSourcesFromJson(jsonText) {
  const validList = parseSourcesJson(jsonText);
  await saveSourcesBulk(validList);
  return validList;
}

export function exportSourcesJson(sources = []) {
  return JSON.stringify({
    format: 'tieu-thu-vien-sources',
    version: 1,
    exportedAt: new Date().toISOString(),
    sources: (Array.isArray(sources) ? sources : []).map((s) => validateSourceDef(s))
  }, null, 2);
}

export function matchSourceByUrl(urlStr, sources = BUILTIN_SOURCES) {
  const host = normalizeSourceHost(urlStr);
  if (!host) return null;
  for (const s of sources) {
    const pats = Array.isArray(s?.hostPatterns) ? s.hostPatterns : [];
    for (const rawPat of pats) {
      const pat = String(rawPat || '').trim().toLowerCase().replace(/^www\./, '');
      if (!pat) continue;
      if (host === pat || host.endsWith(`.${pat}`)) return s;
    }
  }
  return null;
}

/**
 * Strip Japanese furigana (`<rt>`, `<rp>`) and scripts/styles from raw HTML string
 * so translation requests receive clean source prose without doubled ruby text.
 */
export function stripRubyFromHtml(html) {
  return String(html || '')
    .replace(/<(script|style|noscript)[\s\S]*?<\/\1>/gi, '')
    .replace(/<rt[^>]*>[\s\S]*?<\/rt>/gi, '')
    .replace(/<rp[^>]*>[\s\S]*?<\/rp>/gi, '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|h[1-6]|li|blockquote)>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export function detectTextLanguage(text = '', htmlLang = '') {
  const hl = String(htmlLang || '').toLowerCase();
  if (hl.startsWith('ja')) return 'ja';
  if (hl.startsWith('zh')) return 'zh';
  if (hl.startsWith('ko')) return 'ko';
  if (hl.startsWith('vi')) return 'vi';
  if (hl.startsWith('en')) return 'en';

  const sample = String(text || '').slice(0, 4000);
  if (!sample) return 'en';
  const kana = (sample.match(/[\u3040-\u30FF]/g) || []).length;
  const hangul = (sample.match(/[\uAC00-\uD7AF]/g) || []).length;
  const cjk = (sample.match(/[\u4E00-\u9FFF]/g) || []).length;
  const vi = (sample.match(/[ăâđêôơưĂÂĐÊÔƠƯáàảãạéèẻẽẹíìỉĩịóòỏõọúùủũụýỳỷỹỵ\u1EA0-\u1EF9]/g) || []).length;
  if (kana >= 8) return 'ja';
  if (hangul >= 8) return 'ko';
  if (cjk >= 16) return 'zh';
  if (vi >= 4) return 'vi';
  return 'en';
}

const PREV_LINK_RE = /^(?:←|«|<|\s)*(chương\s*trước|trước|prev(?:ious)?(?:\s*chapter)?|前へ|前の話|前の章|上一章|上一页|上页)(?:\s|»|>|→)*$/i;
const NEXT_LINK_RE = /^(?:←|«|<|\s)*(chương\s*sau|chương\s*tiếp|tiếp(?:\s*theo)?|next(?:\s*chapter)?|次へ|次の話|次の章|下一章|下一页|下页)(?:\s|»|>|→)*$/i;

export function pickChapterNavLinks(links = [], baseUrl = '') {
  let prevUrl = '';
  let nextUrl = '';
  const baseHref = resolveSafeHttpsUrl(baseUrl);
  for (const link of links) {
    const href = resolveSafeHttpsUrl(link?.href || '', baseHref);
    if (!href || href === baseHref) continue;
    const rel = String(link?.rel || '').toLowerCase();
    const text = String(link?.text || '').replace(/\s+/g, ' ').trim();
    const aria = String(link?.ariaLabel || '').trim();
    const label = text || aria;
    if (!prevUrl && (/\bprev\b/.test(rel) || PREV_LINK_RE.test(label))) {
      prevUrl = href;
    }
    if (!nextUrl && (/\bnext\b/.test(rel) || NEXT_LINK_RE.test(label))) {
      nextUrl = href;
    }
    if (prevUrl && nextUrl) break;
  }
  return { prevUrl, nextUrl };
}

function escapeAttr(val) {
  return String(val || '')
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function escapeText(val) {
  return String(val || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function safeQueryFirst(root, selectorList) {
  if (!root || !selectorList) return null;
  const parts = String(selectorList).split(',').map((s) => s.trim()).filter(Boolean);
  for (const sel of parts) {
    try {
      const el = root.querySelector(sel);
      if (el) return el;
    } catch (_) {}
  }
  return null;
}

function safeQueryAll(root, selectorList) {
  if (!root || !selectorList) return [];
  const parts = String(selectorList).split(',').map((s) => s.trim()).filter(Boolean);
  for (const sel of parts) {
    try {
      const list = Array.from(root.querySelectorAll(sel));
      if (list.length) return list;
    } catch (_) {}
  }
  return [];
}

function removeNoiseNodes(root, extraSelectors = []) {
  const all = [...DEFAULT_REMOVE_SELECTORS, ...(Array.isArray(extraSelectors) ? extraSelectors : [])];
  for (const sel of all) {
    if (!sel) continue;
    try {
      root.querySelectorAll(sel).forEach((el) => el.remove());
    } catch (_) {}
  }
}

function sanitizeNodeToHtml(node, baseUrl) {
  if (!node) return '';
  if (node.nodeType === 3) {
    return escapeText(node.nodeValue || '');
  }
  if (node.nodeType !== 1) return '';
  const tag = String(node.tagName || '').toUpperCase();
  if (DROP_ENTIRE_TAGS.has(tag)) return '';

  const childrenHtml = Array.from(node.childNodes || [])
    .map((c) => sanitizeNodeToHtml(c, baseUrl))
    .join('');

  if (!SAFE_HTML_TAGS.has(tag)) {
    return childrenHtml;
  }

  const lower = tag.toLowerCase();
  if (lower === 'br' || lower === 'hr') {
    return `<${lower} />`;
  }
  if (lower === 'img') {
    const src = resolveSafeHttpsUrl(node.getAttribute('src') || node.getAttribute('data-src') || '', baseUrl);
    if (!src) return '';
    const alt = escapeAttr(node.getAttribute('alt') || '');
    return `<img src="${escapeAttr(src)}" alt="${alt}" loading="lazy" referrerpolicy="no-referrer" />`;
  }
  if (lower === 'a') {
    const href = resolveSafeHttpsUrl(node.getAttribute('href') || '', baseUrl);
    if (!href) return childrenHtml;
    return `<a href="${escapeAttr(href)}" target="_blank" rel="noopener noreferrer">${childrenHtml}</a>`;
  }
  return `<${lower}>${childrenHtml}</${lower}>`;
}

/**
 * Turn raw block HTML (e.g., text separated by <br> or naked text lines) into clean `<p>` blocks
 * while preserving `<ruby>`, `<em>`, `<strong>` inside paragraphs.
 */
function normalizeReadableHtml(containerEl, baseUrl) {
  const blocks = [];
  const doc = containerEl.ownerDocument;
  const blockTags = new Set(['P', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'BLOCKQUOTE', 'PRE', 'UL', 'OL', 'HR']);

  // Check if container already has meaningful paragraph/heading children
  const directBlocks = Array.from(containerEl.querySelectorAll('p, h1, h2, h3, h4, h5, h6, blockquote, pre, li'))
    .filter((el) => {
      if (el.closest('blockquote') && el.tagName === 'P') return false;
      const clean = stripRubyFromHtml(el.innerHTML || '');
      return clean.length >= 2;
    });

  if (directBlocks.length >= 2) {
    const frag = [];
    for (const node of Array.from(containerEl.childNodes)) {
      if (node.nodeType === 1 && blockTags.has(node.tagName)) {
        const html = sanitizeNodeToHtml(node, baseUrl);
        if (stripRubyFromHtml(html).length >= 1 || node.tagName === 'HR') frag.push(html);
      } else if (node.nodeType === 1) {
        const nested = normalizeReadableHtml(node, baseUrl);
        if (nested) frag.push(nested);
      } else if (node.nodeType === 3) {
        const t = String(node.nodeValue || '').trim();
        if (t.length >= 2) frag.push(`<p>${escapeText(t)}</p>`);
      }
    }
    return frag.join('\n');
  }

  // Handle <br>-separated web novels (common on Syosetu/JP/ZH sites)
  const rawSanitized = Array.from(containerEl.childNodes)
    .map((n) => sanitizeNodeToHtml(n, baseUrl))
    .join('');
  const parts = rawSanitized.split(/(?:<br\s*\/?>\s*){1,}|\n{2,}/i);
  for (const part of parts) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    if (/^<(p|h[1-6]|blockquote|pre|ul|ol|hr)\b/i.test(trimmed)) {
      blocks.push(trimmed);
    } else if (stripRubyFromHtml(trimmed).length >= 1) {
      blocks.push(`<p>${trimmed}</p>`);
    }
  }
  if (!blocks.length && doc) {
    const fallbackText = stripRubyFromHtml(containerEl.innerHTML || '');
    fallbackText.split(/\n+/).map((l) => l.trim()).filter(Boolean).forEach((l) => {
      blocks.push(`<p>${escapeText(l)}</p>`);
    });
  }
  return blocks.join('\n');
}

function scoreReadabilityCandidate(el) {
  const tag = String(el.tagName || '').toUpperCase();
  if (tag === 'SCRIPT' || tag === 'STYLE' || tag === 'NAV' || tag === 'FOOTER' || tag === 'HEADER' || tag === 'ASIDE') {
    return -1000;
  }
  const idCls = `${el.id || ''} ${el.className || ''}`.toLowerCase();
  let score = 0;
  if (tag === 'ARTICLE') score += 45;
  else if (tag === 'MAIN') score += 30;
  if (/(content|chapter|article|novel|story|episode|body|prose|honbun|text|post)/.test(idCls)) score += 35;
  if (/(nav|menu|sidebar|comment|footer|header|widget|advert|banner|share|social|popup|cookie)/.test(idCls)) score -= 50;

  const text = stripRubyFromHtml(el.innerHTML || '');
  const len = text.length;
  if (len < 120) return score - 100;
  const pCount = el.querySelectorAll('p').length;
  const brCount = el.querySelectorAll('br').length;
  const punct = (text.match(/[.!?。！？、，,]/g) || []).length;
  const linkLen = Array.from(el.querySelectorAll('a'))
    .reduce((sum, a) => sum + (a.textContent || '').trim().length, 0);
  const linkDensity = len > 0 ? linkLen / len : 0;

  score += Math.min(len / 80, 120);
  score += Math.min(pCount * 8, 80);
  score += Math.min(brCount * 2, 40);
  score += Math.min(punct * 1.2, 80);
  score -= linkDensity * 160;
  return score;
}

/** Extract a safe `https://` cover image URL from parsed HTML document. */
export function extractCoverUrlFromDoc(doc, baseUrl = '', sourceDef = null) {
  if (!doc) return '';
  const candidates = [];
  if (sourceDef?.selectors?.cover) {
    const el = safeQueryFirst(doc, sourceDef.selectors.cover);
    if (el) {
      candidates.push(
        el.tagName === 'META' ? el.getAttribute('content') : (el.getAttribute('src') || el.getAttribute('data-src') || el.getAttribute('href'))
      );
    }
  }
  candidates.push(
    doc.querySelector('meta[property="og:image"]')?.getAttribute('content'),
    doc.querySelector('meta[name="twitter:image"]')?.getAttribute('content'),
    doc.querySelector('meta[property="twitter:image"]')?.getAttribute('content'),
    doc.querySelector('link[rel="image_src"]')?.getAttribute('href')
  );
  for (const raw of candidates) {
    const safe = resolveSafeHttpsUrl(raw || '', baseUrl);
    if (safe) return safe;
  }
  return '';
}

export function extractReadableFromHtml(html, baseUrl = '', sourceDef = null) {
  if (typeof DOMParser !== 'function') {
    const cleanText = stripRubyFromHtml(html);
    const paras = cleanText.split(/\n{2,}|\n/).map((p) => p.trim()).filter(Boolean);
    return {
      title: 'Chương web',
      author: '',
      lang: sourceDef?.lang && sourceDef.lang !== 'auto' ? sourceDef.lang : detectTextLanguage(cleanText),
      html: paras.map((p) => `<p>${escapeText(p)}</p>`).join('\n'),
      cleanText,
      wordCount: cleanText.split(/\s+/).filter(Boolean).length,
      prevUrl: '',
      nextUrl: '',
      usedSourceId: sourceDef?.id || ''
    };
  }

  const parser = new DOMParser();
  const doc = parser.parseFromString(String(html || ''), 'text/html');
  const htmlLang = doc.documentElement?.getAttribute('lang') || '';

  // Collect nav links BEFORE noise removal so prev/next aren't stripped
  const navLinks = [];
  if (sourceDef?.selectors?.prev) {
    const pEl = safeQueryFirst(doc, sourceDef.selectors.prev);
    if (pEl) navLinks.push({ href: pEl.getAttribute('href') || '', rel: 'prev', text: pEl.textContent || '' });
  }
  if (sourceDef?.selectors?.next) {
    const nEl = safeQueryFirst(doc, sourceDef.selectors.next);
    if (nEl) navLinks.push({ href: nEl.getAttribute('href') || '', rel: 'next', text: nEl.textContent || '' });
  }
  doc.querySelectorAll('a[href]').forEach((a) => {
    navLinks.push({
      href: a.getAttribute('href') || '',
      rel: a.getAttribute('rel') || '',
      text: a.textContent || '',
      ariaLabel: a.getAttribute('aria-label') || ''
    });
  });
  const { prevUrl, nextUrl } = pickChapterNavLinks(navLinks, baseUrl);

  // Extract metadata before stripping
  const titleEl = (sourceDef?.selectors?.title && safeQueryFirst(doc, sourceDef.selectors.title))
    || doc.querySelector('meta[property="og:title"]')
    || doc.querySelector('h1')
    || doc.querySelector('title');
  const rawTitle = titleEl?.tagName === 'META'
    ? titleEl.getAttribute('content')
    : titleEl?.textContent;
  const title = String(rawTitle || '').replace(/\s+/g, ' ').trim() || 'Chương web';

  const authorEl = sourceDef?.selectors?.author ? safeQueryFirst(doc, sourceDef.selectors.author) : null;
  const author = String(authorEl?.textContent || doc.querySelector('meta[name="author"]')?.getAttribute('content') || '')
    .replace(/\s+/g, ' ').trim();
  const coverUrl = extractCoverUrlFromDoc(doc, baseUrl, sourceDef);

  // Select content container
  let targetEl = sourceDef?.selectors?.content ? safeQueryFirst(doc, sourceDef.selectors.content) : null;
  if (!targetEl) {
    const workDoc = doc.body.cloneNode(true);
    removeNoiseNodes(workDoc, sourceDef?.selectors?.remove);
    const candidates = Array.from(workDoc.querySelectorAll('article, main, section, div'));
    let best = null;
    let bestScore = -9999;
    for (const el of candidates) {
      const s = scoreReadabilityCandidate(el);
      if (s > bestScore) {
        bestScore = s;
        best = el;
      }
    }
    targetEl = best || workDoc;
  } else {
    targetEl = targetEl.cloneNode(true);
    removeNoiseNodes(targetEl, sourceDef?.selectors?.remove);
  }

  const sanitizedHtml = normalizeReadableHtml(targetEl, baseUrl);
  const cleanText = stripRubyFromHtml(sanitizedHtml);
  const lang = sourceDef?.lang && sourceDef.lang !== 'auto'
    ? sourceDef.lang
    : detectTextLanguage(cleanText, htmlLang);
  const cjkCount = (cleanText.match(/[\u3040-\u30FF\u4E00-\u9FFF\uAC00-\uD7AF]/g) || []).length;
  const wordCount = cjkCount > cleanText.length * 0.25
    ? cjkCount
    : cleanText.split(/\s+/).filter(Boolean).length;

  return {
    title,
    author,
    coverUrl,
    lang,
    html: sanitizedHtml,
    cleanText,
    wordCount,
    prevUrl,
    nextUrl,
    usedSourceId: sourceDef?.id || ''
  };
}

export function buildSourceSearchUrl(sourceDef, rawQuery) {
  const tpl = String(sourceDef?.search?.urlTemplate || '').trim();
  const q = String(rawQuery || '').trim().slice(0, 120);
  if (!tpl || !q || !tpl.includes('{query}')) return '';
  return resolveSafeHttpsUrl(tpl.replaceAll('{query}', encodeURIComponent(q)));
}

export function extractSearchResultsFromHtml(html, baseUrl = '', sourceDef = null) {
  if (typeof DOMParser !== 'function' || !sourceDef?.search?.items) return [];
  const parser = new DOMParser();
  const doc = parser.parseFromString(String(html || ''), 'text/html');
  const baseHref = resolveSafeHttpsUrl(baseUrl);
  const nodes = safeQueryAll(doc, sourceDef.search.items);
  const seen = new Set();
  const results = [];

  for (const el of nodes) {
    const urlEl = sourceDef.search.url
      ? safeQueryFirst(el, sourceDef.search.url)
      : (el.tagName === 'A' ? el : el.querySelector('a[href]'));
    const href = resolveSafeHttpsUrl(urlEl?.getAttribute('href') || '', baseHref);
    if (!href || seen.has(href)) continue;

    const titleEl = sourceDef.search.title ? safeQueryFirst(el, sourceDef.search.title) : urlEl;
    const title = String(titleEl?.textContent || urlEl?.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 160);
    if (!title) continue;

    const authorEl = sourceDef.search.author ? safeQueryFirst(el, sourceDef.search.author) : null;
    const author = String(authorEl?.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 80);

    const descEl = sourceDef.search.desc ? safeQueryFirst(el, sourceDef.search.desc) : null;
    const desc = String(descEl?.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 260);

    const coverEl = sourceDef.search.cover ? safeQueryFirst(el, sourceDef.search.cover) : null;
    const rawCover = coverEl
      ? (coverEl.tagName === 'META' ? coverEl.getAttribute('content') : (coverEl.getAttribute('src') || coverEl.getAttribute('data-src') || coverEl.getAttribute('href')))
      : '';
    const coverUrl = resolveSafeHttpsUrl(rawCover || '', baseHref);

    seen.add(href);
    results.push({ title, url: href, author, coverUrl, desc });
    if (results.length >= MAX_SEARCH_RESULTS) break;
  }
  return results;
}

export function mergeWebTocChapters(existingToc = [], fetchedToc = [], maxCap = MAX_WEB_TOC) {
  const cap = Math.max(1, Number(maxCap) || MAX_WEB_TOC);
  const byUrl = new Map();
  const chapters = [];
  const placeholderRe = /^chương\s+\d+$/i;

  for (const item of Array.isArray(existingToc) ? existingToc : []) {
    const url = resolveSafeHttpsUrl(item?.url || '');
    if (!url || byUrl.has(url)) continue;
    const entry = {
      index: chapters.length,
      title: String(item?.title || '').replace(/\s+/g, ' ').trim() || `Chương ${chapters.length + 1}`,
      url
    };
    byUrl.set(url, entry);
    chapters.push(entry);
    if (chapters.length >= cap) {
      return { chapters, addedCount: 0, totalCount: chapters.length };
    }
  }

  let addedCount = 0;
  for (const item of Array.isArray(fetchedToc) ? fetchedToc : []) {
    const url = resolveSafeHttpsUrl(item?.url || '');
    if (!url) continue;
    const cleanTitle = String(item?.title || '').replace(/\s+/g, ' ').trim();
    const existing = byUrl.get(url);
    if (existing) {
      if (cleanTitle && (!existing.title || placeholderRe.test(existing.title))) {
        existing.title = cleanTitle;
      }
      continue;
    }
    if (chapters.length >= cap) break;
    const entry = {
      index: chapters.length,
      title: cleanTitle || `Chương ${chapters.length + 1}`,
      url
    };
    byUrl.set(url, entry);
    chapters.push(entry);
    addedCount++;
  }

  return { chapters, addedCount, totalCount: chapters.length };
}

export function extractTocFromHtml(html, baseUrl = '', sourceDef = null) {
  if (typeof DOMParser !== 'function') {
    return { title: 'Truyện web', author: '', description: '', coverUrl: '', chapters: [], nextPageUrl: '' };
  }
  const parser = new DOMParser();
  const doc = parser.parseFromString(String(html || ''), 'text/html');
  const titleEl = (sourceDef?.selectors?.tocTitle && safeQueryFirst(doc, sourceDef.selectors.tocTitle))
    || doc.querySelector('meta[property="og:title"]')
    || doc.querySelector('h1')
    || doc.querySelector('title');
  const title = String(titleEl?.tagName === 'META' ? titleEl.getAttribute('content') : titleEl?.textContent || '')
    .replace(/\s+/g, ' ').trim() || 'Truyện web';
  const authorEl = sourceDef?.selectors?.author ? safeQueryFirst(doc, sourceDef.selectors.author) : null;
  const author = String(authorEl?.textContent || '').replace(/\s+/g, ' ').trim();
  const descEl = sourceDef?.selectors?.description ? safeQueryFirst(doc, sourceDef.selectors.description) : null;
  const description = String(descEl?.textContent || doc.querySelector('meta[property="og:description"]')?.getAttribute('content') || '')
    .replace(/\s+/g, ' ').trim().slice(0, 600);
  const coverUrl = extractCoverUrlFromDoc(doc, baseUrl, sourceDef);

  const linkEls = sourceDef?.selectors?.toc ? safeQueryAll(doc, sourceDef.selectors.toc) : [];
  const baseHref = resolveSafeHttpsUrl(baseUrl);
  const seen = new Set();
  const chapters = [];
  for (const el of linkEls) {
    if (el.tagName === 'OPTION') continue;
    const href = resolveSafeHttpsUrl(el.getAttribute('href') || '', baseHref);
    if (!href || href === baseHref || seen.has(href)) continue;
    const chTitle = String(el.textContent || '').replace(/\s+/g, ' ').trim();
    if (!chTitle || chTitle.length > 180) continue;
    seen.add(href);
    chapters.push({ index: chapters.length, title: chTitle, url: href });
    if (chapters.length >= MAX_WEB_TOC) break;
  }

  let nextPageUrl = '';
  if (sourceDef?.selectors?.tocNext) {
    const nextEl = safeQueryFirst(doc, sourceDef.selectors.tocNext);
    const candidate = resolveSafeHttpsUrl(nextEl?.getAttribute('href') || '', baseHref);
    if (candidate && candidate !== baseHref) {
      nextPageUrl = candidate;
    }
  }

  return { title, author, description, coverUrl, chapters, nextPageUrl };
}

export function extractParagraphBlocksFromHtml(html) {
  const cleanText = stripRubyFromHtml(html);
  return cleanText
    .split(/\n+/)
    .map((line) => line.replace(/\s+/g, ' ').trim())
    .filter((line) => line.length >= 2)
    .map((text) => ({ tag: 'p', text }));
}
