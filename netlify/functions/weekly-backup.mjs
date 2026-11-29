// Weekly backup of all user data to the admin's Google Drive.
// Runs every Sunday at 03:00 UTC (03:00 UK time in winter, 04:00 in summer).
import { backupToDrive, getDrive, recordFailure, driveConfigured } from "../lib/backup.mjs";

export default async () => {
  const d = await getDrive();
  if (!driveConfigured() || !d || !d.refresh) { console.log("Backup skipped: Google Drive not connected"); return; }
  try {
    const r = await backupToDrive("weekly");
    console.log("Weekly backup saved", r.name, r.users, "users");
  } catch (e) {
    console.error("Weekly backup failed", e && e.message);
    await recordFailure(e, "weekly");
  }
};

export const config = { schedule: "0 3 * * 0" };
