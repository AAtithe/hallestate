// Halecat bookings held in the estate backend, as the public calendar needs
// them: dates only.

const { store, isStoreConfigured } = require("./store");
const { bookedRanges } = require("./records");

// Confirmed stays from `from` on; [] with no database; null if it can't be read.
async function confirmedRanges(from) {
  if (!isStoreConfigured()) return [];
  try {
    return bookedRanges(await store.list("bookings"), from);
  } catch (err) {
    console.error("Backend bookings could not be read", err);
    return null;
  }
}

module.exports = { confirmedRanges };
