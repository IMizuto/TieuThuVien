import { fetchExternalSource } from './android-bridge.js';

export const MANGADEX_API_HOST = 'api.mangadex.org';
export const MANGADEX_UPLOADS_HOST = 'uploads.mangadex.org';
export const MANGADEX_MIN_INTERVAL_MS = 320;
export const SAFE_CONTENT_RATINGS = Object.freeze(['safe', 'suggestive']);

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const FILE_NAME_RE = /^[A-Za-z0-9._-]+$/;
const HASH_RE = /^[a-f0-9]{16,128}$/i;
const PAGE_HOST_RE = /^([a-z0-9-]+\.)?mangadex\.network$/i;

let lastApiRequestAt = null;
let paceChain = Promise.resolve();

const defaultSleep = ms => new Promise(resolve => setTimeout(resolve, ms));

export function isAllowedMangaDexHost(hostname, kind = 'api') {
    if (typeof hostname !== 'string') return false;

    const host = hostname.toLowerCase().replace(/\.$/, '');

    if (
        !host ||
        host === 'localhost' ||
        host.endsWith('.localhost') ||
        host.includes(':') ||
        host.includes('[') ||
        host.includes(']') ||
        /^[0-9.]+$/.test(host) ||
        !/^[a-z0-9.-]+$/.test(host)
    ) {
        return false;
    }

    switch (kind) {
        case 'api':
            return host === MANGADEX_API_HOST;
        case 'cover':
            return host === MANGADEX_UPLOADS_HOST;
        case 'page':
            return host === MANGADEX_UPLOADS_HOST || PAGE_HOST_RE.test(host);
        default:
            return false;
    }
}

function assertSafePath(rawPath) {
    let path = rawPath;

    for (let depth = 0; depth < 8; depth += 1) {
        if (
            path.includes('..') ||
            path.includes('\\') ||
            /%5c/i.test(path) ||
            /[\u0000-\u001f\u007f]/.test(path)
        ) {
            throw new Error('Đường dẫn MangaDex không an toàn.');
        }

        if (!path.includes('%')) return;

        let decoded;

        try {
            decoded = decodeURIComponent(path);
        } catch {
            throw new Error('Mã hóa đường dẫn MangaDex không hợp lệ.');
        }

        if (decoded === path) return;
        path = decoded;
    }

    throw new Error('Đường dẫn MangaDex có quá nhiều lớp mã hóa.');
}

export function validateMangaDexUrl(rawUrl, kind = 'api') {
    if (
        typeof rawUrl !== 'string' ||
        !rawUrl ||
        rawUrl !== rawUrl.trim() ||
        /[\u0000-\u001f\u007f]/.test(rawUrl)
    ) {
        throw new Error('URL MangaDex không hợp lệ.');
    }

    let url;

    try {
        url = new URL(rawUrl);
    } catch {
        throw new Error('URL MangaDex không hợp lệ.');
    }

    if (url.protocol !== 'https:' || !/^https:\/\//i.test(rawUrl)) {
        throw new Error('MangaDex chỉ hỗ trợ kết nối HTTPS.');
    }

    const rawLocation = rawUrl.split(/[?#]/, 1)[0];
    const authorityAndPath = rawLocation.slice('https://'.length);
    const slashIndex = authorityAndPath.indexOf('/');
    const authority = slashIndex === -1
        ? authorityAndPath
        : authorityAndPath.slice(0, slashIndex);
    const rawPath = slashIndex === -1
        ? ''
        : authorityAndPath.slice(slashIndex);

    if (!authority || rawLocation.includes('\\') || /%5c/i.test(rawLocation)) {
        throw new Error('Đường dẫn MangaDex không an toàn.');
    }

    if (url.username || url.password || authority.includes('@')) {
        throw new Error('URL MangaDex không được chứa thông tin đăng nhập.');
    }

    if (url.port !== '' && url.port !== '443') {
        throw new Error('Cổng kết nối MangaDex không được phép.');
    }

    if (!isAllowedMangaDexHost(url.hostname, kind)) {
        throw new Error('Máy chủ MangaDex không được phép.');
    }

    // Kiểm tra đường dẫn gốc trước khi URL chuẩn hóa các đoạn "../".
    assertSafePath(rawPath);
    assertSafePath(url.pathname);

    return url.toString();
}

export function isValidUuid(id) {
    return typeof id === 'string' && UUID_RE.test(id);
}

function assertUuid(id, label) {
    if (!isValidUuid(id)) {
        throw new Error(`Mã ${label} MangaDex không hợp lệ.`);
    }
}

function isSafeFileName(fileName) {
    return (
        typeof fileName === 'string' &&
        fileName !== '.' &&
        FILE_NAME_RE.test(fileName) &&
        !fileName.includes('..') &&
        !/[/%\\]/.test(fileName)
    );
}

export function resetMangaDexPacer() {
    lastApiRequestAt = null;
    paceChain = Promise.resolve();
}

function acquireApiSlot({
    minIntervalMs = MANGADEX_MIN_INTERVAL_MS,
    nowFn = Date.now,
    sleepFn = defaultSleep,
} = {}) {
    const interval = Number.isFinite(minIntervalMs)
        ? Math.max(0, Math.ceil(minIntervalMs))
        : MANGADEX_MIN_INTERVAL_MS;

    const slot = paceChain.then(async () => {
        const now = nowFn();

        if (lastApiRequestAt === null) {
            lastApiRequestAt = now;
            return;
        }

        const earliest = lastApiRequestAt + interval;
        const wait = Math.max(0, earliest - now);

        if (wait > 0) {
            await sleepFn(wait);

            // Giữ đồng hồ logic tiến lên cả khi dùng đồng hồ giả lập.
            lastApiRequestAt = Math.max(
                nowFn(),
                earliest,
                lastApiRequestAt + Math.min(wait, interval),
            );
        } else {
            lastApiRequestAt = now;
        }
    });

    // Một yêu cầu thất bại không được làm nghẽn hàng đợi FIFO.
    paceChain = slot.catch(() => {});
    return slot;
}

function cleanText(value) {
    return typeof value === 'string' ? value.trim() : '';
}

export function pickLocalizedText(
    map,
    preferred = ['vi', 'en', 'ja-ro', 'ja', 'zh', 'zh-hk'],
) {
    if (!map || typeof map !== 'object' || Array.isArray(map)) return '';

    for (const lang of Array.isArray(preferred) ? preferred : []) {
        if (!Object.prototype.hasOwnProperty.call(map, lang)) continue;

        const value = cleanText(map[lang]);
        if (value) return value;
    }

    for (const value of Object.values(map)) {
        const text = cleanText(value);
        if (text) return text;
    }

    return '';
}

export function buildCoverUrl(mangaId, fileName, size = 256) {
    assertUuid(mangaId, 'truyện');

    if (!isSafeFileName(fileName)) {
        throw new Error('Tên tệp ảnh bìa MangaDex không hợp lệ.');
    }

    if (![256, 512, 'original'].includes(size)) {
        throw new Error('Kích thước ảnh bìa MangaDex không hợp lệ.');
    }

    const suffix = size === 'original' ? '' : `.${size}.jpg`;

    return validateMangaDexUrl(
        `https://${MANGADEX_UPLOADS_HOST}/covers/${mangaId}/${fileName}${suffix}`,
        'cover',
    );
}

async function requestMangaDexJson(url, deps = {}) {
    const safeUrl = validateMangaDexUrl(url, 'api');

    await acquireApiSlot(deps);

    const fetchText = deps.fetchText || fetchExternalSource;
    let resp;

    try {
        resp = await fetchText({
            url: safeUrl,
            accept: 'application/json',
            charset: 'utf-8',
        });
    } catch {
        throw new Error('Không thể kết nối tới MangaDex.');
    }

    if (resp?.status === 429) {
        throw new Error('MangaDex giới hạn yêu cầu (HTTP 429). Vui lòng thử lại sau.');
    }

    if (resp?.blocked) {
        throw new Error('MangaDex đã chặn yêu cầu. Vui lòng thử lại sau.');
    }

    if (Number.isInteger(resp?.status) && resp.status >= 400) {
        throw new Error(`MangaDex trả về lỗi HTTP ${resp.status}.`);
    }

    if (resp?.ok === false) {
        throw new Error('Không thể tải dữ liệu MangaDex.');
    }

    if (resp?.finalUrl) {
        validateMangaDexUrl(resp.finalUrl, 'api');
    }

    if (!resp?.body || typeof resp.body !== 'string' || !resp.body.trim()) {
        throw new Error('MangaDex trả về dữ liệu rỗng.');
    }

    let result;

    try {
        result = JSON.parse(resp.body);
    } catch {
        throw new Error('Dữ liệu JSON từ MangaDex không hợp lệ.');
    }

    if (!result || typeof result !== 'object' || Array.isArray(result)) {
        throw new Error('Dữ liệu MangaDex không hợp lệ.');
    }

    if (result.result === 'error') {
        throw new Error('MangaDex không thể xử lý yêu cầu.');
    }

    return result;
}

function getRelationships(entity) {
    return Array.isArray(entity?.relationships) ? entity.relationships : [];
}

function relationshipNames(entity, type) {
    return [...new Set(
        getRelationships(entity)
            .filter(item => item?.type === type)
            .map(item => cleanText(item.attributes?.name))
            .filter(Boolean),
    )];
}

function normalizeLanguages(langs) {
    if (!Array.isArray(langs)) return [];

    return [...new Set(
        langs
            .map(lang => cleanText(lang).toLowerCase())
            .filter(lang => /^[a-z]{2,3}(?:-[a-z0-9]{2,8})*$/.test(lang)),
    )];
}

function normalizeRatings(contentRatings) {
    if (!Array.isArray(contentRatings)) return [...SAFE_CONTENT_RATINGS];

    const ratings = [...new Set(
        contentRatings.filter(rating => SAFE_CONTENT_RATINGS.includes(rating)),
    )];

    return ratings.length ? ratings : [...SAFE_CONTENT_RATINGS];
}

function normalizeInteger(value, fallback, min, max) {
    if (!Number.isSafeInteger(value)) return fallback;
    return Math.min(max, Math.max(min, value));
}

function getPagination(result, limit, offset, itemCount) {
    return {
        total: normalizeInteger(result.total, itemCount, 0, Number.MAX_SAFE_INTEGER),
        limit: normalizeInteger(result.limit, limit, 1, 500),
        offset: normalizeInteger(result.offset, offset, 0, Number.MAX_SAFE_INTEGER),
    };
}

function appendParams(params, key, values) {
    for (const value of values) {
        params.append(`${key}[]`, value);
    }
}

function apiUrl(path) {
    return new URL(`https://${MANGADEX_API_HOST}/${path}`);
}

export function mapMangaEntity(entity) {
    assertUuid(entity?.id, 'truyện');

    const attrs = entity.attributes || {};
    const relationships = getRelationships(entity);
    const title = pickLocalizedText(attrs.title);
    const altTitles = Array.isArray(attrs.altTitles) ? attrs.altTitles : [];

    const altTitle = altTitles
        .map(item => pickLocalizedText(item))
        .find(value => value && value !== title) || '';

    const cover = relationships.find(
        item => item?.type === 'cover_art' &&
            isSafeFileName(item.attributes?.fileName),
    );

    const coverFileName = cover?.attributes?.fileName || '';

    return {
        id: entity.id,
        title: title || altTitle || 'Chưa có tên',
        altTitle,
        description: pickLocalizedText(attrs.description),
        originalLanguage: cleanText(attrs.originalLanguage),
        availableLanguages: normalizeLanguages(attrs.availableTranslatedLanguages),
        year: Number.isInteger(attrs.year) ? attrs.year : null,
        status: cleanText(attrs.status),
        authors: relationshipNames(entity, 'author'),
        artists: relationshipNames(entity, 'artist'),
        coverFileName,
        coverUrl: coverFileName
            ? buildCoverUrl(entity.id, coverFileName)
            : '',
        contentRating: cleanText(attrs.contentRating),
    };
}

export async function searchManga(
    query,
    {
        limit = 15,
        offset = 0,
        langs = [],
        contentRatings = SAFE_CONTENT_RATINGS,
    } = {},
    deps = {},
) {
    const safeLimit = normalizeInteger(limit, 15, 1, 100);
    const safeOffset = normalizeInteger(offset, 0, 0, Number.MAX_SAFE_INTEGER);
    const ratings = normalizeRatings(contentRatings);
    const languages = normalizeLanguages(langs);
    const url = apiUrl('manga');
    const params = url.searchParams;
    const title = cleanText(query);

    if (title) params.set('title', title);

    params.set('limit', String(safeLimit));
    params.set('offset', String(safeOffset));

    appendParams(params, 'contentRating', ratings);
    appendParams(params, 'availableTranslatedLanguage', languages);
    appendParams(params, 'includes', ['cover_art', 'author', 'artist']);

    const result = await requestMangaDexJson(url.toString(), deps);

    if (!Array.isArray(result.data)) {
        throw new Error('Danh sách truyện MangaDex không hợp lệ.');
    }

    const items = result.data
        .filter(entity =>
            isValidUuid(entity?.id) &&
            SAFE_CONTENT_RATINGS.includes(entity?.attributes?.contentRating) &&
            ratings.includes(entity.attributes.contentRating),
        )
        .map(mapMangaEntity);

    return {
        ...getPagination(result, safeLimit, safeOffset, items.length),
        items,
    };
}

export async function getMangaDetail(mangaId, deps = {}) {
    assertUuid(mangaId, 'truyện');

    const url = apiUrl(`manga/${mangaId}`);

    appendParams(url.searchParams, 'includes', ['cover_art', 'author', 'artist']);

    const result = await requestMangaDexJson(url.toString(), deps);
    const entity = result.data;

    if (
        !isValidUuid(entity?.id) ||
        entity.id.toLowerCase() !== mangaId.toLowerCase()
    ) {
        throw new Error('Thông tin truyện MangaDex không hợp lệ.');
    }

    if (!SAFE_CONTENT_RATINGS.includes(entity.attributes?.contentRating)) {
        throw new Error('Không hỗ trợ nội dung giới hạn độ tuổi trên MangaDex.');
    }

    return mapMangaEntity(entity);
}

function mapChapterEntity(entity) {
    const attrs = entity.attributes;
    const chapter = cleanText(attrs.chapter);
    const volume = cleanText(attrs.volume);
    const title = cleanText(attrs.title);
    const language = cleanText(attrs.translatedLanguage);
    const group = relationshipNames(entity, 'scanlation_group').join(', ');

    const parts = [];

    if (volume) parts.push(`Tập ${volume}`);
    if (chapter) parts.push(`Chương ${chapter}`);
    if (title) parts.push(title);

    return {
        id: entity.id,
        chapter,
        volume,
        title,
        language,
        pages: attrs.pages,
        group,
        publishAt: cleanText(attrs.publishAt),
        label: parts.join(' · ') || 'Chương chưa đánh số',
    };
}

export async function getMangaFeed(
    mangaId,
    {
        langs = ['vi', 'en', 'ja', 'zh'],
        limit = 100,
        offset = 0,
        order = 'asc',
    } = {},
    deps = {},
) {
    assertUuid(mangaId, 'truyện');

    const safeLimit = normalizeInteger(limit, 100, 1, 500);
    const safeOffset = normalizeInteger(offset, 0, 0, Number.MAX_SAFE_INTEGER);
    const safeOrder = order === 'desc' ? 'desc' : 'asc';
    const url = apiUrl(`manga/${mangaId}/feed`);
    const params = url.searchParams;

    params.set('limit', String(safeLimit));
    params.set('offset', String(safeOffset));
    params.set('order[volume]', safeOrder);
    params.set('order[chapter]', safeOrder);

    appendParams(params, 'translatedLanguage', normalizeLanguages(langs));
    appendParams(params, 'contentRating', SAFE_CONTENT_RATINGS);
    appendParams(params, 'includes', ['scanlation_group']);

    const result = await requestMangaDexJson(url.toString(), deps);

    if (!Array.isArray(result.data)) {
        throw new Error('Danh sách chương MangaDex không hợp lệ.');
    }

    const chapters = result.data
        .filter(entity => {
            const attrs = entity?.attributes;

            if (!isValidUuid(entity?.id) || !attrs) return false;
            if (attrs.externalUrl != null && attrs.externalUrl !== '') return false;
            if (!Number.isSafeInteger(attrs.pages) || attrs.pages <= 0) return false;

            return true;
        })
        .map(mapChapterEntity);

    return {
        ...getPagination(result, safeLimit, safeOffset, chapters.length),
        chapters,
    };
}

export async function getChapterPages(
    chapterId,
    { quality = 'data-saver', forcePort443 = true } = {},
    deps = {},
) {
    assertUuid(chapterId, 'chương');

    if (quality !== 'data-saver' && quality !== 'data') {
        throw new Error('Chất lượng ảnh MangaDex không hợp lệ.');
    }

    const url = apiUrl(`at-home/server/${chapterId}`);
    if (forcePort443 !== false) {
        url.searchParams.set('forcePort443', 'true');
    }
    const result = await requestMangaDexJson(url.toString(), deps);
    const validatedBaseUrl = validateMangaDexUrl(result.baseUrl, 'page');
    const parsedBaseUrl = new URL(validatedBaseUrl);

    if (parsedBaseUrl.search || parsedBaseUrl.hash || /[?#]/.test(validatedBaseUrl)) {
        throw new Error('URL máy chủ ảnh MangaDex không hợp lệ.');
    }

    const baseUrl = validatedBaseUrl.replace(/\/+$/, '');
    const chapter = result.chapter;
    const hash = chapter?.hash;

    if (typeof hash !== 'string' || !HASH_RE.test(hash)) {
        throw new Error('Mã hash chương MangaDex không hợp lệ.');
    }

    const dataSaver = Array.isArray(chapter.dataSaver) ? chapter.dataSaver : [];
    const data = Array.isArray(chapter.data) ? chapter.data : [];

    let effectiveQuality = quality;
    let files = quality === 'data-saver' ? dataSaver : data;

    if (!files.length) {
        effectiveQuality = quality === 'data-saver' ? 'data' : 'data-saver';
        files = effectiveQuality === 'data-saver' ? dataSaver : data;
    }

    if (!files.length) {
        throw new Error('Chương MangaDex chưa có trang ảnh.');
    }

    const pages = files.map((fileName, index) => {
        if (!isSafeFileName(fileName)) {
            throw new Error('Tên tệp trang ảnh MangaDex không hợp lệ.');
        }

        const pageUrl = validateMangaDexUrl(
            `${baseUrl}/${effectiveQuality}/${hash}/${fileName}`,
            'page',
        );

        return {
            index,
            fileName,
            url: pageUrl,
        };
    });

    return {
        chapterId,
        quality: effectiveQuality,
        baseUrl,
        hash,
        pages,
    };
}
