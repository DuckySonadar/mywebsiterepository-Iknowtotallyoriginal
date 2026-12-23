(function () {
  "use strict";

  /*
   * POSE DROP: match the pose on the beat.
   *
   * Everything here runs on the player's device: camera tracking (MediaPipe,
   * served from ../vendor), pose scoring, and the soundtrack, "Filament Funk",
   * which is synthesized live with the Web Audio API from the score below.
   * There are no audio files.
   */

  function local(path) { return new URL(path, document.baseURI).href; }
  var VISION_URL = local("../vendor/mediapipe/vision_bundle.mjs");
  var WASM_URL = local("../vendor/mediapipe/wasm");
  var MODEL_URL = local("../vendor/models/pose_landmarker_lite.task");

  var C = { orange: "#F54D27", yellow: "#F5E427", mint: "#25E8BB", purple: "#B038D1", white: "#ffffff" };
  var ACCENTS = { orange: C.orange, yellow: C.yellow, mint: C.mint, purple: C.purple };

  function $(id) { return document.getElementById(id); }
  function clamp(v, a, b) { return v < a ? a : v > b ? b : v; }

  // =====================================================================
  //  THE SOUNDTRACK: "Filament Funk"
  //  D dorian, 116 BPM, 44 bars (about 91 seconds).
  //  intro 4 · verse 8 · chorus 8 · breakdown 4 · verse 8 · chorus 8 · outro 4
  // =====================================================================

  var BPM = 116;
  var SPB = 60 / BPM;          // seconds per beat
  var STEP = SPB / 4;          // one 16th note
  var BARS = 44;
  var TOTAL_STEPS = BARS * 16;
  var SWING = 0.08;            // push every off-16th a little late

  function sectionOf(bar) {
    if (bar < 4) return "intro";
    if (bar < 12) return "verse";
    if (bar < 20) return "chorus";
    if (bar < 24) return "break";
    if (bar < 32) return "verse2";
    if (bar < 40) return "chorus2";
    return "outro";
  }

  // Close voicings that move by step from chord to chord.
  var CHORDS = {
    Dm9:    { root: 38, v: [53, 57, 60, 64] },  // F A C E over D
    G9:     { root: 43, v: [53, 57, 59, 62] },  // F A B D over G (the dorian B)
    Bbmaj7: { root: 34, v: [53, 57, 58, 62] },  // borrowed bVI: the lift into the chorus
    Cadd9:  { root: 36, v: [55, 60, 62, 64] },
    Am7:    { root: 33, v: [55, 57, 60, 64] },
    Fmaj7:  { root: 41, v: [53, 57, 60, 64] },
    Em7:    { root: 40, v: [52, 55, 59, 62] },
    Ebmaj7: { root: 39, v: [51, 55, 58, 62] },  // the breakdown's surprise, a half step above D
    A7sus:  { root: 33, v: [55, 57, 62, 64] },
    A7:     { root: 33, v: [55, 57, 61, 64] }   // C# pulls home to D
  };

  function chordAt(bar, step) {
    var sec = sectionOf(bar);
    if (sec === "chorus" || sec === "chorus2") {
      return ["Bbmaj7", "Cadd9", "Am7", "Dm9"][(bar - (sec === "chorus" ? 12 : 32)) % 4];
    }
    if (sec === "break") {
      var i = bar - 20;
      if (i === 3) return step < 8 ? "A7sus" : "A7";
      return ["Fmaj7", "Em7", "Ebmaj7"][i];
    }
    return bar % 2 === 0 ? "Dm9" : "G9";   // the verse vamp: i to IV, dorian funk
  }

  // Bass lines as [step, semitones above the root, length in steps].
  var BASS_VERSE = [[0, 0, 2], [3, 12, 1], [6, 0, 2], [8, 7, 1], [10, 12, 1], [11, 10, 1], [13, 7, 1], [14, 0, 2]];
  var BASS_CHORUS = [[0, 0, 2], [2, 12, 1], [3, 0, 1], [6, 12, 1], [7, 0, 2], [10, 12, 1], [11, 7, 1], [12, 0, 2], [14, 10, 1], [15, 12, 1]];

  // Melodies as [step, MIDI note, length in steps].
  var HOOK = [
    [[0, 69, 2], [2, 74, 2], [4, 77, 4], [10, 76, 1], [12, 74, 2], [14, 77, 2]],             // Bbmaj7
    [[0, 79, 3], [4, 76, 2], [6, 72, 2], [8, 74, 3], [12, 76, 2], [14, 79, 2]],              // C
    [[0, 81, 4], [6, 79, 2], [8, 76, 2], [10, 72, 2], [12, 76, 2], [14, 74, 2]],             // Am7
    [[0, 74, 6], [10, 69, 2], [12, 72, 1], [13, 74, 1], [14, 77, 2]],                        // Dm9
    null, null, null,                                                                         // (repeat bars 1-3)
    [[0, 74, 2], [3, 77, 1], [4, 81, 2], [6, 83, 2], [8, 81, 2], [10, 77, 2], [12, 76, 2], [14, 74, 2]] // Dm9, up to the dorian B
  ];
  var CALL = [[0, 69, 2], [2, 71, 2], [4, 74, 3], [8, 72, 1], [10, 71, 1], [11, 69, 3]];  // verse 2 answers, over G9
  var BREAK_LEAD = [
    [[0, 69, 4], [4, 72, 4], [8, 76, 8]],   // Fmaj7
    [[0, 74, 4], [4, 71, 4], [8, 67, 8]],   // Em7
    [[0, 74, 4], [4, 70, 4], [8, 67, 8]],   // Ebmaj7
    [[8, 73, 4], [12, 76, 4]]               // A7: C# and E, then home
  ];

  function mtof(m) { return 440 * Math.pow(2, (m - 69) / 12); }

  // Builds the synth graph on any audio context (live or offline) and returns
  // a scheduler for one 16th step at a time.
  function createMusic(ac, out) {
    var noise = ac.createBuffer(1, ac.sampleRate, ac.sampleRate);
    var nd = noise.getChannelData(0);
    for (var i = 0; i < nd.length; i++) nd[i] = Math.random() * 2 - 1;

    var master = ac.createGain();
    master.gain.value = 0.8;
    var comp = ac.createDynamicsCompressor();
    comp.threshold.value = -14; comp.knee.value = 8; comp.ratio.value = 4;
    comp.attack.value = 0.004; comp.release.value = 0.16;
    master.connect(comp); comp.connect(out);

    // Everything except the kick runs through one filter, swept in the intro
    // and the breakdown.
    var sweep = ac.createBiquadFilter();
    sweep.type = "lowpass"; sweep.frequency.value = 18000; sweep.Q.value = 0.8;
    sweep.connect(master);

    // Dotted-8th echo for the lead and claps.
    var delay = ac.createDelay(2);
    delay.delayTime.value = SPB * 0.75;
    var fb = ac.createGain(); fb.gain.value = 0.3;
    var dtone = ac.createBiquadFilter(); dtone.type = "lowpass"; dtone.frequency.value = 2600;
    delay.connect(dtone); dtone.connect(fb); fb.connect(delay); dtone.connect(sweep);

    function vca(t, peak, attack, decayTo, end) {
      var g = ac.createGain();
      g.gain.setValueAtTime(0.0001, t);
      g.gain.exponentialRampToValueAtTime(peak, t + attack);
      g.gain.exponentialRampToValueAtTime(decayTo, end);
      return g;
    }

    function kick(t, v) {
      var o = ac.createOscillator(), g = ac.createGain();
      o.type = "sine";
      o.frequency.setValueAtTime(165, t);
      o.frequency.exponentialRampToValueAtTime(44, t + 0.12);
      g.gain.setValueAtTime(v, t);
      g.gain.exponentialRampToValueAtTime(0.001, t + 0.42);
      o.connect(g); g.connect(master);
      o.start(t); o.stop(t + 0.45);
      noiseHit(t, 0.012, "highpass", 3000, 0.7, v * 0.25, master);   // beater click
    }

    function noiseHit(t, dur, type, freq, q, v, dest) {
      var s = ac.createBufferSource(), f = ac.createBiquadFilter(), g = ac.createGain();
      s.buffer = noise;
      f.type = type; f.frequency.value = freq; f.Q.value = q;
      g.gain.setValueAtTime(v, t);
      g.gain.exponentialRampToValueAtTime(0.001, t + dur);
      s.connect(f); f.connect(g); g.connect(dest || sweep);
      s.start(t, Math.random() * 0.6);
      s.stop(t + dur + 0.02);
      return g;
    }

    function clap(t, v, echo) {
      for (var k = 0; k < 3; k++) noiseHit(t + k * 0.011, 0.03, "bandpass", 1500, 1.3, v * 0.7);
      var tail = noiseHit(t + 0.024, 0.2, "bandpass", 1250, 1.1, v);
      if (echo) { var s = ac.createGain(); s.gain.value = echo; tail.connect(s); s.connect(delay); }
    }

    function hat(t, v, open) { noiseHit(t, open ? 0.26 : 0.04, "highpass", open ? 6500 : 8000, 0.8, v); }
    function crash(t, v) { noiseHit(t, 1.8, "highpass", 4500, 0.5, v); }

    function riser(t, dur, v) {
      var s = ac.createBufferSource(), f = ac.createBiquadFilter(), g = ac.createGain();
      s.buffer = noise; s.loop = true;
      f.type = "bandpass"; f.Q.value = 2;
      f.frequency.setValueAtTime(300, t);
      f.frequency.exponentialRampToValueAtTime(7000, t + dur);
      g.gain.setValueAtTime(0.0001, t);
      g.gain.exponentialRampToValueAtTime(v, t + dur * 0.95);
      g.gain.exponentialRampToValueAtTime(0.0001, t + dur + 0.05);
      s.connect(f); f.connect(g); g.connect(sweep);
      s.start(t); s.stop(t + dur + 0.1);
    }

    function bass(t, midi, dur, v) {
      var o1 = ac.createOscillator(), o2 = ac.createOscillator(), f = ac.createBiquadFilter();
      o1.type = "sawtooth"; o2.type = "square";
      o1.frequency.value = o2.frequency.value = mtof(midi);
      o2.detune.value = -6;
      f.type = "lowpass"; f.Q.value = 7;
      f.frequency.setValueAtTime(170, t);
      f.frequency.exponentialRampToValueAtTime(1300, t + 0.012);
      f.frequency.exponentialRampToValueAtTime(240, t + 0.2);
      var end = t + Math.max(dur, 0.08);
      var g = vca(t, v, 0.004, v * 0.5, end);
      g.gain.exponentialRampToValueAtTime(0.0001, end + 0.05);
      var mix = ac.createGain(); mix.gain.value = 0.5;
      o1.connect(mix); o2.connect(mix); mix.connect(f); f.connect(g); g.connect(sweep);
      o1.start(t); o2.start(t); o1.stop(end + 0.07); o2.stop(end + 0.07);
    }

    function stab(t, notes, dur, v, cutoff) {
      var f = ac.createBiquadFilter();
      f.type = "lowpass"; f.frequency.value = cutoff || 2200; f.Q.value = 1.5;
      var g = vca(t, v, 0.003, 0.0005, t + dur);
      f.connect(g); g.connect(sweep);
      notes.forEach(function (m) {
        [-7, 7].forEach(function (cents) {
          var o = ac.createOscillator();
          o.type = "sawtooth"; o.frequency.value = mtof(m); o.detune.value = cents;
          o.connect(f); o.start(t); o.stop(t + dur + 0.02);
        });
      });
    }

    function pad(t, notes, dur, v) {
      var f = ac.createBiquadFilter();
      f.type = "lowpass"; f.frequency.value = 1500; f.Q.value = 0.5;
      var g = ac.createGain();
      g.gain.setValueAtTime(0.0001, t);
      g.gain.linearRampToValueAtTime(v, t + 0.3);
      g.gain.setValueAtTime(v, t + dur - 0.05);
      g.gain.linearRampToValueAtTime(0.0001, t + dur + 0.35);
      f.connect(g); g.connect(sweep);
      notes.forEach(function (m) {
        ["triangle", "sawtooth"].forEach(function (type, k) {
          var o = ac.createOscillator();
          o.type = type; o.frequency.value = mtof(m); o.detune.value = k ? 9 : -4;
          o.connect(f); o.start(t); o.stop(t + dur + 0.4);
        });
      });
    }

    function lead(t, midi, dur, v, send) {
      var o1 = ac.createOscillator(), o2 = ac.createOscillator();
      var f = ac.createBiquadFilter(), g = ac.createGain();
      o1.type = "square"; o2.type = "sawtooth";
      o1.frequency.value = o2.frequency.value = mtof(midi);
      o2.detune.value = 6;
      var lfo = ac.createOscillator(), depth = ac.createGain();
      lfo.frequency.value = 5.6;
      depth.gain.setValueAtTime(0, t);
      depth.gain.linearRampToValueAtTime(9, t + Math.min(0.25, dur));   // vibrato eases in
      lfo.connect(depth); depth.connect(o1.detune); depth.connect(o2.detune);
      f.type = "lowpass"; f.Q.value = 2;
      f.frequency.setValueAtTime(4200, t);
      f.frequency.exponentialRampToValueAtTime(2200, t + 0.25);
      g.gain.setValueAtTime(0.0001, t);
      g.gain.exponentialRampToValueAtTime(v, t + 0.012);
      g.gain.setValueAtTime(v * 0.75, t + dur * 0.8);
      g.gain.exponentialRampToValueAtTime(0.0001, t + dur + 0.08);
      var mix = ac.createGain(); mix.gain.value = 0.5;
      o1.connect(mix); o2.connect(mix); mix.connect(f); f.connect(g); g.connect(sweep);
      if (send) { var s = ac.createGain(); s.gain.value = send; g.connect(s); s.connect(delay); }
      [o1, o2, lfo].forEach(function (o) { o.start(t); o.stop(t + dur + 0.1); });
    }

    function pluck(t, midi, v) {
      var o = ac.createOscillator();
      o.type = "triangle"; o.frequency.value = mtof(midi);
      var g = vca(t, v, 0.003, 0.0005, t + 0.2);
      o.connect(g); g.connect(sweep);
      var s = ac.createGain(); s.gain.value = 0.25; g.connect(s); s.connect(delay);
      o.start(t); o.stop(t + 0.22);
    }

    function melody(notes, st, t, v, send) {
      if (!notes) return;
      for (var n = 0; n < notes.length; n++) {
        if (notes[n][0] === st) lead(t, notes[n][1], notes[n][2] * STEP, v, send);
      }
    }
    function bassLine(pattern, root, st, t, v) {
      for (var n = 0; n < pattern.length; n++) {
        if (pattern[n][0] === st) bass(t, root + pattern[n][1], pattern[n][2] * STEP * 0.9, v);
      }
    }

    // The filter sweeps: open up through the intro, dip for the breakdown.
    function automate(t0) {
      var bar = 16 * STEP, f = sweep.frequency;
      f.setValueAtTime(420, t0);
      f.exponentialRampToValueAtTime(18000, t0 + 4 * bar);
      f.setValueAtTime(18000, t0 + 20 * bar);
      f.exponentialRampToValueAtTime(1300, t0 + 20 * bar + 0.8);
      f.setValueAtTime(1300, t0 + 23 * bar);
      f.exponentialRampToValueAtTime(18000, t0 + 24 * bar);
      f.setValueAtTime(18000, t0 + 42 * bar);
      f.exponentialRampToValueAtTime(2400, t0 + 43 * bar);
      f.setValueAtTime(2400, t0 + 43 * bar);
      f.linearRampToValueAtTime(9000, t0 + 43 * bar + 0.05);
    }

    function step(n, t) {
      var bar = Math.floor(n / 16), st = n % 16, sec = sectionOf(bar);
      if (st % 2 === 1) t += STEP * SWING;
      var ch = CHORDS[chordAt(bar, st)];

      if (sec === "intro") {
        if (st === 0 || st === 8 || bar >= 2 && st % 4 === 0) kick(t, 0.9);
        if (bar >= 2 && (st === 4 || st === 12)) clap(t, 0.4);
        if (st % 4 === 2) hat(t, 0.12);
        if (bar >= 2) bassLine(BASS_VERSE, ch.root, st, t, 0.3);
        if (bar === 3 && st === 0) riser(t, 16 * STEP, 0.16);
      }

      else if (sec === "verse" || sec === "verse2") {
        if (st % 4 === 0) kick(t, 0.9);
        if (st === 4 || st === 12) clap(t, 0.42);
        if (st % 4 === 2) hat(t, 0.13);
        if (st % 4 === 3) hat(t, 0.05);
        bassLine(BASS_VERSE, ch.root, st, t, 0.33);
        if (st === 3 || st === 6 || st === 11 || st === 14) stab(t, ch.v, 0.1, 0.06);
        if (sec === "verse2") {
          if (st % 2 === 0) {
            var arp = [0, 1, 2, 3, 2, 1, 0, 2][st / 2];
            pluck(t, ch.v[arp] + 12, 0.07);
          }
          if (bar % 2 === 1) melody(CALL, st, t, 0.1, 0.3);
        }
        if ((bar === 11 || bar === 31) && st === 8) riser(t, 8 * STEP, 0.15);
        if ((bar === 11 || bar === 31) && (st === 14 || st === 15)) clap(t, 0.3);
      }

      else if (sec === "chorus" || sec === "chorus2") {
        var ci = bar - (sec === "chorus" ? 12 : 32);
        if (st % 4 === 0 || (st === 14 && ci % 2 === 1)) kick(t, 0.95);
        if (st === 4 || st === 12) clap(t, 0.45, 0.15);
        if (st % 4 === 2) hat(t, 0.1, true);
        else hat(t, st % 2 ? 0.05 : 0.08);
        if (ci === 0 && st === 0) crash(t, 0.22);
        bassLine(BASS_CHORUS, ch.root, st, t, 0.34);
        if (st === 0) pad(t, ch.v, 16 * STEP, 0.03);
        if (st === 3 || st === 6 || st === 10) stab(t, ch.v.map(function (m) { return m + 12; }), 0.09, 0.05, 2800);
        var phrase = HOOK[ci] || HOOK[ci - 4];
        melody(phrase, st, t, 0.11, 0.3);
        if (sec === "chorus2") {   // the last chorus doubles the hook an octave down
          (phrase || []).forEach(function (nn) { if (nn[0] === st) lead(t, nn[1] - 12, nn[2] * STEP, 0.06, 0); });
        }
      }

      else if (sec === "break") {
        var bi = bar - 20;
        if (bi < 3) {
          if (st === 0) kick(t, 0.8);
          if (st === 12) clap(t, 0.35, 0.5);
          if (st === 0) { pad(t, ch.v, 16 * STEP, 0.05); bass(t, ch.root, 14 * STEP, 0.22); }
        } else {
          if (st === 0) { pad(t, CHORDS.A7sus.v, 8 * STEP, 0.05); bass(t, 33, 7 * STEP, 0.22); riser(t, 16 * STEP, 0.18); }
          if (st === 8) { pad(t, CHORDS.A7.v, 8 * STEP, 0.05); bass(t, 33, 7 * STEP, 0.22); }
          noiseHit(t, 0.06, "bandpass", 1800, 0.9, 0.06 + st * 0.022);   // snare roll, growing
        }
        melody(BREAK_LEAD[bi], st, t, 0.1, 0.55);
      }

      else {  // outro
        var oi = bar - 40;
        if (oi < 2) {
          if (st % 4 === 0) kick(t, 0.9);
          if (st === 4 || st === 12) clap(t, 0.4);
          if (st % 4 === 2) hat(t, 0.11);
          bassLine(BASS_VERSE, ch.root, st, t, 0.32);
          if (st === 3 || st === 6 || st === 11 || st === 14) stab(t, ch.v, 0.1, 0.055);
        } else if (oi === 2) {
          if (st % 4 === 0) kick(t, 0.85);
          bassLine(BASS_VERSE, ch.root, st, t, 0.3);
          if (st === 0 || st === 6) stab(t, ch.v, 0.12, 0.06);
        } else if (st === 0) {   // last bar: one big Dm9, ringing out
          kick(t, 0.95);
          crash(t, 0.2);
          pad(t, CHORDS.Dm9.v.concat([69, 74]), 2.4, 0.045);
          stab(t, CHORDS.Dm9.v.map(function (m) { return m + 12; }), 0.5, 0.06, 3200);
          bass(t, 38, 2.0, 0.32);
          lead(t, 74, 1.6, 0.09, 0.4);
        }
      }
    }

    return {
      step: step,
      automate: automate,
      setVolume: function (v) { master.gain.value = 0.8 * v; },
      disconnect: function () { try { comp.disconnect(); } catch (e) { /* already gone */ } }
    };
  }

  // =====================================================================
  //  POSES
  //  Angles are on screen, as the player sees themselves (mirrored):
  //  0 = pointing right, 90 = down, -90 = up, 180 = left.
  //  a = the limbs on the left of the screen, b = on the right.
  //  ua upper arm, fa forearm, th thigh, sh shin (legs only on some poses).
  // =====================================================================

  var BASE_POSES = {
    tbar:      { name: "T-Bar",     a: { ua: 180, fa: 180 },  b: { ua: 0, fa: 0 } },
    y:         { name: "The Y",     a: { ua: -135, fa: -135 }, b: { ua: -45, fa: -45 } },
    flex:      { name: "Flex",      a: { ua: 180, fa: -90 },  b: { ua: 0, fa: -90 } },
    touchdown: { name: "Touchdown", a: { ua: -100, fa: -100 }, b: { ua: -80, fa: -80 } },
    disco:     { name: "Disco",     a: { ua: 135, fa: 45 },   b: { ua: -45, fa: -45 } },
    surf:      { name: "Surf",      a: { ua: -160, fa: -160 }, b: { ua: 20, fa: 20 } },
    statue:    { name: "Statue",    a: { ua: -90, fa: -90 },  b: { ua: 0, fa: 0 } },
    zigzag:    { name: "Zigzag",    a: { ua: 180, fa: -90 },  b: { ua: 0, fa: 90 } },
    star:      { name: "Starburst", a: { ua: -140, fa: -140, th: 115, sh: 115 }, b: { ua: -40, fa: -40, th: 65, sh: 65 } },
    w:         { name: "The W",     a: { ua: 140, fa: -110 }, b: { ua: 40, fa: -70 } },
    robot:     { name: "Robot",     a: { ua: 180, fa: 90 },   b: { ua: 0, fa: 90 } },
    lowv:      { name: "Low V",     a: { ua: 125, fa: 125 },  b: { ua: 55, fa: 55 } }
  };

  function normAngle(d) { d = ((d + 180) % 360 + 360) % 360 - 180; return d === -180 ? 180 : d; }
  function mirrorLimbs(side) {
    var o = {};
    for (var k in side) o[k] = normAngle(180 - side[k]);   // reflect left-right
    return o;
  }
  function getPose(id) {
    if (id.charAt(id.length - 1) === "~") {
      var p = BASE_POSES[id.slice(0, -1)];
      return { name: p.name, a: mirrorLimbs(p.b), b: mirrorLimbs(p.a) };
    }
    return BASE_POSES[id];
  }

  // The routine: [beat of the drop, pose]. "~" is the mirror image.
  var CHART = [
    [24, "tbar"], [32, "y"], [40, "flex"], [48, "touchdown"],
    [52, "disco"], [56, "disco~"], [60, "surf"], [64, "surf~"], [68, "statue"], [72, "statue~"], [76, "zigzag"], [80, "zigzag~"],
    [88, "star"], [96, "w"],
    [104, "robot"], [112, "lowv"], [120, "flex"], [128, "y"],
    [132, "disco"], [136, "surf~"], [140, "zigzag"], [144, "statue~"], [148, "disco~"], [152, "surf"], [156, "zigzag~"], [160, "statue"],
    [168, "touchdown"]
  ];
  var FIRST_SHOWN = 8;            // beat the first pose appears
  var WINDOW_BEFORE = 0.5;        // judging window around each drop, in beats
  var WINDOW_AFTER = 0.3;
  var SONG_END_BEAT = BARS * 4 + 2;

  var JUDGE = [
    { min: 85, label: "Perfect", points: 100, color: C.orange },
    { min: 70, label: "Great", points: 70, color: C.mint },
    { min: 50, label: "OK", points: 40, color: C.yellow },
    { min: -1, label: "Miss", points: 0, color: "#8a8a8a" }
  ];
  var TOLERANCE = { easy: 90, normal: 70, hard: 55 };   // degrees off at which a limb scores zero

  // Landmarks: 11/12 shoulders, 13/14 elbows, 15/16 wrists, 23/24 hips,
  // 25/26 knees, 27/28 ankles. Mirrored, the person's left (odd) is screen-left.
  var SEGS = [
    ["ua", 11, 13, 12, 14, 1], ["fa", 13, 15, 14, 16, 1],
    ["th", 23, 25, 24, 26, 0.7], ["sh", 25, 27, 26, 28, 0.7]
  ];
  var NEEDED = [11, 12, 13, 14, 15, 16, 23, 24, 25, 26, 27, 28];

  function segAngle(body, i, j) {
    var p = body[i], q = body[j];
    if (!p || !q || p.vis < 0.5 || q.vis < 0.5) return null;
    return Math.atan2(q.y - p.y, q.x - p.x) * 180 / Math.PI;
  }

  // 0..100 for how well the body matches the pose, plus a score per limb.
  function scorePose(pose, body, tol) {
    var total = 0, weight = 0, limbs = {};
    for (var s = 0; s < SEGS.length; s++) {
      var seg = SEGS[s], key = seg[0], isLeg = seg[5] < 1;
      for (var side = 0; side < 2; side++) {
        var target = (side ? pose.b : pose.a)[key];
        if (target === undefined) continue;
        var ang = segAngle(body, seg[1 + side * 2], seg[2 + side * 2]);
        if (ang === null && isLeg) continue;      // can't see your legs: they don't count
        var sc = ang === null ? 0 : clamp(1 - Math.abs(normAngle(ang - target)) / tol, 0, 1);
        limbs[(side ? "b" : "a") + key] = sc;
        total += sc * seg[5];
        weight += seg[5];
      }
    }
    return { total: weight ? total / weight * 100 : 0, limbs: limbs };
  }

  // =====================================================================
  //  SCREEN, CAMERA AND TRACKING (shared approach with Motion Pop)
  // =====================================================================

  var canvas = $("c");
  var ctx = canvas.getContext("2d");
  var video = document.createElement("video");
  video.playsInline = true;
  video.muted = true;

  var W = 0, H = 0;
  function resize() {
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
  function unit() { return Math.min(W, H); }

  var S = { bg: "silhouette", silColor: "purple", difficulty: "normal", volume: 0.8 };

  function coverMap() {
    var vw = video.videoWidth || 640, vh = video.videoHeight || 480;
    var s = Math.max(W / vw, H / vh);
    return { vw: vw, vh: vh, s: s, dx: (W - vw * s) / 2, dy: (H - vh * s) / 2 };
  }
  function mapPoint(lm, m) {   // always mirrored: dancing works like a mirror
    return { x: W - (lm.x * m.vw * m.s + m.dx), y: lm.y * m.vh * m.s + m.dy };
  }

  var landmarker = null, engine = "", makeLandmarker = null;
  var emptyMasks = 0, switchingEngine = false, detectFailed = false;
  var HAS_RVFC = "requestVideoFrameCallback" in HTMLVideoElement.prototype;
  var freshFrame = false, lastVideoTime = -1;
  var camCount = 0, camFps = 0, camReportedFps = 0;
  var inferMs = 0, detectCount = 0, detectFps = 0, statStamp = performance.now();
  function onCameraFrame() {
    freshFrame = true;
    camCount += 1;
    video.requestVideoFrameCallback(onCameraFrame);
  }

  function setStatus(msg) { $("status").textContent = msg; }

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
    camReportedFps = (track && track.getSettings && track.getSettings().frameRate) || 0;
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

  // Some GPUs track fine but return an empty silhouette mask (seen in headless
  // Chromium). If that keeps happening while a body is tracked, use the CPU.
  async function switchToCPU() {
    if (switchingEngine || engine !== "GPU" || !makeLandmarker) return;
    switchingEngine = true;
    try {
      var next = await makeLandmarker("CPU");
      var old = landmarker;
      landmarker = next; engine = "CPU";
      if (old) old.close();
    } catch (err) { /* keep the GPU tracker, just without a silhouette */ }
    emptyMasks = 0;
    switchingEngine = false;
  }

  // The tracked body, in screen coordinates, lightly smoothed.
  var body = null, bodySeen = 0;
  function updateBody(lms, now) {
    var m = coverMap();
    var fresh = !body || now - bodySeen > 400;
    if (fresh) body = {};
    for (var n = 0; n < NEEDED.length; n++) {
      var k = NEEDED[n], lm = lms[k];
      if (!lm) continue;
      var p = mapPoint(lm, m), vis = lm.visibility === undefined ? 1 : lm.visibility;
      var b = body[k];
      if (!b || fresh) body[k] = { x: p.x, y: p.y, vis: vis };
      else { b.x += (p.x - b.x) * 0.6; b.y += (p.y - b.y) * 0.6; b.vis = vis; }
    }
    bodySeen = now;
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
    var t0 = performance.now(), maskT = 0, got = false;
    try {
      landmarker.detectForVideo(video, now, function (r) {
        got = true;
        var lms = r.landmarks && r.landmarks[0];
        if (lms) updateBody(lms, now);
        var mask = r.segmentationMasks && r.segmentationMasks[0];
        if (S.bg === "silhouette" && mask) {
          var tm = performance.now();
          var visible = paintSilhouette(mask);
          maskT = performance.now() - tm;
          emptyMasks = visible ? 0 : emptyMasks + 1;
          if (emptyMasks >= 15) switchToCPU();
        } else {
          haveMask = false;
        }
      });
    } catch (err) {
      detectFailed = true;
      $("stats").textContent = "tracking error: " + err.message;
      return;
    }
    if (!got) return;
    var took = performance.now() - t0 - maskT;
    inferMs = inferMs ? inferMs * 0.9 + took * 0.1 : took;
    detectCount += 1;
  }

  // ---------- silhouette (as in Motion Pop) ----------
  var maskCanvas = document.createElement("canvas");
  var maskCtx = maskCanvas.getContext("2d");
  var maskImg = null, maskColor = "", haveMask = false;

  function paintSilhouette(mask) {
    var w = mask.width, h = mask.height;
    if (!maskImg || maskCanvas.width !== w || maskCanvas.height !== h) {
      maskCanvas.width = w; maskCanvas.height = h;
      maskImg = maskCtx.createImageData(w, h);
      maskColor = "";
    }
    var d = maskImg.data, hex = ACCENTS[S.silColor];
    if (maskColor !== hex) {
      var r = parseInt(hex.slice(1, 3), 16), g = parseInt(hex.slice(3, 5), 16), b = parseInt(hex.slice(5, 7), 16);
      for (var k = 0; k < d.length; k += 4) { d[k] = r; d[k + 1] = g; d[k + 2] = b; }
      maskColor = hex;
    }
    var a = mask.getAsFloat32Array(), solid = 0;
    for (var i = 0, j = 3; i < a.length; i++, j += 4) {
      var v = a[i];
      d[j] = (v - 0.35) * 1020;
      if (v > 0.5) solid++;
    }
    maskCtx.putImageData(maskImg, 0, 0);
    haveMask = true;
    return solid > a.length * 0.001;
  }

  // =====================================================================
  //  GAME
  // =====================================================================

  var mode = null;          // "camera" | "preview"
  var phase = "start";      // start | ready | song | end
  var ac = null, music = null, songStart = 0, nextStep = 0, pumpTimer = null;
  var results = [], chartIndex = 0, best = 0, liveScore = 0, liveLimbs = {};
  var score = 0, combo = 0, bestCombo = 0;

  function audioCtx() {
    if (!ac) {
      var AC = window.AudioContext || window.webkitAudioContext;
      ac = new AC({ latencyHint: "interactive" });
    }
    if (ac.state === "suspended") ac.resume();
    return ac;
  }

  function beatNow() {
    if (!ac || phase !== "song") return -1;
    var lat = ac.outputLatency || ac.baseLatency || 0;
    return (ac.currentTime - lat - songStart) / SPB;
  }

  function pump() {
    if (!music) return;
    while (nextStep < TOTAL_STEPS && songStart + nextStep * STEP < ac.currentTime + 0.15) {
      music.step(nextStep, songStart + nextStep * STEP);
      nextStep++;
    }
  }

  function startSong() {
    audioCtx();
    if (music) music.disconnect();
    music = createMusic(ac, ac.destination);
    music.setVolume(S.volume);
    songStart = ac.currentTime + 0.2;
    nextStep = 0;
    music.automate(songStart);
    results = []; chartIndex = 0; best = 0;
    score = 0; combo = 0; bestCombo = 0;
    updateScore();
    clearInterval(pumpTimer);
    pumpTimer = setInterval(pump, 25);
    pump();
    phase = "song";
    $("ready").classList.add("hide");
    $("end").classList.add("hide");
    $("cue").classList.remove("hide");
  }

  // Pause with the page: the song clock is the audio clock, so nothing drifts.
  document.addEventListener("visibilitychange", function () {
    if (!ac) return;
    if (document.hidden) ac.suspend(); else if (phase === "song") ac.resume();
  });

  function updateScore() {
    $("score").textContent = score;
    $("combo").textContent = combo > 1 ? "Streak ×" + combo : "";
  }

  function judge(i, value) {
    var j = JUDGE[0];
    for (var k = 0; k < JUDGE.length; k++) { if (value >= JUDGE[k].min) { j = JUDGE[k]; break; } }
    if (mode === "preview") j = { label: "", points: 0, color: C.white };
    results.push({ value: value, label: j.label, points: j.points });
    if (j.points > 0) {
      combo += 1;
      bestCombo = Math.max(bestCombo, combo);
      score += Math.round(j.points * (1 + Math.min(combo - 1, 10) * 0.1));
    } else {
      combo = 0;
    }
    updateScore();
    if (j.label) flash(j.label, j.color);
  }

  function flash(text, color) {
    var el = $("judge");
    el.textContent = text;
    el.style.color = color;
    el.classList.remove("show");
    void el.offsetWidth;     // restart the animation
    el.classList.add("show");
  }

  // Each frame: judge drops whose window has closed, track the best match in
  // the open window, and update the cue text.
  var lastCueText = "", lastCount = "";
  function runChart(beat) {
    var tol = TOLERANCE[S.difficulty] || 70;
    var cur = CHART[chartIndex];
    if (body && performance.now() - bodySeen < 400 && cur) {
      var sc = scorePose(getPose(cur[1]), body, tol);
      liveScore = sc.total; liveLimbs = sc.limbs;
    } else {
      liveScore = 0; liveLimbs = {};
    }
    if (cur && beat >= cur[0] - WINDOW_BEFORE) best = Math.max(best, liveScore);
    if (cur && beat > cur[0] + WINDOW_AFTER) {
      judge(chartIndex, best);
      chartIndex += 1;
      best = 0;
      cur = CHART[chartIndex];
    }
    var name = "", count = "";
    if (cur && beat >= FIRST_SHOWN) {
      name = getPose(cur[1]).name;
      var left = cur[0] - beat;
      if (left <= 3 && left > 0) count = String(Math.ceil(left));
      else if (left <= 0) count = "Drop!";
    } else if (beat < FIRST_SHOWN) {
      name = "Get ready";
    }
    if (name !== lastCueText) { $("pose-name").textContent = name; lastCueText = name; }
    if (count !== lastCount) { $("count").textContent = count; lastCount = count; }
    $("progress").style.width = clamp(beat / (BARS * 4), 0, 1) * 100 + "%";
  }

  function endSong() {
    phase = "end";
    clearInterval(pumpTimer);
    $("cue").classList.add("hide");
    var counts = { Perfect: 0, Great: 0, OK: 0, Miss: 0 }, base = 0;
    results.forEach(function (r) { if (counts[r.label] !== undefined) counts[r.label]++; base += r.points; });
    var pct = base / (CHART.length * 100) * 100;
    var rank = pct >= 90 ? "S" : pct >= 75 ? "A" : pct >= 55 ? "B" : pct >= 35 ? "C" : "D";
    if (mode === "preview") {
      $("end-title").textContent = "That's the routine";
      $("end-score").textContent = "";
      $("end-rank").textContent = "";
      $("end-detail").textContent = "Ready to try it with the camera? Every pose is scored on the drop.";
    } else {
      $("end-title").textContent = "Final score";
      $("end-score").textContent = score;
      $("end-rank").textContent = "Rank " + rank;
      $("end-detail").textContent = counts.Perfect + " perfect · " + counts.Great + " great · " + counts.OK + " ok · " + counts.Miss + " missed · best streak " + bestCombo;
    }
    $("end").classList.remove("hide");
  }

  // ---------- drawing ----------

  // Default legs for poses that leave them free, slightly apart.
  var FREE_LEGS = { a: { th: 98, sh: 95 }, b: { th: 82, sh: 85 } };

  function dir(deg) { var r = deg * Math.PI / 180; return { x: Math.cos(r), y: Math.sin(r) }; }

  // A stick figure for a pose, anchored at the shoulders' midpoint, scaled by
  // half the shoulder width (s). limbs: per-limb scores to color by.
  function drawFigure(pose, cx, cy, s, opt) {
    opt = opt || {};
    var base = opt.color || C.white, ok = opt.okColor || C.mint, limbs = opt.limbs;
    var lw = Math.max(3, s * (opt.thin ? 0.22 : 0.32));
    ctx.save();
    ctx.globalAlpha = opt.alpha || 1;
    ctx.lineCap = "round"; ctx.lineJoin = "round";
    function line(p, q, color, width) {
      ctx.strokeStyle = color; ctx.lineWidth = width || lw;
      ctx.beginPath(); ctx.moveTo(p.x, p.y); ctx.lineTo(q.x, q.y); ctx.stroke();
    }
    function limbColor(key) {
      if (!limbs || limbs[key] === undefined) return base;
      return limbs[key] > 0.8 ? ok : limbs[key] > 0.5 ? C.yellow : base;
    }
    var shA = { x: cx - s, y: cy }, shB = { x: cx + s, y: cy };
    var hipY = cy + 2.6 * s;
    var hipA = { x: cx - 0.72 * s, y: hipY }, hipB = { x: cx + 0.72 * s, y: hipY };
    // torso and head
    line(shA, shB, base); line(shA, hipA, base); line(shB, hipB, base); line(hipA, hipB, base);
    ctx.fillStyle = base;
    ctx.beginPath(); ctx.arc(cx, cy - 0.95 * s, 0.55 * s, 0, Math.PI * 2); ctx.fill();
    // arms
    [["a", shA], ["b", shB]].forEach(function (side) {
      var limb = pose[side[0]], sh = side[1];
      var e = dir(limb.ua), elbow = { x: sh.x + e.x * 1.35 * s, y: sh.y + e.y * 1.35 * s };
      var f = dir(limb.fa), wrist = { x: elbow.x + f.x * 1.25 * s, y: elbow.y + f.y * 1.25 * s };
      line(sh, elbow, limbColor(side[0] + "ua"));
      line(elbow, wrist, limbColor(side[0] + "fa"));
    });
    // legs: solid when the pose asks for them, faint when they're free
    [["a", hipA], ["b", hipB]].forEach(function (side) {
      var limb = pose[side[0]], hip = side[1], free = limb.th === undefined;
      var L = free ? FREE_LEGS[side[0]] : limb;
      var k = dir(L.th), knee = { x: hip.x + k.x * 1.9 * s, y: hip.y + k.y * 1.9 * s };
      var a = dir(L.sh), ankle = { x: knee.x + a.x * 1.8 * s, y: knee.y + a.y * 1.8 * s };
      ctx.globalAlpha = (opt.alpha || 1) * (free ? 0.3 : 1);
      line(hip, knee, free ? base : limbColor(side[0] + "th"));
      line(knee, ankle, free ? base : limbColor(side[0] + "sh"));
      ctx.globalAlpha = opt.alpha || 1;
    });
    ctx.restore();
  }

  function drawBackground() {
    ctx.fillStyle = "#000";
    ctx.fillRect(0, 0, W, H);
    if (mode !== "camera") return;
    var m = coverMap();
    if (S.bg === "camera" && video.readyState >= 2) {
      ctx.save();
      ctx.globalAlpha = 0.4;
      ctx.translate(W, 0); ctx.scale(-1, 1);
      ctx.drawImage(video, m.dx, m.dy, m.vw * m.s, m.vh * m.s);
      ctx.restore();
    }
    if (S.bg === "silhouette" && haveMask) {
      ctx.save();
      ctx.translate(W, 0); ctx.scale(-1, 1);
      ctx.drawImage(maskCanvas, m.dx, m.dy, m.vw * m.s, m.vh * m.s);
      ctx.restore();
    }
  }

  // Where the ghost goes: on your shoulders if we can see you, else centered.
  function ghostAnchor() {
    var b = body && performance.now() - bodySeen < 400 ? body : null;
    if (b && b[11] && b[12] && b[11].vis > 0.5 && b[12].vis > 0.5) {
      var s = Math.hypot(b[12].x - b[11].x, b[12].y - b[11].y) / 2;
      return { x: (b[11].x + b[12].x) / 2, y: (b[11].y + b[12].y) / 2, s: Math.max(s, unit() * 0.035), onBody: true };
    }
    return { x: W / 2, y: H * 0.34, s: unit() * 0.075, onBody: false };
  }

  function drawPlayerLines() {
    // A thin line on your own arms so you can see what the tracker sees.
    if (mode !== "camera" || !body || performance.now() - bodySeen > 400) return;
    ctx.save();
    ctx.strokeStyle = S.bg === "silhouette" && haveMask ? "#000" : C.mint;
    ctx.lineWidth = 3;
    [[11, 13], [13, 15], [12, 14], [14, 16], [11, 12], [23, 25], [25, 27], [24, 26], [26, 28]].forEach(function (pr) {
      var p = body[pr[0]], q = body[pr[1]];
      if (!p || !q || p.vis < 0.5 || q.vis < 0.5) return;
      ctx.beginPath(); ctx.moveTo(p.x, p.y); ctx.lineTo(q.x, q.y); ctx.stroke();
    });
    ctx.restore();
  }

  function drawNextCard(beat) {
    var nxt = CHART[chartIndex + 1];
    if (!nxt || beat < FIRST_SHOWN) return;
    var bw = Math.min(150, unit() * 0.28), bh = bw * 1.25;
    var x = W - bw - 18, y = H - bh - 46;
    ctx.save();
    ctx.fillStyle = "rgba(0,0,0,.72)";
    ctx.fillRect(x, y, bw, bh);
    ctx.fillStyle = "#8a8a8a";
    ctx.font = "11px ui-monospace, Menlo, monospace";
    ctx.fillText("NEXT", x + 10, y + 18);
    ctx.fillStyle = C.white;
    ctx.font = Math.round(bw * 0.13) + "px Anton, Impact, sans-serif";
    ctx.fillText(getPose(nxt[1]).name.toUpperCase(), x + 10, y + bh - 10);
    ctx.restore();
    drawFigure(getPose(nxt[1]), x + bw / 2, y + bh * 0.33, bw * 0.085, { thin: true, alpha: 0.9 });
  }

  function drawMeter() {
    var fill = $("meter-fill"), label = $("meter-label");
    if (mode === "preview") {
      fill.style.width = "0%";
      label.textContent = "Preview · no camera, no scoring";
      return;
    }
    var v = phase === "song" ? liveScore : 0;
    fill.style.width = v.toFixed(0) + "%";
    fill.style.background = v >= 85 ? C.orange : v >= 70 ? C.mint : v >= 50 ? C.yellow : "#555";
    label.textContent = "Match " + v.toFixed(0) + "%";
  }

  function updateStats(now) {
    if (now - statStamp < 1000) return;
    camFps = camCount * 1000 / (now - statStamp);
    detectFps = detectCount * 1000 / (now - statStamp);
    camCount = 0; detectCount = 0; statStamp = now;
    if (mode !== "camera" || detectFailed) return;
    var cam = HAS_RVFC ? camFps.toFixed(0) : "?";
    if (camReportedFps) cam += " (says " + Math.round(camReportedFps) + ")";
    $("stats").textContent = "camera " + cam + " fps · tracking " + detectFps.toFixed(0) + " fps\nmodel " +
      inferMs.toFixed(0) + " ms (" + engine + ")\n" + (navigator.onLine ? "on this device · online" : "on this device · offline");
  }

  // ready-screen checks: can we see shoulders, hands and legs?
  function updateReady() {
    if (phase !== "ready" || mode !== "camera") return;
    var b = body && performance.now() - bodySeen < 400 ? body : null;
    function seen(list) { return !!b && list.every(function (k) { return b[k] && b[k].vis > 0.5; }); }
    setCheck("chk-shoulders", seen([11, 12]));
    setCheck("chk-hands", seen([15, 16]));
    setCheck("chk-legs", seen([25, 26, 27, 28]));
  }
  function setCheck(id, ok) {
    var el = $(id);
    if (el.classList.contains("ok") !== ok) el.classList.toggle("ok", ok);
  }

  function frame(now) {
    if (mode === "camera") detect(now);
    var beat = beatNow();
    if (phase === "song") {
      runChart(beat);
      if (beat >= SONG_END_BEAT) endSong();
    }
    drawBackground();
    drawPlayerLines();
    if (phase === "song" && CHART[chartIndex] && beat >= FIRST_SHOWN) {
      var g = ghostAnchor();
      drawFigure(getPose(CHART[chartIndex][1]), g.x, g.y, g.s, {
        limbs: mode === "camera" ? liveLimbs : null,
        okColor: S.silColor === "mint" ? C.yellow : C.mint,
        alpha: g.onBody ? 0.85 : 1
      });
      drawNextCard(beat);
    }
    if (phase === "song") drawMeter();
    updateReady();
    updateStats(now);
    requestAnimationFrame(frame);
  }

  // ---------- settings ----------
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
  bindSelect("difficulty", "difficulty");
  $("silcolor-row").hidden = S.bg !== "silhouette";
  (function () {
    var el = $("volume"), out = $("v-volume");
    el.value = S.volume;
    function sync() {
      S.volume = parseFloat(el.value);
      out.textContent = Math.round(S.volume * 100) + "%";
      if (music) music.setVolume(S.volume);
    }
    el.addEventListener("input", sync);
    sync();
  })();

  // ---------- start ----------
  function showReady() {
    phase = "ready";
    $("start").classList.add("hide");
    $("ready").classList.remove("hide");
  }

  $("go-cam").addEventListener("click", async function () {
    var btn = $("go-cam");
    btn.disabled = true;
    audioCtx();     // unlock audio inside the tap
    try {
      await startCamera();
      mode = "camera";
      showReady();
    } catch (err) {
      btn.disabled = false;
      var why = err && err.message ? err.message.replace(/[.\s]+$/, "") : "Camera start failed";
      setStatus("Camera unavailable: " + why + ". You can still preview the routine.");
    }
  });
  $("go-preview").addEventListener("click", function () {
    audioCtx();
    mode = "preview";
    $("start").classList.add("hide");
    startSong();
  });
  $("go-song").addEventListener("click", function () { audioCtx(); startSong(); });
  $("again").addEventListener("click", function () {
    audioCtx();
    if (mode === "camera") { phase = "ready"; $("end").classList.add("hide"); $("ready").classList.remove("hide"); }
    else startSong();
  });

  // For automated checks only: lets a test render the song offline and score
  // poses directly. Nothing else uses it.
  if (location.hash === "#selftest") {
    window.__poseDrop = {
      createMusic: createMusic, scorePose: scorePose, getPose: getPose, BASE_POSES: BASE_POSES,
      CHART: CHART, STEP: STEP, TOTAL_STEPS: TOTAL_STEPS, BARS: BARS, SPB: SPB
    };
  }

  requestAnimationFrame(frame);
})();
