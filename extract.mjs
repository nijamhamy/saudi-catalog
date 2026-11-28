import fs from 'fs';

const KEY = process.env.GEMINI_KEY;
const MODEL = 'gemini-3.8-flash';
const ENDPOINT = `https://generativelanguage.googleapis.com/v1beta/models/${MODEL}:generateContent`;

const num = (name, def) => {
    const v = Number(process.env[name]);
    return Number.isFinite(v) && v > 0 ? v : def;
};

const MAX_PER_RUN = num('MAX_PER_RUN', 150);          // max pages attempted per run
const CONCURRENCY = Math.min(4, Math.max(1, Math.round(num('CONCURRENCY', 3))));
const MIN_GAP_MS = num('MIN_GAP_MS', 1500);           // min gap between request starts (all workers)
const RUN_BUDGET_MIN = num('RUN_BUDGET_MIN', 90);     // stop starting new work after this
const TIMEOUT_MS = 90000;
const MAX_TRIES = 6;
const MAX_FAIL_STREAK = 6;                            // consecutive failed pages => quota/outage, end run

if (!KEY) {
    console.error('GEMINI_KEY is not set.');
    process.exit(1);
}

const PROMPT = `Saudi supermarket flyer page. List every product with a price (SAR).
JSON: {"items":[{"name":string,"oldPrice":number|null,"offerPrice":number}]}
- name: exact ENGLISH product name printed next to/under the item (brand + product + size if printed). Never translate from Arabic; skip items with no English name. Ignore store name, banners, dates, slogans, unit words (Per Bag, Per Kg).
- A big price with small digits beside it is one price (134 + 99 = 134.99).
- offerPrice = current price; oldPrice = crossed-out price or null.
- Unsure about a name or price: skip it. Never guess.`;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const jitter = (ms) => ms + Math.floor(Math.random() * 1000);

/* ---------- load / clean catalog ---------- */
const pages = JSON.parse(fs.readFileSync('pages.json', 'utf8'));

let out = {};
if (fs.existsSync('catalog.json')) {
    try {
        out = JSON.parse(fs.readFileSync('catalog.json', 'utf8')) || {};
    } catch (e) {
        console.warn('catalog.json unreadable, starting fresh:', e.message);
        out = {};
    }
}

const keyOf = (p) => `${p.offerId}|${p.pageIndex}`;
const keep = new Set(pages.map(keyOf));
let removed = 0;
for (const k of Object.keys(out)) {
    if (!keep.has(k)) { delete out[k]; removed++; }
}

const save = () => {
    fs.writeFileSync('catalog.json.tmp', JSON.stringify(out));
    fs.renameSync('catalog.json.tmp', 'catalog.json'); // atomic: never leaves a half-written file
};

const todo = pages.filter((p) => !out[keyOf(p)]);
const limit = Math.min(todo.length, MAX_PER_RUN);
console.log(
    `model: ${MODEL} | pages: ${pages.length} | done: ${pages.length - todo.length} | removed old: ${removed} | ` +
    `this run: ${limit} | workers: ${CONCURRENCY}`
);
save();

for (const sig of ['SIGINT', 'SIGTERM']) {
    process.on(sig, () => { save(); process.exit(1); });
}

/* ---------- shared pacing (all workers) ---------- */
let nextSlot = 0;
let pauseUntil = 0;
const gate = async () => {
    const now = Date.now();
    const at = Math.max(now, nextSlot, pauseUntil);
    nextSlot = at + MIN_GAP_MS;
    if (at > now) await sleep(at - now);
};

/* ---------- output cleaning ---------- */
const toNum = (v) => {
    const n = typeof v === 'string' ? parseFloat(v.replace(/[^\d.]/g, '')) : v;
    return typeof n === 'number' && Number.isFinite(n) ? Math.round(n * 100) / 100 : null;
};

const cleanItems = (raw) => {
    const seen = new Set();
    const res = [];
    for (const it of Array.isArray(raw) ? raw : []) {
        const name = typeof it?.name === 'string' ? it.name.replace(/\s+/g, ' ').trim() : '';
        const offerPrice = toNum(it?.offerPrice);
        let oldPrice = it?.oldPrice == null ? null : toNum(it.oldPrice);
        if (!name || !offerPrice || offerPrice <= 0) continue;
        if (oldPrice !== null && oldPrice <= offerPrice) oldPrice = null;
        const k = `${name.toLowerCase()}|${offerPrice}`;
        if (seen.has(k)) continue;
        seen.add(k);
        res.push({ name, oldPrice, offerPrice });
    }
    return res;
};

const retryAfterMs = (res, json) => {
    const h = Number(res.headers.get('retry-after'));
    if (Number.isFinite(h) && h > 0) return h * 1000;
    const info = (json?.error?.details || []).find((d) => String(d['@type'] || '').includes('RetryInfo'));
    const s = parseFloat(info?.retryDelay);
    return Number.isFinite(s) ? s * 1000 : 0;
};

/* ---------- read one page ----------
   returns { state: 'ok', items } | { state: 'fail', why } | { state: 'fatal', why } */
async function readPage(p, deadline) {
    let b64, mime;
    for (let a = 1; a <= 3; a++) {
        try {
            const r = await fetch(p.url, { signal: AbortSignal.timeout(TIMEOUT_MS) });
            if (r.status === 404 || r.status === 410) return { state: 'fail', why: `image gone (${r.status})` };
            if (!r.ok) throw new Error(`image HTTP ${r.status}`);
            mime = (r.headers.get('content-type') || 'image/jpeg').split(';')[0];
            b64 = Buffer.from(await r.arrayBuffer()).toString('base64');
            break;
        } catch (e) {
            if (a === 3) return { state: 'fail', why: `image: ${e.message}` };
            await sleep(jitter(2000 * a));
        }
    }

    const body = JSON.stringify({
        contents: [{
            parts: [
                { inline_data: { mime_type: mime, data: b64 } },
                { text: PROMPT }
            ]
        }],
        generationConfig: {
            responseMimeType: 'application/json',
            temperature: 0,
            maxOutputTokens: 8192
        }
    });

    let parseFails = 0;
    let why = 'unknown';

    for (let attempt = 1; attempt <= MAX_TRIES; attempt++) {
        if (Date.now() > deadline) return { state: 'fail', why: 'run budget reached' };
        try {
            await gate();
            const res = await fetch(ENDPOINT, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', 'x-goog-api-key': KEY },
                signal: AbortSignal.timeout(TIMEOUT_MS),
                body
            });
            const json = await res.json().catch(() => ({}));

            if (res.status === 429) {
                const wait = Math.min(120000, Math.max(retryAfterMs(res, json), 15000 * attempt));
                pauseUntil = Math.max(pauseUntil, Date.now() + wait); // all workers back off together
                why = '429';
                console.warn(`429 limit, pausing ${Math.round(wait / 1000)}s (try ${attempt}/${MAX_TRIES})`);
                continue; // gate() on the next loop waits for the pause
            }
            if (res.status >= 500) {
                const wait = jitter(Math.min(60000, 6000 * attempt));
                why = `HTTP ${res.status}`;
                console.warn(`Gemini busy (${res.status}), retry in ${Math.round(wait / 1000)}s`);
                await sleep(wait);
                continue;
            }
            if (!res.ok) {
                const msg = JSON.stringify(json.error || json).slice(0, 400);
                console.error('GEMINI ERROR', res.status, msg);
                const badKey = res.status === 400 && /api key/i.test(msg);
                if (badKey || [401, 403, 404].includes(res.status)) return { state: 'fatal', why: msg };
                return { state: 'fail', why: `HTTP ${res.status}` }; // bad request for this page only
            }

            const cand = json.candidates?.[0];
            const txt = cand?.content?.parts?.map((x) => x.text || '').join('') || '';
            if (!txt) {
                return { state: 'fail', why: `empty reply (${cand?.finishReason || json.promptFeedback?.blockReason || 'no reason'})` };
            }

            try {
                const parsed = JSON.parse(txt);
                return { state: 'ok', items: cleanItems(Array.isArray(parsed) ? parsed : parsed.items) };
            } catch {
                why = `bad JSON (${cand?.finishReason || '?'})`;
                if (++parseFails >= 2) return { state: 'fail', why };
            }
        } catch (e) {
            why = `${e.name} ${e.message}`;
            await sleep(jitter(Math.min(30000, 4000 * attempt)));
        }
    }
    return { state: 'fail', why };
}

/* ---------- worker pool ---------- */
const deadline = Date.now() + RUN_BUDGET_MIN * 60000;
let claimed = 0, okCount = 0, failCount = 0, failStreak = 0, stopAll = false, fatalMsg = '';

async function worker() {
    while (!stopAll && claimed < limit && Date.now() < deadline) {
        const p = todo[claimed++];
        const key = keyOf(p);
        const t0 = Date.now();

        const r = await readPage(p, deadline);

        if (r.state === 'ok') {
            out[key] = { items: r.items };
            okCount++;
            failStreak = 0;
            save();
            console.log(`[${okCount}] ${key}: ${r.items.length} items in ${Math.round((Date.now() - t0) / 1000)}s`);
        } else if (r.state === 'fatal') {
            fatalMsg = r.why;
            stopAll = true; // invalid key / model not found: nothing will work
        } else {
            // Left out of catalog.json on purpose: the next run retries it automatically.
            failCount++;
            if (!r.why.startsWith('run budget')) failStreak++;
            console.warn(`[${key}] skipped for now: ${r.why}`);
            if (failStreak >= MAX_FAIL_STREAK) {
                console.warn(`${failStreak} pages failed in a row (quota or outage?). Ending this run; later runs retry.`);
                stopAll = true;
            }
        }
    }
}

await Promise.all(Array.from({ length: CONCURRENCY }, worker));

save();
const items = Object.values(out).reduce((n, v) => n + (v.items?.length || 0), 0);
console.log(
    `finished. read this run: ${okCount} | failed (retry next run): ${failCount} | ` +
    `pages in catalog: ${Object.keys(out).length} | products: ${items}`
);

if (fatalMsg) {
    console.error('Stopped by a fatal API error:', fatalMsg);
    process.exit(1);
}