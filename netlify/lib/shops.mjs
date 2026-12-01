// UK supermarket food catalogue, filled from Open Food Facts by the admin "Import shop foods" button.
// Each import call fetches one page (100 products) for one shop, so it fits Netlify's 30 s limit.
// Pages are stored separately, then merged into a single search index.
import { getStore } from "@netlify/blobs";

const cat = () => getStore({ name: "replab-catalog", consistency: "strong" });

// Open Food Facts store tags differ from shop names, so each shop has a few spellings to try.
export const SHOPS = [
  { key: "tesco", name: "Tesco", tags: ["tesco"] },
  { key: "sainsburys", name: "Sainsbury's", tags: ["sainsbury-s", "sainsburys", "sainsbury"] },
  { key: "asda", name: "Asda", tags: ["asda"] },
  { key: "morrisons", name: "Morrisons", tags: ["morrisons"] },
  { key: "aldi", name: "Aldi", tags: ["aldi"] },
  { key: "lidl", name: "Lidl", tags: ["lidl"] },
  { key: "coop", name: "Co-op", tags: ["co-op", "the-co-operative", "cooperative", "coop"] },
  { key: "ms", name: "M&S", tags: ["marks-spencer", "m-s", "marks-and-spencer", "marks-spencers"] },
  { key: "waitrose", name: "Waitrose", tags: ["waitrose", "waitrose-partners"] },
  { key: "iceland", name: "Iceland", tags: ["iceland"] },
  { key: "ocado", name: "Ocado", tags: ["ocado"] },
  { key: "boots", name: "Boots", tags: ["boots"] },
  { key: "greggs", name: "Greggs", tags: ["greggs"] },
  { key: "popular", name: "Popular UK brands", tags: [""] }, // most-scanned UK products from any shop
];
const FIELDS = "code,product_name,product_name_en,brands,serving_size,serving_quantity,serving_quantity_unit,product_quantity,quantity,nutriments";

export async function getState() { return (await cat().get("state", { type: "json" })) || { shops: {} }; }

// Fetch one page for one shop. parseOFF turns an OFF product into the app's food format.
export async function importPage(shopKey, parseOFF, products) {
  const shop = SHOPS.find((s) => s.key === shopKey);
  if (!shop) throw Object.assign(new Error("Unknown shop"), { status: 400 });
  const state = await getState();
  const ss = state.shops[shopKey] || { page: 0, tagIdx: 0, count: null, added: 0 };
  const page = ss.page + 1;
  const tag = shop.tags[ss.tagIdx] ?? "";
  const url = `https://world.openfoodfacts.org/api/v2/search?countries_tags_en=united-kingdom${tag ? `&stores_tags=${encodeURIComponent(tag)}` : ""}` +
    `&sort_by=unique_scans_n&page_size=100&page=${page}&fields=${FIELDS}`;
  const ctl = new AbortController(); const t = setTimeout(() => ctl.abort(), 18000);
  let j;
  try {
    const r = await fetch(url, { headers: { "User-Agent": `RepLab/1.0 (${process.env.OFF_CONTACT || "personal calorie tracker"})` }, signal: ctl.signal });
    if (r.status === 429 || r.status === 503) throw Object.assign(new Error("Open Food Facts asked us to slow down"), { status: 429 });
    if (!r.ok) throw Object.assign(new Error("Open Food Facts error " + r.status), { status: 502 });
    j = await r.json();
  } catch (e) {
    if (e.name === "AbortError") throw Object.assign(new Error("Open Food Facts was slow to answer"), { status: 504 });
    throw e;
  } finally { clearTimeout(t); }
  const list = Array.isArray(j.products) ? j.products : [];
  // Nothing under this spelling on the first page: try the shop's next spelling.
  if (page === 1 && !list.length && ss.tagIdx + 1 < shop.tags.length) {
    ss.tagIdx++; state.shops[shopKey] = ss; await cat().setJSON("state", state);
    return { shop: shopKey, retryTag: true, done: false, added: 0, total: ss.added };
  }
  const rows = [];
  for (const p of list) {
    if (!/^\d{8,14}$/.test(String(p.code || ""))) continue;
    const f = parseOFF(String(p.code), p);
    if (!f || !f.n || f.n === "Unnamed product" || !(f.k >= 0)) continue;
    rows.push([f.bc, f.n, f.u, f.sg, f.su, f.pk, f.k, f.p, f.c, f.f]);
  }
  await cat().setJSON(`page:${shopKey}:${page}`, rows);
  // Also warm the barcode cache, without replacing anything a user entered by hand.
  for (let i = 0; i < rows.length; i += 20) {
    await Promise.all(rows.slice(i, i + 20).map(async (r) => {
      const cur = await products().get(r[0], { type: "json" }).catch(() => null);
      if (cur && cur.src === "user") return;
      if (cur && cur.k != null && "pk" in cur) return;
      await products().setJSON(r[0], { n: r[1], u: r[2], sg: r[3], su: r[4], pk: r[5], k: r[6], p: r[7], c: r[8], f: r[9], bc: r[0], src: "off", at: Date.now() });
    }));
  }
  const count = num(j.count);
  ss.page = page; ss.count = count; ss.added = (ss.added || 0) + rows.length; ss.at = Date.now(); ss.tag = tag;
  const done = !list.length || page * 100 >= count;
  ss.done = done;
  state.shops[shopKey] = ss; state.stale = true;
  await cat().setJSON("state", state);
  return { shop: shopKey, page, added: rows.length, total: ss.added, available: count, done };
}
const num = (v) => (Number.isFinite(+v) ? +v : 0);

export async function resetShop(shopKey) {
  const state = await getState();
  const { blobs } = await cat().list({ prefix: shopKey ? `page:${shopKey}:` : "page:" });
  for (const b of blobs) await cat().delete(b.key);
  if (shopKey) delete state.shops[shopKey]; else state.shops = {};
  state.stale = true;
  await cat().setJSON("state", state);
}

// Merge every page into one index: [code, name, u, sg, su, pk, k, p, c, f, shops] with duplicates combined.
export async function buildIndex() {
  const { blobs } = await cat().list({ prefix: "page:" });
  const by = new Map();
  const keys = blobs.map((b) => b.key).sort((a, b) => +a.split(":")[2] - +b.split(":")[2]); // popular pages first
  for (let i = 0; i < keys.length; i += 20) {
    const pages = await Promise.all(keys.slice(i, i + 20).map((k) => cat().get(k, { type: "json" }).then((rows) => [k.split(":")[1], rows || []])));
    for (const [shop, rows] of pages) for (const r of rows) {
      const name = (SHOPS.find((s) => s.key === shop) || {}).name || "";
      const cur = by.get(r[0]);
      if (cur) { if (name && shop !== "popular" && !cur[10].includes(name)) cur[10] = cur[10] ? cur[10] + ", " + name : name; }
      else by.set(r[0], [...r.slice(0, 10), shop === "popular" ? "" : name]);
    }
  }
  const index = [...by.values()];
  await cat().setJSON("index", { at: Date.now(), rows: index });
  const state = await getState(); state.stale = false; state.indexed = index.length; state.indexedAt = Date.now();
  await cat().setJSON("state", state);
  MEM = { at: Date.now(), rows: index.map(withKey) };
  return index.length;
}

let MEM = null;
const norm = (s) => String(s || "").toLowerCase().replace(/&/g, " and ").replace(/['’]/g, "").replace(/[^a-z0-9.%]+/g, " ").trim();
const withKey = (r) => ({ r, key: " " + norm(r[1] + " " + r[10]) + " " });
async function rowsInMemory() {
  if (MEM && Date.now() - MEM.at < 10 * 60e3) return MEM.rows;
  const ix = await cat().get("index", { type: "json" });
  MEM = { at: Date.now(), rows: (ix && ix.rows ? ix.rows : []).map(withKey) };
  return MEM.rows;
}
export async function searchShops(q, limit = 25) {
  const words = norm(q).split(" ").filter((w) => w.length > 1 || /\d/.test(w)).slice(0, 6);
  if (!words.length) return [];
  const rows = await rowsInMemory();
  const out = [];
  for (let i = 0; i < rows.length && out.length < 400; i++) {
    const { r, key } = rows[i];
    let score = 0, ok = true;
    for (const w of words) {
      const at = key.indexOf(" " + w);
      if (at < 0) { ok = false; break; }
      score += key.startsWith(" " + w, at) && key[at + 1 + w.length] === " " ? 3 : 2; // whole word beats prefix
    }
    if (ok) out.push({ r, score: score * 1000 - i / 10 }); // earlier = more popular
  }
  // the same product often has several barcodes (pack redesigns, multipacks): show it once
  const seen = new Set();
  const uniq = out.sort((a, b) => b.score - a.score).filter(({ r }) => { const k = norm(r[1]) + "|" + r[6] + "|" + r[3]; if (seen.has(k)) return false; seen.add(k); return true; });
  return uniq.slice(0, limit).map(({ r }) => ({
    n: r[1], u: r[2], sg: r[3], su: r[4], pk: r[5], k: r[6], p: r[7], c: r[8], f: r[9], bc: r[0], shops: r[10],
  }));
}
export async function catalogSize() { const s = await getState(); return s.indexed || 0; }
