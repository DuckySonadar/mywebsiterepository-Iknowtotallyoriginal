#!/usr/bin/env node
/*
 * encrypt-game.mjs: locks a game behind a password.
 *
 *   node games/encrypt-game.mjs                    # every game; asks for the password
 *   node games/encrypt-game.mjs pose-drop          # just one
 *   GAME_PASSWORD=... node games/encrypt-game.mjs  # e.g. from a CI secret
 *
 * A game is any folder games/<name>/ with a _src/ folder holding
 *   _src/game.html   the markup
 *   _src/<one>.js    the code (exactly one .js file)
 * and it is written to games/<name>/<name>.enc.json.
 *
 * AES-256-GCM, key from the password by PBKDF2-SHA256 at 600,000 iterations
 * (OWASP's current figure for PBKDF2-HMAC-SHA256), fresh random salt and IV
 * every run. Each game's unlock.js reverses it in the browser.
 *
 * _src/ is not published: GitHub Pages runs Jekyll, which skips folders whose
 * names start with "_". Keep it that way, or the plain game is served too.
 */
import { readFile, writeFile, readdir, stat } from "node:fs/promises";
import { webcrypto as crypto } from "node:crypto";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const ITERATIONS = 600000;
const here = dirname(fileURLToPath(import.meta.url));

async function isDir(p) { try { return (await stat(p)).isDirectory(); } catch { return false; } }

async function findGames(names) {
  if (names.length) return names;
  const out = [];
  for (const name of (await readdir(here)).sort()) {
    if (await isDir(join(here, name, "_src"))) out.push(name);
  }
  return out;
}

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

async function encryptGame(name, password) {
  const src = join(here, name, "_src");
  const jsFiles = (await readdir(src)).filter((f) => f.endsWith(".js"));
  if (jsFiles.length !== 1) throw new Error(`${name}/_src needs exactly one .js file, found ${jsFiles.length}.`);
  const html = (await readFile(join(src, "game.html"), "utf8")).replace(/^<!--[\s\S]*?-->\s*/, "");
  const js = await readFile(join(src, jsFiles[0]), "utf8");
  const OUT = join(here, name, `${name}.enc.json`);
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

async function main() {
  const games = await findGames(process.argv.slice(2));
  if (!games.length) throw new Error("No games found (folders with a _src/ inside games/).");
  const password = await getPassword();
  if (password.length < 8) throw new Error("Use at least 8 characters (a few random words is best). Nothing was written.");
  if (password.length < 12) console.warn("Note: under 12 characters is guessable offline by anyone who downloads the file. A few random words is stronger.");
  for (const name of games) await encryptGame(name, password);
}

main().catch((err) => { console.error(err.message); process.exit(1); });
