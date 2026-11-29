import fs from 'fs';

/* ---------- keys: GEMINI_KEYS (comma/newline separated) + GEMINI_KEY, de-duplicated ---------- */
const KEYS = [...new Set(
    `${process.env.GEMINI_KEYS || ''},${process.env.GEMINI_KEY || ''}`
        .split(/[,\s]+/)
        .map((k) => k.trim())
        .filter(Boolean)
)];

if (KEYS.length === 0) {
    console.error('No Gemini API keys found in GEMINI_KEYS or GEMINI_KEY.');
    process.exit(1);
}

const MODEL = 'gemini-3.8-flash';
const ENDPOINT = `https://generativelanguage.googleapis.com/v1beta/models/${MODEL}:generateContent`;

const num = (name, def) => {
    const v = Number(process.env[name]);
    return Number.isFinite(v) && v > 0 ? v : def;
};
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

const MAX_PER_RUN = num('MAX_PER_RUN', 150);                                      // pages attempted per run
const BATCH_SIZE = clamp(Math.round(num('BATCH_SIZE', 2)), 1, 4);                 // pages per request
const CONCURRENCY = clamp(Math.round(num('CONCURRENCY', 2)), 1, 3);
const BASE_GAP_MS = num('MIN_GAP_MS', 6000);                                      // min gap between requests PER KEY
const RUN_BUDGET_MIN = num('RUN_BUDGET_MIN', 120);
const MAX_TRIES = Math.round(num('MAX_TRIES', 5));                                // attempts per request group
const MAX_TIMEOUTS = 2;                                                           // timeouts allowed per request group
const MAX_FAIL_STREAK = 8;                                                        // batches failing in a row => end run
const TIMEOUT_MS = num('TIMEOUT_MS', 90000);
const IMG_TIMEOUT_MS = 45000;
const THINKING_LEVEL = process.env.THINKING_LEVEL || '';                          // optional, e.g. "low"

const PROMPT = `You are given Saudi supermarket flyer pages, each preceded by its page_id (P1, P2, ...).
For EACH page_id, extract every product with a price (SAR).
Return JSON: {"pages":[{"page_id":string,"items":[{"name":string,"oldPrice":number|null,"offerPrice":number}]}]}
Rules:
- Use the exact page_id given before each image. If a page has no valid products, return "items": [].
- name: exact ENGLISH product name printed next to/under the item (brand + product + size if printed). Never translate from Arabic; skip items with no English name. Ignore store name, banners, dates, slogans, unit words (Per Bag, Per Kg).
- A big price with small digits beside it is one price (134 + 99 = 134.99).
- offerPrice = current price; oldPrice = crossed-out price (higher than offerPrice) or null.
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
    fs.renameSync('catalog.json.tmp', 'catalog.json'); // atomic
};

const allTodo = pages.filter((p) => !out[keyOf(p)]);
const todo = allTodo.slice(0, MAX_PER_RUN);
const batches = [];
for (let i = 0; i < todo.length; i += BATCH_SIZE) batches.push(todo.slice(i, i + BATCH_SIZE));

console.log(
    `model: ${MODEL} | keys: ${KEYS.length} | pages: ${pages.length} | done: ${pages.length - allTodo.length} | ` +
    `removed old: ${removed} | this run: ${todo.length} pages in ${batches.length} batches (${BATCH_SIZE}/req) | workers: ${CONCURRENCY}`
);
save();

for (const sig of ['SIGINT', 'SIGTERM']) {
    process.on(sig, () => { save(); process.exit(1); });
}

/* ---------- run state ---------- */
const deadline = Date.now() + RUN_BUDGET_MIN * 60000;
let claimed = 0, okPages = 0, failBatches = 0, failStreak = 0, stopAll = false, fatalMsg = '';
let pauseUntil = 0;          // global pause (overload)
let overloadStreak = 0;      // consecutive timeouts / 5xx across all workers
let overloadPauses = 0;

const noteOverload = () => {
    overloadStreak++;
    if (overloadStreak < 6) return;
    overloadStreak = 0;
    overloadPauses++;
    if (overloadPauses >= 3) {
        console.warn('Gemini keeps timing out or returning 5xx. Ending this run to save quota; later runs retry.');
        stopAll = true;
    } else {
        pauseUntil = Math.max(pauseUntil, Date.now() + 120000);
        console.warn('Gemini overloaded: pausing all workers for 120s.');
    }
};

/* ---------- key pool: per-key pacing, cooldown and adaptive slow-down ---------- */
const pool = KEYS.map((key, i) => ({
    key, id: i + 1, nextFree: 0, cooldownUntil: 0, gap: BASE_GAP_MS, strikes: 0, dead: false, deadReason: ''
}));

async function acquireKey() {
    const live = pool.filter((k) => !k.dead);
    if (live.length === 0) return null;

    const now = Date.now();
    let best = live[0];
    let bestAt = Math.max(now, best.nextFree, best.cooldownUntil, pauseUntil);
    for (const k of live) {
        const at = Math.max(now, k.nextFree, k.cooldownUntil, pauseUntil);
        if (at < bestAt) { best = k; bestAt = at; }
    }
    best.nextFree = bestAt + best.gap; // reserve this key's next slot
    if (bestAt > now) await sleep(bestAt - now);
    if (best.dead) return acquireKey(); // died while we waited
    return best;
}

const onKeyOk = (k) => {
    k.strikes = 0;
    k.gap = Math.max(BASE_GAP_MS, Math.round(k.gap * 0.9));
};
const onKeyLimited = (k, waitMs) => {
    k.strikes++;
    k.cooldownUntil = Date.now() + waitMs;
    k.gap = Math.min(30000, Math.round(k.gap * 1.5));
};

/* Quota IDs named in a 429 body, e.g. "GenerateRequestsPerDayPerProjectPerModel-FreeTier". */
const quotaIdsOf = (json) =>
    (json?.error?.details || [])
        .flatMap((d) => (Array.isArray(d.violations) ? d.violations : []))
        .map((v) => String(v.quotaId || ''))
        .filter(Boolean);

/* Daily only when a per-DAY quota is named and no per-MINUTE quota is. */
const isDailyQuota = (json, ids) => {
    if (ids.length > 0) {
        return ids.some((i) => /PerDay/i.test(i)) && !ids.some((i) => /PerMinute/i.test(i));
    }
    return /per day|PerDay/i.test(String(json?.error?.message || ''));
};

const retryAfterMs = (res, json) => {
    const h = Number(res.headers.get('retry-after'));
    if (Number.isFinite(h) && h > 0) return h * 1000;
    const info = (json?.error?.details || []).find((d) => String(d['@type'] || '').includes('RetryInfo'));
    const s = parseFloat(info?.retryDelay);
    return Number.isFinite(s) ? s * 1000 : 0;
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

/* ---------- images ---------- */
async function fetchImage(p) {
    for (let a = 1; a <= 3; a++) {
        try {
            const r = await fetch(p.url, { signal: AbortSignal.timeout(IMG_TIMEOUT_MS) });
            if (r.status === 404 || r.status === 410) return null; // image is gone
            if (!r.ok) throw new Error(`image HTTP ${r.status}`);
            let mime = (r.headers.get('content-type') || 'image/jpeg').split(';')[0].trim();
            if (mime.startsWith('text/')) throw new Error('not an image');
            if (!mime.startsWith('image/')) mime = 'image/jpeg';
            return { mime, b64: Buffer.from(await r.arrayBuffer()).toString('base64') };
        } catch {
            if (a < 3) await sleep(jitter(1500 * a));
        }
    }
    return null;
}

/* ---------- read one batch (1 API request) ----------
   returns { state:'ok', results:{key:items} } | { state:'fail', why, split } | { state:'fatal'|'nokeys', why } */
async function readBatch(batch) {
    const images = await Promise.all(batch.map(fetchImage));
    const parts = [{ text: PROMPT }];
    const idToKey = {};
    let n = 0;
    batch.forEach((p, i) => {
        if (!images[i]) return;
        const id = `P${++n}`;
        idToKey[id] = keyOf(p);
        parts.push({ text: `page_id: ${id}` });
        parts.push({ inline_data: { mime_type: images[i].mime, data: images[i].b64 } });
    });
    if (n === 0) return { state: 'fail', why: 'no images could be loaded', split: false };

    const generationConfig = { responseMimeType: 'application/json', temperature: 0, maxOutputTokens: 8192 };
    if (THINKING_LEVEL) generationConfig.thinkingConfig = { thinkingLevel: THINKING_LEVEL };
    const body = JSON.stringify({ contents: [{ parts }], generationConfig });
    const canSplit = n > 1;

    let tries = 0, timeouts = 0, parseFails = 0, why = 'unknown';

    while (tries < MAX_TRIES) {
        if (stopAll) return { state: 'fail', why: 'run stopped', split: false };
        if (Date.now() > deadline) return { state: 'fail', why: 'run budget reached', split: false };

        const k = await acquireKey();
        if (!k) return { state: 'nokeys', why: 'no usable API keys left' };
        if (stopAll) return { state: 'fail', why: 'run stopped', split: false };

        try {
            const res = await fetch(ENDPOINT, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', 'x-goog-api-key': k.key },
                signal: AbortSignal.timeout(TIMEOUT_MS),
                body
            });
            const json = await res.json().catch(() => ({}));

            if (res.status === 429) {
                const ids = quotaIdsOf(json);
                if (isDailyQuota(json, ids)) {
                    k.dead = true;
                    k.deadReason = 'daily';
                    console.warn(
                        `Key #${k.id}: daily quota used up, disabled for this run. ` +
                        `Quota: ${ids.join(', ') || String(json?.error?.message || '').slice(0, 160)}`
                    );
                    continue; // try another key; not counted as a failed attempt
                }
                const wait = Math.min(180000, Math.max(retryAfterMs(res, json), 20000 * 2 ** Math.min(k.strikes, 3)));
                onKeyLimited(k, wait);
                tries++;
                why = '429';
                console.warn(
                    `Key #${k.id}: 429 (${ids.join(', ') || 'no quota id'}), cooling ${Math.round(wait / 1000)}s ` +
                    `(try ${tries}/${MAX_TRIES})`
                );
                continue;
            }

            if (res.status >= 500) {
                tries++;
                why = `HTTP ${res.status}`;
                noteOverload();
                const wait = jitter(Math.min(60000, 6000 * tries));
                console.warn(`Gemini busy (${res.status}), retry in ${Math.round(wait / 1000)}s (try ${tries}/${MAX_TRIES})`);
                await sleep(wait);
                continue;
            }

            if (!res.ok) {
                const msg = JSON.stringify(json.error || json).slice(0, 400);
                console.error(`GEMINI ERROR (key #${k.id})`, res.status, msg);
                if (res.status === 404) return { state: 'fatal', why: msg };
                if (res.status === 401 || res.status === 403 || (res.status === 400 && /api key/i.test(msg))) {
                    k.dead = true;
                    k.deadReason = 'invalid';
                    console.warn(`Key #${k.id}: rejected, disabled for this run.`);
                    continue;
                }
                return { state: 'fail', why: `HTTP ${res.status}`, split: canSplit };
            }

            onKeyOk(k);
            overloadStreak = 0;

            const cand = json.candidates?.[0];
            const txt = cand?.content?.parts?.map((x) => x.text || '').join('') || '';
            if (!txt) {
                return {
                    state: 'fail',
                    why: `empty reply (${cand?.finishReason || json.promptFeedback?.blockReason || 'no reason'})`,
                    split: canSplit
                };
            }

            let list;
            try {
                const parsed = JSON.parse(txt);
                list = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.pages) ? parsed.pages : [];
            } catch {
                why = `bad JSON (${cand?.finishReason || '?'})`;
                if (++parseFails >= 2) return { state: 'fail', why, split: canSplit };
                tries++;
                continue;
            }

            const results = {};
            for (const entry of list) {
                const m = /P\d+/i.exec(String(entry?.page_id ?? ''));
                const id = m ? m[0].toUpperCase() : '';
                if (idToKey[id]) results[idToKey[id]] = cleanItems(entry.items);
            }
            // Fallback: ids missing but the model answered one entry per page, in order.
            if (Object.keys(results).length === 0 && list.length === n) {
                Object.values(idToKey).forEach((key, i) => { results[key] = cleanItems(list[i]?.items); });
            }
            if (Object.keys(results).length === 0) {
                return { state: 'fail', why: 'no matching page_id returned', split: canSplit };
            }
            return { state: 'ok', results };
        } catch (e) {
            tries++;
            why = `${e.name} ${e.message}`;
            console.warn(`Request problem: ${why} (try ${tries}/${MAX_TRIES})`);
            if (e.name === 'TimeoutError') {
                timeouts++;
                noteOverload();
                // Do not keep re-sending the same heavy request: give up this group
                // (a multi-page batch is then retried page by page).
                if (timeouts >= MAX_TIMEOUTS) return { state: 'fail', why, split: canSplit };
            }
            await sleep(jitter(Math.min(30000, 4000 * tries)));
        }
    }
    return { state: 'fail', why, split: false };
}

/* A multi-page batch that fails on content or timeouts is retried page by page,
   but the split stops as soon as Gemini looks overloaded, to save quota. */
async function readWithSplit(batch) {
    const r = await readBatch(batch);
    if (r.state !== 'fail' || !r.split) return r;

    console.warn(`Batch failed (${r.why}); retrying its ${batch.length} pages one by one.`);
    const results = {};
    for (const p of batch) {
        if (stopAll || Date.now() > deadline) break;
        const one = await readBatch([p]);
        if (one.state === 'ok') Object.assign(results, one.results);
        else if (one.state === 'fatal' || one.state === 'nokeys') return one;
        else if (/Timeout|HTTP 5|429/.test(one.why)) break;
    }
    return Object.keys(results).length ? { state: 'ok', results } : r;
}

/* ---------- worker pool ---------- */
async function worker() {
    while (!stopAll && claimed < batches.length && Date.now() < deadline) {
        const idx = claimed++;
        const batch = batches[idx];
        const t0 = Date.now();

        const r = await readWithSplit(batch);

        if (r.state === 'ok') {
            let items = 0;
            const keys = Object.keys(r.results);
            for (const [k, list] of Object.entries(r.results)) {
                out[k] = { items: list };
                items += list.length;
            }
            okPages += keys.length;
            failStreak = 0;
            save();
            console.log(
                `[Batch ${idx + 1}/${batches.length}] ${keys.length}/${batch.length} pages, ${items} items ` +
                `in ${Math.round((Date.now() - t0) / 1000)}s`
            );
        } else if (r.state === 'fatal') {
            fatalMsg = r.why;
            stopAll = true;
        } else if (r.state === 'nokeys') {
            console.warn(r.why);
            stopAll = true;
        } else {
            // Left out of catalog.json on purpose: the next run retries these pages.
            failBatches++;
            if (r.why !== 'run stopped' && !r.why.startsWith('run budget')) failStreak++;
            console.warn(`[Batch ${idx + 1}] skipped for now: ${r.why}`);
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
const alive = pool.filter((k) => !k.dead).length;
console.log(
    `finished. pages read this run: ${okPages} | failed batches (retry next run): ${failBatches} | ` +
    `keys still usable: ${alive}/${pool.length} | pages in catalog: ${Object.keys(out).length} | products: ${items}`
);

if (alive === 0 && pool.every((k) => k.deadReason === 'invalid')) {
    console.error('All API keys were rejected. Check GEMINI_KEYS / GEMINI_KEY secrets.');
    process.exit(1);
}
if (fatalMsg) {
    console.error('Stopped by a fatal API error:', fatalMsg);
    process.exit(1);
}