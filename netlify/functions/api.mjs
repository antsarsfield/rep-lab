// Rep Lab API: one Netlify Function that handles every /api/* request.
// Storage: Netlify Blobs (no external database needed).
// Required environment variables (Netlify > Site configuration > Environment variables):
//   SESSION_SECRET   long random string (32+ characters) used to sign login cookies
//   ADMIN_USERNAME   your admin username (created on your first login)
//   ADMIN_PASSWORD   your first admin password (change it in the app afterwards)
// Optional:
//   ANTHROPIC_API_KEY  enables "photo the nutrition label" and "describe a food" estimates
//   AI_MODEL           Claude model for those features (default claude-haiku-5-5)
//   OFF_CONTACT        email shown to Open Food Facts in the User-Agent header
import * as SHOPLIB from "../lib/shops.mjs";
import { quickGuess } from "../lib/quickguess.mjs";
import { getVapid, pushStore, pushUser, validSub } from "../lib/push.mjs";
import { getStore } from "@netlify/blobs";
import crypto from "node:crypto";
import Anthropic from "@anthropic-ai/sdk";
import { GoogleGenAI } from "@google/genai";
import * as BK from "../lib/backup.mjs";

const MAXAGE = 60 * 60 * 24 * 30; // 30 days
const UNAME = /^[a-z0-9_.-]{3,32}$/;
const DOCKEY = /^(core|log-\d{4}-\d{2})$/;

const users = () => getStore({ name: "replab-users", consistency: "strong" });
const data = () => getStore({ name: "replab-data", consistency: "strong" });
const products = () => getStore({ name: "replab-products", consistency: "strong" });
const settings = () => getStore({ name: "replab-settings", consistency: "strong" });
const aiCache = () => getStore({ name: "replab-ai-cache", consistency: "strong" });
const DEFAULT_CFG = { userDaily: 80, siteDaily: 400 };
async function getEpoch() { const v = await settings().get("epoch", { type: "json" }); return (v && v.e) || 0; }
async function getCfg() { return { ...DEFAULT_CFG, ...((await settings().get("config", { type: "json" })) || {}) }; }

const json = (body, status = 200, headers = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", "cache-control": "no-store", ...headers } });
const fail = (status, error) => json({ error }, status);
const secret = () => process.env.SESSION_SECRET || "";
const hasGemini = () => !!(process.env.GEMINI_API_KEY || process.env.GOOGLE_GEMINI_BASE_URL);
const hasClaude = () => !!(process.env.ANTHROPIC_API_KEY || process.env.ANTHROPIC_BASE_URL);
const features = () => ({ ai: hasGemini() || hasClaude() });

/* ---------- passwords and sessions ---------- */
const hashPw = (pw, salt) => crypto.scryptSync(pw, salt, 64).toString("hex");
function newCreds(pw) { const salt = crypto.randomBytes(16).toString("hex"); return { salt, hash: hashPw(pw, salt) }; }
function checkPw(u, pw) {
  const a = Buffer.from(hashPw(pw, u.salt), "hex"), b = Buffer.from(u.hash, "hex");
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
function safeEq(a, b) {
  const x = crypto.createHash("sha256").update(String(a)).digest(), y = crypto.createHash("sha256").update(String(b)).digest();
  return crypto.timingSafeEqual(x, y);
}
function sign(payload) {
  const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
  return body + "." + crypto.createHmac("sha256", secret()).update(body).digest("base64url");
}
function verify(tok) {
  if (!tok || !secret()) return null;
  const [body, mac] = tok.split(".");
  if (!body || !mac) return null;
  const exp = crypto.createHmac("sha256", secret()).update(body).digest("base64url");
  if (exp.length !== mac.length || !crypto.timingSafeEqual(Buffer.from(exp), Buffer.from(mac))) return null;
  try { const p = JSON.parse(Buffer.from(body, "base64url").toString()); return p.exp > Date.now() ? p : null; } catch { return null; }
}
function readCookie(req, name) {
  for (const part of (req.headers.get("cookie") || "").split(/;\s*/)) {
    const i = part.indexOf("=");
    if (i > 0 && part.slice(0, i) === name) return decodeURIComponent(part.slice(i + 1));
  }
  return null;
}
function sessionCookie(req, tok) {
  const secure = new URL(req.url).protocol === "https:" ? "; Secure" : "";
  return `rl_session=${tok || ""}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${tok ? MAXAGE : 0}${secure}`;
}
const issue = (u) => sign({ u: u.username, tv: u.tv, exp: Date.now() + MAXAGE * 1000 });
const getUser = async (name) => (name ? await users().get("u:" + name, { type: "json" }) : null);
const putUser = (u) => users().setJSON("u:" + u.username, u);
const pub = (u) => ({ username: u.username, role: u.role });

async function auth(req) {
  const p = verify(readCookie(req, "rl_session"));
  if (!p) return null;
  const u = await getUser(p.u);
  if (!u || u.disabled || u.tv !== p.tv) return null;
  if (!u.lastSeen || Date.now() - u.lastSeen > 5 * 60e3) { u.lastSeen = Date.now(); await putUser(u); }
  return u;
}
async function readBody(req, limit = 700_000) {
  const t = await req.text();
  if (t.length > limit) throw Object.assign(new Error("Request too large"), { status: 413 });
  try { return t ? JSON.parse(t) : {}; } catch { throw Object.assign(new Error("Invalid JSON"), { status: 400 }); }
}

/* ---------- per-user documents ---------- */
async function userDocs(name) {
  const st = data();
  const { blobs } = await st.list({ prefix: name + "/" });
  const out = {};
  await Promise.all(blobs.map(async (b) => { out[b.key.slice(name.length + 1)] = await st.get(b.key, { type: "json" }); }));
  return out;
}
async function deleteUserDocs(name) {
  const st = data();
  const { blobs } = await st.list({ prefix: name + "/" });
  await Promise.all(blobs.map((b) => st.delete(b.key)));
}
const dayK = (arr) => (arr || []).reduce((a, e) => a + (+e.k || 0) * (+e.s || 0), 0);
const iso = (d) => d.toISOString().slice(0, 10);
async function userStats(u) {
  const st = data(), now = new Date();
  const months = [iso(now).slice(0, 7), iso(new Date(now.getFullYear(), now.getMonth() - 1, 15)).slice(0, 7)];
  const [core, ...logs] = await Promise.all([st.get(u.username + "/core", { type: "json" }), ...months.map((m) => st.get(`${u.username}/log-${m}`, { type: "json" }))]);
  const days = Object.assign({}, ...logs.filter(Boolean).map((l) => l.days || {}));
  const last7 = []; for (let i = 0; i < 7; i++) { const d = new Date(now); d.setDate(d.getDate() - i); last7.push(iso(d)); }
  const logged = last7.filter((d) => (days[d] || []).length);
  const S = (core && core.s) || {};
  const goals = [...(S.goals || [])].sort((a, b) => (a.from < b.from ? -1 : 1));
  const bw = [...(S.bw || [])].sort((a, b) => (a.d < b.d ? -1 : 1));
  return {
    username: u.username, role: u.role, disabled: !!u.disabled, created: u.created || 0, lastSeen: u.lastSeen || 0,
    today: Math.round(dayK(days[last7[0]])), logged7: logged.length,
    avg7: logged.length ? Math.round(logged.reduce((a, d) => a + dayK(days[d]), 0) / logged.length) : 0,
    goal: goals.length ? goals[goals.length - 1].k : null, weight: bw.length ? bw[bw.length - 1].w : null,
    foods: (S.foods || []).length, workouts: (S.sessions || []).length,
  };
}

/* ---------- barcode lookup (shared cache + Open Food Facts) ---------- */
const num = (v) => { const n = parseFloat(String(v ?? "").replace(",", ".")); return Number.isFinite(n) ? n : 0; };
function parseOFF(code, P) {
  const n = P.nutriments || {};
  const g = (k) => (n[k] != null && Number.isFinite(+n[k]) ? +n[k] : null);
  const sq = num(P.serving_quantity);
  let k100 = g("energy-kcal_100g");
  if (k100 == null && g("energy_100g") != null) k100 = g("energy_100g") / 4.184;
  if (k100 == null && g("energy-kcal_serving") != null && sq) k100 = (g("energy-kcal_serving") / sq) * 100;
  if (k100 == null) return null;
  const name = String(P.product_name_en || P.product_name || "Unnamed product").trim();
  const brand = String(P.brands || "").split(",")[0].trim();
  const sg = sq > 0 ? sq : 100, su = /ml/i.test(P.serving_quantity_unit || P.serving_size || "") ? "ml" : "g", f = sg / 100;
  const r1 = (x) => Math.round(x * 10) / 10;
  return {
    n: (brand && !name.toLowerCase().includes(brand.toLowerCase()) ? brand + " " : "") + name,
    u: sq > 0 ? String(P.serving_size || `${sg} ${su}`).slice(0, 40) : `100 ${su}`, sg, su, pk: num(P.product_quantity) > 0 && num(P.product_quantity) < 20000 ? num(P.product_quantity) : 0,
    k: Math.round(k100 * f), p: r1((g("proteins_100g") || 0) * f), c: r1((g("carbohydrates_100g") || 0) * f), f: r1((g("fat_100g") || 0) * f),
    bc: code, src: "off", at: Date.now(),
  };
}
async function lookup(code) {
  const st = products();
  const hit = await st.get(code, { type: "json" });
  if (hit && hit.k != null && !(hit.src === "off" && !("pk" in hit))) return { food: hit, cached: true };
  if (hit && hit.none && Date.now() - hit.at < 3 * 864e5) return { none: true };
  const ctl = new AbortController(); const t = setTimeout(() => ctl.abort(), 8000);
  try {
    const r = await fetch(`https://world.openfoodfacts.org/api/v2/product/${code}.json?fields=product_name,product_name_en,brands,serving_size,serving_quantity,serving_quantity_unit,product_quantity,product_quantity_unit,quantity,nutriments`, {
      headers: { "User-Agent": `RepLab/1.0 (${process.env.OFF_CONTACT || "personal calorie tracker"})` }, signal: ctl.signal,
    });
    if (r.status === 404) { await st.setJSON(code, { none: true, at: Date.now() }); return { none: true }; }
    if (!r.ok) return { error: true };
    const j = await r.json();
    const food = j.status === 1 && j.product ? parseOFF(code, j.product) : null;
    if (!food) { await st.setJSON(code, { none: true, at: Date.now() }); return { none: true }; }
    await st.setJSON(code, food);
    return { food };
  } catch { return { error: true }; } finally { clearTimeout(t); }
}
function cleanFood(b, by) {
  const s = (v, n) => String(v ?? "").slice(0, n);
  return { n: s(b.n, 80), u: s(b.u, 40) || "1 serving", sg: num(b.sg) > 0 ? num(b.sg) : 0, su: b.su === "ml" ? "ml" : "g", pk: num(b.pk) > 0 && num(b.pk) < 20000 ? num(b.pk) : 0,
    k: Math.round(num(b.k)), p: num(b.p), c: num(b.c), f: num(b.f), bc: String(b.bc || "").replace(/\D/g, ""), src: "user", by, at: Date.now() };
}

/* ---------- Claude (optional) ---------- */
const LABEL_PROMPT = 'You read food packaging nutrition labels (UK/EU style). From the photo, reply with only JSON: {"name": product name if visible else "", "serving": serving description such as "1 bar" or "100g", "serving_grams": weight of that serving in g or ml as a number, "kcal": kilocalories for that serving, "protein": grams, "carbs": grams, "fat": grams}. Prefer the per-serving or per-pack column when present; otherwise use per 100g with serving "100g". Use kcal, never kJ. If you cannot read a nutrition table, reply {"error":"short reason"}.';
const MEAL_PROMPT = (q) => `You estimate nutrition for a UK calorie-tracking app. The user ate: "${q}".
Split it into its separate foods (e.g. "eggs benedict with two eggs on two crumpets" = 2 poached eggs, 2 crumpets, hollandaise, ham or bacon if usual). If it names a specific branded product (e.g. "Tesco Caesar wrap"), give that product's typical label values as one item.
Reply with only JSON: {"items":[{"name": short name, "portion": portion description e.g. "2 large eggs", "grams": total grams as a number, "kcal": number, "protein": grams, "carbs": grams, "fat": grams}], "note": one short sentence on any assumption}.
Use typical UK portion sizes when amounts aren't given. Numbers only, no ranges.`;
const PHOTO_PROMPT = (note) => `You estimate nutrition from a photo of a meal for a UK calorie-tracking app.${note ? ` The user adds: "${note}".` : ""}
Identify each separate food or drink you can see (e.g. steak, chips, peas, sauce, a drink), and estimate its portion from the plate size and visual cues. Include sauces, oils and dressings that are visible or very likely.
Reply with only JSON: {"items":[{"name": short name, "portion": portion description e.g. "1 medium steak", "grams": estimated grams as a number, "kcal": number, "protein": grams, "carbs": grams, "fat": grams}], "note": one short sentence on what you assumed or couldn't see}.
If the photo doesn't show food, reply {"items":[], "note":"No food found in the photo."}. Numbers only, no ranges.`;
let anthropic = null, gemini = null;
const list = (...a) => [...new Set(a.filter(Boolean))];
// Pull the JSON object out of a model reply and check it has what we need.
function cleanJSON(text, kind) {
  const m = String(text || "").match(/\{[\s\S]*\}/);
  if (!m) return null;
  let o; try { o = JSON.parse(m[0]); } catch { return null; }
  if (kind === "photo") return Array.isArray(o.items) && o.items.every((x) => x && x.name && Number.isFinite(+x.kcal)) ? JSON.stringify(o) : null;
  if (kind === "meal") return Array.isArray(o.items) && o.items.length && o.items.every((x) => x && x.name && Number.isFinite(+x.kcal)) ? JSON.stringify(o) : null;
  if (kind === "label") return o.error || Number.isFinite(+o.kcal) ? JSON.stringify(o) : null;
  return JSON.stringify(o);
}
// Netlify stops a function at 30 s. To always answer in time, AI calls race each other:
//  0 s  main Gemini model, thinking switched off (food estimates don't need it)
//  6 s  if still waiting (or the first failed), a faster "lite" model joins with a "be quick" prompt
// 12 s  Claude joins, if it's set up
// ~20 s nothing usable yet: stop waiting. Meals get a built-in quick guess; photos/labels get a clear message.
const AI_BUDGET_MS = 20_000;
const QUICK = "\nBe fast: a sensible rough estimate is fine. Keep the note very short.";
// Google renames models often, so ask it which ones this key can use (cached for a day)
// and pick the newest "flash" and "flash-lite". GEMINI_MODEL / GEMINI_FAST_MODEL env vars still override.
let GMODELS = null;
const ver = (n) => (n.match(/gemini-(\d+(?:\.\d+)?)/) || [])[1] || "0";
async function geminiModels() {
  if (GMODELS && Date.now() - GMODELS.at < 6 * 3600e3) return GMODELS;
  const saved = await settings().get("gemini-models", { type: "json" }).catch(() => null);
  if (saved && Date.now() - saved.at < 24 * 3600e3 && saved.main) return (GMODELS = saved);
  gemini = gemini || new GoogleGenAI({});
  const names = [];
  try {
    const pager = await Promise.race([gemini.models.list({ config: { pageSize: 200 } }), new Promise((_, rej) => setTimeout(() => rej(new Error("slow")), 4000))]);
    for await (const m of pager) {
      const acts = m.supportedActions || m.supportedGenerationMethods || [];
      const n = String(m.name || "").replace(/^models\//, "");
      if (acts.includes("generateContent") && /^gemini-[\d.]+-flash(-lite)?$/.test(n)) names.push(n);
      if (names.length > 60) break;
    }
  } catch (e) { console.error("Couldn't list Gemini models", e && e.message); }
  const pick = (lite) => names.filter((n) => n.endsWith("-lite") === lite).sort((a, b) => parseFloat(ver(b)) - parseFloat(ver(a)))[0];
  const out = { at: Date.now(), main: pick(false) || "gemini-2.5-flash", lite: pick(true) || "gemini-2.5-flash-lite", seen: names.slice(0, 20) };
  console.log("Gemini models chosen", out.main, out.lite);
  if (names.length) await settings().setJSON("gemini-models", out).catch(() => {});
  return (GMODELS = out);
}
async function geminiOnce(model, prompt, image, kind, maxTokens, signal) {
  gemini = gemini || new GoogleGenAI({}); // reads GEMINI_API_KEY (your own key) or Netlify AI Gateway's injected one
  const parts = [{ text: prompt }];
  if (image) parts.push({ inlineData: { mimeType: "image/jpeg", data: image } });
  const base = { responseMimeType: "application/json", maxOutputTokens: Math.max(2048, maxTokens), temperature: 0.2, abortSignal: signal };
  const t0 = Date.now();
  let r;
  try { r = await gemini.models.generateContent({ model, contents: [{ role: "user", parts }], config: { ...base, thinkingConfig: { thinkingBudget: 0 } } }); }
  catch (e) {
    // some models refuse "no thinking": ask again with the lowest setting they allow
    if ((e && (e.status || e.code)) !== 400 || signal.aborted) throw e;
    r = await gemini.models.generateContent({ model, contents: [{ role: "user", parts }], config: { ...base, thinkingConfig: { thinkingLevel: "low" } } })
      .catch((e2) => { if ((e2 && (e2.status || e2.code)) !== 400 || signal.aborted) throw e2; return gemini.models.generateContent({ model, contents: [{ role: "user", parts }], config: base }); });
  }
  const t = typeof r.text === "function" ? r.text() : r.text;
  const ok = cleanJSON(t, kind);
  console.log("Gemini", model, ok ? "answered" : "gave an unusable answer: " + String(t || "").slice(0, 120), "in", Date.now() - t0, "ms");
  if (!ok) throw new Error(`Gemini ${model} gave an incomplete answer`);
  return ok;
}
async function claudeOnce(model, prompt, image, kind, maxTokens, signal) {
  anthropic = anthropic || new Anthropic(); // Netlify AI Gateway injects ANTHROPIC_API_KEY and ANTHROPIC_BASE_URL
  const content = image ? [{ type: "image", source: { type: "base64", media_type: "image/jpeg", data: image } }, { type: "text", text: prompt }] : prompt;
  const msg = await anthropic.messages.create({ model, max_tokens: Math.max(1500, maxTokens), messages: [{ role: "user", content }] }, { signal, maxRetries: 0 });
  const ok = cleanJSON((msg.content || []).map((c) => c.text || "").join(""), kind);
  if (!ok) throw new Error(`Claude ${model} gave an unusable answer: ${(msg.content || []).map((c) => c.text || "").join("").slice(0, 120)}`);
  return ok;
}
async function callAI(prompt, image, maxTokens, kind, budget) {
  const budgetMs = Math.min(AI_BUDGET_MS, Math.max(8000, num(budget) || AI_BUDGET_MS));
  const stop = new AbortController();
  const plan = [];
  const gOK = hasGemini(), cOK = hasClaude() && process.env.AI_FALLBACK !== "off";
  const claudeFirst = (process.env.AI_PROVIDER || "gemini") === "claude";
  const GM = gOK ? await geminiModels() : {};
  const g1 = () => ["gemini", (sig) => geminiOnce(process.env.GEMINI_MODEL || GM.main, prompt, image, kind, maxTokens, sig)];
  const g2 = () => ["gemini-lite", (sig) => geminiOnce(process.env.GEMINI_FAST_MODEL || GM.lite, prompt + QUICK, image, kind, Math.min(maxTokens, 1200), sig)];
  const c1 = () => ["claude", (sig) => claudeOnce(process.env.CLAUDE_MODEL || "claude-haiku-5-5", prompt, image, kind, maxTokens, sig)];
  if (claudeFirst) { if (cOK) plan.push(c1()); if (gOK) plan.push(g1(), g2()); }
  else { if (gOK) plan.push(g1(), g2()); if (cOK) plan.push(c1()); }
  if (!plan.length) throw new Error("No AI provider configured");
  const STARTS = [0, 6000, 12000];
  return await new Promise((resolve, reject) => {
    let running = 0, next = 0, done = false, lastErr;
    const timers = [];
    const finish = (fn, v) => { if (done) return; done = true; timers.forEach(clearTimeout); stop.abort(); fn(v); };
    const launch = () => {
      if (done || next >= plan.length) return;
      const [name, run] = plan[next++]; running++;
      run(stop.signal).then((text) => finish(resolve, { text, provider: name }))
        .catch((e) => {
          running--; if (e && (e.status || e.code) === 404 && name.startsWith("gemini")) { GMODELS = null; settings().delete("gemini-models").catch(() => {}); }
          if (!stop.signal.aborted) { lastErr = e; console.error("AI error", name, e && (e.status || e.code), e && e.message && e.message.slice(0, 160)); }
          if (done) return;
          if (next < plan.length) launch();          // a failure brings the next one in straight away
          else if (!running) finish(reject, lastErr); // everyone has failed
        });
    };
    launch();
    for (let k = 1; k < plan.length; k++) timers.push(setTimeout(() => { if (next <= k) launch(); }, STARTS[k] ?? STARTS[STARTS.length - 1]));
    timers.push(setTimeout(() => { const e = new Error("Out of time"); e.status = 504; finish(reject, e); }, budgetMs));
  });
}
const normText = (q) => q.toLowerCase().replace(/[^a-z0-9%.\s]/g, " ").replace(/\s+/g, " ").trim();
const hashKey = (t) => crypto.createHash("sha256").update(t).digest("hex").slice(0, 40);
async function bumpUsage(field) {
  const key = "usage-" + iso(new Date());
  const cur = (await settings().get(key, { type: "json" })) || { ai: 0, cached: 0 };
  cur[field] = (cur[field] || 0) + 1;
  await settings().setJSON(key, cur);
  return cur;
}
async function askClaude(u, b) {
  if (!features().ai) return fail(501, "AI features aren't switched on for this site.");
  const cfg = await getCfg();
  let prompt, image = null, max = 600, cacheKey = null;
  if (b.kind === "label") {
    image = String(b.image || "");
    if (!/^[A-Za-z0-9+/=]+$/.test(image) || image.length > 650_000) return fail(400, "Bad image");
    prompt = LABEL_PROMPT;
  } else if (b.kind === "photo") {
    image = String(b.image || "");
    if (!/^[A-Za-z0-9+/=]+$/.test(image) || image.length > 650_000) return fail(400, "Bad image");
    prompt = PHOTO_PROMPT(String(b.text || "").replace(/"/g, "'").slice(0, 200).trim()); max = 1200;
  } else if (b.kind === "meal" || b.kind === "estimate") {
    const q = String(b.text || "").replace(/"/g, "'").slice(0, 400).trim();
    if (!q) return fail(400, "Describe the food");
    prompt = MEAL_PROMPT(q); max = 1000;
    cacheKey = "meal:" + hashKey(normText(q));
    const hit = await aiCache().get(cacheKey, { type: "json" });
    if (hit && hit.text && cleanJSON(hit.text, "meal")) { await bumpUsage("cached"); return json({ text: hit.text, cached: true }); }
  } else return fail(400, "Unknown request");
  if (!cfg.userDaily) return fail(403, "AI estimates are switched off by the admin.");
  const day = iso(new Date());
  if (u.aiDay !== day) { u.aiDay = day; u.aiCount = 0; }
  if (u.aiCount >= cfg.userDaily) return fail(429, `You've used today's ${cfg.userDaily} AI estimates. Try again tomorrow, or type it in.`);
  const usage = (await settings().get("usage-" + day, { type: "json" })) || { ai: 0 };
  if (cfg.siteDaily && usage.ai >= cfg.siteDaily) return fail(429, "The app has hit today's AI limit. Try again tomorrow, or type it in.");
  u.aiCount++; await putUser(u); await bumpUsage("ai");
  try {
    const r = await callAI(prompt, image, max, b.kind === "label" ? "label" : b.kind === "photo" ? "photo" : "meal", b.budget);
    if (b.kind === "photo" && !(JSON.parse(r.text).items || []).length) return json({ text: r.text });
    if (cacheKey) await aiCache().setJSON(cacheKey, { text: r.text, at: Date.now(), by: r.provider });
    return json({ text: r.text });
  } catch (e) {
    u.aiCount = Math.max(0, u.aiCount - 1); await putUser(u).catch(() => {}); // a failed try doesn't use up the daily limit
    // Always give the app something usable instead of an error.
    if (b.kind === "meal" || b.kind === "estimate") return json({ text: JSON.stringify(quickGuess(b.text)), guess: true });
    if (b.kind === "photo") return json({ text: JSON.stringify({ items: [], note: "The AI was too busy to read the photo just now. Describe the meal in words instead, or try the photo again." }), guess: true });
    return json({ text: JSON.stringify({ error: "The AI was too busy to read the label just now. Type the values in, or try again." }), guess: true });
  }
}

/* ---------- Health sync (iPhone Shortcut, Health Auto Export, Android HC Webhook) ---------- */
const codeHash = (c) => crypto.createHash("sha256").update("replab-health:" + c).digest("hex");
const TZ = "Europe/London";
const localDate = (t, tz) => { const d = new Date(t); if (isNaN(d)) return null; try { return new Intl.DateTimeFormat("en-CA", { timeZone: tz || TZ, year: "numeric", month: "2-digit", day: "2-digit" }).format(d); } catch { return iso(d); } };
const ACT_MAP = [["run", "run"], ["jog", "run"], ["walk", "walk"], ["hik", "hike"], ["bik", "cycle"], ["cycl", "cycle"], ["swim", "swim"], ["row", "row"], ["strength", "weights"], ["weight", "weights"], ["functional", "weights"], ["interval", "hiit"], ["hiit", "hiit"], ["soccer", "football"], ["football", "football"], ["badminton", "badminton"], ["padel", "padel"], ["tennis", "tennis"], ["squash", "sport"], ["basketball", "basket"], ["box", "box"], ["martial", "box"], ["kickbox", "box"], ["climb", "climb"], ["yoga", "yoga"], ["pilates", "yoga"], ["danc", "dance"], ["elliptical", "cycle"], ["stair", "hike"]];
const actType = (s) => { s = String(s || "").toLowerCase().replace(/_/g, " "); for (const [k, v] of ACT_MAP) if (s.includes(k)) return v; return "other"; };
const prettyType = (s) => String(s || "Workout").replace(/_/g, " ").toLowerCase().replace(/\b\w/g, (c) => c.toUpperCase()).slice(0, 40);
// Turn any supported payload into per-day health data: { date: { st?, ae?, hs?, ha?, w? } }
// Turns the many ways Shortcuts writes a date into YYYY-MM-DD: "2026-12-01", "2026-12-01T00:00:00Z",
// "1 Dec 2026 at 00:00", "1 December 2026", "01/12/2026, 00:00" (UK order).
const MON = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12 };
function dayOf(v, tz) {
  const t = String(v ?? "").trim(); if (!t) return null;
  const pad = (n) => String(n).padStart(2, "0");
  let m = /^(\d{4})-(\d{2})-(\d{2})(.*)$/.exec(t);
  if (m) return /T\d/.test(m[4]) && /(Z|[+-]\d{2}:?\d{2})$/.test(m[4]) ? localDate(t, tz) : `${m[1]}-${m[2]}-${m[3]}`;
  m = /(\d{1,2})(?:st|nd|rd|th)?\s+([A-Za-z]{3,})\.?,?\s+(\d{4})/.exec(t);
  if (m && MON[m[2].slice(0, 3).toLowerCase()]) return `${m[3]}-${pad(MON[m[2].slice(0, 3).toLowerCase()])}-${pad(m[1])}`;
  m = /([A-Za-z]{3,})\.?\s+(\d{1,2}),?\s+(\d{4})/.exec(t); // "Dec 1, 2026"
  if (m && MON[m[1].slice(0, 3).toLowerCase()]) return `${m[3]}-${pad(MON[m[1].slice(0, 3).toLowerCase()])}-${pad(m[2])}`;
  m = /^(\d{1,2})[/.](\d{1,2})[/.](\d{2,4})/.exec(t);
  if (m) { const y = m[3].length === 2 ? "20" + m[3] : m[3]; return `${y}-${pad(m[2])}-${pad(m[1])}`; }
  const ms = Date.parse(t); return Number.isFinite(ms) ? localDate(ms, tz) : null;
}
function parseHealth(b, tz) {
  const days = {};
  const day = (d) => (days[d] = days[d] || {});
  const today = localDate(Date.now(), tz);
  // 0) A week of daily totals (iPhone Shortcut, "Group by Day"): values with their dates, as lists or one per line.
  //    { steps:[4165, 5200], stepDays:["2026-12-01", ...], active:[...], activeDays:[...] }
  if (b.stepDays != null || b.activeDays != null) {
    const list = (v) => (Array.isArray(v) ? v : String(v ?? "").split(/\r?\n|;/)).map((x) => (typeof x === "string" ? x.trim() : x)).filter((x) => x !== "" && x != null);
    const val = (v) => (typeof v === "number" ? v : (() => { const m = String(v).replace(/,/g, "").match(/-?\d+(\.\d+)?/); const n = m ? +m[0] : NaN; return /\bkj\b/i.test(String(v)) ? n / 4.184 : n; })());
    const oldest = localDate(Date.now() - 62 * 864e5, tz);
    const pair = (vals, dates, key) => {
      const V = list(vals), Dt = list(dates);
      for (let i = 0; i < Math.min(V.length, Dt.length, 62); i++) {
        const d = dayOf(Dt[i], tz), n = val(V[i]);
        if (!d || d > today || d < oldest || !Number.isFinite(n) || n < 0) continue;
        day(d)[key] = Math.round(n);
      }
    };
    if (b.stepDays != null) pair(b.steps, b.stepDays, "st");
    if (b.activeDays != null) pair(b.active ?? b.activeEnergy, b.activeDays, "ae");
    return days;
  }
  // Shortcuts may send a total ("5234"), text with units ("5,234 steps") or the raw list of samples.
  // Lists of plain values (not Android objects) are added up, so either way works.
  const plainList = (v) => Array.isArray(v) && v.every((x) => x == null || typeof x !== "object");
  const tot = (v) => {
    if (plainList(v)) return v.reduce((a, x) => a + tot(x), 0);
    if (typeof v === "string") { const m = v.replace(/,/g, "").match(/-?\d+(\.\d+)?/); const n = m ? +m[0] : 0; return /\bkj\b/i.test(v) ? n / 4.184 : n; }
    return num(v);
  };
  if (plainList(b.steps)) b.steps = tot(b.steps);
  for (const k of ["steps", "active", "activeEnergy"]) if (b[k] != null && (!Array.isArray(b[k]) || plainList(b[k]))) b[k] = tot(b[k]);
  // 1) Simple daily totals (iPhone Shortcut): { date?, steps, active, workouts?: [{ type, minutes, kcal }] }
  if (b.steps != null && !Array.isArray(b.steps) || b.active != null || b.activeEnergy != null) {
    const d = /^\d{4}-\d{2}-\d{2}$/.test(String(b.date || "")) ? b.date : today, D = day(d);
    if (b.steps != null && !Array.isArray(b.steps)) D.st = Math.round(num(b.steps));
    const ae = b.active ?? b.activeEnergy; if (ae != null) D.ae = Math.round(num(ae));
    if (Array.isArray(b.workouts)) D.w = b.workouts.slice(0, 20).map((w, i) => ({ id: `h-${d}-${i}`, t: actType(w.type), label: prettyType(w.type), min: Math.round(num(w.minutes || w.duration)), k: Math.round(num(w.kcal || w.calories)) })).filter((w) => w.min > 0);
  }
  // 2) Android HC Webhook: { steps:[{count,start_time}], active_calories:[{calories,start_time}], exercise:[{type,start_time,duration_seconds}] }
  if (Array.isArray(b.steps) || Array.isArray(b.active_calories) || Array.isArray(b.exercise)) {
    for (const r of b.steps || []) { const d = localDate(r.start_time, tz); if (!d) continue; const D = day(d); (D.hs = D.hs || {})[`${r.start_time}|${r.end_time}`] = Math.round(num(r.count)); }
    for (const r of b.active_calories || []) { const d = localDate(r.start_time, tz); if (!d) continue; const D = day(d); (D.ha = D.ha || {})[`${r.start_time}|${r.end_time}`] = num(r.calories); }
    for (const r of b.exercise || []) { const d = localDate(r.start_time, tz); if (!d) continue; const D = day(d); (D.w = D.w || []).push({ id: "h-" + r.start_time, t: actType(r.type), label: prettyType(r.type), min: Math.round(num(r.duration_seconds) / 60) || Math.round((new Date(r.end_time) - new Date(r.start_time)) / 6e4) }); }
  }
  // 3) Health Auto Export (iPhone app): { data: { metrics:[{ name, units, data:[{ date, qty }] }], workouts:[...] } }
  const hae = b.data && (b.data.metrics || b.data.workouts) ? b.data : null;
  if (hae) {
    for (const m of hae.metrics || []) {
      const isSteps = m.name === "step_count", isAE = m.name === "active_energy";
      if (!isSteps && !isAE) continue;
      const f = isAE && /kj/i.test(m.units || "") ? 1 / 4.184 : 1;
      for (const r of m.data || []) { const d = localDate(String(r.date || "").replace(" ", "T").replace(" ", ""), tz) || localDate(r.date, tz); if (!d) continue; const D = day(d); (D[isSteps ? "hs" : "ha"] = D[isSteps ? "hs" : "ha"] || {})[String(r.date)] = num(r.qty) * f; }
    }
    for (const w of hae.workouts || []) {
      const st = String(w.start || "").replace(" ", "T").replace(" ", ""); const d = localDate(st, tz) || localDate(w.start, tz); if (!d) continue;
      const dur = num(w.duration) > 1000 ? num(w.duration) / 60 : num(w.duration);
      (day(d).w = day(d).w || []).push({ id: "h-" + w.start, t: actType(w.name), label: prettyType(w.name), min: Math.round(dur) });
    }
  }
  return days;
}
async function saveHealth(username, days) {
  const st = data(); let n = 0;
  for (const [d, h] of Object.entries(days)) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) continue;
    const key = `${username}/log-${d.slice(0, 7)}`;
    const doc = (await st.get(key, { type: "json" })) || { u: 0, days: {} };
    doc.act = doc.act || {};
    const cur = { ...(doc.act[d] || {}) };
    if (h.hs) { cur.hs = { ...(cur.hs || {}), ...h.hs }; cur.st = Math.round(Object.values(cur.hs).reduce((a, x) => a + num(x), 0)); }
    if (h.ha) { cur.ha = { ...(cur.ha || {}), ...h.ha }; cur.ae = Math.round(Object.values(cur.ha).reduce((a, x) => a + num(x), 0)); }
    if (h.st != null) cur.st = h.st;
    if (h.ae != null) cur.ae = h.ae;
    if (h.w) { const keep = (cur.w || []).filter((w) => !String(w.id).startsWith("h-") || !h.w.some((x) => x.id === w.id)); cur.w = keep.concat(h.w.map((w) => ({ ...w, i: 6, h: 1 }))); }
    cur.hu = Date.now(); cur.src = "health";
    doc.act[d] = cur; doc.hu = cur.hu;
    await st.setJSON(key, doc); n++;
  }
  return n;
}
function mergeHealthInto(b, cur) {
  // keep health-synced data a device hasn't seen yet when it saves its copy of the month
  if (!cur || !cur.act) return b;
  b.act = b.act || {};
  for (const [d, c] of Object.entries(cur.act)) {
    if (!c || !c.hu) continue;
    const mine = b.act[d] || {};
    if ((mine.hu || 0) >= c.hu) continue;
    b.act[d] = { ...mine, st: c.st, ae: c.ae, hs: c.hs, ha: c.ha, hu: c.hu, src: c.src, w: (mine.w || []).filter((w) => !w.h).concat((c.w || []).filter((w) => w.h)) };
  }
  b.hu = Math.max(b.hu || 0, cur.hu || 0);
  return b;
}

/* ---------- router ---------- */
export default async (req) => {
  try {
    const url = new URL(req.url);
    const parts = url.pathname.replace(/^\/api\/?/, "").split("/").filter(Boolean).map(decodeURIComponent);
    const m = req.method;
    if (parts[0] === "health" && m === "POST" && parts.length === 1) {
      const auth = req.headers.get("authorization") || "";
      const code = (auth.match(/^Bearer\s+(\S+)/i) || [])[1] || req.headers.get("x-sync-code") || url.searchParams.get("code") || "";
      const name = /^[A-Za-z0-9_-]{16,64}$/.test(code) ? await users().get("hc:" + codeHash(code), { type: "json" }) : null;
      const who = name ? await getUser(name.u) : null;
      if (!who || who.disabled || who.hsc !== codeHash(code)) return fail(401, "Unknown sync code");
      const day = iso(new Date());
      if (who.hDay !== day) { who.hDay = day; who.hCount = 0; }
      if (++who.hCount > 300) return fail(429, "Too many syncs today");
      let b; try { b = await readBody(req, 3_000_000); } catch (e) { return fail(e.status || 400, e.message); }
      const days = parseHealth(b || {}, String(b && b.timezone || url.searchParams.get("tz") || TZ));
      const n = await saveHealth(who.username, days);
      who.hLast = Date.now(); await putUser(who);
      return json({ ok: true, days: n });
    }
    if (m !== "GET" && req.headers.get("x-requested-with") !== "replab") return fail(403, "Missing request header");

    if (parts[0] === "login" && m === "POST") {
      if (secret().length < 16) return fail(500, "Server not set up: add SESSION_SECRET (16+ characters) in Netlify, then redeploy.");
      const b = await readBody(req);
      const name = String(b.username || "").trim().toLowerCase(), pw = String(b.password || "");
      let u = UNAME.test(name) ? await getUser(name) : null;
      const adminName = (process.env.ADMIN_USERNAME || "").trim().toLowerCase();
      if (!u && adminName && name === adminName && process.env.ADMIN_PASSWORD && safeEq(pw, process.env.ADMIN_PASSWORD)) {
        u = { username: name, role: "admin", ...newCreds(pw), created: Date.now(), tv: 1 };
        await putUser(u);
      }
      if (!u || u.disabled) { hashPw(pw, "timing-pad"); return fail(401, "Wrong username or password"); }
      if (u.lockUntil && u.lockUntil > Date.now()) return fail(429, "Too many attempts. Try again in 15 minutes.");
      if (!checkPw(u, pw)) {
        u.fails = (u.fails || 0) + 1;
        if (u.fails >= 8) { u.lockUntil = Date.now() + 15 * 60e3; u.fails = 0; }
        await putUser(u);
        return fail(401, "Wrong username or password");
      }
      u.fails = 0; u.lockUntil = 0; u.lastSeen = Date.now(); await putUser(u);
      return json({ user: pub(u), features: features() }, 200, { "set-cookie": sessionCookie(req, issue(u)) });
    }
    if (parts[0] === "logout") return json({ ok: true }, 200, { "set-cookie": sessionCookie(req, "") });

    if (parts[0] === "gdrive" && parts[1] === "callback" && m === "GET") {
      const back = (msg) => new Response(null, { status: 302, headers: { location: "/#admin", "set-cookie": `rl_flash=${encodeURIComponent(msg)}; Path=/; Max-Age=60; SameSite=Lax` } });
      const st = verify(url.searchParams.get("state"));
      const who = st && st.purpose === "gdrive" ? await getUser(st.u) : null;
      if (!who || who.role !== "admin" || who.tv !== st.tv) return back("Google Drive connection expired. Try again.");
      if (url.searchParams.get("error")) return back("Google Drive wasn't connected.");
      try { await BK.exchangeCode(url.origin, String(url.searchParams.get("code") || "")); return back("Google Drive connected."); }
      catch (e) { console.error("gdrive", e.message); return back("Google Drive connection failed: " + e.message); }
    }

    const u = await auth(req);
    if (!u) return fail(401, "Please log in");

    if (parts[0] === "me" && m === "GET") return json({ user: pub(u), features: features() });

    if (parts[0] === "password" && m === "POST") {
      const b = await readBody(req);
      if (!checkPw(u, String(b.current || ""))) return fail(400, "Current password is wrong");
      const next = String(b.next || "");
      if (next.length < 8) return fail(400, "Use at least 8 characters");
      Object.assign(u, newCreds(next)); u.tv = (u.tv || 1) + 1; await putUser(u);
      return json({ ok: true }, 200, { "set-cookie": sessionCookie(req, issue(u)) });
    }

    if (parts[0] === "health-code") {
      if (m === "GET") return json({ has: !!u.hsc, last: u.hLast || 0 });
      if (m === "POST" || m === "DELETE") {
        if (u.hsc) await users().delete("hc:" + u.hsc);
        if (m === "DELETE") { u.hsc = null; await putUser(u); return json({ ok: true }); }
        const code = crypto.randomBytes(18).toString("base64url");
        u.hsc = codeHash(code); await users().setJSON("hc:" + u.hsc, { u: u.username }); await putUser(u);
        return json({ code, url: `${url.origin}/api/health?code=${code}` });
      }
    }
    if (parts[0] === "push") {
      if (parts[1] === "key" && m === "GET") return json({ key: (await getVapid()).pub });
      const rec = (await pushStore().get(u.username, { type: "json" })) || { subs: [], rem: {} };
      if (parts[1] === "sub" && m === "GET") return json({ rem: rec.rem || {}, days: rec.days || [], devices: (rec.subs || []).length });
      if (parts[1] === "sub" && (m === "POST" || m === "DELETE")) {
        const b = await readBody(req, 20_000) || {};
        const ep = b.sub && b.sub.endpoint;
        rec.subs = (rec.subs || []).filter((s) => s.endpoint !== ep);
        if (m === "POST") {
          if (b.sub) { if (!validSub(b.sub)) return fail(400, "Bad subscription"); rec.subs.push({ endpoint: b.sub.endpoint, keys: { p256dh: b.sub.keys.p256dh, auth: b.sub.keys.auth } }); rec.subs = rec.subs.slice(-5); }
          if (b.rem && typeof b.rem === "object") {
            const r = {};
            for (const k of ["log", "weigh", "workout", "checkin"]) if (/^\d{2}:\d{2}$/.test(b.rem[k] || "")) r[k] = b.rem[k];
            if (b.rem.water) r.water = true;
            rec.rem = r;
          }
          if (Array.isArray(b.days)) rec.days = b.days.filter((d) => /^(Mon|Tue|Wed|Thu|Fri|Sat|Sun)$/.test(d));
          if (typeof b.ckDay === "string" && /^(Mon|Tue|Wed|Thu|Fri|Sat|Sun)$/.test(b.ckDay)) rec.ckDay = b.ckDay;
          if (typeof b.tz === "string" && b.tz.length < 60) rec.tz = b.tz;
        }
        await pushStore().setJSON(u.username, rec);
        return json({ ok: true, devices: rec.subs.length });
      }
      if (parts[1] === "test" && m === "POST") {
        const n = await pushUser(u.username, { title: "Rep Lab reminders are on", body: "This is how your reminders will look.", url: "/#more", tag: "rl-test" });
        return n ? json({ ok: true, sent: n }) : fail(400, "No device is set up for notifications yet");
      }
    }
    if (parts[0] === "data") {
      if (m === "GET" && parts.length === 1) return json({ docs: await userDocs(u.username), epoch: await getEpoch() });
      if (m === "PUT" && parts.length === 2 && DOCKEY.test(parts[1])) {
        if (num(req.headers.get("x-epoch")) !== (await getEpoch())) return json({ reset: true }, 409);
        const b = await readBody(req, 400_000);
        if (!b || typeof b !== "object" || typeof b.u !== "number") return fail(400, "Bad document");
        const key = `${u.username}/${parts[1]}`;
        const cur = await data().get(key, { type: "json" });
        if (cur && (cur.u || 0) > b.u) return json({ conflict: true, doc: cur }, 409);
        await data().setJSON(key, parts[1].startsWith("log-") ? mergeHealthInto(b, cur) : b);
        return json({ ok: true });
      }
    }

    if (parts[0] === "shopfoods" && m === "GET") {
      const q = String(url.searchParams.get("q") || "").slice(0, 80);
      return json({ foods: await SHOPLIB.searchShops(q) });
    }
    if (parts[0] === "food") {
      if (m === "GET" && /^\d{6,14}$/.test(parts[1] || "")) return json(await lookup(parts[1]));
      if (m === "POST") {
        const f = cleanFood(await readBody(req), u.username);
        if (!/^\d{6,14}$/.test(f.bc) || !f.n || !(f.k >= 0)) return fail(400, "Need a barcode, name and calories");
        const cur = await products().get(f.bc, { type: "json" });
        if (cur && cur.src === "off" && cur.k != null) return json({ ok: true, kept: "off" });
        await products().setJSON(f.bc, f);
        return json({ ok: true });
      }
    }

    if (parts[0] === "ai" && m === "POST") return askClaude(u, await readBody(req));

    if (parts[0] === "admin") {
      if (u.role !== "admin") return fail(403, "Admins only");
      if (parts[1] === "shops") {
        if (m === "GET") return json({ shops: SHOPLIB.SHOPS.map(({ key, name }) => ({ key, name })), state: await SHOPLIB.getState() });
        const b = (await readBody(req, 2000)) || {};
        try {
          if (parts[2] === "import") return json(await SHOPLIB.importPage(String(b.shop || ""), parseOFF, products));
          if (parts[2] === "index") return json({ indexed: await SHOPLIB.buildIndex() });
          if (parts[2] === "reset") { await SHOPLIB.resetShop(b.shop ? String(b.shop) : ""); return json({ ok: true }); }
        } catch (e) { return fail(e.status || 500, e.message || "Import failed"); }
      }
      if (parts[1] === "backups") {
        const act = parts[2] || "";
        if (m === "GET" && !act) {
          const d = await BK.getDrive();
          const out = { configured: BK.driveConfigured(), connected: !!(d && d.refresh && !d.broken), broken: !!(d && d.broken), last: d && d.last, undo: await BK.hasUndo(), files: [] };
          if (out.configured && out.connected) { try { out.files = await BK.listBackups(); } catch (e) { out.error = e.message; } }
          return json(out);
        }
        if (m === "GET" && act === "download") {
          const snap = await BK.snapshot();
          return new Response(JSON.stringify(snap), { headers: { "content-type": "application/json", "cache-control": "no-store", "content-disposition": `attachment; filename="replab-backup-${snap.at.slice(0, 10)}.json"` } });
        }
        if (m === "POST" && act === "connect") {
          if (!BK.driveConfigured()) return fail(400, "Add GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET in Netlify first.");
          return json({ url: BK.authUrl(url.origin, sign({ u: u.username, tv: u.tv, purpose: "gdrive", exp: Date.now() + 10 * 60e3 })) });
        }
        if (m === "POST" && act === "disconnect") { await BK.disconnectDrive(); return json({ ok: true }); }
        if (m === "POST" && act === "run") {
          try { return json(await BK.backupToDrive("manual")); } catch (e) { await BK.recordFailure(e, "manual"); return fail(502, e.message); }
        }
        if (m === "POST" && act === "restore") {
          const b = await readBody(req);
          let snap; try { snap = await BK.downloadBackup(String(b.id || "")); } catch (e) { return fail(502, e.message); }
          return json(await BK.restore(snap, u.username));
        }
        if (m === "POST" && act === "import") return json(await BK.restore(await readBody(req, 5_500_000), u.username));
        if (m === "POST" && act === "undo") return json(await BK.undoRestore(u.username));
      }
      if (parts[1] === "settings" && m === "GET") {
        const days = []; for (let i = 0; i < 7; i++) { const d = new Date(); d.setDate(d.getDate() - i); days.push(iso(d)); }
        const usage = await Promise.all(days.map(async (d) => ({ d, ...((await settings().get("usage-" + d, { type: "json" })) || { ai: 0, cached: 0 }) })));
        return json({ config: await getCfg(), usage, provider: hasGemini() ? (process.env.GEMINI_API_KEY && !process.env.GOOGLE_GEMINI_BASE_URL ? "Gemini (your key)" : "Gemini") : hasClaude() ? "Claude" : "none" });
      }
      if (parts[1] === "settings" && m === "PUT") {
        const b = await readBody(req);
        const n = (v, max) => Math.max(0, Math.min(max, Math.round(num(v))));
        const cfg = { ...(await getCfg()), userDaily: n(b.userDaily, 10000), siteDaily: n(b.siteDaily, 100000) };
        await settings().setJSON("config", cfg);
        return json({ config: cfg });
      }
      if (parts[1] === "users" && parts.length === 2 && m === "GET") {
        const { blobs } = await users().list({ prefix: "u:" }); // "hc:" keys are sync-code lookups, not users
        const list = (await Promise.all(blobs.map((b) => users().get(b.key, { type: "json" })))).filter(Boolean);
        return json({ users: await Promise.all(list.map(userStats)) });
      }
      if (parts[1] === "users" && parts.length === 2 && m === "POST") {
        const b = await readBody(req);
        const name = String(b.username || "").trim().toLowerCase(), pw = String(b.password || "");
        if (!UNAME.test(name)) return fail(400, "Username: 3–32 characters, letters, numbers, . _ -");
        if (pw.length < 8) return fail(400, "Password: at least 8 characters");
        if (await getUser(name)) return fail(409, "That username is taken");
        await putUser({ username: name, role: b.role === "admin" ? "admin" : "user", ...newCreds(pw), created: Date.now(), tv: 1, createdBy: u.username });
        return json({ ok: true });
      }
      const target = parts[1] === "users" && parts[2] ? await getUser(parts[2].toLowerCase()) : null;
      if (parts[1] === "users" && parts[2] && !target) return fail(404, "No such user");
      if (target && parts[3] === "data" && m === "GET") return json({ docs: await userDocs(target.username) });
      if (target && parts.length === 3 && m === "PATCH") {
        const b = await readBody(req);
        const self = target.username === u.username;
        if (b.password != null) { if (String(b.password).length < 8) return fail(400, "Password: at least 8 characters"); Object.assign(target, newCreds(String(b.password))); target.tv = (target.tv || 1) + 1; target.fails = 0; target.lockUntil = 0; }
        if (b.disabled != null) { if (self) return fail(400, "You can't disable yourself"); target.disabled = !!b.disabled; target.tv = (target.tv || 1) + 1; }
        if (b.role != null) { if (self) return fail(400, "You can't change your own role"); target.role = b.role === "admin" ? "admin" : "user"; }
        await putUser(target);
        return json({ ok: true });
      }
      if (target && parts.length === 3 && m === "DELETE") {
        if (target.username === u.username) return fail(400, "You can't delete yourself");
        await deleteUserDocs(target.username);
        await users().delete("u:" + target.username);
        return json({ ok: true });
      }
    }
    return fail(404, "Not found");
  } catch (e) {
    console.error(e);
    return fail(e.status || 500, e.status ? e.message : "Server error");
  }
};

export const config = { path: "/api/*" };
