import fs from 'fs';

const KEY = process.env.BLOGGER_KEY;
const BLOG_ID = '1702191836326079912';
const HIDDEN = ['jobs', 'saudi arabia jobs', 'uae jobs', 'qatar jobs', 'kuwait jobs'];

const url = `https://www.googleapis.com/blogger/v3/blogs/${BLOG_ID}/posts?key=${KEY}` +
    `&maxResults=100&fetchImages=false&fields=items(id,updated,labels,content)`;

const res = await fetch(url);
const json = await res.json();
if (!res.ok) {
    console.error('Blogger error:', JSON.stringify(json));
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
    const end = new Date(v);
    if (Number.isNaN(end.getTime())) return false;
    end.setHours(23, 59, 59, 999);
    return end < new Date();
};

const pages = [];
let skippedExpired = 0;

for (const post of json.items || []) {
    if ((post.labels || []).some((l) => HIDDEN.includes(l.trim().toLowerCase()))) continue;
    if (isExpired(post.labels)) { skippedExpired++; continue; }

    const imgs = [...(post.content || '').matchAll(/<img[^>]+src="([^"]+)"/g)].map((m) => m[1]);
    imgs.forEach((src, pageIndex) => {
        pages.push({
            offerId: post.id,
            pageIndex,
            // 1600px so the price text is sharp enough to read
            url: src.replace(/\/s\d+(-[a-zA-Z0-9]+)?\//, '/s1600/').replace(/=s\d+(-[a-zA-Z0-9]+)?$/, '=s1600')
        });
    });
}
if (pages.length === 0) {
    console.error('No pages found. Stopping so the catalog is not wiped.');
    process.exit(1);
}
fs.writeFileSync('pages.json', JSON.stringify(pages));
console.log(pages.length, 'pages (skipped', skippedExpired, 'expired offers)');