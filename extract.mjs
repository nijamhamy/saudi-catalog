import fs from 'fs';

const KEY = process.env.GEMINI_KEY;
const MODEL = 'gemini-3.8-flash';
const DELAY_MS = 4500;
const TIMEOUT_MS = 90000;
const MAX_TRIES = 6;
const MAX_PER_RUN = Number(process.env.MAX_PER_RUN || 500);   // ஒரு ஓட்டத்தில் அதிகபட்ச பக்கங்கள்
const ENDPOINT = `https://generativelanguage.googleapis.com/v1beta/models/${MODEL}:generateContent?key=${KEY}`;

if (!KEY) {
    console.error('GEMINI_KEY is not set.');
    process.exit(1);
}

const PROMPT = `This is one page of a Saudi supermarket flyer. Extract EVERY product that shows a price.
Return JSON: {"items":[{"name":string,"oldPrice":number|null,"offerPrice":number}]}

Rules:
- name: the ENGLISH product name printed on the page next to or under the product (brand + product + size if printed). Copy it exactly. Never translate from Arabic. Never use the store name, banner, headline, date or slogan.
- If a product has only Arabic text and no English name, SKIP that product.
- Prices in SAR. A price printed as a large number with small digits beside it (e.g. "134" and "99") means 134.99.
- offerPrice = the big current price. oldPrice = the smaller crossed-out price (null if none).
- Ignore per-unit labels like "Per Bag", "Per Kg" as part of the name.
- If you are not sure about a name or price, skip that product. Do not guess.`;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const pages = JSON.parse(fs.readFileSync('pages.json', 'utf8'));
const out = fs.existsSync('catalog.json') ? JSON.parse(fs.readFileSync('catalog.json', 'utf8')) : {};

// இப்போது valid ஆக இல்லாத (காலாவதியான / நீக்கப்பட்ட) offers-ன் பதிவுகளை நீக்கு
const keep = new Set(pages.map((p) => `${p.offerId}|${p.pageIndex}`));
let removed = 0;
for (const k of Object.keys(out)) {
    if (!keep.has(k)) { delete out[k]; removed++; }
}
const todo = pages.filter((p) => !out[`${p.offerId}|${p.pageIndex}`]);
console.log(`model: ${MODEL} | valid pages: ${pages.length} | already done: ${pages.length - todo.length} | removed old: ${removed} | to read now: ${Math.min(todo.length, MAX_PER_RUN)}`);

const save = () => fs.writeFileSync('catalog.json', JSON.stringify(out));
save();

const TEMPORARY = new Set([500, 502, 503, 504]);
const FATAL = new Set([400, 401, 403, 404]);

let stopAll = false;
let processed = 0;

for (const p of todo) {
    if (stopAll || processed >= MAX_PER_RUN) break;
    const key = `${p.offerId}|${p.pageIndex}`;

    let ok = false;
    let lastStatus = 0;
    for (let attempt = 1; attempt <= MAX_TRIES && !ok; attempt++) {
        const t0 = Date.now();
        try {
            const imgRes = await fetch(p.url, { signal: AbortSignal.timeout(TIMEOUT_MS) });
            if (!imgRes.ok) throw new Error(`image HTTP ${imgRes.status}`);
            const mime = (imgRes.headers.get('content-type') || 'image/jpeg').split(';')[0];
            const buf = Buffer.from(await imgRes.arrayBuffer());

            const res = await fetch(ENDPOINT, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                signal: AbortSignal.timeout(TIMEOUT_MS),
                body: JSON.stringify({
                    contents: [{ parts: [
                        { inline_data: { mime_type: mime, data: buf.toString('base64') } },
                        { text: PROMPT }
                    ] }],
                    generationConfig: { responseMimeType: 'application/json', temperature: 0 }
                })
            });
            lastStatus = res.status;
            const json = await res.json();

            if (res.status === 429) {
                console.warn('429 limit reached, waiting 30s…');
                await sleep(30000);
                continue;
            }
            if (TEMPORARY.has(res.status)) {
                const wait = Math.min(60000, 8000 * attempt);
                console.warn(`Gemini busy (${res.status}), retrying in ${wait / 1000}s…`);
                await sleep(wait);
                continue;
            }
            if (!res.ok) {
                console.error('GEMINI ERROR', res.status, JSON.stringify(json.error || json).slice(0, 600));
                if (FATAL.has(res.status)) stopAll = true;
                break;
            }

            const cand = json.candidates?.[0];
            const txt = cand?.content?.parts?.map((x) => x.text || '').join('') || '';
            if (!txt) {
                console.warn(`[${key}] empty reply. finishReason: ${cand?.finishReason}`);
                break;
            }

            const items = JSON.parse(txt).items || [];
            out[key] = { items };
            processed++;
            console.log(`[${processed}] ${key}: ${items.length} items in ${Math.round((Date.now() - t0) / 1000)}s`);
            ok = true;
        } catch (e) {
            console.warn(`[${key}] problem: ${e.name} ${e.message}`);
            await sleep(5000);
        }
    }

    // 6 முறையும் 429: தினசரி limit முடிந்திருக்கும். இந்த ஓட்டத்தை முடி, அடுத்த ஓட்டத்தில் தொடரும்.
    if (!ok && lastStatus === 429) {
        console.warn('Daily limit probably reached. Stopping this run.');
        stopAll = true;
    }

    save();
    await sleep(DELAY_MS);
}

save();
console.log('finished. pages in catalog:', Object.keys(out).length, '| read this run:', processed);