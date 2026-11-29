// Sends reminder notifications. Runs every 30 minutes; each reminder fires once a day
// in the first run at or after the time the user picked, in their own time zone.
import { getStore } from "@netlify/blobs";
import { pushStore, pushUser } from "../lib/push.mjs";

const data = () => getStore({ name: "replab-data", consistency: "strong" });

function localNow(tz) {
  const p = Object.fromEntries(new Intl.DateTimeFormat("en-GB", {
    timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", weekday: "short", hourCycle: "h23",
  }).formatToParts(new Date()).map((x) => [x.type, x.value]));
  return { date: `${p.year}-${p.month}-${p.day}`, mins: +p.hour * 60 + +p.minute, wd: p.weekday };
}
const toMins = (t) => { const m = /^(\d{1,2}):(\d{2})$/.exec(t || ""); return m ? +m[1] * 60 + +m[2] : -1; };

const MSG = {
  log: { title: "Log today’s food", body: "Takes a minute. Keeping the diary up to date makes your weekly check-in accurate.", url: "/#today" },
  weigh: { title: "Morning weigh-in", body: "Step on the scale before breakfast and log it.", url: "/#history" },
  workout: { title: "Workout day", body: "Your next session is ready. Even a shortened one counts.", url: "/#workout" },
  water: { title: "Drink some water", body: "Tap + on the water card when you’ve had a glass.", url: "/#today" },
  checkin: { title: "Weekly check-in", body: "Your weekly check-in is ready. See how the week went.", url: "/#today" },
};

export async function runReminders() {
  const { blobs } = await pushStore().list();
  let sent = 0;
  for (const { key } of blobs) {
    const rec = await pushStore().get(key, { type: "json" });
    if (!rec || !rec.subs || !rec.subs.length || !rec.rem) continue;
    let tz = "Europe/London";
    try { if (rec.tz) { new Intl.DateTimeFormat("en-GB", { timeZone: rec.tz }); tz = rec.tz; } } catch {}
    const now = localNow(tz);
    rec.sent = rec.sent && rec.sent.date === now.date ? rec.sent : { date: now.date };
    let changed = false, logDoc;
    const due = [];
    for (const [k, v] of Object.entries(rec.rem)) {
      if (!MSG[k] || !v || rec.sent[k]) continue;
      if (k === "water") {
        // every 2 hours between 09:00 and 19:00
        const slot = Math.floor(now.mins / 120);
        if (now.mins < 540 || now.mins > 1140 || rec.sent["water" + slot]) continue;
        rec.sent["water" + slot] = 1; changed = true; due.push(k); continue;
      }
      if (k === "workout" && Array.isArray(rec.days) && rec.days.length && !rec.days.includes(now.wd)) continue;
      if (k === "checkin" && now.wd !== (rec.ckDay || "Mon")) continue;
      const t = toMins(v);
      if (t < 0 || now.mins < t || now.mins > t + 120) continue;
      if (k === "log") {
        logDoc = logDoc || (await data().get(`${key}/log-${now.date.slice(0, 7)}`, { type: "json" })) || {};
        const n = ((logDoc.days || {})[now.date] || []).length;
        if (n >= 3) { rec.sent[k] = 1; changed = true; continue; } // already logging well today
      }
      rec.sent[k] = 1; changed = true; due.push(k);
    }
    for (const k of due) sent += await pushUser(key, { ...MSG[k], tag: "rl-" + k });
    if (changed) {
      const fresh = (await pushStore().get(key, { type: "json" })) || rec;
      fresh.sent = rec.sent;
      await pushStore().setJSON(key, fresh);
    }
  }
  return sent;
}

export default async () => {
  try { const n = await runReminders(); if (n) console.log("Reminders sent:", n); }
  catch (e) { console.error("Reminders failed", e && e.message); }
};

export const config = { schedule: "*/30 * * * *" };
