# Checkpoint: Reusable Handoff Engine Sync

## Scope & Principles

- Standardizes the **previz output contract and reusable offline rendering pipeline** for any project input (`pill-previs` v2 + `renderGuide`).
- Completely content-agnostic: all durations, frame rates, aspect ratios, hard cut boundaries, actor paths, prop tracks, and camera keyframes are driven by the project JSON.
- Optional shorter reference duration (`--tail-fit-sec`) is strictly opt-in, never global default, never mutates master JSON, and preserves `[0, anchorSec]` 1:1 while compressing only the closing tail segment.
- Strict validation rejects malformed schemas, non-frame-aligned durations, shot-sum mismatches, invalid keyframes, or invalid tail-fit anchors explicitly rather than silently dropping beats or altering framing.

## Capability → Module → Test Mapping

| Previz Output Standard | Implementation | Automated Test / Verification |
|---|---|---|
| Strict input validation & explicit errors | `validateHandoffProject` (`src/handoff.js`), `scripts/validate-handoff.mjs` | `src/handoff.test.js`: valid fixtures + explicit rejection of bad duration, shot sum, `cam.k`, unknown marker |
| Grounded capsule blocking (`Y=0`, flat holds, zero overshoot) | `makeMonotoneSpline`, `parseActorPath`, `createActorEvaluator` (`src/handoff.js`) | `src/handoff.test.js`: flat-hold & monotone bounds check |
| Exact hard-cut boundaries & normalized `cam.k` evaluation | `buildShotTimeline`, `locateHandoffShot` (`src/handoff.js`) | `src/handoff.test.js`: exact frame-level cut boundary checks (`f149→f150`, `f509→f510`) |
| Optional non-mutating tail-fit reference profile | `applyTailFitProfile` (`src/handoff.js`), `--tail-fit-sec` / `--tail-anchor-sec` (`scripts/render-handoff.mjs`) | `src/handoff.test.js`: master immutability, 1:1 preservation of `0..anchorSec`, closing payoff preservation, invalid anchor/target rejection |
| Offline silent H.264/`yuv420p` MP4 + single-pass export flip + timecoded contact sheet + QC manifest | `scripts/render-handoff.mjs`, `buildHandoffManifest` (`src/handoff.js`) | Offline renders of 3 synthetic fixtures + 2 tail-fit profiles verified with `ffprobe` and visual contact sheet inspection |
| Path safety, no-clobber per-file publish (manifest last), & session-owned rollback | `validateOutputTargets`, `createStagingSession` (`scripts/handoff-io.mjs`), `probeFrameCount` (`scripts/render-handoff.mjs`) | `src/handoff-io.test.js`: input/output & symlink collision, output/output collision, no-overwrite default, partial/mismatched frame rejection, concurrent two-session no-clobber race, and mid-promotion rollback on second output |
| Multi-aspect & multi-fps generalization (`9:16` 30fps, `16:9` 24fps, camera roll/bob, flush ground slabs) | `scripts/render-handoff.mjs`, `examples/handoff/*.json` | `corridor-glide-6s.json` (`1280×720`, `24 fps`, `144f`), `courtyard-sprint-18s.json` (`432×768`, `30 fps`), `studio-turntable-24s.json` (`432×768`, `30 fps`) |

## Clean-Checkout Reproduction

Requirements: Node.js `>= 22.12.0`, FFmpeg (`ffmpeg` + `ffprobe` in `PATH`), and Google Chrome / Chromium (or `CHROME_PATH` env var).

```bash
npm ci
npm test
npm run build

# Validate all synthetic fixtures
npm run validate:handoff -- examples/handoff/studio-turntable-24s.json
npm run validate:handoff -- examples/handoff/courtyard-sprint-18s.json
npm run validate:handoff -- examples/handoff/corridor-glide-6s.json

# Render offline MP4 + contact sheet + manifest (outputs go to gitignored .local/)
npm run render:handoff -- examples/handoff/studio-turntable-24s.json \
  --out .local/qc-sync/studio-turntable-24s.mp4 \
  --contact-sheet .local/qc-sync/studio-turntable-24s-sheet.jpg \
  --manifest .local/qc-sync/studio-turntable-24s-manifest.json

npm run render:handoff -- examples/handoff/studio-turntable-24s.json \
  --tail-fit-sec 20 --tail-anchor-sec 17 \
  --out .local/qc-sync/studio-turntable-20s-tailfit.mp4 \
  --contact-sheet .local/qc-sync/studio-turntable-20s-tailfit-sheet.jpg \
  --manifest .local/qc-sync/studio-turntable-20s-tailfit-manifest.json

npm run render:handoff -- examples/handoff/courtyard-sprint-18s.json \
  --tail-fit-sec 15 --tail-anchor-sec 12 \
  --out .local/qc-sync/courtyard-sprint-15s-tailfit.mp4 \
  --contact-sheet .local/qc-sync/courtyard-sprint-15s-tailfit-sheet.jpg \
  --manifest .local/qc-sync/courtyard-sprint-15s-tailfit-manifest.json

npm run render:handoff -- examples/handoff/corridor-glide-6s.json \
  --out .local/qc-sync/corridor-glide-6s.mp4 \
  --contact-sheet .local/qc-sync/corridor-glide-6s-sheet.jpg \
  --manifest .local/qc-sync/corridor-glide-6s-manifest.json
```

## Actual Verified Results

- `npm test`: **23 / 23 passed** (`src/model.test.js` 8/8 + `src/handoff.test.js` 8/8 + `src/handoff-io.test.js` 7/7).
- `npm run build`: **passed** (`vite build`, 206ms).
- Offline renders verified via `ffprobe`:
  - `studio-turntable-24s.mp4`: `h264`, `yuv420p`, `432×768` (`9:16`), `30/1 fps`, `720` frames, `24.000000s`, `nb_streams: 1` (silent).
  - `studio-turntable-20s-tailfit.mp4`: `h264`, `yuv420p`, `432×768` (`9:16`), `30/1 fps`, `600` frames, `20.000000s`, `nb_streams: 1` (silent).
  - `courtyard-sprint-15s-tailfit.mp4`: `h264`, `yuv420p`, `432×768` (`9:16`), `30/1 fps`, `450` frames, `15.000000s`, `nb_streams: 1` (silent).
  - `corridor-glide-6s.mp4`: `h264`, `yuv420p`, `1280×720` (`16:9`), `24/1 fps`, `144` frames, `6.000000s`, `nb_streams: 1` (silent).

## Known Limitations

- `scripts/render-handoff.mjs` requires a local Chromium/Chrome binary with WebGL2 support and `ffmpeg` in `PATH`.
- Contact sheets are rendered via HTML5 2D `<canvas>` inside headless Chrome so builds do not depend on FFmpeg's optional `drawtext` filter.
- `applyTailFitProfile` requires `anchorSec >= lastShot.start` so earlier hard-cut boundaries are never silently shifted.

## Rollback

To revert this feature branch without touching `main`:

```bash
git checkout main
git branch -D feat/previz-handoff-engine-sync
```
