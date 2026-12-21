#!/usr/bin/env node
// Puts an estate backup back into the database.
//
//   node scripts/restore.js backups/estate-2026-12-20.json --dry-run
//   node scripts/restore.js backups/estate-2026-12-20.json
//
// The file can be a nightly backup from Vercel Blob (encrypted: set BACKUP_KEY
// in the shell) or a download from the Backups screen (plain JSON). The
// database is whichever one the shell points at: KV_REST_API_URL and
// KV_REST_API_TOKEN for Redis, otherwise ESTATE_DATA_FILE or .data/estate.json.
// Everything in that database is replaced. --dry-run only reads the file and
// prints what it holds.

const fs = require("fs");
const backup = require("../api/_lib/backup");
const { store, isStoreConfigured, counts, checkSnapshot } = require("../api/_lib/store");

function print(label, c) {
  console.log(`${label}: ${c.records} records, ${c.docs} documents, ${c.logEntries} log entries`);
  for (const [col, n] of Object.entries(c.collections).sort()) console.log(`  ${col}: ${n}`);
}

async function main() {
  const args = process.argv.slice(2);
  const dry = args.includes("--dry-run");
  const file = args.find((a) => !a.startsWith("--"));
  if (!file) {
    console.error("Usage: node scripts/restore.js <backup.json> [--dry-run]");
    process.exit(2);
  }
  const snap = backup.open(JSON.parse(fs.readFileSync(file, "utf8")));
  checkSnapshot(snap);
  console.log(`Backup taken ${snap.takenAt || "at an unknown time"} from a ${snap.kind || "unknown"} database.`);
  print("It holds", counts(snap));
  if (dry) {
    console.log("Dry run: nothing was changed.");
    return;
  }
  if (!isStoreConfigured()) throw new Error("No database is configured in this shell.");
  console.log(`Replacing everything in the ${store.kind} database...`);
  print("Restored", await store.restore(snap));
}

main().catch((err) => {
  console.error(err.message);
  process.exit(1);
});
