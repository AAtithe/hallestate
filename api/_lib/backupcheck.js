// Checks that the latest nightly backup can actually be restored.
//
// A backup nobody has opened is a hope, not a backup. This fetches the newest
// file from Vercel Blob with the same helpers the restore uses (backup.js),
// decrypts it with BACKUP_KEY, checks it has the shape store.restore accepts,
// counts the records in each collection and compares them with the live
// database. The result is kept at doc health:backupcheck for the Data health
// page and the weekly digest:
//
//   { at, ok, configured, backup: { pathname, uploadedAt, takenAt, ageDays },
//     counts: { backup, live }, differences: [{ collection, backup, live, diff }],
//     problems: ["text"] }
//
// Nothing is written to the live database apart from that one result. Without
// BLOB_READ_WRITE_TOKEN and BACKUP_KEY it reports "not set up" and stores
// nothing.

const DOC_KEY = "health:backupcheck";
// A nightly backup older than this means the cron has stopped.
const STALE_DAYS = 2.5;
// Records added or removed since the backup was taken are expected; a
// shortfall bigger than this in one collection is not.
const SHORT_MIN = 5;
const SHORT_SHARE = 0.1;

function deps(given) {
  const backup = require("./backup");
  const S = require("./store");
  return {
    backup: (given && given.backup) || backup,
    store: (given && given.store) || S.store,
    counts: S.counts,
    checkSnapshot: S.checkSnapshot,
  };
}

function isConfigured(given) {
  return Boolean(deps(given).backup.isBlobConfigured());
}

function missing() {
  return [
    !process.env.BLOB_READ_WRITE_TOKEN && "BLOB_READ_WRITE_TOKEN",
    !(process.env.BACKUP_KEY && process.env.BACKUP_KEY.length >= 16) && "BACKUP_KEY",
  ].filter(Boolean);
}

// Nightly files are backups/estate-YYYY-MM-DD.json; safety copies taken before
// a restore carry a suffix. Prefer the newest nightly, else the newest of all.
function pickLatest(list) {
  const sorted = (list || []).slice().sort((a, b) => String(b.uploadedAt).localeCompare(String(a.uploadedAt)));
  return sorted.find((b) => /^backups\/estate-\d{4}-\d{2}-\d{2}\.json$/.test(b.pathname)) || sorted[0] || null;
}

// Compares per-collection counts. Pure, for the tests.
function compare(backupCounts, liveCounts) {
  const b = (backupCounts && backupCounts.collections) || {};
  const l = (liveCounts && liveCounts.collections) || {};
  const differences = [];
  const problems = [];
  for (const col of [...new Set([...Object.keys(b), ...Object.keys(l)])].sort()) {
    const nb = b[col] || 0;
    const nl = l[col] || 0;
    if (nb === nl) continue;
    differences.push({ collection: col, backup: nb, live: nl, diff: nl - nb });
    const short = nl - nb;
    if (short > Math.max(SHORT_MIN, Math.ceil(nl * SHORT_SHARE))) {
      problems.push(nb ? `${col}: the backup holds ${nb} records, the database ${nl}.` : `${col}: not in the backup at all, the database holds ${nl}.`);
    }
  }
  if ((liveCounts && liveCounts.records) > 0 && !(backupCounts && backupCounts.records)) problems.unshift("The backup holds no records.");
  return { differences, problems };
}

async function verify(opts = {}) {
  const d = deps(opts);
  const now = opts.now || new Date();
  if (!d.backup.isBlobConfigured()) {
    return { at: now.toISOString(), ok: false, configured: false, missing: missing(), problems: ["Backups are not set up, so there is nothing to check."] };
  }
  const result = { at: now.toISOString(), ok: false, configured: true, backup: null, counts: null, differences: [], problems: [] };
  try {
    const latest = pickLatest(await d.backup.listBackups());
    if (!latest) {
      result.problems.push("There are no backups in Blob yet.");
    } else {
      const ageDays = Math.round(((now.getTime() - new Date(latest.uploadedAt).getTime()) / 86400000) * 10) / 10;
      result.backup = { pathname: latest.pathname, uploadedAt: latest.uploadedAt, size: latest.size, ageDays };
      // loadFromBlob decrypts with BACKUP_KEY, exactly as a restore would.
      const snap = await d.backup.loadFromBlob(latest.pathname);
      d.checkSnapshot(snap);
      result.backup.takenAt = snap.takenAt || null;
      const live = d.counts(await d.store.dump());
      const inBackup = d.counts(snap);
      result.counts = { backup: inBackup, live };
      const cmp = compare(inBackup, live);
      result.differences = cmp.differences;
      result.problems.push(...cmp.problems);
      if (ageDays > STALE_DAYS) result.problems.push(`The latest backup is ${ageDays} days old. The nightly backup may have stopped.`);
    }
  } catch (err) {
    // The message never carries the key; backup.js says only what failed.
    result.problems.push(`The backup could not be opened: ${String(err.message || err).slice(0, 200)}`);
  }
  result.ok = result.problems.length === 0;
  await d.store.setDoc(DOC_KEY, result);
  return result;
}

async function latest(given) {
  return (await deps(given).store.getDoc(DOC_KEY)) || null;
}

module.exports = { DOC_KEY, STALE_DAYS, isConfigured, missing, pickLatest, compare, verify, latest };
