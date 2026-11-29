import fs from 'fs';

const KEY = process.env.BLOGGER_KEY;
const BLOG_ID = '1702191836326079912';
const IMG_SIZE = Math.min(1600, Math.max(640, Number(process.env.IMG_SIZE) || 1280));
const MAX_PAGES_OF_POSTS = 300;
const KSA_OFFSET_MS = 3 * 60 * 60 * 1000; // offers are in Saudi time (UTC+3)

// Posts carrying any of these labels are never included.
const EXCLUDED = new Set([
    'general',
    'special offer',
    'special offers',
    'jobs',
    'saudi arabia jobs',
    'uae jobs',
    'qatar jobs',
    'kuwait jobs'
]);

// Known stores. A label with a "Store:" prefix is accepted for ANY store name;
// a label without the prefix must equal one of these exactly.
const KNOWN_STORES = [
    'Panda', 'Hyper Panda', 'Othaim', 'Lulu', 'LuLu Hypermarket', 'Danube', 'Tamimi',
    'Carrefour', 'Farm', 'BinDawood', 'Bin Dawood', 'Al Raya', 'An Nukhba', 'Nesto',
    'Jarir', 'Extra', 'Aljazeera', 'Al Kaifak', 'Al Madina', 'Almanea', 'Al Sadhan',
    'Al Wafa', 'City Flower', 'Grand', 'Mark & Save', 'Noori', 'Pharmacy', 'Ramez', 'Saco'
];
const KNOWN = new Set(KNOWN_STORES.map((s) => s.toLowerCase()));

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

/* ---- Fetch ALL posts with pageToken pagination ---- */
const posts = [];
const seenIds = new Set();
let pageToken = '';

try {
    for (let i = 0; i < MAX_PAGES_OF_POSTS; i++) {
        const qs = new URLSearchParams({
            key: KEY,
            maxResults: '50',
            fetchImages: 'false',
            fields: 'nextPageToken,items(id,labels,content)'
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
    if (pageToken) throw new Error('Too many pages of posts; pagination guard hit.');
} catch (e) {
    // Incomplete fetch: leave pages.json (and therefore catalog.json) untouched.
    console.error('Blogger error:', e.message);
    process.exit(1);
}

/* ---- Labels ---- */
const norm = (l) => String(l).trim().toLowerCase().replace(/\s+/g, ' ');
const stripStore = (n) => n.replace(/^store\s*:\s*/, '');

const hasExcludedLabel = (labels) =>
    labels.some((l) => {
        const n = stripStore(norm(l));
        return EXCLUDED.has(n) || /\bjobs?\b/.test(n);
    });

const hasStoreLabel = (labels) =>
    labels.some((l) => {
        const n = norm(l);
        if (/^store\s*:\s*\S/.test(n)) return true;
        return KNOWN.has(n);
    });

/* ---- Expiry (Saudi time) ----
   Label forms: "Valid:2026-12-01", "2026-12-01", "Valid:2026-11-29 10:00 to 18:00",
   "2026-11-29 to 2026-12-01". The LAST date and LAST time found decide the end. */
const validTextOf = (labels) => {
    for (const l of labels) {
        const m = /^valid\s*:\s*(.+)$/i.exec(l.trim());
        if (m) return m[1].trim();
    }
    for (const l of labels) {
        const c = l.trim();
        if (/^\d{4}-\d{2}-\d{2}\b/.test(c)) return c;
    }
    return '';
};

const endOfOfferMs = (text) => {
    const dates = [...text.matchAll(/(\d{4})-(\d{2})-(\d{2})/g)];
    if (dates.length === 0) return null;
    const last = dates[dates.length - 1];
    const y = Number(last[1]), mo = Number(last[2]), d = Number(last[3]);
    if (mo < 1 || mo > 12 || d < 1 || d > 31) return null;

    const times = [...text.matchAll(/(\d{1,2}):(\d{2})\s*(am|pm)?/gi)]
        .map((m) => {
            let h = Number(m[1]);
            const min = Number(m[2]);
            const ap = (m[3] || '').toLowerCase();
            if (ap === 'pm' && h < 12) h += 12;
            if (ap === 'am' && h === 12) h = 0;
            return { h, min };
        })
        .filter((t) => t.h < 24 && t.min < 60);

    let h = 23, min = 59, dayShift = 0;
    if (times.length > 0) {
        const t = times[times.length - 1];
        h = t.h;
        min = t.min;
        // Overnight window on a single date, e.g. "22:00 to 02:00"
        if (dates.length === 1 && times.length >= 2) {
            const f = times[0];
            if (t.h * 60 + t.min < f.h * 60 + f.min) dayShift = 1;
        }
    }
    return Date.UTC(y, mo - 1, d + dayShift, h, min, 59, 999) - KSA_OFFSET_MS;
};

// Posts with no readable date cannot be judged, so they are kept.
const isExpired = (labels) => {
    const text = validTextOf(labels);
    if (!text) return false;
    const end = endOfOfferMs(text);
    return end !== null && end < Date.now();
};

/* ---- Image URL: one clean, sharp size ---- */
const normalizeUrl = (src) =>
    src
        .replace(/&amp;/g, '&')
        .replace(/\/s\d+(-[a-zA-Z0-9]+)?\//, `/s${IMG_SIZE}/`)
        .replace(/\/w\d+-h\d+(-[a-zA-Z0-9-]+)?\//, `/s${IMG_SIZE}/`)
        .replace(/=s\d+(-[a-zA-Z0-9]+)?(?=[?#]|$)/, `=s${IMG_SIZE}`)
        .replace(/=w\d+-h\d+(-[a-zA-Z0-9-]+)?(?=[?#]|$)/, `=s${IMG_SIZE}`);

/* ---- Build pages ---- */
const pages = [];
let skippedExcluded = 0, skippedNoStore = 0, skippedExpired = 0;

for (const post of posts) {
    const labels = post.labels || [];
    if (hasExcludedLabel(labels)) { skippedExcluded++; continue; }
    if (!hasStoreLabel(labels)) { skippedNoStore++; continue; }
    if (isExpired(labels)) { skippedExpired++; continue; }

    // pageIndex counts EVERY <img> in the post, so it always matches allImages[pageIndex] in the app.
    const imgs = [...(post.content || '').matchAll(/<img[^>]+src=["']([^"']+)["']/g)].map((m) => m[1]);
    imgs.forEach((src, pageIndex) => {
        if (src.startsWith('data:')) return;
        pages.push({ offerId: post.id, pageIndex, url: normalizeUrl(src) });
    });
}

if (pages.length === 0) {
    console.error('No matching store pages found. Stopping so the catalog is not wiped.');
    process.exit(1);
}

fs.writeFileSync('pages.json.tmp', JSON.stringify(pages));
fs.renameSync('pages.json.tmp', 'pages.json');
console.log(
    `${posts.length} posts | ${pages.length} flyer pages | skipped: ${skippedExpired} expired, ` +
    `${skippedExcluded} general/special/jobs, ${skippedNoStore} without a store label | image size ${IMG_SIZE}`
);