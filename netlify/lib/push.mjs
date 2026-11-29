// Web Push (RFC 8030 / 8291 / 8292) using only Node's built-in crypto, so no extra packages.
// VAPID keys are generated on first use and kept in the replab-settings store.
import crypto from "node:crypto";
import { getStore } from "@netlify/blobs";

export const pushStore = () => getStore({ name: "replab-push", consistency: "strong" });
const settings = () => getStore({ name: "replab-settings", consistency: "strong" });
const b64u = (b) => Buffer.from(b).toString("base64url");

export async function getVapid() {
  let v = await settings().get("vapid", { type: "json" });
  if (v && v.pub && v.priv) return v;
  const ecdh = crypto.createECDH("prime256v1");
  ecdh.generateKeys();
  v = { pub: b64u(ecdh.getPublicKey()), priv: b64u(ecdh.getPrivateKey()), created: Date.now() };
  await settings().setJSON("vapid", v);
  return v;
}

function privKeyObject(v) {
  const pub = Buffer.from(v.pub, "base64url");
  return crypto.createPrivateKey({
    key: { kty: "EC", crv: "P-256", d: v.priv, x: b64u(pub.subarray(1, 33)), y: b64u(pub.subarray(33, 65)) },
    format: "jwk",
  });
}

function vapidHeader(endpoint, v, subject) {
  const aud = new URL(endpoint).origin;
  const head = b64u(JSON.stringify({ typ: "JWT", alg: "ES256" }));
  const body = b64u(JSON.stringify({ aud, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub: subject }));
  const sig = crypto.sign("sha256", Buffer.from(`${head}.${body}`), { key: privKeyObject(v), dsaEncoding: "ieee-p1363" });
  return `vapid t=${head}.${body}.${b64u(sig)}, k=${v.pub}`;
}

const hkdf = (salt, ikm, info, len) => Buffer.from(crypto.hkdfSync("sha256", ikm, salt, info, len));

// aes128gcm content encoding (RFC 8291)
export function encrypt(sub, payload) {
  const uaPub = Buffer.from(sub.keys.p256dh, "base64url");
  const auth = Buffer.from(sub.keys.auth, "base64url");
  const ecdh = crypto.createECDH("prime256v1");
  const asPub = ecdh.generateKeys();
  const secret = ecdh.computeSecret(uaPub);
  const ikm = hkdf(auth, secret, Buffer.concat([Buffer.from("WebPush: info\0"), uaPub, asPub]), 32);
  const salt = crypto.randomBytes(16);
  const cek = hkdf(salt, ikm, Buffer.from("Content-Encoding: aes128gcm\0"), 16);
  const nonce = hkdf(salt, ikm, Buffer.from("Content-Encoding: nonce\0"), 12);
  const c = crypto.createCipheriv("aes-128-gcm", cek, nonce);
  const body = Buffer.concat([c.update(Buffer.concat([Buffer.from(payload), Buffer.from([2])])), c.final(), c.getAuthTag()]);
  const header = Buffer.alloc(21);
  salt.copy(header, 0);
  header.writeUInt32BE(4096, 16);
  header[20] = asPub.length;
  return Buffer.concat([header, asPub, body]);
}

export function validSub(s) {
  try {
    const u = new URL(s.endpoint);
    return u.protocol === "https:" && s.endpoint.length < 1000 &&
      Buffer.from(s.keys.p256dh, "base64url").length === 65 && Buffer.from(s.keys.auth, "base64url").length >= 16;
  } catch { return false; }
}

// Returns "ok", "gone" (remove the subscription) or "error".
export async function sendPush(sub, msg, v) {
  v = v || (await getVapid());
  const subject = "mailto:" + (process.env.PUSH_CONTACT || "sarsfielda@outlook.com");
  try {
    const r = await fetch(sub.endpoint, {
      method: "POST",
      headers: {
        authorization: vapidHeader(sub.endpoint, v, subject),
        "content-encoding": "aes128gcm",
        "content-type": "application/octet-stream",
        ttl: "3600",
        urgency: "normal",
      },
      body: encrypt(sub, JSON.stringify(msg)),
    });
    if (r.status === 404 || r.status === 410) return "gone";
    return r.ok ? "ok" : "error";
  } catch { return "error"; }
}

// Sends to every device a user has subscribed; prunes dead ones. Returns how many got it.
export async function pushUser(username, msg) {
  const rec = await pushStore().get(username, { type: "json" });
  if (!rec || !rec.subs || !rec.subs.length) return 0;
  const v = await getVapid();
  let n = 0;
  const keep = [];
  for (const s of rec.subs) {
    const r = await sendPush(s, msg, v);
    if (r !== "gone") keep.push(s);
    if (r === "ok") n++;
  }
  if (keep.length !== rec.subs.length) { rec.subs = keep; await pushStore().setJSON(username, rec); }
  return n;
}
