// Two-step sign-in codes (TOTP, RFC 6238): the six-digit codes that
// Microsoft Authenticator or Google Authenticator show. SHA-1, 30 second
// steps, six digits, which is what every authenticator app expects by default.
// Node's crypto only, no library.

const crypto = require("crypto");

const STEP_SECONDS = 30;
const DIGITS = 6;
const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

function base32Encode(buf) {
  let bits = 0;
  let value = 0;
  let out = "";
  for (const byte of buf) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += ALPHABET[(value << (5 - bits)) & 31];
  return out;
}

function base32Decode(text) {
  const clean = String(text || "").toUpperCase().replace(/[\s=-]/g, "");
  let bits = 0;
  let value = 0;
  const out = [];
  for (const ch of clean) {
    const i = ALPHABET.indexOf(ch);
    if (i === -1) throw new Error("Not a base32 key.");
    value = (value << 5) | i;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

// 20 random bytes, the length RFC 4226 recommends for SHA-1.
function newSecret() {
  return base32Encode(crypto.randomBytes(20));
}

// HOTP (RFC 4226) for one counter value.
function hotp(key, counter, digits = DIGITS, algorithm = "sha1") {
  const msg = Buffer.alloc(8);
  msg.writeBigUInt64BE(BigInt(counter));
  const mac = crypto.createHmac(algorithm, key).update(msg).digest();
  const offset = mac[mac.length - 1] & 15;
  const bin = ((mac[offset] & 0x7f) << 24) | (mac[offset + 1] << 16) | (mac[offset + 2] << 8) | mac[offset + 3];
  return String(bin % 10 ** digits).padStart(digits, "0");
}

function stepAt(ms = Date.now()) {
  return Math.floor(ms / 1000 / STEP_SECONDS);
}

// The code for a base32 secret at a time (ms).
function codeAt(secret, ms = Date.now(), digits = DIGITS) {
  return hotp(base32Decode(secret), stepAt(ms), digits);
}

// Checks a code against the step before, now and after (clocks on phones
// drift). Returns the matching step so the caller can refuse it a second time,
// or null.
function verify(secret, code, ms = Date.now()) {
  const given = String(code || "").replace(/\s/g, "");
  if (!/^\d{6}$/.test(given)) return null;
  const key = base32Decode(secret);
  const now = stepAt(ms);
  for (const step of [now - 1, now, now + 1]) {
    const want = hotp(key, step);
    if (crypto.timingSafeEqual(Buffer.from(want), Buffer.from(given))) return step;
  }
  return null;
}

// What an authenticator app reads, as text (we draw no QR code).
function otpauthUri(secret, account, issuer = "Witherslack Hall Estate") {
  const label = encodeURIComponent(`${issuer}:${account}`);
  return `otpauth://totp/${label}?secret=${secret}&issuer=${encodeURIComponent(issuer)}&algorithm=SHA1&digits=${DIGITS}&period=${STEP_SECONDS}`;
}

// "ABCD EFGH IJKL ..." for typing in by hand.
function groupSecret(secret) {
  return String(secret).replace(/(.{4})/g, "$1 ").trim();
}

module.exports = { base32Encode, base32Decode, newSecret, hotp, codeAt, verify, stepAt, otpauthUri, groupSecret, STEP_SECONDS };
