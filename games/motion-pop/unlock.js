/*
 * unlock.js: decrypts Motion Pop in the browser.
 *
 * motion-pop.enc.json holds the game's markup and code, encrypted with
 * AES-256-GCM under a key derived from the password with PBKDF2-SHA256
 * (games/encrypt-game.mjs makes it). Without the password there is nothing
 * to run. Decryption happens here, on the device; the password is never sent
 * or stored anywhere.
 */
(function () {
  "use strict";

  var BUNDLE_URL = "motion-pop.enc.json";
  var form = document.getElementById("gate-form");
  var input = document.getElementById("pw");
  var button = document.getElementById("unlock");
  var msg = document.getElementById("gate-msg");

  function say(text, ok) {
    msg.textContent = text;
    msg.className = ok ? "ok" : "";
  }

  function b64(s) {
    var bin = atob(s), out = new Uint8Array(bin.length);
    for (var i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }

  if (!window.crypto || !crypto.subtle) {
    say("This browser can't unlock the game here. It needs a secure (https) page.");
    button.disabled = true;
    return;
  }

  var bundle = fetch(BUNDLE_URL, { cache: "no-cache" }).then(function (r) {
    if (!r.ok) throw new Error(r.status === 404 ? "missing" : "HTTP " + r.status);
    return r.json();
  });
  bundle.catch(function (err) {
    say(err.message === "missing"
      ? "The game isn't set up yet. Check back soon."
      : "Couldn't load the game (" + err.message + ").");
    button.disabled = true;
  });

  async function decrypt(b, password) {
    var base = await crypto.subtle.importKey("raw", new TextEncoder().encode(password), "PBKDF2", false, ["deriveKey"]);
    var key = await crypto.subtle.deriveKey(
      { name: "PBKDF2", hash: "SHA-256", salt: b64(b.salt), iterations: b.iterations },
      base, { name: "AES-GCM", length: 256 }, false, ["decrypt"]);
    var plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv: b64(b.iv) }, key, b64(b.ciphertext));
    return JSON.parse(new TextDecoder().decode(plain));
  }

  function start(game) {
    document.getElementById("app").innerHTML = game.html;
    document.getElementById("gate").remove();
    var url = URL.createObjectURL(new Blob([game.js], { type: "text/javascript" }));
    var s = document.createElement("script");
    s.src = url;
    s.onload = function () { URL.revokeObjectURL(url); };
    document.body.appendChild(s);
  }

  form.addEventListener("submit", async function (e) {
    e.preventDefault();
    var password = input.value;
    if (!password) return;
    button.disabled = true;
    say("Unlocking...", true);
    try {
      var b = await bundle;
      if (b.v !== 1) throw new Error("format");
      var game = await decrypt(b, password);
      input.value = "";
      start(game);
    } catch (err) {
      button.disabled = false;
      // AES-GCM rejects any wrong key, so a failed decrypt means a wrong password.
      say(err && err.name === "OperationError" ? "Wrong password." : "Couldn't unlock the game.");
      input.select();
    }
  });
})();
