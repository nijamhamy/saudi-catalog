import fs from 'fs';

const KEYS = [
    process.env.GEMINI_KEYS || '',
    process.env.GEMINI_KEY || ''
]
    .join(',')
    .split(',')
    .map((k) => k.trim())
    .filter(Boolean);

const MODEL = 'gemini-3.8-flash';
const ENDPOINT = `https://generativelanguage.googleapis.com/v1beta/models/${MODEL}:generateContent`;

const num = (name, def) => {
    const v = Number(process.env[name]);
    return Number.isFinite(v) && v > 0 ? v : def;
};

const MAX_PER_RUN = num('MAX_PER_RUN', 300);
const BATCH_SIZE = Math.min(10, Math.max(1, Math.round(num('BATCH_SIZE', 6)))); // 1 request = 6 pages
const CONCURRENCY = Math.min(3, Math.max(1, Math.round(num('CONCURRENCY', 2))));
const MIN_GAP_MS = num('MIN_GAP_MS', 3000);
const RUN_BUDGET_MIN = num('RUN_BUDGET_MIN', 90);
const TIMEOUT_MS = 120000;
const MAX_TRIES = Math.max(6, KEYS.length * 2);
const MAX_FAIL_STREAK = Math.max(6, KEYS.length * 2);

if (KEYS.length === 0) {
    console.error('No Gemini API keys found in GEMINI_KEYS or GEMINI_KEY.');
    process.exit(1);
}

let keyIndex = 0;
const currentKey = () => KEYS[keyIndex % KEYS.length];
const rotateKey = (reason = '') => {
    if (KEYS.length <= 1) return;
    keyIndex = (keyIndex + 1) % KEYS.length;
    console.warn(`Switched to key #${(keyIndex % KEYS.length) + 1}/${KEYS.length}${reason ? ` (${reason})` : ''}`);
};

const PROMPT = `You are given multiple Saudi supermarket flyer pages labeled with page_id.
For EACH page_id, extract every product with a price (SAR).
Return JSON: {"pages":[{"page_id":string,"items":[{"name":string,"oldPrice":number|null,"offerPrice":number}]}]}
Rules:
- Keep exact page_id for each image. If a page has no valid products, return "items": [].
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
    fs.renameSync('catalog.json.tmp', 'catalog.json');
};

const todo = pages.filter((p) => !out[keyOf(p)]).slice(0, MAX_PER_RUN);
const batches = [];
for (let i = 0; i < todo.length; i += BATCH_SIZE) {
    batches.push(todo.slice(i, i + BATCH_SIZE));
}

console.log(
    `model: ${MODEL} | keys: ${KEYS.length} | pages: ${pages.length} | done: ${pages.length - pages.filter((p) => !out[keyOf(p)]).length} | ` +
    `this run: ${todo.length} pages in ${batches.length} batches (${BATCH_SIZE}/req) | workers: ${CONCURRENCY}`
);
save();

for (const sig of ['SIGINT', 'SIGTERM']) {
    process.on(sig, () => { save(); process.exit(1); });
}

/* ---------- shared pacing ---------- */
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

/* ---------- read a batch of pages in 1 API request ---------- */
async function readBatch(batch, deadline) {
    const parts = [{ text: PROMPT }];
    const loadedKeys = new Set();

    await Promise.all(batch.map(async (p) => {
        const k = keyOf(p);
        for (let a = 1; a <= 3; a++) {
            try {
                const r = await fetch(p.url, { signal: AbortSignal.timeout(TIMEOUT_MS) });
                if (r.status === 404 || r.status === 410) return;
                if (!r.ok) throw new Error(`image HTTP ${r.status}`);
                const mime = (r.headers.get('content-type') || 'image/jpeg').split(';')[0];
                const b64 = Buffer.from(await r.arrayBuffer()).toString('base64');
                parts.push({ text: `page_id: ${k}` });
                parts.push({ inline_data: { mime_type: mime, data: b64 } });
                loadedKeys.add(k);
                return;
            } catch {
                if (a < 3) await sleep(jitter(1500 * a));
            }
        }
    }));

    if (loadedKeys.size === 0) return { state: 'fail', why: 'all images in batch failed' };

    const body = JSON.stringify({
        contents: [{ parts }],
        generationConfig: {
            responseMimeType: 'application/json',
            temperature: 0,
            maxOutputTokens: 16384
        }
    });

    let parseFails = 0;
    let why = 'unknown';

    for (let attempt = 1; attempt <= MAX_TRIES; attempt++) {
        if (Date.now() > deadline) return { state: 'fail', why: 'run budget reached' };
        try {
            await gate();
            const keyInUse = currentKey();
            const res = await fetch(ENDPOINT, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', 'x-goog-api-key': keyInUse },
                signal: AbortSignal.timeout(TIMEOUT_MS),
                body
            });
            const json = await res.json().catch(() => ({}));

            if (res.status === 429) {
                why = '429';
                if (KEYS.length > 1) {
                    rotateKey('429 limit');
                    await sleep(1500);
                } else {
                    const wait = Math.min(120000, Math.max(retryAfterMs(res, json), 15000 * attempt));
                    pauseUntil = Math.max(pauseUntil, Date.now() + wait);
                    console.warn(`429 limit, pausing ${Math.round(wait / 1000)}s (try ${attempt}/${MAX_TRIES})`);
                }
                continue;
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
                if (badKey || res.status === 401 || res.status === 403) {
                    if (KEYS.length > 1 && attempt < KEYS.length) {
                        rotateKey(`HTTP ${res.status}`);
                        continue;
                    }
                    return { state: 'fatal', why: msg };
                }
                if (res.status === 404) return { state: 'fatal', why: msg };
                return { state: 'fail', why: `HTTP ${res.status}` };
            }

            const cand = json.candidates?.[0];
            const txt = cand?.content?.parts?.map((x) => x.text || '').join('') || '';
            if (!txt) {
                return { state: 'fail', why: `empty reply (${cand?.finishReason || json.promptFeedback?.blockReason || 'no reason'})` };
            }

            try {
                const parsed = JSON.parse(txt);
                const pageList = Array.isArray(parsed?.pages) ? parsed.pages : [];
                const results = {};
                for (const entry of pageList) {
                    const pid = String(entry?.page_id || '').trim();
                    if (loadedKeys.has(pid)) {
                        results[pid] = cleanItems(entry.items);
                    }
                }
                if (Object.keys(results).length === 0) {
                    why = 'no matching page_id returned';
                    if (++parseFails >= 2) return { state: 'fail', why };
                    continue;
                }
                return { state: 'ok', results };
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
let claimed = 0, okPages = 0, failBatches = 0, failStreak = 0, stopAll = false, fatalMsg = '';

async function worker() {
    while (!stopAll && claimed < batches.length && Date.now() < deadline) {
        const batchIdx = claimed++;
        const batch = batches[batchIdx];
        const t0 = Date.now();

        const r = await readBatch(batch, deadline);

        if (r.state === 'ok') {
            let batchItems = 0;
            for (const [pid, items] of Object.entries(r.results)) {
                out[pid] = { items };
                okPages++;
                batchItems += items.length;
            }
            failStreak = 0;
            save();
            console.log(`[Batch ${batchIdx + 1}/${batches.length}] ${Object.keys(r.results).length} pages, ${batchItems} items in ${Math.round((Date.now() - t0) / 1000)}s`);
        } else if (r.state === 'fatal') {
            fatalMsg = r.why;
            stopAll = true;
        } else {
            failBatches++;
            if (!r.why.startsWith('run budget')) failStreak++;
            console.warn(`[Batch ${batchIdx + 1}] skipped for now: ${r.why}`);
            if (failStreak >= MAX_FAIL_STREAK) {
                console.warn(`${failStreak} batches failed in a row. Ending this run; later runs retry.`);
                stopAll = true;
            }
        }
    }
}

await Promise.all(Array.from({ length: CONCURRENCY }, worker));

save();
const items = Object.values(out).reduce((n, v) => n + (v.items?.length || 0), 0);
console.log(
    `finished. pages read this run: ${okPages} | failed batches (retry next run): ${failBatches} | ` +
    `total pages in catalog: ${Object.keys(out).length} | total products: ${items}`
);

if (fatalMsg) {
    console.error('Stopped by a fatal API error:', fatalMsg);
    process.exit(1);
}