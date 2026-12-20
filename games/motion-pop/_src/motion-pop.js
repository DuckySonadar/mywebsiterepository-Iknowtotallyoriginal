(function () {
  "use strict";

  // Everything is served from this site (see ../vendor/README.md). The page's
  // Content-Security-Policy blocks any other server, so these must stay local.
  function local(path) { return new URL(path, document.baseURI).href; }
  var VISION_URL = local("../vendor/mediapipe/vision_bundle.mjs");
  var WASM_URL = local("../vendor/mediapipe/wasm");
  var MODEL_URL = local("../vendor/models/pose_landmarker_lite.task");

  // Site palette, used for orbs, hands and skeleton.
  var C = { orange: "#F54D27", yellow: "#F5E427", mint: "#25E8BB", purple: "#B038D1", white: "#ffffff" };
  var ACCENTS = { orange: C.orange, yellow: C.yellow, mint: C.mint, purple: C.purple };
  // In silhouette mode the orbs skip the silhouette's color, so they never vanish into you.
  function orbColors() {
    var all = [C.orange, C.yellow, C.mint, C.purple];
    if (mode !== "camera" || S.bg !== "silhouette") return all;
    return all.filter(function (c) { return c !== ACCENTS[S.silColor]; });
  }

  // Pose landmark indices: 15/16 wrists, 17/18 pinky, 19/20 index, 21/22 thumb
  var HAND_PAIRS = [[15, 19], [16, 20]];
  var BONES = [[11, 12], [11, 13], [13, 15], [12, 14], [14, 16], [11, 23], [12, 24], [23, 24], [15, 19], [16, 20]];

  function $(id) { return document.getElementById(id); }

  var canvas = $("c");
  var ctx = canvas.getContext("2d");
  var video = document.createElement("video");
  video.playsInline = true;
  video.muted = true;

  var W = 0, H = 0;
  function resize() {
    // Size from the canvas's real on-screen box, not window.innerWidth/Height,
    // which can disagree with it inside embedded or scaled frames.
    var rect = canvas.getBoundingClientRect();
    var dpr = Math.min(window.devicePixelRatio || 1, 2);
    W = Math.max(rect.width, 1);
    H = Math.max(rect.height, 1);
    canvas.width = Math.round(W * dpr);
    canvas.height = Math.round(H * dpr);
    ctx.setTransform(canvas.width / W, 0, 0, canvas.height / H, 0, 0);
  }
  window.addEventListener("resize", resize);
  if (window.ResizeObserver) new ResizeObserver(resize).observe(canvas);
  resize();

  // Convert a pointer event to canvas coordinates (handles offset and scaling).
  function canvasPos(e) {
    var rect = canvas.getBoundingClientRect();
    return {
      x: (e.clientX - rect.left) * (W / rect.width),
      y: (e.clientY - rect.top) * (H / rect.height)
    };
  }

  // ---------- settings ----------
  var S = { smooth: 0.4, radius: 1.0, speed: 1.0, swing: false, mirror: true, skeleton: true, bg: "silhouette", silColor: "purple" };

  function bindRange(id, key, fmt) {
    var el = $(id), out = $("v-" + id);
    el.value = S[key];
    function sync() { S[key] = parseFloat(el.value); out.textContent = fmt(S[key]); }
    el.addEventListener("input", sync);
    sync();
  }
  bindRange("smooth", "smooth", function (v) { return v === 0 ? "OFF" : v.toFixed(2); });
  bindRange("radius", "radius", function (v) { return v.toFixed(1) + "×"; });
  bindRange("speed", "speed", function (v) { return v.toFixed(1) + "×"; });
  // Background: "silhouette" (you, in one accent color; the room is never drawn),
  // "camera" (the camera image, dimmed) or "off" (black).
  function bindSelect(id, key, onChange) {
    var el = $(id);
    el.value = S[key];
    el.addEventListener("change", function () { S[key] = el.value; if (onChange) onChange(); });
  }
  bindSelect("bg", "bg", function () {
    $("silcolor-row").hidden = S.bg !== "silhouette";
    if (landmarker) landmarker.setOptions({ outputSegmentationMasks: S.bg === "silhouette" });
    haveMask = false;
  });
  bindSelect("silcolor", "silColor");
  $("silcolor-row").hidden = S.bg !== "silhouette";
  ["swing", "mirror", "skeleton"].forEach(function (id) {
    var el = $(id);
    el.checked = S[id];
    el.addEventListener("change", function () { S[id] = el.checked; });
  });
  // Open the panel just below the Settings button, wherever the HUD has put it,
  // so the panel never covers the button that closes it.
  function placePanel() {
    var panel = $("panel");
    if (!panel.classList.contains("open")) return;
    var top = $("gear").getBoundingClientRect().bottom + 10;
    panel.style.top = top + "px";
    panel.style.maxHeight = Math.max(160, window.innerHeight - top - 16) + "px";
  }
  $("gear").addEventListener("click", function () {
    var open = $("panel").classList.toggle("open");
    $("gear").setAttribute("aria-expanded", open ? "true" : "false");
    placePanel();
  });
  window.addEventListener("resize", placePanel);

  // ---------- game state ----------
  var mode = null; // "camera" or "touch"
  var hands = {};
  var orbs = [];
  var parts = [];
  var score = 0, combo = 0, popped = 0, missed = 0;
  var spawnT = 0;
  var landmarker = null;
  var engine = "";            // "GPU" or "CPU": which engine the tracker runs on
  var makeLandmarker = null;  // set once the library has loaded
  var emptyMasks = 0, switchingEngine = false;
  var lastVideoTime = -1;
  var inferMs = 0, detectFps = 0, detectCount = 0, detectStamp = performance.now();
  // Real camera frames. requestVideoFrameCallback fires once per new frame the
  // camera delivers, so the tracker runs once per picture. Without it we fall
  // back to watching video.currentTime, which some browsers advance on every
  // screen refresh, so the same picture can be tracked twice.
  // The count is pictures that actually reached the page: if tracking is slow,
  // the browser skips frames while the page is busy, so it can read below the
  // rate the camera itself reports (shown in brackets).
  var HAS_RVFC = "requestVideoFrameCallback" in HTMLVideoElement.prototype;
  var freshFrame = false, camCount = 0, camFps = 0, camReportedFps = 0;
  function onCameraFrame() {
    freshFrame = true;
    camCount += 1;
    video.requestVideoFrameCallback(onCameraFrame);
  }
  var lastLandmarks = null;
  var detectFailed = false;

  function unit() { return Math.min(W, H); }

  function resetGame() {
    orbs = []; parts = [];
    score = 0; combo = 0; popped = 0; missed = 0; spawnT = 0;
    updateScore();
  }
  $("reset").addEventListener("click", resetGame);

  function updateScore() {
    $("score").textContent = score;
    $("combo").textContent = combo > 1 ? "Streak ×" + combo : "";
  }

  function spawnOrb() {
    var r = unit() * (0.045 + Math.random() * 0.03);
    orbs.push({
      x: r + Math.random() * (W - 2 * r),
      y: -r,
      vy: H * 0.2 * (0.8 + Math.random() * 0.5),
      r: r,
      color: (function (cs) { return cs[Math.floor(Math.random() * cs.length)]; })(orbColors())
    });
  }

  function burst(x, y, color) {
    for (var i = 0; i < 16; i++) {
      var a = Math.random() * Math.PI * 2;
      var sp = unit() * (0.3 + Math.random() * 0.7);
      parts.push({ x: x, y: y, vx: Math.cos(a) * sp, vy: Math.sin(a) * sp, life: 0.5 + Math.random() * 0.3, max: 0.8, color: color });
    }
  }

  function distToSeg(px, py, ax, ay, bx, by) {
    var dx = bx - ax, dy = by - ay;
    var l2 = dx * dx + dy * dy;
    var t = l2 === 0 ? 0 : Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / l2));
    var cx = ax + t * dx, cy = ay + t * dy;
    return Math.hypot(px - cx, py - cy);
  }

  // ---------- hands ----------
  function handRadius() { return unit() * 0.045 * S.radius; }

  function setHand(id, x, y, now, smoothAmount) {
    var h = hands[id];
    if (!h || (mode === "camera" && now - h.t > 300)) {
      h = hands[id] = { x: x, y: y, px: x, py: y, vx: 0, vy: 0, t: now, trail: [] };
    } else {
      var dt = Math.max((now - h.t) / 1000, 0.001);
      h.px = h.x; h.py = h.y;
      h.x = h.x + (x - h.x) * (1 - smoothAmount);
      h.y = h.y + (y - h.y) * (1 - smoothAmount);
      h.vx = (h.x - h.px) / dt;
      h.vy = (h.y - h.py) / dt;
      h.t = now;
    }
    h.trail.push({ x: h.x, y: h.y });
    if (h.trail.length > 8) h.trail.shift();
    testHits(h);
  }

  function testHits(h) {
    var speed = Math.hypot(h.vx, h.vy);
    if (S.swing && speed < unit() * 0.6) return;
    var hr = handRadius();
    for (var i = orbs.length - 1; i >= 0; i--) {
      var o = orbs[i];
      if (distToSeg(o.x, o.y, h.px, h.py, h.x, h.y) < o.r + hr) {
        orbs.splice(i, 1);
        combo += 1;
        popped += 1;
        score += 10 + Math.min(combo, 10);
        burst(o.x, o.y, o.color);
        updateScore();
      }
    }
  }

  function dropStaleHands(now) {
    for (var id in hands) {
      if (now - hands[id].t > 300) delete hands[id];
    }
  }

  // ---------- touch / mouse input ----------
  canvas.addEventListener("pointerdown", function (e) {
    if (mode !== "touch") return;
    canvas.setPointerCapture(e.pointerId);
    var p = canvasPos(e);
    setHand("p" + e.pointerId, p.x, p.y, performance.now(), 0);
  });
  canvas.addEventListener("pointermove", function (e) {
    if (mode !== "touch") return;
    if (e.pointerType === "mouse" || e.buttons || hands["p" + e.pointerId]) {
      var p = canvasPos(e);
      setHand("p" + e.pointerId, p.x, p.y, performance.now(), 0);
    }
  });
  function endPointer(e) { delete hands["p" + e.pointerId]; }
  canvas.addEventListener("pointerup", endPointer);
  canvas.addEventListener("pointercancel", endPointer);
  canvas.addEventListener("pointerleave", function (e) { if (e.pointerType !== "mouse") endPointer(e); });

  // ---------- camera and tracking ----------
  function setStatus(msg) { $("status").textContent = msg; }

  function coverMap() {
    var vw = video.videoWidth || 640, vh = video.videoHeight || 480;
    var s = Math.max(W / vw, H / vh);
    return { vw: vw, vh: vh, s: s, dx: (W - vw * s) / 2, dy: (H - vh * s) / 2 };
  }
  function mapPoint(lm, m) {
    var x = lm.x * m.vw * m.s + m.dx;
    var y = lm.y * m.vh * m.s + m.dy;
    if (S.mirror) x = W - x;
    return { x: x, y: y };
  }

  async function startCamera() {
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      throw new Error("This page can't use the camera here. Camera access needs a secure (https) page that allows it.");
    }
    setStatus("Asking for the camera...");
    var stream = await navigator.mediaDevices.getUserMedia({
      video: { facingMode: "user", width: { ideal: 640 }, height: { ideal: 480 } },
      audio: false
    });
    video.srcObject = stream;
    await video.play();
    var track = stream.getVideoTracks()[0];
    var settings = track && track.getSettings ? track.getSettings() : {};
    camReportedFps = settings.frameRate || 0;
    if (HAS_RVFC) video.requestVideoFrameCallback(onCameraFrame);

    setStatus("Loading the tracking model from this site (about 15 MB the first time)...");
    var vision = await import(VISION_URL);
    var fileset = await vision.FilesetResolver.forVisionTasks(WASM_URL);
    makeLandmarker = function (delegate) {
      return vision.PoseLandmarker.createFromOptions(fileset, {
        baseOptions: { modelAssetPath: MODEL_URL, delegate: delegate },
        runningMode: "VIDEO",
        numPoses: 1,
        outputSegmentationMasks: S.bg === "silhouette"
      });
    };
    try { landmarker = await makeLandmarker("GPU"); engine = "GPU"; }
    catch (err) { landmarker = await makeLandmarker("CPU"); engine = "CPU"; }
  }

  // Some GPUs track the body fine but hand back an empty silhouette mask (seen
  // in headless Chromium; unknown on real devices). If a body is being tracked
  // but the mask stays empty for a while, rebuild the tracker on the CPU, where
  // the mask is computed directly. It costs some speed but the silhouette works.
  async function switchToCPU() {
    if (switchingEngine || engine !== "GPU" || !makeLandmarker) return;
    switchingEngine = true;
    try {
      var next = await makeLandmarker("CPU");
      var old = landmarker;
      landmarker = next;
      engine = "CPU";
      if (old) old.close();
    } catch (err) {
      // Keep the GPU tracker; the game still works, only without a silhouette.
    }
    emptyMasks = 0;
    switchingEngine = false;
  }

  function detect(now) {
    if (!landmarker || detectFailed || video.readyState < 2) return;
    if (HAS_RVFC) {
      if (!freshFrame) return;
      freshFrame = false;
    } else {
      if (video.currentTime === lastVideoTime) return;
      lastVideoTime = video.currentTime;
    }
    var t0 = performance.now();
    var res = null, thisMaskMs = 0;
    try {
      // The callback form hands us the mask without copying it; it is only
      // valid inside the callback, so the silhouette is painted right here.
      landmarker.detectForVideo(video, now, function (r) {
        res = r;
        var mask = r.segmentationMasks && r.segmentationMasks[0];
        if (S.bg === "silhouette" && mask) {
          var tm = performance.now();
          var visible = paintSilhouette(mask);
          thisMaskMs = performance.now() - tm;
          emptyMasks = visible ? 0 : emptyMasks + 1;
          if (emptyMasks >= 15) switchToCPU();
        } else {
          haveMask = false;
        }
      });
    }
    catch (err) {
      detectFailed = true;
      $("stats").textContent = "tracking error: " + err.message;
      return;
    }
    if (!res) return;
    var took = performance.now() - t0 - thisMaskMs;
    inferMs = inferMs ? inferMs * 0.9 + took * 0.1 : took;
    if (S.bg === "silhouette") maskMs = maskMs ? maskMs * 0.9 + thisMaskMs * 0.1 : thisMaskMs;
    detectCount += 1;
    var lms = res.landmarks && res.landmarks[0];
    lastLandmarks = lms || null;
    if (!lms) return;
    var m = coverMap();
    for (var i = 0; i < HAND_PAIRS.length; i++) {
      var wr = lms[HAND_PAIRS[i][0]], ix = lms[HAND_PAIRS[i][1]];
      if (!wr || (wr.visibility !== undefined && wr.visibility < 0.4)) continue;
      // aim a little past the wrist toward the fingertip
      var tip = (ix && (ix.visibility === undefined || ix.visibility > 0.4)) ? ix : wr;
      var p = mapPoint({ x: wr.x + (tip.x - wr.x) * 0.7, y: wr.y + (tip.y - wr.y) * 0.7 }, m);
      setHand("h" + i, p.x, p.y, now, S.smooth);
    }
  }

  // ---------- silhouette ----------
  // The mask holds, per camera pixel, how sure the model is that it's you
  // (0 to 1). We turn it into a solid accent-colored cutout on a small canvas
  // the size of the mask, then draw that scaled up like the camera image.
  var maskCanvas = document.createElement("canvas");
  var maskCtx = maskCanvas.getContext("2d");
  var maskImg = null, maskColor = "", haveMask = false, maskMs = 0;

  function paintSilhouette(mask) {
    var w = mask.width, h = mask.height;
    if (!maskImg || maskCanvas.width !== w || maskCanvas.height !== h) {
      maskCanvas.width = w; maskCanvas.height = h;
      maskImg = maskCtx.createImageData(w, h);
      maskColor = "";
    }
    var d = maskImg.data;
    var hex = ACCENTS[S.silColor];
    if (maskColor !== hex) {
      var r = parseInt(hex.slice(1, 3), 16), g = parseInt(hex.slice(3, 5), 16), b = parseInt(hex.slice(5, 7), 16);
      for (var k = 0; k < d.length; k += 4) { d[k] = r; d[k + 1] = g; d[k + 2] = b; }
      maskColor = hex;
    }
    var a = mask.getAsFloat32Array();
    // Ramp 0.35..0.6 to fully clear..fully solid: a firm edge, a little soft.
    var solid = 0;
    for (var i = 0, j = 3; i < a.length; i++, j += 4) {
      var v = a[i];
      d[j] = (v - 0.35) * 1020;
      if (v > 0.5) solid++;
    }
    maskCtx.putImageData(maskImg, 0, 0);
    haveMask = true;
    // A tracked body that fills under 0.1% of the picture means the mask is empty.
    return solid > a.length * 0.001;
  }

  function drawSilhouette() {
    if (mode !== "camera" || S.bg !== "silhouette" || !haveMask) return;
    var m = coverMap();
    ctx.save();
    if (S.mirror) { ctx.translate(W, 0); ctx.scale(-1, 1); }
    ctx.drawImage(maskCanvas, m.dx, m.dy, m.vw * m.s, m.vh * m.s);
    ctx.restore();
  }

  // ---------- drawing ----------
  function drawCamera() {
    if (mode !== "camera" || S.bg !== "camera" || video.readyState < 2) return;
    var m = coverMap();
    ctx.save();
    ctx.globalAlpha = 0.45;
    if (S.mirror) { ctx.translate(W, 0); ctx.scale(-1, 1); }
    ctx.drawImage(video, m.dx, m.dy, m.vw * m.s, m.vh * m.s);
    ctx.restore();
  }

  function drawSkeleton() {
    if (mode !== "camera" || !S.skeleton || !lastLandmarks) return;
    var m = coverMap();
    ctx.save();
    ctx.strokeStyle = S.bg === "silhouette" && haveMask ? "#000" : C.mint;
    ctx.lineWidth = 4;
    ctx.lineCap = "butt";
    for (var i = 0; i < BONES.length; i++) {
      var a = lastLandmarks[BONES[i][0]], b = lastLandmarks[BONES[i][1]];
      if (!a || !b) continue;
      if ((a.visibility !== undefined && a.visibility < 0.4) || (b.visibility !== undefined && b.visibility < 0.4)) continue;
      var pa = mapPoint(a, m), pb = mapPoint(b, m);
      ctx.beginPath(); ctx.moveTo(pa.x, pa.y); ctx.lineTo(pb.x, pb.y); ctx.stroke();
    }
    ctx.restore();
  }

  // Flat discs in the site accents: no gradients, no glow.
  function drawOrbs() {
    for (var i = 0; i < orbs.length; i++) {
      var o = orbs[i];
      ctx.fillStyle = o.color;
      ctx.beginPath(); ctx.arc(o.x, o.y, o.r, 0, Math.PI * 2); ctx.fill();
    }
  }

  // Square shards, like the site's square edges.
  function drawParts() {
    var s = Math.max(4, unit() * 0.012);
    for (var i = 0; i < parts.length; i++) {
      var p = parts[i];
      ctx.globalAlpha = Math.max(p.life / p.max, 0);
      ctx.fillStyle = p.color;
      ctx.fillRect(p.x - s / 2, p.y - s / 2, s, s);
    }
    ctx.globalAlpha = 1;
  }

  function drawHands() {
    var hr = handRadius();
    for (var id in hands) {
      var h = hands[id];
      for (var i = 0; i < h.trail.length; i++) {
        ctx.globalAlpha = (i + 1) / h.trail.length * 0.35;
        ctx.fillStyle = C.white;
        ctx.beginPath(); ctx.arc(h.trail[i].x, h.trail[i].y, hr * (0.3 + 0.7 * (i + 1) / h.trail.length), 0, Math.PI * 2); ctx.fill();
      }
      ctx.globalAlpha = 1;
      ctx.strokeStyle = C.white;
      ctx.lineWidth = 5;
      ctx.beginPath(); ctx.arc(h.x, h.y, hr, 0, Math.PI * 2); ctx.stroke();
    }
  }

  // ---------- main loop ----------
  var lastFrame = performance.now();
  function frame(now) {
    var dt = Math.min((now - lastFrame) / 1000, 0.1);
    lastFrame = now;

    if (mode === "camera") detect(now);
    if (mode === "camera") dropStaleHands(now);

    if (mode) {
      spawnT -= dt;
      if (spawnT <= 0) {
        spawnOrb();
        spawnT = Math.max(0.35, 1.0 - popped * 0.01) * (0.7 + Math.random() * 0.6);
      }
      for (var i = orbs.length - 1; i >= 0; i--) {
        var o = orbs[i];
        o.y += o.vy * S.speed * dt;
        if (o.y - o.r > H) {
          orbs.splice(i, 1);
          missed += 1;
          if (combo) { combo = 0; updateScore(); }
        }
      }
      for (var j = parts.length - 1; j >= 0; j--) {
        var p = parts[j];
        p.life -= dt;
        p.x += p.vx * dt; p.y += p.vy * dt;
        if (p.life <= 0) parts.splice(j, 1);
      }
    }

    ctx.fillStyle = "#000";
    ctx.fillRect(0, 0, W, H);
    drawCamera();
    drawSilhouette();
    drawSkeleton();
    drawOrbs();
    drawParts();
    drawHands();

    if (now - detectStamp > 1000) {
      detectFps = detectCount * 1000 / (now - detectStamp);
      camFps = camCount * 1000 / (now - detectStamp);
      detectCount = 0;
      camCount = 0;
      detectStamp = now;
      if (mode === "camera" && !detectFailed) {
        // camera: new pictures per second (measured; the camera's own claim in brackets)
        var cam = HAS_RVFC ? camFps.toFixed(0) : "?";
        if (camReportedFps) cam += " (says " + Math.round(camReportedFps) + ")";
        $("stats").textContent = "camera " + cam + " fps · tracking " + detectFps.toFixed(0) + " fps\nmodel " + inferMs.toFixed(0) + " ms (" + engine + ")" +
          (S.bg === "silhouette" ? " · silhouette " + maskMs.toFixed(1) + " ms" : "") +
          "\npopped " + popped + " · missed " + missed +
          "\n" + (navigator.onLine ? "on this device · online" : "on this device · offline");
      } else if (mode === "touch") {
        $("stats").textContent = "touch mode\npopped " + popped + " · missed " + missed +
          "\n" + (navigator.onLine ? "on this device · online" : "on this device · offline");
      }
    }
    requestAnimationFrame(frame);
  }

  // ---------- start buttons ----------
  function begin(m) {
    mode = m;
    $("start").classList.add("hide");
    resetGame();
  }

  $("go-touch").addEventListener("click", function () { begin("touch"); });
  $("go-cam").addEventListener("click", async function () {
    var btn = $("go-cam");
    btn.disabled = true;
    try {
      await startCamera();
      begin("camera");
    } catch (err) {
      btn.disabled = false;
      var why = err && err.message ? err.message.replace(/[.\s]+$/, "") : "Camera start failed";
      setStatus("Camera unavailable: " + why + ". You can still use touch or mouse.");
    }
  });

  requestAnimationFrame(frame);
})();
