import assert from 'node:assert/strict';

import {
    MANGADEX_API_HOST,
    MANGADEX_UPLOADS_HOST,
    MANGADEX_MIN_INTERVAL_MS,
    SAFE_CONTENT_RATINGS,
    isAllowedMangaDexHost,
    validateMangaDexUrl,
    isValidUuid,
    resetMangaDexPacer,
    pickLocalizedText,
    buildCoverUrl,
    mapMangaEntity,
    searchManga,
    getMangaDetail,
    getMangaFeed,
    getChapterPages,
} from '../js/mangadex.js';

const MANGA_ID = '11111111-1111-4111-8111-111111111111';
const MANGA_ID_2 = '22222222-2222-4222-8222-222222222222';
const MANGA_ID_3 = '33333333-3333-4333-8333-333333333333';
const MANGA_ID_4 = '44444444-4444-4444-8444-444444444444';
const CHAPTER_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const CHAPTER_ID_2 = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const CHAPTER_ID_3 = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const CHAPTER_ID_4 = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';

const HASH = '0123456789abcdef0123456789abcdef';
const COVER_FILE = 'aabbccdd-1234-5678-90ab-abcdef123456.jpg';
const PAGE_BASE = 'https://node-01.mangadex.network';
const API_BASE = 'https://api.mangadex.org';
const UPLOADS_BASE = 'https://uploads.mangadex.org';

function jsonResponse(payload, overrides = {}) {
    return {
        ok: true,
        status: 200,
        contentType: 'application/json',
        charset: 'utf-8',
        blocked: false,
        body: JSON.stringify(payload),
        ...overrides,
    };
}

function mockDeps(payload, overrides = {}) {
    return {
        minIntervalMs: 0,
        fetchText: async () => jsonResponse(payload),
        ...overrides,
    };
}

function mangaEntity(id = MANGA_ID, contentRating = 'safe') {
    return {
        id,
        type: 'manga',
        attributes: {
            title: {
                en: 'The Small Library',
                vi: 'Tiểu Thư Viện',
                ja: '小さな図書館',
            },
            altTitles: [
                { vi: 'Tiểu Thư Viện' },
                { en: 'A Little Library' },
            ],
            description: {
                en: 'A story about books.',
                vi: 'Một câu chuyện về sách.',
            },
            originalLanguage: 'ja',
            availableTranslatedLanguages: ['vi', 'en', 'ja', 'vi', null],
            year: 2025,
            status: 'ongoing',
            contentRating,
        },
        relationships: [
            {
                type: 'author',
                attributes: { name: 'Tác giả A' },
            },
            {
                type: 'artist',
                attributes: { name: 'Họa sĩ B' },
            },
            {
                type: 'cover_art',
                attributes: { fileName: COVER_FILE },
            },
        ],
    };
}

function chapterEntity(id, chapter, overrides = {}) {
    return {
        id,
        type: 'chapter',
        attributes: {
            chapter,
            volume: '1',
            title: `Nội dung ${chapter}`,
            translatedLanguage: 'vi',
            pages: 20,
            externalUrl: null,
            publishAt: '2025-01-01T00:00:00+00:00',
            ...overrides,
        },
        relationships: [
            {
                type: 'scanlation_group',
                attributes: { name: 'Nhóm dịch A' },
            },
        ],
    };
}

function pagePayload(chapterOverrides = {}, baseUrl = PAGE_BASE) {
    return {
        result: 'ok',
        baseUrl,
        chapter: {
            hash: HASH,
            data: ['001-original.jpg', '002-original.png'],
            dataSaver: ['001-saver.jpg', '002-saver.jpg'],
            ...chapterOverrides,
        },
    };
}

function emptySearchResult() {
    return {
        result: 'ok',
        total: 0,
        limit: 15,
        offset: 0,
        data: [],
    };
}

async function run() {
    assert.equal(MANGADEX_API_HOST, 'api.mangadex.org');
    assert.equal(MANGADEX_UPLOADS_HOST, 'uploads.mangadex.org');
    assert.equal(MANGADEX_MIN_INTERVAL_MS, 320);
    assert.deepEqual(SAFE_CONTENT_RATINGS, ['safe', 'suggestive']);
    assert.equal(Object.isFrozen(SAFE_CONTENT_RATINGS), true);

    // UUID.
    assert.equal(isValidUuid(MANGA_ID), true);
    assert.equal(isValidUuid(CHAPTER_ID.toUpperCase()), true);

    for (const id of [
        '',
        null,
        undefined,
        123,
        'not-a-uuid',
        '../chapter',
        `${MANGA_ID}/feed`,
        ` ${MANGA_ID}`,
        `${MANGA_ID} `,
        MANGA_ID.replace(/-/g, ''),
        'gggggggg-1111-4111-8111-111111111111',
    ]) {
        assert.equal(isValidUuid(id), false);
    }

    // Danh sách máy chủ cho phép.
    assert.equal(isAllowedMangaDexHost('api.mangadex.org'), true);
    assert.equal(isAllowedMangaDexHost('API.MANGADEX.ORG.'), true);
    assert.equal(isAllowedMangaDexHost('uploads.mangadex.org', 'cover'), true);
    assert.equal(isAllowedMangaDexHost('uploads.mangadex.org', 'page'), true);
    assert.equal(isAllowedMangaDexHost('mangadex.network', 'page'), true);
    assert.equal(isAllowedMangaDexHost('NODE-01.MANGADEX.NETWORK.', 'page'), true);
    assert.equal(isAllowedMangaDexHost('api.mangadex.org', 'cover'), false);
    assert.equal(isAllowedMangaDexHost('api.mangadex.org', 'page'), false);
    assert.equal(isAllowedMangaDexHost('uploads.mangadex.org', 'api'), false);
    assert.equal(isAllowedMangaDexHost('mangadex.network', 'cover'), false);
    assert.equal(isAllowedMangaDexHost('api.mangadex.org', 'unknown'), false);

    for (const host of [
        '',
        null,
        undefined,
        'localhost',
        'localhost.',
        'test.localhost',
        '127.0.0.1',
        '0.0.0.0',
        '192.168.1.1',
        '::1',
        '[::1]',
        '[::ffff:127.0.0.1]',
        'evil.com',
        'api.mangadex.org.evil.com',
        'uploads.mangadex.org.evil.com',
        'mangadex.network.evil.com',
        'a.b.mangadex.network',
        'node_01.mangadex.network',
        'api.mangadex.org..',
        'api.mangadex.org:443',
        ' api.mangadex.org',
    ]) {
        for (const kind of ['api', 'cover', 'page']) {
            assert.equal(
                isAllowedMangaDexHost(host, kind),
                false,
                `Máy chủ phải bị từ chối: ${String(host)} (${kind})`,
            );
        }
    }

    // URL hợp lệ.
    assert.equal(
        validateMangaDexUrl(`${API_BASE}/manga`),
        `${API_BASE}/manga`,
    );

    assert.equal(
        validateMangaDexUrl('https://API.MANGADEX.ORG:443/manga'),
        `${API_BASE}/manga`,
    );

    assert.equal(
        validateMangaDexUrl(`${UPLOADS_BASE}/covers/a.jpg`, 'cover'),
        `${UPLOADS_BASE}/covers/a.jpg`,
    );

    assert.equal(
        validateMangaDexUrl(`${PAGE_BASE}/data/${HASH}/001.jpg`, 'page'),
        `${PAGE_BASE}/data/${HASH}/001.jpg`,
    );

    assert.equal(
        validateMangaDexUrl(`${API_BASE}/manga?title=abc..def`),
        `${API_BASE}/manga?title=abc..def`,
    );

    // URL không hợp lệ, kể cả đường dẫn bị URL chuẩn hóa trước khi đọc pathname.
    const rejectedUrls = [
        '',
        null,
        undefined,
        'not-a-url',
        'http://api.mangadex.org/manga',
        'file:///etc/passwd',
        'javascript:alert(1)',
        'data:text/plain,test',
        '//api.mangadex.org/manga',
        'https:api.mangadex.org/manga',
        'https:///api.mangadex.org/manga',
        'https://evil.com/manga',
        'https://127.0.0.1/manga',
        'https://localhost/manga',
        'https://[::1]/manga',
        'https://api.mangadex.org.evil.com/manga',
        'https://user:pass@api.mangadex.org/manga',
        'https://user@api.mangadex.org/manga',
        'https://@api.mangadex.org/manga',
        'https://api.mangadex.org:8443/manga',
        `${API_BASE}/../secret`,
        `${API_BASE}/manga/../secret`,
        `${API_BASE}/manga/..`,
        `${API_BASE}/manga/%2e%2e/secret`,
        `${API_BASE}/manga/%2E%2E/secret`,
        `${API_BASE}/manga/.%2e/secret`,
        `${API_BASE}/manga/%2e./secret`,
        `${API_BASE}/manga/%252e%252e/secret`,
        `${API_BASE}/manga/%25252e%25252e/secret`,
        `${API_BASE}/manga/%2f..%2fsecret`,
        `${API_BASE}/manga/%2e%2e%2fsecret`,
        `${API_BASE}/manga/abc..def`,
        `${API_BASE}/manga/\\secret`,
        `${API_BASE}\\manga`,
        `${API_BASE}/manga/%5csecret`,
        `${API_BASE}/manga/%5Csecret`,
        `${API_BASE}/manga/%255csecret`,
        `${API_BASE}/manga/%00secret`,
        `${API_BASE}/manga/%ZZ`,
        `${API_BASE}/manga/\nsecret`,
        ` ${API_BASE}/manga`,
    ];

    for (const rawUrl of rejectedUrls) {
        assert.throws(
            () => validateMangaDexUrl(rawUrl),
            Error,
            `URL phải bị từ chối: ${String(rawUrl)}`,
        );
    }

    assert.throws(
        () => validateMangaDexUrl(`${PAGE_BASE}/data`, 'api'),
        /Máy chủ/,
    );

    assert.throws(
        () => validateMangaDexUrl('https://evil.com/image.jpg', 'page'),
        /Máy chủ/,
    );

    // Văn bản đa ngôn ngữ.
    assert.equal(
        pickLocalizedText({ en: 'English', vi: 'Tiếng Việt' }),
        'Tiếng Việt',
    );

    assert.equal(
        pickLocalizedText({ en: 'English', vi: '   ', ja: '日本語' }),
        'English',
    );

    assert.equal(
        pickLocalizedText({ ja: '日本語', 'ja-ro': 'Nihongo' }),
        'Nihongo',
    );

    assert.equal(
        pickLocalizedText({ en: 'English', vi: 'Tiếng Việt' }, ['en', 'vi']),
        'English',
    );

    assert.equal(
        pickLocalizedText({ fr: '  Français  ', de: 'Deutsch' }),
        'Français',
    );

    assert.equal(pickLocalizedText({ vi: null, en: 123, fr: 'Bonjour' }), 'Bonjour');
    assert.equal(pickLocalizedText({}), '');
    assert.equal(pickLocalizedText(null), '');
    assert.equal(pickLocalizedText(undefined), '');
    assert.equal(pickLocalizedText([]), '');

    // Ảnh bìa.
    assert.equal(
        buildCoverUrl(MANGA_ID, COVER_FILE),
        `${UPLOADS_BASE}/covers/${MANGA_ID}/${COVER_FILE}.256.jpg`,
    );

    assert.equal(
        buildCoverUrl(MANGA_ID, COVER_FILE, 512),
        `${UPLOADS_BASE}/covers/${MANGA_ID}/${COVER_FILE}.512.jpg`,
    );

    assert.equal(
        buildCoverUrl(MANGA_ID, COVER_FILE, 'original'),
        `${UPLOADS_BASE}/covers/${MANGA_ID}/${COVER_FILE}`,
    );

    assert.throws(() => buildCoverUrl('invalid', COVER_FILE), /không hợp lệ/);

    for (const size of [0, 128, 1024, '256', '512', null, 'large']) {
        assert.throws(
            () => buildCoverUrl(MANGA_ID, COVER_FILE, size),
            /Kích thước/,
        );
    }

    for (const fileName of [
        '',
        '.',
        '..',
        '../cover.jpg',
        'folder/cover.jpg',
        'folder\\cover.jpg',
        '%2e%2e.jpg',
        'cover%20name.jpg',
        'cover..jpg',
        'cover.jpg?token=abc',
        'cover.jpg#fragment',
        'https://evil.com/cover.jpg',
        null,
    ]) {
        assert.throws(
            () => buildCoverUrl(MANGA_ID, fileName),
            /Tên tệp/,
        );
    }

    // Ánh xạ thông tin truyện.
    const mapped = mapMangaEntity(mangaEntity());

    assert.deepEqual(mapped, {
        id: MANGA_ID,
        title: 'Tiểu Thư Viện',
        altTitle: 'A Little Library',
        description: 'Một câu chuyện về sách.',
        originalLanguage: 'ja',
        availableLanguages: ['vi', 'en', 'ja'],
        year: 2025,
        status: 'ongoing',
        authors: ['Tác giả A'],
        artists: ['Họa sĩ B'],
        coverFileName: COVER_FILE,
        coverUrl: `${UPLOADS_BASE}/covers/${MANGA_ID}/${COVER_FILE}.256.jpg`,
        contentRating: 'safe',
    });

    const noCover = mangaEntity();
    noCover.relationships = [];

    assert.equal(mapMangaEntity(noCover).coverUrl, '');
    assert.equal(mapMangaEntity(noCover).coverFileName, '');
    assert.deepEqual(mapMangaEntity(noCover).authors, []);
    assert.deepEqual(mapMangaEntity(noCover).artists, []);

    const unsafeCover = mangaEntity();
    unsafeCover.relationships[2].attributes.fileName = '../cover.jpg';

    assert.equal(mapMangaEntity(unsafeCover).coverUrl, '');
    assert.equal(mapMangaEntity(unsafeCover).coverFileName, '');

    assert.throws(() => mapMangaEntity({ id: 'invalid' }), /không hợp lệ/);

    // Tìm kiếm và khóa phân loại nội dung ở cả hai chiều.
    resetMangaDexPacer();

    const searchCalls = [];
    const searchPayload = {
        result: 'ok',
        total: 6,
        limit: 15,
        offset: 0,
        data: [
            mangaEntity(MANGA_ID, 'safe'),
            mangaEntity(MANGA_ID_2, 'suggestive'),
            mangaEntity(MANGA_ID_3, 'erotica'),
            mangaEntity(MANGA_ID_4, 'pornographic'),
            mangaEntity(CHAPTER_ID, 'unknown'),
            {
                id: CHAPTER_ID_2,
                attributes: { title: { en: 'Missing rating' } },
            },
        ],
    };

    const searchResult = await searchManga(
        'Tiểu Thư Viện & sách',
        {
            langs: ['vi', 'en', 'vi', 'invalid/lang'],
            contentRatings: ['safe', 'suggestive', 'erotica', 'pornographic'],
        },
        mockDeps(searchPayload, {
            fetchText: async options => {
                searchCalls.push(options);
                return jsonResponse(searchPayload);
            },
        }),
    );

    assert.equal(searchCalls.length, 1);
    assert.equal(searchCalls[0].accept, 'application/json');
    assert.equal(searchCalls[0].charset, 'utf-8');

    const searchUrl = new URL(searchCalls[0].url);

    assert.equal(searchUrl.origin, API_BASE);
    assert.equal(searchUrl.pathname, '/manga');
    assert.equal(searchUrl.searchParams.get('title'), 'Tiểu Thư Viện & sách');
    assert.equal(searchUrl.searchParams.get('limit'), '15');
    assert.equal(searchUrl.searchParams.get('offset'), '0');

    assert.deepEqual(
        searchUrl.searchParams.getAll('contentRating[]'),
        ['safe', 'suggestive'],
    );

    assert.deepEqual(
        searchUrl.searchParams.getAll('availableTranslatedLanguage[]'),
        ['vi', 'en'],
    );

    assert.deepEqual(
        searchUrl.searchParams.getAll('includes[]'),
        ['cover_art', 'author', 'artist'],
    );

    assert.equal(searchCalls[0].url.includes('erotica'), false);
    assert.equal(searchCalls[0].url.includes('pornographic'), false);
    assert.equal(searchResult.total, 6);
    assert.equal(searchResult.limit, 15);
    assert.equal(searchResult.offset, 0);
    assert.equal(searchResult.items.length, 2);

    assert.deepEqual(
        searchResult.items.map(item => item.contentRating),
        ['safe', 'suggestive'],
    );

    assert.deepEqual(
        searchResult.items.map(item => item.id),
        [MANGA_ID, MANGA_ID_2],
    );

    const onlySafe = await searchManga(
        'test',
        { contentRatings: ['safe', 'erotica'] },
        mockDeps(searchPayload),
    );

    assert.deepEqual(
        onlySafe.items.map(item => item.contentRating),
        ['safe'],
    );

    for (const contentRatings of [
        ['erotica'],
        ['pornographic'],
        ['erotica', 'pornographic'],
        [],
        null,
    ]) {
        let requestedUrl;

        const result = await searchManga(
            'test',
            { contentRatings },
            mockDeps(searchPayload, {
                fetchText: async ({ url }) => {
                    requestedUrl = new URL(url);
                    return jsonResponse(searchPayload);
                },
            }),
        );

        assert.deepEqual(
            requestedUrl.searchParams.getAll('contentRating[]'),
            ['safe', 'suggestive'],
        );

        assert.equal(
            result.items.every(item => SAFE_CONTENT_RATINGS.includes(item.contentRating)),
            true,
        );
    }

    // Chi tiết truyện.
    let detailUrl;

    const detail = await getMangaDetail(
        MANGA_ID,
        mockDeps(null, {
            fetchText: async ({ url }) => {
                detailUrl = new URL(url);
                return jsonResponse({
                    result: 'ok',
                    data: mangaEntity(),
                });
            },
        }),
    );

    assert.equal(detailUrl.origin, API_BASE);
    assert.equal(detailUrl.pathname, `/manga/${MANGA_ID}`);
    assert.deepEqual(
        detailUrl.searchParams.getAll('includes[]'),
        ['cover_art', 'author', 'artist'],
    );
    assert.deepEqual(detail, mapped);

    const suggestiveDetail = await getMangaDetail(
        MANGA_ID,
        mockDeps({ data: mangaEntity(MANGA_ID, 'suggestive') }),
    );

    assert.equal(suggestiveDetail.contentRating, 'suggestive');

    for (const rating of ['pornographic', 'erotica', 'unknown', null, '']) {
        await assert.rejects(
            getMangaDetail(
                MANGA_ID,
                mockDeps({ data: mangaEntity(MANGA_ID, rating) }),
            ),
            /giới hạn độ tuổi/,
        );
    }

    await assert.rejects(
        getMangaDetail(
            MANGA_ID,
            mockDeps({ data: mangaEntity(MANGA_ID_2) }),
        ),
        /không hợp lệ/,
    );

    // Danh sách chương, thứ tự, nhóm dịch và nhãn.
    let feedUrl;

    const feedPayload = {
        result: 'ok',
        total: 4,
        limit: 100,
        offset: 0,
        data: [
            chapterEntity(CHAPTER_ID, '1'),
            chapterEntity(CHAPTER_ID_2, '2', {
                externalUrl: 'https://example.com/external',
            }),
            chapterEntity(CHAPTER_ID_3, '3', { pages: 0 }),
            chapterEntity(CHAPTER_ID_4, '4.5', {
                externalUrl: '',
                pages: 12,
                translatedLanguage: 'en',
            }),
        ],
    };

    const feed = await getMangaFeed(
        MANGA_ID,
        {},
        mockDeps(feedPayload, {
            fetchText: async ({ url }) => {
                feedUrl = new URL(url);
                return jsonResponse(feedPayload);
            },
        }),
    );

    assert.equal(feedUrl.origin, API_BASE);
    assert.equal(feedUrl.pathname, `/manga/${MANGA_ID}/feed`);
    assert.equal(feedUrl.searchParams.get('limit'), '100');
    assert.equal(feedUrl.searchParams.get('offset'), '0');
    assert.equal(feedUrl.searchParams.get('order[volume]'), 'asc');
    assert.equal(feedUrl.searchParams.get('order[chapter]'), 'asc');

    assert.deepEqual(
        feedUrl.searchParams.getAll('translatedLanguage[]'),
        ['vi', 'en', 'ja', 'zh'],
    );

    assert.deepEqual(
        feedUrl.searchParams.getAll('contentRating[]'),
        ['safe', 'suggestive'],
    );

    assert.deepEqual(
        feedUrl.searchParams.getAll('includes[]'),
        ['scanlation_group'],
    );

    assert.equal(feed.total, 4);
    assert.equal(feed.limit, 100);
    assert.equal(feed.offset, 0);
    assert.equal(feed.chapters.length, 2);

    assert.deepEqual(
        feed.chapters.map(item => item.id),
        [CHAPTER_ID, CHAPTER_ID_4],
    );

    assert.deepEqual(feed.chapters[0], {
        id: CHAPTER_ID,
        chapter: '1',
        volume: '1',
        title: 'Nội dung 1',
        language: 'vi',
        pages: 20,
        group: 'Nhóm dịch A',
        publishAt: '2025-01-01T00:00:00+00:00',
        label: 'Tập 1 · Chương 1 · Nội dung 1',
    });

    assert.equal(feed.chapters[1].chapter, '4.5');
    assert.equal(feed.chapters[1].language, 'en');
    assert.equal(feed.chapters[1].pages, 12);
    assert.equal(feed.chapters[1].group, 'Nhóm dịch A');
    assert.equal(feed.chapters[1].label, 'Tập 1 · Chương 4.5 · Nội dung 4.5');

    let descendingUrl;

    const descendingFeed = await getMangaFeed(
        MANGA_ID,
        { order: 'desc', langs: ['vi'], limit: 25, offset: 10 },
        mockDeps(null, {
            fetchText: async ({ url }) => {
                descendingUrl = new URL(url);

                return jsonResponse({
                    total: 2,
                    limit: 25,
                    offset: 10,
                    data: [
                        chapterEntity(CHAPTER_ID_4, '4'),
                        chapterEntity(CHAPTER_ID, '1'),
                    ],
                });
            },
        }),
    );

    assert.equal(descendingUrl.searchParams.get('order[chapter]'), 'desc');
    assert.equal(descendingUrl.searchParams.get('order[volume]'), 'desc');
    assert.equal(descendingUrl.searchParams.get('limit'), '25');
    assert.equal(descendingUrl.searchParams.get('offset'), '10');
    assert.deepEqual(descendingUrl.searchParams.getAll('translatedLanguage[]'), ['vi']);

    assert.deepEqual(
        descendingFeed.chapters.map(item => item.chapter),
        ['4', '1'],
    );

    const invalidPagesFeed = await getMangaFeed(
        MANGA_ID,
        {},
        mockDeps({
            data: [
                chapterEntity(CHAPTER_ID, '1', { pages: -1 }),
                chapterEntity(CHAPTER_ID_2, '2', { pages: null }),
                chapterEntity(CHAPTER_ID_3, '3', { pages: 0 }),
                chapterEntity(CHAPTER_ID_4, '4', { pages: 1 }),
            ],
        }),
    );

    assert.deepEqual(
        invalidPagesFeed.chapters.map(item => item.id),
        [CHAPTER_ID_4],
    );

    // MangaDex@Home, chất lượng tiết kiệm dữ liệu.
    let atHomeUrl;

    const saver = await getChapterPages(
        CHAPTER_ID,
        {},
        mockDeps(null, {
            fetchText: async ({ url }) => {
                atHomeUrl = new URL(url);
                return jsonResponse(pagePayload());
            },
        }),
    );

    assert.equal(atHomeUrl.origin, API_BASE);
    assert.equal(atHomeUrl.pathname, `/at-home/server/${CHAPTER_ID}`);
    assert.equal(saver.chapterId, CHAPTER_ID);
    assert.equal(saver.quality, 'data-saver');
    assert.equal(saver.baseUrl, PAGE_BASE);
    assert.equal(saver.hash, HASH);

    assert.deepEqual(saver.pages, [
        {
            index: 0,
            fileName: '001-saver.jpg',
            url: `${PAGE_BASE}/data-saver/${HASH}/001-saver.jpg`,
        },
        {
            index: 1,
            fileName: '002-saver.jpg',
            url: `${PAGE_BASE}/data-saver/${HASH}/002-saver.jpg`,
        },
    ]);

    // Chất lượng gốc.
    const original = await getChapterPages(
        CHAPTER_ID,
        { quality: 'data' },
        mockDeps(pagePayload()),
    );

    assert.equal(original.quality, 'data');

    assert.deepEqual(original.pages, [
        {
            index: 0,
            fileName: '001-original.jpg',
            url: `${PAGE_BASE}/data/${HASH}/001-original.jpg`,
        },
        {
            index: 1,
            fileName: '002-original.png',
            url: `${PAGE_BASE}/data/${HASH}/002-original.png`,
        },
    ]);

    // Fallback hai chiều.
    const fallbackOriginal = await getChapterPages(
        CHAPTER_ID,
        { quality: 'data-saver' },
        mockDeps(pagePayload({ dataSaver: [] })),
    );

    assert.equal(fallbackOriginal.quality, 'data');
    assert.deepEqual(fallbackOriginal.pages, original.pages);

    const fallbackSaver = await getChapterPages(
        CHAPTER_ID,
        { quality: 'data' },
        mockDeps(pagePayload({ data: [] })),
    );

    assert.equal(fallbackSaver.quality, 'data-saver');
    assert.deepEqual(fallbackSaver.pages, saver.pages);

    const uploadsPages = await getChapterPages(
        CHAPTER_ID,
        {},
        mockDeps(pagePayload({}, `${UPLOADS_BASE}/`)),
    );

    assert.equal(uploadsPages.baseUrl, UPLOADS_BASE);
    assert.equal(
        uploadsPages.pages[0].url,
        `${UPLOADS_BASE}/data-saver/${HASH}/001-saver.jpg`,
    );

    await assert.rejects(
        getChapterPages(
            CHAPTER_ID,
            {},
            mockDeps(pagePayload({ data: [], dataSaver: [] })),
        ),
        /chưa có trang ảnh/,
    );

    await assert.rejects(
        getChapterPages(
            CHAPTER_ID,
            { quality: 'invalid' },
            mockDeps(pagePayload()),
        ),
        /Chất lượng/,
    );

    // Chặn máy chủ ảnh không được phép.
    for (const baseUrl of [
        'http://node-01.mangadex.network',
        'file:///tmp/pages',
        'javascript:alert(1)',
        'https://evil.com',
        'https://127.0.0.1',
        'https://[::1]',
        'https://localhost',
        'https://api.mangadex.org',
        'https://api.mangadex.org.evil.com',
        'https://node-01.mangadex.network.evil.com',
        'https://a.b.mangadex.network',
        'https://user:pass@node-01.mangadex.network',
        'https://node-01.mangadex.network:8443',
        `${PAGE_BASE}/../secret`,
        `${PAGE_BASE}/%2e%2e/secret`,
        `${PAGE_BASE}/%252e%252e/secret`,
        `${PAGE_BASE}/%5csecret`,
        `${PAGE_BASE}?token=private`,
        `${PAGE_BASE}#fragment`,
        '',
        null,
    ]) {
        await assert.rejects(
            getChapterPages(
                CHAPTER_ID,
                {},
                mockDeps(pagePayload({}, baseUrl)),
            ),
            Error,
            `baseUrl phải bị từ chối: ${String(baseUrl)}`,
        );
    }

    // Chặn hash không hợp lệ.
    for (const hash of [
        '../secret',
        `${HASH}/../secret`,
        '%2e%2e',
        `${HASH}%2fsecret`,
        'not-a-hash',
        'abcdef',
        'a'.repeat(129),
        'g'.repeat(32),
        '',
        null,
    ]) {
        await assert.rejects(
            getChapterPages(
                CHAPTER_ID,
                {},
                mockDeps(pagePayload({ hash })),
            ),
            /hash/,
        );
    }

    // Chặn tên tệp độc hại ở cả hai mức chất lượng.
    for (const fileName of [
        '../001.jpg',
        'folder/../001.jpg',
        '%2e%2e',
        '%2e%2e/001.jpg',
        '%252e%252e.jpg',
        'folder\\001.jpg',
        '%5c001.jpg',
        '001..jpg',
        '001.jpg?token=secret',
        '001.jpg#fragment',
        'https://evil.com/001.jpg',
        '.',
        '..',
        '',
        null,
    ]) {
        await assert.rejects(
            getChapterPages(
                CHAPTER_ID,
                { quality: 'data-saver' },
                mockDeps(pagePayload({
                    dataSaver: ['001.jpg', fileName],
                })),
            ),
            /Tên tệp/,
        );

        await assert.rejects(
            getChapterPages(
                CHAPTER_ID,
                { quality: 'data' },
                mockDeps(pagePayload({
                    data: [fileName],
                })),
            ),
            /Tên tệp/,
        );
    }

    // Không gọi bridge nếu UUID sai.
    let invalidIdCalls = 0;

    const invalidIdDeps = mockDeps(null, {
        fetchText: async () => {
            invalidIdCalls += 1;
            return jsonResponse({});
        },
    });

    await assert.rejects(
        getMangaDetail('../invalid', invalidIdDeps),
        /không hợp lệ/,
    );

    await assert.rejects(
        getMangaFeed('invalid', {}, invalidIdDeps),
        /không hợp lệ/,
    );

    await assert.rejects(
        getChapterPages('invalid', {}, invalidIdDeps),
        /không hợp lệ/,
    );

    assert.equal(invalidIdCalls, 0);

    // Lỗi HTTP, phản hồi bị chặn và JSON hỏng.
    const sensitiveValue = 'PRIVATE_TOKEN_123456';

    const errorCases = [
        {
            response: {
                ok: false,
                status: 429,
                blocked: true,
                body: sensitiveValue,
            },
            expected: /429/,
        },
        {
            response: {
                ok: false,
                status: 403,
                blocked: true,
                blockedMessage: sensitiveValue,
                body: sensitiveValue,
            },
            expected: /chặn/,
        },
        {
            response: {
                ok: false,
                status: 500,
                body: sensitiveValue,
            },
            expected: /HTTP 500/,
        },
        {
            response: {
                ok: true,
                status: 200,
                body: '',
            },
            expected: /rỗng/,
        },
        {
            response: {
                ok: true,
                status: 200,
                body: `{"secret":"${sensitiveValue}"`,
            },
            expected: /JSON/,
        },
        {
            response: jsonResponse({
                result: 'error',
                errors: [{ detail: sensitiveValue }],
            }),
            expected: /không thể xử lý/,
        },
        {
            response: jsonResponse(emptySearchResult(), {
                finalUrl: `https://evil.com/${sensitiveValue}`,
            }),
            expected: /Máy chủ/,
        },
    ];

    for (const { response, expected } of errorCases) {
        await assert.rejects(
            searchManga(
                'test',
                {},
                mockDeps(null, {
                    fetchText: async () => response,
                }),
            ),
            error => {
                assert.match(error.message, expected);
                assert.equal(error.message.includes(sensitiveValue), false);
                return true;
            },
        );
    }

    await assert.rejects(
        searchManga(
            'test',
            {},
            mockDeps(null, {
                fetchText: async () => {
                    throw new Error(`Network failure ${sensitiveValue}`);
                },
            }),
        ),
        error => {
            assert.match(error.message, /kết nối/);
            assert.equal(error.message.includes(sensitiveValue), false);
            return true;
        },
    );

    // Pacer FIFO dùng chung giữa các API, hoàn toàn bằng đồng hồ giả lập.
    resetMangaDexPacer();

    let now = 0;
    const requestTimes = [];
    const requestPaths = [];
    const sleeps = [];

    const pacedDeps = {
        nowFn: () => now,
        sleepFn: async ms => {
            assert.equal(ms >= 0, true);
            sleeps.push(ms);
            now += ms;
        },
        fetchText: async ({ url }) => {
            const parsed = new URL(url);

            requestTimes.push(now);
            requestPaths.push(parsed.pathname);

            if (parsed.pathname === '/manga') {
                return jsonResponse(emptySearchResult());
            }

            if (parsed.pathname === `/manga/${MANGA_ID}`) {
                return jsonResponse({ data: mangaEntity() });
            }

            if (parsed.pathname === `/manga/${MANGA_ID}/feed`) {
                return jsonResponse({ data: [], total: 0 });
            }

            if (parsed.pathname === `/at-home/server/${CHAPTER_ID}`) {
                return jsonResponse(pagePayload());
            }

            throw new Error('Đường dẫn kiểm thử không xác định.');
        },
    };

    await Promise.all([
        searchManga('first', {}, pacedDeps),
        getMangaDetail(MANGA_ID, pacedDeps),
        getMangaFeed(MANGA_ID, {}, pacedDeps),
        getChapterPages(CHAPTER_ID, {}, pacedDeps),
    ]);

    assert.deepEqual(requestPaths, [
        '/manga',
        `/manga/${MANGA_ID}`,
        `/manga/${MANGA_ID}/feed`,
        `/at-home/server/${CHAPTER_ID}`,
    ]);

    assert.deepEqual(requestTimes, [0, 320, 640, 960]);
    assert.deepEqual(sleeps, [320, 320, 320]);

    for (let i = 1; i < requestTimes.length; i += 1) {
        assert.equal(
            requestTimes[i] - requestTimes[i - 1] >= 300,
            true,
            'Hai yêu cầu API liên tiếp phải cách nhau ít nhất 300 ms.',
        );
    }

    // Chỉ chờ phần thời gian còn thiếu.
    now += 120;

    await searchManga('partial-wait', {}, pacedDeps);

    assert.equal(sleeps.at(-1), 200);
    assert.equal(requestTimes.at(-1), 1280);

    const sleepCount = sleeps.length;

    now += 500;

    await searchManga('already-waited', {}, pacedDeps);

    assert.equal(sleeps.length, sleepCount);
    assert.equal(requestTimes.at(-1), 1780);

    // Đồng hồ giả lập đứng yên vẫn duy trì khoảng cách logic.
    resetMangaDexPacer();

    const frozenSleeps = [];
    const frozenOrder = [];

    const frozenDeps = {
        nowFn: () => 1000,
        sleepFn: async ms => {
            frozenSleeps.push(ms);
        },
        fetchText: async ({ url }) => {
            frozenOrder.push(new URL(url).searchParams.get('title'));
            return jsonResponse(emptySearchResult());
        },
    };

    await Promise.all([
        searchManga('A', {}, frozenDeps),
        searchManga('B', {}, frozenDeps),
        searchManga('C', {}, frozenDeps),
    ]);

    assert.deepEqual(frozenOrder, ['A', 'B', 'C']);
    assert.deepEqual(frozenSleeps, [320, 640]);

    // Reset cho phép yêu cầu đầu tiên chạy ngay.
    resetMangaDexPacer();

    await searchManga('D', {}, frozenDeps);

    assert.deepEqual(frozenSleeps, [320, 640]);
    assert.deepEqual(frozenOrder, ['A', 'B', 'C', 'D']);

    // Hàng đợi tiếp tục hoạt động sau lỗi chờ.
    resetMangaDexPacer();

    let recoveryNow = 0;
    let rejectNextSleep = true;
    let successfulRequests = 0;

    const recoveryDeps = {
        nowFn: () => recoveryNow,
        sleepFn: async ms => {
            if (rejectNextSleep) {
                rejectNextSleep = false;
                throw new Error('Lỗi chờ giả lập.');
            }

            recoveryNow += ms;
        },
        fetchText: async () => {
            successfulRequests += 1;
            return jsonResponse(emptySearchResult());
        },
    };

    await searchManga('before-error', {}, recoveryDeps);

    await assert.rejects(
        searchManga('sleep-error', {}, recoveryDeps),
        /Lỗi chờ giả lập/,
    );

    await searchManga('after-error', {}, recoveryDeps);

    assert.equal(successfulRequests, 2);
    assert.equal(recoveryNow, MANGADEX_MIN_INTERVAL_MS);

    resetMangaDexPacer();
}

await run();

// Phase 17.5 checks: forcePort443=true on at-home/server & remote image retry on dead node
{
    const seenUrls = [];
    const pages = await getChapterPages(CHAPTER_ID, { quality: 'data-saver' }, {
        minIntervalMs: 0,
        fetchText: async ({ url }) => {
            seenUrls.push(url);
            return jsonResponse(pagePayload());
        },
    });
    assert.equal(seenUrls.length, 1);
    const parsed = new URL(seenUrls[0]);
    assert.equal(parsed.pathname, `/at-home/server/${CHAPTER_ID}`);
    assert.equal(parsed.searchParams.get('forcePort443'), 'true');
    assert.ok(pages.pages[0].url.startsWith(`${PAGE_BASE}/data-saver/${HASH}/`));
}

{
    const { openRemoteMangaSource } = await import('../js/comic.js');
    const fetchedArgs = [];
    let loadCalls = 0;
    const tinyPng = new Blob([new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])], { type: 'image/png' });
    const src = await openRemoteMangaSource({
        chapterId: CHAPTER_ID,
        quality: 'data-saver',
        loadPages: async () => {
            loadCalls += 1;
            const host = loadCalls === 1 ? 'dead-node.mangadex.network' : 'good-node.mangadex.network';
            return {
                quality: 'data-saver',
                pages: [{ index: 0, fileName: '1.png', url: `https://${host}/data-saver/${HASH}/1.png` }],
            };
        },
        fetchImage: async (url, opts) => {
            fetchedArgs.push({ url, opts });
            if (typeof url !== 'string' || url.includes('dead-node')) {
                throw new Error('Node dead');
            }
            return tinyPng;
        },
    });
    const blob = await src.getPageBlob(0);
    assert.equal(blob.size, tinyPng.size);
    assert.equal(loadCalls, 2);
    assert.equal(fetchedArgs.length, 2);
    assert.equal(typeof fetchedArgs[0].url, 'string');
    assert.equal(fetchedArgs[0].url.includes('dead-node.mangadex.network'), true);
    assert.equal(fetchedArgs[1].url.includes('good-node.mangadex.network'), true);
    src.destroy();
}
