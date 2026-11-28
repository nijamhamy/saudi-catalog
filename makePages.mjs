import fs from 'fs';

const KEY = process.env.BLOGGER_KEY;
const BLOG_ID = '1702191836326079912';
const HIDDEN = ['jobs', 'saudi arabia jobs', 'uae jobs', 'qatar jobs', 'kuwait jobs'];
const IMG_SIZE = 1280; // sharp enough for price text, cheaper than 1600
const MAX_PAGES_OF_POSTS = 200; // safety guard against endless pagination

if (!KEY) {
    console.error('BLOGGER_KEY is not set.');
    process.exit(1);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function fetchJson(url) {
    let lastErr = '';
    for (let attempt = 1; attempt <= 4; attempt++) {
        try {
            const res = await fetch(url, { signal: AbortSignal.timeout(60000) });
            const json = await res.json().catch(() => ({}));
            if (res.ok) return json;
            lastErr = `HTTP ${res.status} ${JSON.stringify(json).slice(0, 300)}`;
            if (res.status !== 429 && res.status < 500) break; // not retryable
        } catch (e) {
            lastErr = `${e.name} ${e.message}`;
        }
        await sleep(3000 * attempt);
    }
    throw new Error(lastErr);
}

/* ---- Fetch ALL posts using pageToken pagination ---- */
const posts = [];
const seenIds = new Set();
let pageToken = '';

try {
    for (let i = 0; i < MAX_PAGES_OF_POSTS; i++) {
        const qs = new URLSearchParams({
            key: KEY,
            maxResults: '100',
            fetchImages: 'false',
            fields: 'nextPageToken,items(id,updated,labels,content)'
        });
        if (pageToken) qs.set('pageToken', pageToken);

        const json = await fetchJson(
            `https://www.googleapis.com/blogger/v3/blogs/${BLOG_ID}/posts?${qs}`
        );
        for (const post of json.items || []) {
            if (seenIds.has(post.id)) continue;
            seenIds.add(post.id);
            posts.push(post);
        }
        pageToken = json.nextPageToken || '';
        if (!pageToken) break;
    }
} catch (e) {
    // Do not touch pages.json / catalog.json when the fetch is incomplete.
    console.error('Blogger error:', e.message);
    process.exit(1);
}

/* Same label rules as the app: "Valid:2026-12-01" or a bare "2026-12-01". */
const validUntilOf = (labels = []) => {
    for (const l of labels) {
        const c = l.trim();
        if (c.startsWith('Valid:')) return c.replace('Valid:', '').trim();
        if (/^\d{4}-\d{2}-\d{2}$/.test(c)) return c;
    }
    return '';
};

/* Expired = the end date is before today.
   Posts with no date, and hour-based offers ("... to 18:00"), are kept. */
const isExpired = (labels) => {
    const v = validUntilOf(labels);
    if (!v || v.includes('to')) return false;
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(v);
    const end = m
        ? new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), 23, 59, 59, 999)
        : new Date(v);
    if (Number.isNaN(end.getTime())) return false;
    if (!m) end.setHours(23, 59, 59, 999);
    return end < new Date();
};

/* Normalise Blogger/Google image URLs to one clean, sharp size. */
const normalizeUrl = (src) =>
    src
        .replace(/&amp;/g, '&')
        .replace(/\/s\d+(-[a-zA-Z0-9]+)?\//, `/s${IMG_SIZE}/`)
        .replace(/\/w\d+-h\d+(-[a-zA-Z0-9-]+)?\//, `/s${IMG_SIZE}/`)
        .replace(/=s\d+(-[a-zA-Z0-9]+)?(?=[?#]|$)/, `=s${IMG_SIZE}`)
        .replace(/=w\d+-h\d+(-[a-zA-Z0-9-]+)?(?=[?#]|$)/, `=s${IMG_SIZE}`);

const pages = [];
let skippedExpired = 0;

for (const post of posts) {
    if ((post.labels || []).some((l) => HIDDEN.includes(l.trim().toLowerCase()))) continue;
    if (isExpired(post.labels)) { skippedExpired++; continue; }

    const imgs = [...(post.content || '').matchAll(/<img[^>]+src=["']([^"']+)["']/g)]
        .map((m) => m[1])
        .filter((s) => !s.startsWith('data:'));

    imgs.forEach((src, pageIndex) => {
        pages.push({ offerId: post.id, pageIndex, url: normalizeUrl(src) });
    });
}

if (pages.length === 0) {
    console.error('No pages found. Stopping so the catalog is not wiped.');
    process.exit(1);
}

fs.writeFileSync('pages.json', JSON.stringify(pages));
console.log(`${posts.length} posts fetched | ${pages.length} pages | skipped ${skippedExpired} expired offers`);