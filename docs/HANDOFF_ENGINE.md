# Reusable Handoff Engine (`pill-previs` v2 + `renderGuide`)

This repository includes a content-agnostic handoff engine for deterministic 3D previz blocking, per-frame timeline evaluation, offline silent H.264 (`yuv420p`) MP4 rendering, timecoded contact sheets, and QC manifests.

All durations, frame rates, aspect ratios, hard cut boundaries, actor blocking paths, prop tracks, and camera keyframes come strictly from the project JSON input.

## Core Modules & CLI Scripts

- `src/handoff.js`:
  - `validateHandoffProject(input)`: strict validation for `pill-previs` v2 + `renderGuide` projects (frame-aligned durations, exact shot sum match, ordered `cam.k` keyframes, valid capsule marker references). Rejects malformed inputs with explicit errors instead of silently dropping beats or reframing.
  - `makeMonotoneSpline(xs, ys)` / `createActorEvaluator(pathStr)`: Fritsch–Carlson monotone cubic Hermite interpolation on `X/Z` with grounded `Y=0`, preserving flat holds without overshoot.
  - `buildShotTimeline(project)` / `locateHandoffShot(timeline, timeSec)`: exact hard-cut shot lookup and camera keyframe interpolation (`p`, `t`, `mm`, `rl`).
  - `applyTailFitProfile(masterInput, { targetDurationSec, anchorSec })`: **optional, opt-in** shorter reference profile. Never mutates the master project. Preserves `[0, anchorSec]` 1:1 (including all earlier hard cuts) and smoothly remaps `[anchorSec, sourceDurationSec] -> [anchorSec, targetDurationSec]` across actor paths, the final shot's `cam.k`, and `propAndEffectTracks` so closing payoff beats remain visible.
  - `buildHandoffManifest(project)`: deterministic JSON manifest recording resolution, aspect ratio, fps, total frame count, silent audio flag, hard cut timecodes/frames, and tail-fit metadata.
- `scripts/validate-handoff.mjs`: CLI validator that prints the deterministic manifest JSON or exits non-zero with a clear validation error.
- `scripts/handoff-io.mjs`: canonical path collision guard (rejects input === output including aliases/symlinks, rejects output === output collisions, blocks overwriting existing files unless `--overwrite` is explicitly passed) and staged per-file promotion (files are staged locally and promoted per-file in order `video` → `contactSheet` → `manifest` with `manifest` strictly last only after render completion and `ffprobe` frame-count verification; in default mode each file uses atomic no-clobber hard link / `COPYFILE_EXCL`, and any mid-promotion failure rolls back only files promoted by that session without touching pre-existing files).
- `scripts/render-handoff.mjs`: offline Three.js WebGL2 (headless Chrome via Vite) + FFmpeg (`libx264`, `yuv420p`, silent) renderer producing MP4, timecoded contact sheet JPEG, and QC manifest JSON. Pass `--overwrite` explicitly when replacing existing output files.

## Usage

### 1. Validate a project JSON

```bash
npm run validate:handoff -- examples/handoff/studio-turntable-24s.json
```

### 2. Render offline MP4 + contact sheet + QC manifest

```bash
npm run render:handoff -- examples/handoff/studio-turntable-24s.json \
  --out .local/qc/studio-turntable-24s.mp4 \
  --contact-sheet .local/qc/studio-turntable-24s-sheet.jpg \
  --manifest .local/qc/studio-turntable-24s-manifest.json
```

### 3. Optional shorter reference profile (non-destructive)

Use `--tail-fit-sec` (and optional `--tail-anchor-sec`, defaulting to the start of the last shot) only when an external reference pipeline requires a shorter clip duration. The master JSON is never modified and remains the single source of truth for full-length production output.

```bash
npm run render:handoff -- examples/handoff/studio-turntable-24s.json \
  --tail-fit-sec 20 \
  --tail-anchor-sec 17 \
  --out .local/qc/studio-turntable-20s-tailfit.mp4 \
  --contact-sheet .local/qc/studio-turntable-20s-tailfit-sheet.jpg \
  --manifest .local/qc/studio-turntable-20s-tailfit-manifest.json
```

## Generic Synthetic Fixtures (`examples/handoff/`)

1. `studio-turntable-24s.json` — `24.000s`, `9:16` (`432×768`), `30 fps`, 4 shots with 3 hard cuts (`5 / 11 / 17s`), `flipHorizontalAtExport: true`, two grounded capsules, and `axial_rotation` track with a fixed spotlight.
2. `courtyard-sprint-18s.json` — `18.000s`, `9:16` (`432×768`), `30 fps`, 1 continuous take, ground slab flush at `Y=0`, start/finish gates, and `ground_fx_envelope` fade-in/out track.
3. `corridor-glide-6s.json` — `6.000s`, `16:9` (`1280×720`), `24 fps`, 1 continuous first-person architectural glide with camera roll (`rl`) and `cameraEffects` vertical oscillation.
