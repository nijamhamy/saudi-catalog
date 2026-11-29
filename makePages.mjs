import fs from 'fs';

const KEY = process.env.BLOGGER_KEY;
const BLOG_ID = '1702191836326079912';

// Jobs, General, மற்றும் Special Offer ஆகியவற்றைத் தவிர்த்து மற்ற எல்லா சூப்பர் மார்க்கெட் ஆஃபர்களும் எடுக்கப்படும்
const EXCLUDED_LABELS = [
    'jobs',
    'saudi arabia jobs',
    'uae jobs',
    'qatar jobs',
    'kuwait jobs',
    'general',
    'special offer'
];

// உங்கள் ஆப்பில் உள்ள எல்லா சூப்பர் மார்க்கெட் ஸ்டோர்களும் (Pharmacy உட்பட)
const ALL_STORES = [
    'Panda',
    'Hyper Panda',
    'Othaim',
    'Lulu',
    'Danube',
    'Tamimi',
    'Carrefour',
    'Farm',
    'BinDawood',
    'Bindawood',
    'Bin Dawood',
    'Al Raya',
    'An Nukhba',
    'Nesto',
    'LuLu Hypermarket',
    'Jarir',
    'Extra',
    'Aljazeera',
    'Al Kaifak',
    'Al Madina',
    'Almanea',
    'Al Sadhan',
    'Al Wafa',
    'City Flower',
    'Grand',
    'Mark & Save',
    'Noori',
    'Pharmacy',
    'Ramez',
    'Saco'
];

const IMG_SIZE = 1280;
const MAX_PAGES_OF_POSTS = 200;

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
            if (res.status !== 429 && res.status < 500) break;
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
    console.error('Blogger error:', e.message);
    process.exit(1);
}

const validUntilOf = (labels = []) => {
    for (const l of labels) {
        const c = l.trim();
        if (c.startsWith('Valid:')) return c.replace('Valid:', '').trim();
        if (/^\d{4}-\d{2}-\d{2}$/.test(c)) return c;
    }
    return '';
};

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

const hasExcludedLabel = (labels = []) =>
    labels.some((l) => EXCLUDED_LABELS.includes(l.trim().toLowerCase()));

const hasTargetStoreLabel = (labels = []) => {
    const normalized = labels.map((l) => l.trim().toLowerCase());
    if (normalized.includes('general') || normalized.includes('special offer')) return false;

    return normalized.some((l) => {
        const clean = l.startsWith('store:') ? l.replace('store:', '').trim() : l;
        if (clean === 'general' || clean === 'special offer') return false;
        return ALL_STORES.some((store) => {
            const s = store.toLowerCase();
            return clean === s || clean.includes(s);
        });
    });
};

const normalizeUrl = (src) =>
    src
        .replace(/&amp;/g, '&')
        .replace(/\/s\d+(-[a-zA-Z0-9]+)?\//, `/s${IMG_SIZE}/`)
        .replace(/\/w\d+-h\d+(-[a-zA-Z0-9-]+)?\//, `/s${IMG_SIZE}/`)
        .replace(/=s\d+(-[a-zA-Z0-9]+)?(?=[?#]|$)/, `=s${IMG_SIZE}`)
        .replace(/=w\d+-h\d+(-[a-zA-Z0-9-]+)?(?=[?#]|$)/, `=s${IMG_SIZE}`);

const pages = [];
let skippedExpired = 0;
let skippedExcludedOrOther = 0;

for (const post of posts) {
    const labels = post.labels || [];
    if (hasExcludedLabel(labels) || !hasTargetStoreLabel(labels)) {
        skippedExcludedOrOther++;
        continue;
    }
    if (isExpired(labels)) {
        skippedExpired++;
        continue;
    }

    const imgs = [...(post.content || '').matchAll(/<img[^>]+src=["']([^"']+)["']/g)]
        .map((m) => m[1])
        .filter((s) => !s.startsWith('data:'));

    imgs.forEach((src, pageIndex) => {
        pages.push({ offerId: post.id, pageIndex, url: normalizeUrl(src) });
    });
}

if (pages.length === 0) {
    console.error('No matching store pages found. Stopping so the catalog is not wiped.');
    process.exit(1);
}

fs.writeFileSync('pages.json', JSON.stringify(pages));
console.log(
    `${posts.length} posts fetched | ${pages.length} store flyer pages | ` +
    `skipped ${skippedExpired} expired | skipped ${skippedExcludedOrOther} general/special/other posts`
);