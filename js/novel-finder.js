/* Tiểu Thư Viện — Novel Finder Core (Phase 21 · Step 21.2)
 * Pure helpers + explicit user-triggered safe HTTPS search & URL inspection.
 * Never bypasses Cloudflare/CAPTCHA/auth walls; never logs queries or URLs.
 */

import { resolveSafeHttpsUrl } from './sources.js';
import { fetchExternalSource, fetchExternalSourceFile } from './android-bridge.js';
import { suggestOriginalTitlesWithAI, formatTranslateErrorMessage } from './translate.js';
import {
  parseTxtFilesToChapters,
  packageChaptersToEpub,
  savePackagedEpubToLibrary
} from './book-studio.js';
import { cleanBookTitle } from './txt-utils.js';

export const MAX_FINDER_QUERY_LEN = 140;
export const MAX_FINDER_RESULTS = 15;
export const MAX_TITLE_SUGGESTIONS = 6;
export const MAX_ZIP_ENTRIES = 50;
export const MAX_ZIP_UNCOMPRESSED_BYTES = 40 * 1024 * 1024;

const ALLOWED_LANGS = new Set(['zh', 'ja', 'en', 'ko', 'vi']);
const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f]+/g;

export const CURATED_TITLE_HINTS = [
  { title: '诡秘之主', viTitle: 'Quỷ Bí Chi Chủ', author: '爱潜水的乌贼', lang: 'zh', note: 'Lord of the Mysteries' },
  { title: '宿命之环', viTitle: 'Túc Mệnh Chi Hoàn', author: '爱潜水的乌贼', lang: 'zh', note: 'Quỷ Bí phần 2' },
  { title: '斗破苍穹', viTitle: 'Đấu Phá Thương Khung', author: '天蚕土豆', lang: 'zh', note: 'Huyền huyễn' },
  { title: '斗罗大陆', viTitle: 'Đấu La Đại Lục', author: '唐家三少', lang: 'zh', note: 'Huyền huyễn' },
  { title: '凡人修仙传', viTitle: 'Phàm Nhân Tu Tiên Truyện', author: '忘语', lang: 'zh', note: 'Tiên hiệp kinh điển' },
  { title: '遮天', viTitle: 'Già Thiên', author: '辰东', lang: 'zh', note: 'Huyền huyễn tiên hiệp' },
  { title: '完美世界', viTitle: 'Thế Giới Hoàn Mỹ', author: '辰东', lang: 'zh', note: 'Huyền huyễn' },
  { title: '神墓', viTitle: 'Thần Mộ', author: '辰东', lang: 'zh', note: 'Huyền huyễn' },
  { title: '仙逆', viTitle: 'Tiên Nghịch', author: '耳根', lang: 'zh', note: 'Tiên hiệp' },
  { title: '求魔', viTitle: 'Cầu Ma', author: '耳根', lang: 'zh', note: 'Tiên hiệp' },
  { title: '我欲封天', viTitle: 'Ngã Dục Phong Thiên', author: '耳根', lang: 'zh', note: 'Tiên hiệp' },
  { title: '一念永恒', viTitle: 'Nhất Niệm Vĩnh Hằng', author: '耳根', lang: 'zh', note: 'Tiên hiệp hài' },
  { title: '大奉打更人', viTitle: 'Đại Phụng Đả Canh Nhân', author: '卖报小郎君', lang: 'zh', note: 'Huyền huyễn phá án' },
  { title: '全职高手', viTitle: 'Toàn Chức Cao Thủ', author: '蝴蝶蓝', lang: 'zh', note: 'Võng du / eSports' },
  { title: '全职法师', viTitle: 'Toàn Chức Pháp Sư', author: '乱', lang: 'zh', note: 'Đô thị ma pháp' },
  { title: '蛊真人', viTitle: 'Cổ Chân Nhân', author: '蛊真人', lang: 'zh', note: 'Hắc ám tu tiên' },
  { title: '牧神记', viTitle: 'Mục Thần Ký', author: '宅猪', lang: 'zh', note: 'Huyền huyễn' },
  { title: '盘龙', viTitle: 'Bàn Long', author: '我吃西红柿', lang: 'zh', note: 'Kỳ huyễn' },
  { title: '星辰变', viTitle: 'Tinh Thần Biến', author: '我吃西红柿', lang: 'zh', note: 'Tiên hiệp' },
  { title: '诛仙', viTitle: 'Tru Tiên', author: '萧鼎', lang: 'zh', note: 'Tiên hiệp kinh điển' },
  { title: '剑来', viTitle: 'Kiếm Lai', author: '烽火戏诸侯', lang: 'zh', note: 'Tiên hiệp' },
  { title: '将夜', viTitle: 'Tướng Dạ', author: '猫腻', lang: 'zh', note: 'Huyền huyễn' },
  { title: '庆余年', viTitle: 'Khánh Dư Niên', author: '猫腻', lang: 'zh', note: 'Cổ đại quyền mưu' },
  { title: '道诡异仙', viTitle: 'Đạo Quỷ Dị Tiên', author: '狐尾的笔', lang: 'zh', note: 'Huyền nghi tu tiên' },
  { title: '神秘复苏', viTitle: 'Thần Bí Phục Tô', author: '佛前献花', lang: 'zh', note: 'Linh dị' },
  { title: 'Re:ゼロから始める異世界生活', viTitle: 'Re:Zero', author: '長月達平', lang: 'ja', note: 'Isekai light novel' },
  { title: '転生したらスライムだった件', viTitle: 'Chuyển Sinh Thành Slime', author: '伏瀬', lang: 'ja', note: 'Tensura' },
  { title: '無職転生', viTitle: 'Mushoku Tensei', author: '理不尽な孫の手', lang: 'ja', note: 'Thất nghiệp chuyển sinh' },
  { title: 'オーバーロード', viTitle: 'Overlord', author: '丸山くがね', lang: 'ja', note: 'Dark fantasy LN' },
  { title: 'ソードアート・オンライン', viTitle: 'Sword Art Online', author: '川原礫', lang: 'ja', note: 'SAO light novel' },
  { title: '전지적 독자 시점', viTitle: 'Toàn Tri Độc Giả', author: '싱숑', lang: 'ko', note: 'Omniscient Reader' },
  { title: 'Dune', viTitle: 'Xứ Cát', author: 'Frank Herbert', lang: 'en', note: 'Sci-fi classic' },
  { title: 'The Hobbit', viTitle: 'Anh Chàng Hobbit', author: 'J.R.R. Tolkien', lang: 'en', note: 'High fantasy' }
];

const DDG_BOT_MARKERS = [
  'anomaly-modal',
  'bots use duckduckgo',
  'please complete the following challenge',
  'cc=botnet',
  'cf-turnstile',
  'g-recaptcha',
  'h-captcha',
  'verify you are human'
];

const NAMED_ENTITIES = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' '
};

export function normalizeFinderQuery(raw = '') {
  return String(raw ?? '')
    .replace(CONTROL_CHARS_RE, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, MAX_FINDER_QUERY_LEN);
}

export function detectScriptLang(text = '') {
  const s = String(text ?? '');
  if (/[\u3040-\u30ff\u31f0-\u31ff]/.test(s)) return 'ja';
  if (/[\uac00-\ud7af\u1100-\u11ff]/.test(s)) return 'ko';
  if (/[\u4e00-\u9fff\u3400-\u4dbf]/.test(s)) return 'zh';
  if (/[ăâđêôơưĂÂĐÊÔƠƯàáạảãèéẹẻẽìíịỉĩòóọỏõùúụủũỳýỵỷỹ]/i.test(s)) return 'vi';
  return 'en';
}

export function foldDiacritics(str = '') {
  return String(str ?? '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/g, 'd')
    .replace(/Đ/g, 'D')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

export function stripWikiTitleSuffix(title = '') {
  return normalizeFinderQuery(
    String(title ?? '').replace(/\s*[（(]\s*(?:tiểu thuyết|truyện|light novel|novel|web novel|小说|網絡小說|网络小说|ライトノベル|小説|소설|manga|anime|phim|film|电视剧|電視劇|动画|動畫|电影|電影|漫画|漫畫|テレビアニメ|ドラマ|드라마)[^）)]*[）)]\s*$/i, '')
  );
}

export function findLocalTitleMatch(query, { langHint = 'auto', history = [] } = {}) {
  const folded = foldDiacritics(query);
  if (!folded || folded.length < 2) return null;
  const pool = [
    ...(Array.isArray(history) ? history : []),
    ...CURATED_TITLE_HINTS
  ];
  let best = null;
  let bestScore = -1;
  for (const item of pool) {
    if (!item || !item.title) continue;
    const itemLang = ALLOWED_LANGS.has(item.lang) ? item.lang : detectScriptLang(item.title);
    // Skip entries that are still Vietnamese when user wants a foreign original
    if (itemLang === 'vi') continue;
    if (langHint !== 'auto' && itemLang !== langHint) continue;

    const fields = [item.viTitle, item.title, item.note].filter(Boolean).map(foldDiacritics);
    let score = -1;
    for (let i = 0; i < fields.length; i++) {
      const f = fields[i];
      if (!f) continue;
      if (f === folded) score = Math.max(score, i === 0 ? 100 : 95);
      else if (f.startsWith(folded) && folded.length >= 4) score = Math.max(score, 70);
      else if (folded.length >= 5 && f.includes(folded)) score = Math.max(score, 55);
      else if (i === 0 && f.length >= 5 && folded.includes(f)) score = Math.max(score, 50);
    }
    if (score > bestScore) {
      bestScore = score;
      best = {
        title: item.title,
        viTitle: item.viTitle || '',
        author: item.author || '',
        lang: itemLang,
        note: item.note || 'Từ điển cục bộ',
        source: 'local'
      };
    }
  }
  return best;
}

function getLangPriorityOrder(langHint = 'auto') {
  if (langHint === 'zh') return ['zh', 'ja', 'ko', 'en'];
  if (langHint === 'ja') return ['ja', 'zh', 'en', 'ko'];
  if (langHint === 'ko') return ['ko', 'zh', 'ja', 'en'];
  if (langHint === 'en') return ['en', 'zh', 'ja', 'ko'];
  return ['zh', 'ja', 'ko', 'en'];
}

export function isRelevantWikiTitleMatch(query = '', candidateViTitle = '') {
  const foldedQuery = foldDiacritics(query);
  if (!foldedQuery) return true;
  const foldedCand = foldDiacritics(candidateViTitle);
  if (!foldedCand) return false;
  if (foldedCand === foldedQuery) return true;
  const qTokens = foldedQuery.split(/[^a-z0-9]+/).filter(Boolean);
  const cTokens = foldedCand.split(/[^a-z0-9]+/).filter(Boolean);
  if (!qTokens.length || !cTokens.length) return false;
  if (qTokens.length === 1) {
    return cTokens.includes(qTokens[0]) && cTokens.length <= 2;
  }
  const cSet = new Set(cTokens);
  const hits = qTokens.filter((t) => cSet.has(t)).length;
  return hits >= 2 && (hits / qTokens.length) >= 0.65 && (hits / cTokens.length) >= 0.5;
}

export function parseWikipediaLanglinksJson(json, { langHint = 'auto', query = '' } = {}) {
  const pagesObj = json?.query?.pages;
  if (!pagesObj || typeof pagesObj !== 'object') return [];
  const pages = Object.values(pagesObj).sort((a, b) => (Number(a?.index) || 99) - (Number(b?.index) || 99));
  const order = getLangPriorityOrder(langHint);
  const foldedQuery = foldDiacritics(query);
  const items = [];
  const seen = new Set();

  for (const page of pages) {
    if (!page || typeof page !== 'object') continue;
    const viTitle = stripWikiTitleSuffix(page.title || '');
    if (query && !isRelevantWikiTitleMatch(query, viTitle)) continue;
    const qid = String(page.pageprops?.wikibase_item || '').trim();
    const langlinks = Array.isArray(page.langlinks) ? page.langlinks : [];
    const byLang = new Map();
    for (const ll of langlinks) {
      const lCode = String(ll?.lang || '').toLowerCase();
      const rawTitle = ll?.['*'] || ll?.title || '';
      const clean = stripWikiTitleSuffix(rawTitle);
      if (!clean) continue;
      if (lCode.startsWith('zh') && !byLang.has('zh')) byLang.set('zh', clean);
      else if (lCode === 'ja' && !byLang.has('ja')) byLang.set('ja', clean);
      else if (lCode === 'ko' && !byLang.has('ko')) byLang.set('ko', clean);
      else if (lCode === 'en' && !byLang.has('en')) byLang.set('en', clean);
    }

    const pickedLangs = langHint !== 'auto'
      ? (byLang.has(langHint) ? [langHint] : [])
      : order.filter((l) => byLang.has(l)).slice(0, 2);

    for (const lang of pickedLangs) {
      const title = byLang.get(lang);
      const key = `${lang}:${title.toLowerCase()}`;
      if (!title || seen.has(key)) continue;
      seen.add(key);
      const isExact = foldedQuery && foldDiacritics(viTitle) === foldedQuery;
      items.push({
        title,
        lang,
        author: '',
        viTitle,
        note: 'Wikipedia',
        source: 'wiki',
        qid,
        _rank: isExact ? 2 : 1
      });
    }
  }

  items.sort((a, b) => b._rank - a._rank);
  return items.slice(0, MAX_TITLE_SUGGESTIONS).map(({ _rank, ...rest }) => rest);
}

export function parseWikidataEntitiesJson(json, { langHint = 'auto', query = '' } = {}) {
  const entitiesObj = json?.entities;
  if (!entitiesObj || typeof entitiesObj !== 'object') return [];
  const order = getLangPriorityOrder(langHint);
  const labelKeys = {
    zh: ['zh-hans', 'zh-cn', 'zh-sg', 'zh', 'zh-hant', 'zh-tw'],
    ja: ['ja'],
    ko: ['ko'],
    en: ['en']
  };
  const items = [];
  const seen = new Set();

  for (const [qid, ent] of Object.entries(entitiesObj)) {
    if (!ent || ent.missing !== undefined || typeof ent !== 'object') continue;
    const labels = ent.labels || {};
    const viTitle = stripWikiTitleSuffix(labels.vi?.value || '');
    if (query && !isRelevantWikiTitleMatch(query, viTitle)) continue;
    const candidates = langHint !== 'auto' ? [langHint] : order;
    for (const lang of candidates) {
      let value = '';
      for (const k of labelKeys[lang] || [lang]) {
        const v = stripWikiTitleSuffix(labels[k]?.value || '');
        if (v) {
          value = v;
          break;
        }
      }
      if (!value) continue;
      if (lang === 'zh' && !/[\u4e00-\u9fff]/.test(value)) continue;
      const key = `${lang}:${value.toLowerCase()}`;
      if (seen.has(key)) continue;
      seen.add(key);
      items.push({
        title: value,
        lang,
        author: '',
        viTitle,
        note: 'Wikidata',
        source: 'wiki',
        qid
      });
      if (langHint === 'auto') break;
    }
    if (items.length >= MAX_TITLE_SUGGESTIONS) break;
  }

  return items;
}

export async function lookupOriginalTitlesFree(query, {
  langHint = 'auto',
  fetchSourceImpl = fetchExternalSource
} = {}) {
  const clean = normalizeFinderQuery(query);
  if (!clean) return { items: [], source: 'wiki' };

  const wikiItems = [];
  const qids = [];
  try {
    const wpUrl = `https://vi.wikipedia.org/w/api.php?action=query&generator=search&gsrsearch=${encodeURIComponent(clean)}&gsrlimit=5&prop=langlinks|pageprops&lllimit=50&format=json&utf8=1`;
    const wpResp = await fetchSourceImpl({
      url: wpUrl,
      charset: 'utf-8',
      accept: 'application/json',
      acceptLanguage: 'vi,en;q=0.8'
    });
    if (wpResp && !wpResp.blocked && wpResp.body) {
      const wpJson = JSON.parse(wpResp.body);
      const parsed = parseWikipediaLanglinksJson(wpJson, { langHint, query: clean });
      wikiItems.push(...parsed);
      const pagesObj = wpJson?.query?.pages || {};
      const sortedPages = Object.values(pagesObj).sort((a, b) => (Number(a?.index) || 99) - (Number(b?.index) || 99));
      for (const p of sortedPages) {
        const viTitle = stripWikiTitleSuffix(p?.title || '');
        if (!isRelevantWikiTitleMatch(clean, viTitle)) continue;
        const qid = String(p?.pageprops?.wikibase_item || '').trim();
        if (/^Q\d+$/.test(qid) && !qids.includes(qid)) qids.push(qid);
      }
    }
  } catch (_) {}

  let wdItems = [];
  try {
    if (!qids.length && (!wikiItems.length || langHint === 'zh')) {
      const searchUrl = `https://www.wikidata.org/w/api.php?action=wbsearchentities&search=${encodeURIComponent(clean)}&language=vi&limit=5&format=json`;
      const sResp = await fetchSourceImpl({
        url: searchUrl,
        charset: 'utf-8',
        accept: 'application/json',
        acceptLanguage: 'vi,en;q=0.8'
      });
      if (sResp && !sResp.blocked && sResp.body) {
        const sJson = JSON.parse(sResp.body);
        for (const hit of Array.isArray(sJson?.search) ? sJson.search : []) {
          const id = String(hit?.id || '').trim();
          if (/^Q\d+$/.test(id) && !qids.includes(id)) qids.push(id);
        }
      }
    }

    if (qids.length && (!wikiItems.length || langHint === 'zh' || langHint === 'auto')) {
      const entUrl = `https://www.wikidata.org/w/api.php?action=wbgetentities&ids=${encodeURIComponent(qids.slice(0, 5).join('|'))}&props=labels|descriptions&languages=zh-hans|zh-cn|zh-sg|zh|ja|ko|en|vi&format=json`;
      const eResp = await fetchSourceImpl({
        url: entUrl,
        charset: 'utf-8',
        accept: 'application/json',
        acceptLanguage: 'vi,zh-CN;q=0.9,en;q=0.8'
      });
      if (eResp && !eResp.blocked && eResp.body) {
        wdItems = parseWikidataEntitiesJson(JSON.parse(eResp.body), { langHint, query: clean });
      }
    }
  } catch (_) {}

  // Prefer Wikidata Simplified Chinese (zh-hans) labels ahead of Wikipedia traditional/mixed titles
  const wdQids = new Set(
    wdItems
      .filter((x) => x && x.qid)
      .map((x) => `${x.lang}:${x.qid}`)
  );
  const merged = [];
  const seen = new Set();
  for (const item of [...wdItems, ...wikiItems]) {
    if (!item?.title) continue;
    if (item.note === 'Wikipedia' && item.qid && wdQids.has(`${item.lang}:${item.qid}`)) continue;
    const key = `${item.lang}:${item.title.toLowerCase()}`;
    if (seen.has(key)) continue;
    seen.add(key);
    merged.push({
      title: item.title,
      lang: item.lang,
      author: item.author || '',
      viTitle: item.viTitle || '',
      note: item.note || 'Wikipedia',
      source: 'wiki'
    });
    if (merged.length >= MAX_TITLE_SUGGESTIONS) break;
  }

  return { items: merged, source: 'wiki' };
}

export async function resolveOriginalTitleForSearch(query, {
  langHint = 'auto',
  history = [],
  fetchSourceImpl = fetchExternalSource,
  suggestAiImpl,
  hasAiKey = false
} = {}) {
  const clean = normalizeFinderQuery(query);
  if (!clean) {
    return { resolvedTitle: '', converted: false, lang: langHint !== 'auto' ? langHint : 'en', source: 'fallback', matched: null, candidates: [] };
  }

  const scriptLang = detectScriptLang(clean);
  const alreadyNative =
    (scriptLang === 'zh' || scriptLang === 'ja' || scriptLang === 'ko') && (langHint === 'auto' || langHint === scriptLang) ||
    (langHint === 'en' && scriptLang === 'en');
  if (alreadyNative) {
    return { resolvedTitle: clean, converted: false, lang: scriptLang, source: 'input', matched: null, candidates: [] };
  }

  // Tier 1: Local curated dictionary + search history (instant, diacritic-insensitive)
  const localHit = findLocalTitleMatch(clean, { langHint, history });
  if (localHit) {
    return {
      resolvedTitle: localHit.title,
      converted: true,
      lang: localHit.lang,
      source: 'local',
      matched: localHit,
      candidates: [localHit]
    };
  }

  // Tier 2: Free Wikipedia / Wikidata cross-language lookup (no API key needed)
  const wikiRes = await lookupOriginalTitlesFree(clean, { langHint, fetchSourceImpl });
  const wikiList = Array.isArray(wikiRes?.items) ? wikiRes.items : [];
  if (wikiList.length) {
    const best = wikiList[0];
    return {
      resolvedTitle: best.title,
      converted: true,
      lang: best.lang,
      source: 'wiki',
      matched: best,
      candidates: wikiList
    };
  }

  // Tier 3: BYOK AI fallback (only when configured)
  if (hasAiKey) {
    try {
      const aiRes = await suggestOriginalTitles(clean, { langHint, suggestAiImpl });
      const aiList = (aiRes?.items || []).filter((it) => {
        if (!it?.title) return false;
        if (langHint !== 'auto') return it.lang === langHint;
        return it.lang !== 'vi';
      });
      if (aiList.length) {
        const best = { ...aiList[0], source: 'ai' };
        return {
          resolvedTitle: best.title,
          converted: true,
          lang: best.lang,
          source: 'ai',
          matched: best,
          candidates: aiList.map((x) => ({ ...x, source: 'ai' }))
        };
      }
    } catch (_) {}
  }

  return {
    resolvedTitle: clean,
    converted: false,
    lang: langHint !== 'auto' ? langHint : scriptLang,
    source: 'fallback',
    matched: null,
    candidates: []
  };
}

function stripJsonFence(raw = '') {
  const s = String(raw ?? '').trim();
  const fenced = s.match(/```(?:json)?\s*([\s\S]*?)```/i);
  return (fenced ? fenced[1] : s).trim();
}

export function parseSuggestedTitlesJson(rawText = '') {
  const cleaned = stripJsonFence(rawText);
  if (!cleaned) return [];

  let parsed = null;
  try {
    parsed = JSON.parse(cleaned);
  } catch (_) {
    const objStart = cleaned.indexOf('{');
    const objEnd = cleaned.lastIndexOf('}');
    const arrStart = cleaned.indexOf('[');
    const arrEnd = cleaned.lastIndexOf(']');
    const slice = (objStart >= 0 && objEnd > objStart && (arrStart < 0 || objStart < arrStart))
      ? cleaned.slice(objStart, objEnd + 1)
      : (arrStart >= 0 && arrEnd > arrStart ? cleaned.slice(arrStart, arrEnd + 1) : '');
    if (!slice) return [];
    try {
      parsed = JSON.parse(slice);
    } catch (_) {
      return [];
    }
  }

  const list = Array.isArray(parsed)
    ? parsed
    : (Array.isArray(parsed?.items) ? parsed.items : (Array.isArray(parsed?.suggestions) ? parsed.suggestions : []));

  const out = [];
  const seen = new Set();
  for (const raw of list) {
    if (!raw || typeof raw !== 'object') continue;
    const title = normalizeFinderQuery(raw.title || raw.originalTitle || raw.name || '');
    if (!title) continue;
    const key = title.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);

    const rawLang = String(raw.lang || raw.language || '').trim().toLowerCase().slice(0, 2);
    const lang = ALLOWED_LANGS.has(rawLang) ? rawLang : detectScriptLang(title);
    const author = normalizeFinderQuery(raw.author || '').slice(0, 80);
    const viTitle = normalizeFinderQuery(raw.viTitle || raw.vi || '').slice(0, 120);
    const note = normalizeFinderQuery(raw.note || '').slice(0, 60);

    out.push({ title, lang, author, viTitle, note });
    if (out.length >= MAX_TITLE_SUGGESTIONS) break;
  }
  return out;
}

export function buildDownloadSearchQuery(title, { lang = 'auto', format = 'txt' } = {}) {
  const cleanTitle = normalizeFinderQuery(title);
  if (!cleanTitle) return '';
  const resolvedLang = (lang && lang !== 'auto') ? lang : detectScriptLang(cleanTitle);
  const quoted = `"${cleanTitle.replace(/"/g, '')}"`;
  const fmt = String(format || 'txt').toLowerCase();

  if (fmt === 'zip') {
    return resolvedLang === 'zh' ? `${quoted} txt zip 下载` : `${quoted} zip download`;
  }
  if (fmt === 'epub') {
    return resolvedLang === 'zh' ? `${quoted} epub 下载` : `${quoted} epub download`;
  }
  if (fmt === 'all') {
    return resolvedLang === 'zh'
      ? `${quoted} 全本 txt 下载`
      : `${quoted} txt OR epub OR zip`;
  }
  // default: txt
  if (resolvedLang === 'zh') return `${quoted} txt 下载`;
  if (resolvedLang === 'ja') return `${quoted} txt OR epub`;
  return `${quoted} txt download`;
}

export function buildExternalSearchLinks(title, { lang = 'auto', format = 'txt' } = {}) {
  const cleanTitle = normalizeFinderQuery(title);
  const query = buildDownloadSearchQuery(cleanTitle, { lang, format });
  if (!query) return [];
  const encoded = encodeURIComponent(query);
  const links = [
    { id: 'google', label: 'Google', url: `https://www.google.com/search?q=${encoded}` },
    { id: 'ddg', label: 'DuckDuckGo', url: `https://duckduckgo.com/?q=${encoded}` },
    { id: 'bing', label: 'Bing', url: `https://www.bing.com/search?q=${encoded}` }
  ];
  const resolvedLang = (lang && lang !== 'auto') ? lang : detectScriptLang(cleanTitle);
  if (resolvedLang === 'zh') {
    links.push({ id: 'baidu', label: 'Baidu', url: `https://www.baidu.com/s?wd=${encoded}` });
  }
  return links;
}

function safeDecodeComponent(str = '') {
  try {
    return decodeURIComponent(str);
  } catch (_) {
    return str;
  }
}

export function classifyCandidateUrl(urlStr, baseUrl = '') {
  const safeUrl = resolveSafeHttpsUrl(urlStr, baseUrl);
  if (!safeUrl) return null;

  let parsed;
  try {
    parsed = new URL(safeUrl);
  } catch (_) {
    return null;
  }

  const pathname = parsed.pathname || '';
  const decodedPath = safeDecodeComponent(pathname);
  const baseName = decodedPath.split('/').pop() || '';
  const lowerPath = decodedPath.toLowerCase();

  let kind = 'page';
  let score = 10;
  if (/\.txt$/i.test(lowerPath)) {
    kind = 'direct-txt';
    score = 100;
  } else if (/\.zip$/i.test(lowerPath)) {
    kind = 'direct-zip';
    score = 90;
  } else if (/\.epub$/i.test(lowerPath)) {
    kind = 'direct-epub';
    score = 88;
  } else if (/\.md$/i.test(lowerPath)) {
    kind = 'direct-md';
    score = 82;
  } else {
    if (/(?:download|down|txt|epub|zip|raw)/i.test(lowerPath + parsed.search)) score += 20;
    if (/archive\.org|gutenberg\.org|github\.com|gitlab\.com|bitbucket\.org|wikisource\.org/i.test(parsed.hostname)) {
      score += 18;
    }
  }

  return {
    url: safeUrl,
    host: parsed.hostname.toLowerCase(),
    kind,
    isDirectFile: kind !== 'page',
    fileName: kind !== 'page' ? normalizeFinderQuery(baseName).slice(0, 120) : '',
    score
  };
}

function decodeHtmlEntities(raw = '') {
  return String(raw ?? '').replace(/&(#x[0-9a-f]+|#[0-9]+|[a-z]+);/gi, (match, entity) => {
    const low = entity.toLowerCase();
    if (low.startsWith('#x')) {
      const cp = parseInt(low.slice(2), 16);
      return Number.isFinite(cp) && cp >= 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : match;
    }
    if (low.startsWith('#')) {
      const cp = parseInt(low.slice(1), 10);
      return Number.isFinite(cp) && cp >= 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : match;
    }
    return NAMED_ENTITIES[low] ?? match;
  });
}

function stripHtmlTags(raw = '') {
  return decodeHtmlEntities(String(raw ?? '').replace(/<[^>]*>/g, ' '))
    .replace(/\s+/g, ' ')
    .trim();
}

export function unwrapDuckDuckGoUrl(rawHref = '') {
  const decoded = decodeHtmlEntities(String(rawHref ?? '').trim());
  if (!decoded) return '';
  if (/duckduckgo\.com\/y\.js/i.test(decoded) || /^\/?y\.js/i.test(decoded)) return '';

  let normalized = decoded;
  if (normalized.startsWith('//')) {
    normalized = `https:${normalized}`;
  } else if (normalized.startsWith('/')) {
    normalized = `https://duckduckgo.com${normalized}`;
  }

  try {
    const u = new URL(normalized);
    if (/(?:^|\.)duckduckgo\.com$/i.test(u.hostname) && u.pathname.startsWith('/l/')) {
      const uddg = u.searchParams.get('uddg') || '';
      if (!uddg) return '';
      return resolveSafeHttpsUrl(uddg) || '';
    }
  } catch (_) {
    return '';
  }

  return resolveSafeHttpsUrl(normalized) || '';
}

function hasDdgBotChallenge(html = '') {
  const sample = String(html ?? '').slice(0, 24_000).toLowerCase();
  if (!sample) return false;
  if (sample.includes('result__a') || sample.includes('result__url')) return false;
  return DDG_BOT_MARKERS.some((marker) => sample.includes(marker));
}

export function parseDuckDuckGoHtml(html = '', maxResults = MAX_FINDER_RESULTS, { targetLang = '' } = {}) {
  const raw = String(html ?? '');
  if (hasDdgBotChallenge(raw)) {
    return {
      blocked: true,
      blockedKind: 'captcha',
      blockedMessage: 'Máy tìm kiếm đang yêu cầu xác minh chống bot (CAPTCHA). Ứng dụng không vượt xác minh — hãy bấm "Mở trong trình duyệt" để xem kết quả.',
      results: []
    };
  }

  const limit = Math.max(1, Math.min(Number(maxResults) || MAX_FINDER_RESULTS, 40));
  const anchorRe = /<a\b[^>]*class\s*=\s*["'][^"']*result__a[^"']*["'][^>]*href\s*=\s*["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>|<a\b[^>]*href\s*=\s*["']([^"']+)["'][^>]*class\s*=\s*["'][^"']*result__a[^"']*["'][^>]*>([\s\S]*?)<\/a>/gi;
  const matches = [];
  let m;
  while ((m = anchorRe.exec(raw)) !== null) {
    matches.push({
      href: m[1] || m[3] || '',
      titleHtml: m[2] || m[4] || '',
      endIndex: anchorRe.lastIndex
    });
  }

  const seen = new Set();
  const results = [];
  for (let i = 0; i < matches.length; i++) {
    const cur = matches[i];
    const targetUrl = unwrapDuckDuckGoUrl(cur.href);
    const info = classifyCandidateUrl(targetUrl);
    if (!info || seen.has(info.url)) continue;
    seen.add(info.url);

    const nextIdx = i + 1 < matches.length ? matches[i + 1].endIndex : Math.min(raw.length, cur.endIndex + 2200);
    const windowHtml = raw.slice(cur.endIndex, Math.min(nextIdx, cur.endIndex + 2200));
    const snipMatch = windowHtml.match(/class\s*=\s*["'][^"']*result__snippet[^"']*["'][^>]*>([\s\S]*?)<\/(?:a|div|span)>/i);
    const title = stripHtmlTags(cur.titleHtml).slice(0, 180) || info.fileName || info.host;
    const snippet = snipMatch ? stripHtmlTags(snipMatch[1]).slice(0, 260) : '';
    const sample = `${title} ${snippet}`;
    let score = info.score;
    if (targetLang === 'zh') {
      if (/[\u4e00-\u9fff\u3400-\u4dbf]/.test(sample)) score += 15;
      else if (/[ăâđêôơưàáạảãèéẹẻẽìíịỉĩòóọỏõùúụủũỳýỵỷỹ]/i.test(sample)) score -= 8;
    } else if (targetLang === 'ja' && /[\u3040-\u30ff]/.test(sample)) {
      score += 15;
    } else if (targetLang === 'ko' && /[\uac00-\ud7af]/.test(sample)) {
      score += 15;
    }

    results.push({
      title,
      snippet,
      url: info.url,
      host: info.host,
      kind: info.kind,
      isDirectFile: info.isDirectFile,
      fileName: info.fileName,
      score
    });
  }

  results.sort((a, b) => b.score - a.score);
  return {
    blocked: false,
    blockedKind: '',
    blockedMessage: '',
    results: results.slice(0, limit)
  };
}

export function extractDownloadLinksFromHtml(html = '', baseUrl = '', maxResults = MAX_FINDER_RESULTS) {
  const raw = String(html ?? '');
  const safeBase = resolveSafeHttpsUrl(baseUrl) || '';
  const limit = Math.max(1, Math.min(Number(maxResults) || MAX_FINDER_RESULTS, 40));
  const linkRe = /<a\b[^>]*href\s*=\s*(?:"([^"]+)"|'([^']+)'|([^\s>]+))[^>]*>([\s\S]*?)<\/a>/gi;
  const seen = new Set();
  const out = [];
  let m;
  while ((m = linkRe.exec(raw)) !== null) {
    const href = decodeHtmlEntities(m[1] || m[2] || m[3] || '');
    if (!href || /^(?:javascript|mailto|tel|data):/i.test(href)) continue;
    const info = classifyCandidateUrl(href, safeBase);
    if (!info || !info.isDirectFile || seen.has(info.url)) continue;
    seen.add(info.url);
    const label = stripHtmlTags(m[4] || '').slice(0, 140) || info.fileName || info.url;
    out.push({
      url: info.url,
      label,
      kind: info.kind,
      fileName: info.fileName,
      host: info.host
    });
    if (out.length >= limit) break;
  }
  return out;
}

export async function suggestOriginalTitles(query, { langHint = 'auto', suggestAiImpl, signal } = {}) {
  const cleanQuery = normalizeFinderQuery(query);
  if (!cleanQuery) throw new Error('Hãy nhập tên truyện trước khi gợi ý tên gốc.');
  const runner = suggestAiImpl || suggestOriginalTitlesWithAI;
  try {
    const res = await runner(cleanQuery, { langHint, signal });
    const items = parseSuggestedTitlesJson(res?.text || '');
    return {
      items,
      provider: res?.provider || '',
      model: res?.model || ''
    };
  } catch (err) {
    throw new Error(formatTranslateErrorMessage(err));
  }
}

export async function searchDownloadSources(title, {
  lang = 'auto',
  format = 'txt',
  fetchSourceImpl = fetchExternalSource
} = {}) {
  const cleanTitle = normalizeFinderQuery(title);
  if (!cleanTitle) throw new Error('Hãy nhập tên truyện cần tìm nguồn tải.');
  const query = buildDownloadSearchQuery(cleanTitle, { lang, format });
  const externalLinks = buildExternalSearchLinks(cleanTitle, { lang, format });
  const searchUrl = `https://html.duckduckgo.com/html/?q=${encodeURIComponent(query)}`;
  const resolvedLang = (lang && lang !== 'auto') ? lang : detectScriptLang(cleanTitle);
  const acceptLanguage = resolvedLang === 'zh'
    ? 'zh-CN,zh;q=0.9,vi;q=0.8,en;q=0.7'
    : (resolvedLang === 'ja' ? 'ja,vi;q=0.8,en;q=0.7' : 'vi,en;q=0.9');

  const resp = await fetchSourceImpl({
    url: searchUrl,
    charset: 'utf-8',
    accept: 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.8',
    acceptLanguage
  });

  if (resp?.blocked) {
    return {
      ok: false,
      blocked: true,
      blockedKind: resp.blockedKind || 'captcha',
      blockedMessage: resp.blockedMessage || 'Nguồn tìm kiếm đang chặn truy cập tự động. Hãy mở trong trình duyệt.',
      query,
      searchUrl: resp.finalUrl || searchUrl,
      externalLinks,
      results: []
    };
  }

  const parsed = parseDuckDuckGoHtml(resp?.body || '', MAX_FINDER_RESULTS, { targetLang: resolvedLang });
  if (parsed.blocked) {
    return {
      ok: false,
      blocked: true,
      blockedKind: parsed.blockedKind,
      blockedMessage: parsed.blockedMessage,
      query,
      searchUrl: resp?.finalUrl || searchUrl,
      externalLinks,
      results: []
    };
  }

  return {
    ok: true,
    blocked: false,
    blockedKind: '',
    blockedMessage: '',
    query,
    searchUrl: resp?.finalUrl || searchUrl,
    externalLinks,
    results: parsed.results
  };
}

export async function inspectDirectSourceUrl(rawUrl, { fetchSourceImpl = fetchExternalSource } = {}) {
  const cleanUrl = String(rawUrl ?? '').trim();
  if (!cleanUrl) throw new Error('Hãy dán URL nguồn truyện (bắt đầu bằng https://).');
  const info = classifyCandidateUrl(cleanUrl);
  if (!info) {
    throw new Error('URL không hợp lệ hoặc không phải HTTPS. Chỉ hỗ trợ đường dẫn https:// an toàn.');
  }
  if (info.isDirectFile) {
    return {
      ok: true,
      blocked: false,
      blockedKind: '',
      blockedMessage: '',
      isDirectFile: true,
      kind: info.kind,
      url: info.url,
      fileName: info.fileName,
      host: info.host,
      links: []
    };
  }

  const resp = await fetchSourceImpl({ url: info.url, charset: 'auto' });
  if (resp?.blocked) {
    return {
      ok: false,
      blocked: true,
      blockedKind: resp.blockedKind || 'forbidden',
      blockedMessage: resp.blockedMessage || 'Trang nguồn đang chặn truy cập tự động. Hãy mở trong trình duyệt.',
      isDirectFile: false,
      kind: 'page',
      url: resp.finalUrl || info.url,
      fileName: '',
      host: info.host,
      links: []
    };
  }

  const finalUrl = resp?.finalUrl || info.url;
  const links = extractDownloadLinksFromHtml(resp?.body || '', finalUrl, MAX_FINDER_RESULTS);
  return {
    ok: true,
    blocked: false,
    blockedKind: '',
    blockedMessage: '',
    isDirectFile: false,
    kind: 'page',
    url: finalUrl,
    fileName: '',
    host: info.host,
    links
  };
}

function toUint8Array(data) {
  if (data instanceof Uint8Array) return data;
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  if (ArrayBuffer.isView(data)) return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  return new Uint8Array(0);
}

function looksLikeZipBytes(bytes) {
  return bytes.length >= 4 &&
    bytes[0] === 0x50 &&
    bytes[1] === 0x4b &&
    (bytes[2] === 0x03 || bytes[2] === 0x05 || bytes[2] === 0x07);
}

function looksLikeHtmlBytes(bytes) {
  const headLen = Math.min(bytes.length, 512);
  if (!headLen) return false;
  let text = '';
  try {
    text = new TextDecoder('utf-8').decode(bytes.subarray(0, headLen));
  } catch (_) {
    return false;
  }
  const low = text.replace(/^\uFEFF/, '').trimStart().toLowerCase();
  return low.startsWith('<!doctype html') || low.startsWith('<html');
}

export function detectDownloadedFileKind(bytes, fileName = '', contentType = '') {
  const u8 = toUint8Array(bytes);
  const lowerName = String(fileName || '').toLowerCase();
  const lowerType = String(contentType || '').toLowerCase();
  if (looksLikeZipBytes(u8)) {
    if (/\.epub$/i.test(lowerName) || lowerType.includes('epub')) return 'epub';
    return 'zip';
  }
  if (lowerType.includes('text/html') || lowerType.includes('application/xhtml+xml') || looksLikeHtmlBytes(u8)) {
    return 'html';
  }
  if (/\.md$/i.test(lowerName)) return 'md';
  return 'txt';
}

function isUnsafeZipPath(name = '') {
  const norm = String(name || '').replace(/\\/g, '/');
  if (!norm || norm.startsWith('/')) return true;
  if (norm.startsWith('__MACOSX/')) return true;
  const parts = norm.split('/');
  if (parts.some((p) => p === '..')) return true;
  const base = parts[parts.length - 1] || '';
  if (!base || base.startsWith('._')) return true;
  return false;
}

async function readZipEntryBounded(entry, writer, remainingBytes) {
  const limit = Math.max(0, Number(remainingBytes) || 0);
  const ctrl = new AbortController();
  let exceeded = false;
  try {
    const blob = await entry.getData(writer, {
      signal: ctrl.signal,
      onprogress: (progress) => {
        if (progress > limit && !exceeded) {
          exceeded = true;
          ctrl.abort();
        }
      }
    });
    if (exceeded || blob.size > limit) {
      throw new Error('Tổng dung lượng giải nén thực tế vượt trần an toàn 40 MB (chống zip bomb).');
    }
    return blob;
  } catch (err) {
    if (exceeded || ctrl.signal.aborted) {
      throw new Error('Tổng dung lượng giải nén thực tế vượt trần an toàn 40 MB (chống zip bomb).');
    }
    throw err;
  }
}

export async function extractNovelEntriesFromZip(bytes, { zipModuleLoader } = {}) {
  const u8 = toUint8Array(bytes);
  if (!looksLikeZipBytes(u8)) {
    throw new Error('Dữ liệu không phải tệp nén ZIP/EPUB hợp lệ.');
  }
  const zipMod = zipModuleLoader
    ? await zipModuleLoader()
    : await import('../vendor/foliate-js/vendor/zip.js');
  const { ZipReader, BlobReader, BlobWriter } = zipMod;
  const reader = new ZipReader(new BlobReader(new Blob([u8])), { useWebWorkers: false });
  try {
    const entries = await reader.getEntries();
    if (!Array.isArray(entries) || !entries.length) {
      throw new Error('Tệp ZIP rỗng.');
    }

    const lowerNames = new Set(entries.map((e) => String(e.filename || '').replace(/\\/g, '/').toLowerCase()));
    if (lowerNames.has('meta-inf/container.xml') && lowerNames.has('mimetype')) {
      return { kind: 'epub', epubBytes: u8, fileName: 'book.epub' };
    }

    const epubEntries = [];
    const textEntries = [];
    let declaredTotal = 0;

    for (const entry of entries) {
      if (!entry || entry.directory) continue;
      const cleanPath = String(entry.filename || '').replace(/\\/g, '/');
      if (isUnsafeZipPath(cleanPath)) continue;
      const size = Number(entry.uncompressedSize) || 0;
      if (size > MAX_ZIP_UNCOMPRESSED_BYTES) {
        throw new Error('Phát hiện tệp nén vượt trần an toàn 40 MB (chống zip bomb).');
      }
      if (/\.epub$/i.test(cleanPath)) {
        epubEntries.push(entry);
      } else if (/\.(txt|md)$/i.test(cleanPath)) {
        declaredTotal += size;
        if (declaredTotal > MAX_ZIP_UNCOMPRESSED_BYTES) {
          throw new Error('Tổng dung lượng giải nén vượt trần an toàn 40 MB (chống zip bomb).');
        }
        textEntries.push(entry);
      }
    }

    if (epubEntries.length) {
      epubEntries.sort((a, b) => (Number(b.uncompressedSize) || 0) - (Number(a.uncompressedSize) || 0));
      const picked = epubEntries[0];
      const blob = await readZipEntryBounded(picked, new BlobWriter('application/epub+zip'), MAX_ZIP_UNCOMPRESSED_BYTES);
      const epubBytes = new Uint8Array(await blob.arrayBuffer());
      const baseName = String(picked.filename || 'book.epub').replace(/\\/g, '/').split('/').pop() || 'book.epub';
      return { kind: 'epub', epubBytes, fileName: baseName };
    }

    if (!textEntries.length) {
      throw new Error('Tệp ZIP không chứa tệp .txt, .md hoặc .epub nào.');
    }
    if (textEntries.length > MAX_ZIP_ENTRIES) {
      throw new Error(`Tệp ZIP chứa quá nhiều tệp (${textEntries.length} > ${MAX_ZIP_ENTRIES}). Hãy giải nén thủ công và nạp vào Xưởng Sách.`);
    }

    textEntries.sort((a, b) =>
      String(a.filename || '').localeCompare(String(b.filename || ''), undefined, { numeric: true })
    );

    const files = [];
    let actualTotal = 0;
    for (const entry of textEntries) {
      const blob = await readZipEntryBounded(entry, new BlobWriter(), MAX_ZIP_UNCOMPRESSED_BYTES - actualTotal);
      actualTotal += blob.size;
      const entryBytes = new Uint8Array(await blob.arrayBuffer());
      const baseName = String(entry.filename || 'chuong.txt').replace(/\\/g, '/').split('/').pop() || 'chuong.txt';
      files.push({
        name: baseName,
        size: entryBytes.byteLength,
        bytes: entryBytes,
        format: /\.md$/i.test(baseName) ? 'md' : 'txt'
      });
    }

    return { kind: 'txt-files', files };
  } finally {
    try { await reader.close(); } catch (_) {}
  }
}

export async function downloadAndPrepareNovel(url, {
  preferredTitle = '',
  preferredAuthor = '',
  preferredLang = 'auto',
  fetchFileImpl = fetchExternalSourceFile,
  zipModuleLoader,
  onProgress,
  signal
} = {}) {
  onProgress?.({ stage: 'download', fraction: 0.05 });
  const res = await fetchFileImpl({
    url,
    signal,
    onProgress: (p) => {
      const frac = typeof p?.fraction === 'number' ? p.fraction : 0.35;
      onProgress?.({ stage: 'download', fraction: Math.min(0.7, Math.max(0.05, frac * 0.7)), ...p });
    }
  });

  if (res?.blocked) {
    return {
      ok: false,
      blocked: true,
      blockedKind: res.blockedKind || 'forbidden',
      blockedMessage: res.blockedMessage || 'Trang nguồn chặn truy cập tự động. Hãy mở trong trình duyệt.',
      url: res.url || url
    };
  }
  if (res?.isHtmlPage) {
    return {
      ok: false,
      blocked: false,
      isHtmlPage: true,
      url: res.url || url,
      message: 'Liên kết này trả về trang HTML thay vì tệp sách. Hãy mở trên trình duyệt hoặc dán link tệp trực tiếp.'
    };
  }

  const bytes = toUint8Array(res?.bytes);
  if (!bytes.byteLength) {
    throw new Error('Tệp tải về rỗng.');
  }
  onProgress?.({ stage: 'extract', fraction: 0.76 });

  const fileName = String(res?.fileName || 'novel.txt');
  const kind = detectDownloadedFileKind(bytes, fileName, res?.contentType || '');
  const resolvedTitle = normalizeFinderQuery(preferredTitle) || cleanBookTitle(fileName) || 'Sách mới';
  const resolvedAuthor = normalizeFinderQuery(preferredAuthor).slice(0, 80);
  const resolvedLang = ['zh', 'ja', 'en', 'ko', 'vi'].includes(preferredLang)
    ? preferredLang
    : detectScriptLang(resolvedTitle);

  if (kind === 'html') {
    return {
      ok: false,
      blocked: false,
      isHtmlPage: true,
      url: res.url || url,
      message: 'Nội dung tải về là trang HTML (có thể do link hết hạn hoặc trang chuyển hướng). Hãy mở bằng trình duyệt.'
    };
  }

  if (kind === 'epub') {
    return {
      ok: true,
      mode: 'epub',
      title: resolvedTitle,
      author: resolvedAuthor,
      lang: resolvedLang,
      epubBytes: bytes,
      fileName: /\.epub$/i.test(fileName) ? fileName : `${resolvedTitle}.epub`,
      url: res.url || url
    };
  }

  let files;
  if (kind === 'zip') {
    const extracted = await extractNovelEntriesFromZip(bytes, { zipModuleLoader });
    if (extracted.kind === 'epub') {
      return {
        ok: true,
        mode: 'epub',
        title: resolvedTitle,
        author: resolvedAuthor,
        lang: resolvedLang,
        epubBytes: extracted.epubBytes,
        fileName: extracted.fileName,
        url: res.url || url
      };
    }
    files = extracted.files;
  } else {
    files = [{
      name: fileName,
      size: bytes.byteLength,
      bytes,
      format: kind === 'md' ? 'md' : 'txt'
    }];
  }

  onProgress?.({ stage: 'parse', fraction: 0.85 });
  const parsed = parseTxtFilesToChapters(files, { splitMode: 'auto' });
  if (!parsed.chapters.length) {
    throw new Error('Không tìm thấy nội dung chương hợp lệ trong tệp vừa tải.');
  }

  const finalLang = ['zh', 'ja', 'en', 'ko', 'vi'].includes(preferredLang)
    ? preferredLang
    : detectScriptLang(parsed.chapters[0]?.blocks?.slice(0, 4).map((b) => b.text).join(' ') || resolvedTitle);

  return {
    ok: true,
    mode: 'txt-files',
    title: resolvedTitle,
    author: resolvedAuthor,
    lang: finalLang,
    files,
    chapters: parsed.chapters,
    stats: parsed.stats,
    url: res.url || url
  };
}

export async function saveNovelBundleToLibrary(bundle, { onProgress, deps } = {}) {
  if (!bundle || !bundle.ok) {
    throw new Error('Dữ liệu sách không hợp lệ để lưu vào Thư viện.');
  }
  onProgress?.({ stage: 'pack', fraction: 0.9 });
  if (bundle.mode === 'epub') {
    const { meta, blob } = await savePackagedEpubToLibrary({
      bytes: bundle.epubBytes,
      title: bundle.title,
      author: bundle.author,
      language: bundle.lang
    }, deps);
    onProgress?.({ stage: 'done', fraction: 1 });
    return { meta, blob, stats: { chapters: 0, files: 1 } };
  }

  const packed = await packageChaptersToEpub({
    title: bundle.title,
    author: bundle.author,
    language: bundle.lang || 'vi',
    chapters: bundle.chapters,
    onProgress: (p) => {
      const f = typeof p?.done === 'number' && typeof p?.total === 'number' && p.total > 0
        ? p.done / p.total
        : 0.5;
      onProgress?.({ stage: 'pack', fraction: 0.88 + f * 0.09 });
    }
  });
  const { meta, blob } = await savePackagedEpubToLibrary({
    bytes: packed.bytes,
    title: bundle.title,
    author: bundle.author,
    language: bundle.lang
  }, deps);
  onProgress?.({ stage: 'done', fraction: 1 });
  return { meta, blob, stats: packed.stats };
}
