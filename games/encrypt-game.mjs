#!/usr/bin/env node
/*
 * encrypt-game.mjs: locks a game behind a password.
 *
 *   node games/encrypt-game.mjs                 # asks for the password (hidden)
 *   GAME_PASSWORD=... node games/encrypt-game.mjs   # e.g. from a CI secret
 *
 * Reads   games/motion-pop/_src/game.html  (markup)
 *         games/motion-pop/_src/motion-pop.js  (code)
 * Writes  games/motion-pop/motion-pop.enc.json
 *
 * AES-256-GCM, key from the password by PBKDF2-SHA256 at 600,000 iterations
 * (OWASP's current figure for PBKDF2-HMAC-SHA256), fresh random salt and IV
 * every run. games/motion-pop/unlock.js reverses it in the browser.
 *
 * _src/ is not published: GitHub Pages runs Jekyll, which skips folders whose
 * names start with "_". Keep it that way, or the plain game is served too.
 */
import { readFile, writeFile } from "node:fs/promises";
import { webcrypto as crypto } from "node:crypto";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const ITERATIONS = 600000;
const here = dirname(fileURLToPath(import.meta.url));
const game = join(here, "motion-pop");
const SRC_HTML = join(game, "_src", "game.html");
const SRC_JS = join(game, "_src", "motion-pop.js");
const OUT = join(game, "motion-pop.enc.json");

function ask(prompt) {
  // Read a line from the terminal without echoing it.
  return new Promise((resolve, reject) => {
    const { stdin, stdout } = process;
    if (!stdin.isTTY) return reject(new Error("No terminal to ask on. Set GAME_PASSWORD instead."));
    stdout.write(prompt);
    stdin.setRawMode(true);
    stdin.resume();
    stdin.setEncoding("utf8");
    let text = "";
    function onData(ch) {
      for (const c of ch) {
        if (c === "\r" || c === "\n") {
          stdin.setRawMode(false); stdin.pause(); stdin.off("data", onData);
          stdout.write("\n");
          return resolve(text);
        }
        if (c === "\u0003") { stdout.write("\n"); process.exit(130); }
        if (c === "\u007f" || c === "\b") text = text.slice(0, -1);
        else text += c;
      }
    }
    stdin.on("data", onData);
  });
}

async function getPassword() {
  if (process.env.GAME_PASSWORD) return process.env.GAME_PASSWORD;
  const a = await ask("Password for the game: ");
  const b = await ask("Same password again: ");
  if (a !== b) throw new Error("The two passwords didn't match. Nothing was written.");
  return a;
}

const b64 = (bytes) => Buffer.from(bytes).toString("base64");

async function main() {
  const password = await getPassword();
  if (password.length < 8) throw new Error("Use at least 8 characters (a few random words is best). Nothing was written.");
  if (password.length < 12) console.warn("Note: under 12 characters is guessable offline by anyone who downloads the file. A few random words is stronger.");

  const html = (await readFile(SRC_HTML, "utf8")).replace(/^<!--[\s\S]*?-->\s*/, "");
  const js = await readFile(SRC_JS, "utf8");
  const plain = new TextEncoder().encode(JSON.stringify({ html, js }));

  const salt = crypto.getRandomValues(new Uint8Array(16));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const base = await crypto.subtle.importKey("raw", new TextEncoder().encode(password), "PBKDF2", false, ["deriveKey"]);
  const key = await crypto.subtle.deriveKey(
    { name: "PBKDF2", hash: "SHA-256", salt, iterations: ITERATIONS },
    base, { name: "AES-GCM", length: 256 }, false, ["encrypt"]);
  const ciphertext = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, plain));

  const bundle = { v: 1, kdf: "PBKDF2-SHA256", iterations: ITERATIONS, cipher: "AES-256-GCM", salt: b64(salt), iv: b64(iv), ciphertext: b64(ciphertext) };
  await writeFile(OUT, JSON.stringify(bundle) + "\n");
  console.log(`Wrote ${OUT} (${ciphertext.length} bytes encrypted).`);
}

main().catch((err) => { console.error(err.message); process.exit(1); });
