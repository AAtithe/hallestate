#!/usr/bin/env node
// Makes the owner's password hash for ESTATE_OWNER_PASSWORD_HASH, and a fresh
// session secret for ESTATE_SESSION_SECRET.
//
//   npm run hash-password
//
// Type the password when asked; it is not shown or stored anywhere.

const crypto = require("crypto");
const readline = require("readline");
const { hashPassword } = require("../api/_lib/auth");

function ask(question) {
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true });
    rl._writeToOutput = (s) => rl.output.write(s.startsWith(question) ? s : "");
    rl.question(question, (answer) => {
      rl.close();
      process.stdout.write("\n");
      resolve(answer);
    });
  });
}

(async () => {
  const pw = process.env.PASSWORD || (await ask("Owner password (10 or more characters): "));
  if (pw.length < 10) {
    console.error("Use at least 10 characters.");
    process.exit(1);
  }
  console.log("\nESTATE_OWNER_PASSWORD_HASH=" + hashPassword(pw));
  console.log("ESTATE_SESSION_SECRET=" + crypto.randomBytes(32).toString("base64url"));
  console.log("\nPaste both into Vercel, Project, Settings, Environment Variables.");
})();
