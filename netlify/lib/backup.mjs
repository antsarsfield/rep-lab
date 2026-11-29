// Backups of every user's data to the admin's Google Drive.
// Google access: OAuth (drive.file scope, so the app only sees files it created).
// Needs GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET in Netlify environment variables.
import { getStore } from "@netlify/blobs";

const st = (name) => getStore({ name, consistency: "strong" });
const STORES = ["replab-users", "replab-data", "replab-products"];
const KEEP = 2; // backup files kept in Drive; the oldest is overwritten
const FOLDER = "Rep Lab backups";

export const gconf = () => ({ id: process.env.GOOGLE_CLIENT_ID || "", secret: process.env.GOOGLE_CLIENT_SECRET || "" });
export const driveConfigured = () => !!(gconf().id && gconf().secret);
export const getDrive = async () => (await st("replab-settings").get("gdrive", { type: "json" })) || null;
const setDrive = (v) => st("replab-settings").setJSON("gdrive", v);
export const disconnectDrive = () => st("replab-settings").delete("gdrive");
const redirectUri = (origin) => origin + "/api/gdrive/callback";

export function authUrl(origin, state) {
  const p = new URLSearchParams({
    client_id: gconf().id, redirect_uri: redirectUri(origin), response_type: "code",
    scope: "https://www.googleapis.com/auth/drive.file", access_type: "offline", prompt: "consent", state,
  });
  return "https://accounts.google.com/o/oauth2/v2/auth?" + p;
}

export async function exchangeCode(origin, code) {
  const r = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ code, client_id: gconf().id, client_secret: gconf().secret, redirect_uri: redirectUri(origin), grant_type: "authorization_code" }),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || !j.refresh_token) throw new Error(j.error_description || j.error || "Google didn't return access");
  const prev = (await getDrive()) || {};
  await setDrive({ refresh: j.refresh_token, connectedAt: Date.now(), folderId: prev.folderId || null, last: prev.last || null });
}

async function accessToken() {
  const d = await getDrive();
  if (!d || !d.refresh) throw new Error("Google Drive isn't connected.");
  const r = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ refresh_token: d.refresh, client_id: gconf().id, client_secret: gconf().secret, grant_type: "refresh_token" }),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) {
    if (j.error === "invalid_grant") await setDrive({ ...d, broken: true });
    throw new Error("Google Drive access has expired. Reconnect it on the Admin page.");
  }
  return j.access_token;
}

async function g(path, tok, opt = {}) {
  const r = await fetch("https://www.googleapis.com" + path, { ...opt, headers: { authorization: "Bearer " + tok, ...(opt.headers || {}) } });
  if (!r.ok) throw new Error(`Google Drive error ${r.status}: ${(await r.text()).slice(0, 160)}`);
  return opt.raw ? r : r.json();
}

async function folderId(tok) {
  const d = await getDrive();
  if (d.folderId) {
    try { const f = await g(`/drive/v3/files/${d.folderId}?fields=id,trashed`, tok); if (!f.trashed) return d.folderId; } catch {}
  }
  const f = await g("/drive/v3/files?fields=id", tok, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ name: FOLDER, mimeType: "application/vnd.google-apps.folder" }),
  });
  await setDrive({ ...d, folderId: f.id });
  return f.id;
}

async function filesIn(tok, fid) {
  const q = encodeURIComponent(`'${fid}' in parents and trashed=false and mimeType='application/json'`);
  const r = await g(`/drive/v3/files?q=${q}&fields=files(id,name,modifiedTime,size)&orderBy=modifiedTime&pageSize=50`, tok);
  return r.files || []; // oldest first
}

export async function listBackups() {
  const tok = await accessToken();
  return (await filesIn(tok, await folderId(tok))).reverse(); // newest first
}

export async function snapshot() {
  const out = { format: "replab-backup", version: 1, at: new Date().toISOString(), stores: {} };
  for (const name of STORES) {
    const s = st(name);
    const { blobs } = await s.list();
    const o = {};
    await Promise.all(blobs.map(async (b) => { o[b.key] = await s.get(b.key, { type: "json" }); }));
    out.stores[name] = o;
  }
  const cfg = await st("replab-settings").get("config", { type: "json" });
  if (cfg) out.config = cfg;
  return out;
}

const summary = (snap) => ({
  at: snap.at,
  users: Object.keys(snap.stores["replab-users"] || {}).filter((k) => k.startsWith("u:")).length,
  docs: Object.keys(snap.stores["replab-data"] || {}).length,
});

export async function backupToDrive(trigger = "manual") {
  const tok = await accessToken();
  const fid = await folderId(tok);
  const snap = await snapshot();
  const name = `replab-backup-${snap.at.slice(0, 16).replace(":", "-")}.json`;
  const b = "replab" + Date.now();
  const multipart = (meta) =>
    `--${b}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(meta)}\r\n--${b}\r\nContent-Type: application/json\r\n\r\n${JSON.stringify(snap)}\r\n--${b}--`;
  const files = await filesIn(tok, fid);
  if (files.length >= KEEP) {
    const [oldest, ...rest] = files;
    await g(`/upload/drive/v3/files/${oldest.id}?uploadType=multipart&fields=id`, tok, {
      method: "PATCH", headers: { "content-type": `multipart/related; boundary=${b}` }, body: multipart({ name }),
    });
    // keep at most KEEP files: remove any extra older ones
    const extra = rest.slice(0, Math.max(0, rest.length - (KEEP - 1)));
    for (const f of extra) await g(`/drive/v3/files/${f.id}`, tok, { method: "DELETE", raw: true });
  } else {
    await g(`/upload/drive/v3/files?uploadType=multipart&fields=id`, tok, {
      method: "POST", headers: { "content-type": `multipart/related; boundary=${b}` },
      body: multipart({ name, parents: [fid], mimeType: "application/json" }),
    });
  }
  const last = { ...summary(snap), name, trigger, ok: true };
  await setDrive({ ...(await getDrive()), last });
  return last;
}

export async function recordFailure(err, trigger) {
  const d = await getDrive();
  if (d) await setDrive({ ...d, last: { at: new Date().toISOString(), ok: false, trigger, error: String(err && err.message || err).slice(0, 200) } });
}

export async function downloadBackup(id) {
  if (!/^[\w-]{10,}$/.test(id)) throw new Error("Bad file id");
  const tok = await accessToken();
  const r = await g(`/drive/v3/files/${id}?alt=media`, tok, { raw: true });
  return r.json();
}

export function validSnapshot(s) {
  return s && s.format === "replab-backup" && s.stores && typeof s.stores === "object" && s.stores["replab-users"] && s.stores["replab-data"];
}

// Replace all user data with a snapshot. The admin running it is never removed,
// and the state just before the restore is kept so it can be undone.
export async function restore(snap, keepUsername) {
  if (!validSnapshot(snap)) throw Object.assign(new Error("That isn't a Rep Lab backup file."), { status: 400 });
  await st("replab-settings").setJSON("pre-restore", await snapshot());
  for (const name of STORES) {
    const s = st(name);
    const want = snap.stores[name] || {};
    const keep = name === "replab-users" && keepUsername ? "u:" + keepUsername : null;
    const { blobs } = await s.list();
    await Promise.all(blobs.filter((b) => !(b.key in want) && b.key !== keep).map((b) => s.delete(b.key)));
    await Promise.all(Object.entries(want).filter(([k, v]) => v != null && k !== keep).map(([k, v]) => s.setJSON(k, v)));
  }
  if (snap.config) await st("replab-settings").setJSON("config", snap.config);
  await st("replab-settings").setJSON("epoch", { e: Date.now() }); // tells every device to drop its local copy
  return summary(snap);
}

export async function undoRestore(keepUsername) {
  const prev = await st("replab-settings").get("pre-restore", { type: "json" });
  if (!prev) throw Object.assign(new Error("There's no restore to undo."), { status: 400 });
  return restore(prev, keepUsername);
}
export const hasUndo = async () => !!(await st("replab-settings").get("pre-restore", { type: "json" }));
