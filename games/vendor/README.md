# games/vendor — third-party files, served from this site

The games load these from here instead of from a CDN, so a game page never
contacts another server. Each game page sets a Content-Security-Policy that
only allows files from this site, which is what enforces that: if a file is
not here, the browser refuses to fetch it.

Nothing in this folder is edited. To update, replace the files wholesale and
update the table.

| Path | What | Source | License |
| --- | --- | --- | --- |
| `mediapipe/vision_bundle.mjs`, `mediapipe/wasm/*` | MediaPipe Tasks Vision 0.10.14 | npm `@mediapipe/tasks-vision@0.10.14` (`npm pack`) | Apache-2.0 (see `/LICENSE-APACHE`) |
| `models/pose_landmarker_lite.task` | Pose Landmarker (lite, float16, v1) | `storage.googleapis.com/mediapipe-models/pose_landmarker/pose_landmarker_lite/float16/1/` | Apache-2.0 (see `/LICENSE-APACHE`) |
| `fonts/anton-latin.woff2` | Anton, Latin subset | Google Fonts | SIL OFL 1.1 (`fonts/OFL-anton.txt`) |
| `fonts/inter-latin-var.woff2` | Inter variable 400–700, Latin subset | Google Fonts | SIL OFL 1.1 (`fonts/OFL-inter.txt`) |

SHA-256 at the time they were added:

```
e77f281f9619150d937023c355bae170e9120e3b9e43f1e23a2a7bee07197669  mediapipe/vision_bundle.mjs
9440cf0cc0cea21800e31581ec32aeedcc5fbf9df4509796bbc7d3f99e52ab9c  mediapipe/wasm/vision_wasm_internal.js
f82a8e6c05e08a44cc9f9e7ec5f845935bcbb1b1500ebe8c2f4812fb4e2917dc  mediapipe/wasm/vision_wasm_internal.wasm
abe9b6fbeaf86fcb53a5edce3926c82ccb0619e18fed4d9d9ce561ee7f55e054  mediapipe/wasm/vision_wasm_nosimd_internal.js
38b61feab2fd7934e05cbe9f68baa308978a5e3b7f85c1913bb8ae89b8ef8b97  mediapipe/wasm/vision_wasm_nosimd_internal.wasm
59929e1d1ee95287735ddd833b19cf4ac46d29bc7afddbbf6753c459690d574a  models/pose_landmarker_lite.task
```

The browser loads only one of the two WebAssembly builds: the SIMD one on any
current browser, the `nosimd` one on old ones.
