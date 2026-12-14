/**
 * Reusable handoff module for pill-previs v2 + renderGuide projects.
 * Provides:
 *  - Fritsch-Carlson monotone cubic Hermite splines (flat-hold safe, overshoot-free)
 *  - Strict validation with explicit errors (never silently drops beats or reframes)
 *  - Optional, opt-in tail-fit duration profile (preserves 0..anchorSec 1:1)
 *  - Deterministic timeline/camera/actor evaluation and QC manifest generation
 */

const HEX_COLOR = /^#[0-9a-f]{6}$/i;
const VALID_FPS = [24, 25, 30];
const VALID_ASPECTS = ['16:9', '9:16', '4:3', '1:1', '21:9', '48:9'];

export function clamp(v, lo, hi) {
  return Math.max(lo, Math.min(hi, v));
}

export function smoothstep(a, b, x) {
  const t = clamp((x - a) / Math.max(1e-9, b - a), 0, 1);
  return t * t * (3 - 2 * t);
}

/**
 * Fritsch-Carlson monotone cubic Hermite spline.
 * Preserves flat holds (consecutive equal y values stay strictly flat)
 * and prevents overshoot past control points.
 */
export function makeMonotoneSpline(xs, ys) {
  const n = xs.length;
  if (n === 0) return () => 0;
  if (n === 1) return () => ys[0];
  const d = new Array(n - 1);
  const m = new Array(n).fill(0);
  for (let i = 0; i < n - 1; i++) {
    const h = xs[i + 1] - xs[i];
    d[i] = h > 1e-12 ? (ys[i + 1] - ys[i]) / h : 0;
  }
  m[0] = d[0];
  m[n - 1] = d[n - 2];
  for (let i = 1; i < n - 1; i++) {
    if (d[i - 1] * d[i] <= 0) {
      m[i] = 0;
    } else {
      const h0 = xs[i] - xs[i - 1];
      const h1 = xs[i + 1] - xs[i];
      const w1 = 2 * h1 + h0;
      const w2 = h1 + 2 * h0;
      m[i] = (w1 + w2) / (w1 / d[i - 1] + w2 / d[i]);
    }
  }
  for (let i = 0; i < n - 1; i++) {
    if (Math.abs(d[i]) < 1e-12) {
      m[i] = 0;
      m[i + 1] = 0;
    } else {
      const a = m[i] / d[i];
      const b = m[i + 1] / d[i];
      const s = a * a + b * b;
      if (s > 9) {
        const tau = 3 / Math.sqrt(s);
        m[i] = tau * a * d[i];
        m[i + 1] = tau * b * d[i];
      }
    }
  }
  return (x) => {
    if (x <= xs[0]) return ys[0];
    if (x >= xs[n - 1]) return ys[n - 1];
    let lo = 0;
    let hi = n - 1;
    while (hi - lo > 1) {
      const mid = (lo + hi) >> 1;
      if (xs[mid] <= x) lo = mid;
      else hi = mid;
    }
    const h = xs[lo + 1] - xs[lo];
    if (h <= 1e-12) return ys[lo];
    const t = (x - xs[lo]) / h;
    const t2 = t * t;
    const t3 = t2 * t;
    return (
      (2 * t3 - 3 * t2 + 1) * ys[lo] +
      (t3 - 2 * t2 + t) * h * m[lo] +
      (-2 * t3 + 3 * t2) * ys[lo + 1] +
      (t3 - t2) * h * m[lo + 1]
    );
  };
}

/**
 * Parse pill-previs v2 actor path string: "sec:x,z,y,yaw sec:x,z,y,yaw ..."
 */
export function parseActorPath(pathStr) {
  if (typeof pathStr !== 'string' || !pathStr.trim()) {
    throw new Error('Handoff tidak valid: actor.path harus berupa string mark waktu.');
  }
  const pts = pathStr
    .trim()
    .split(/\s+/)
    .map((tok) => {
      const [tStr, coordStr] = tok.split(':');
      const coords = (coordStr || '').split(',').map(Number);
      const t = Number(tStr);
      if (!Number.isFinite(t) || coords.length < 3 || coords.some((n) => !Number.isFinite(n))) {
        throw new Error(`Handoff tidak valid: token path tidak valid "${tok}".`);
      }
      return { t, x: coords[0], z: coords[1], y: coords[2] || 0, yaw: coords[3] || 0 };
    })
    .sort((a, b) => a.t - b.t);
  return pts;
}

export function formatActorPath(pts) {
  return pts
    .map((p) => `${Number(p.t.toFixed(4))}:${p.x},${p.z},${p.y},${p.yaw}`)
    .join(' ');
}

export function createActorEvaluator(pathStr) {
  const pts = parseActorPath(pathStr);
  const ts = pts.map((p) => p.t);
  const sx = makeMonotoneSpline(ts, pts.map((p) => p.x));
  const sz = makeMonotoneSpline(ts, pts.map((p) => p.z));
  return (t) => [sx(t), 0, sz(t)];
}

/**
 * Validate a pill-previs v2 + renderGuide handoff project.
 * Throws explicit descriptive errors rather than silently dropping fields or beats.
 */
export function validateHandoffProject(input) {
  const fail = (msg) => {
    throw new Error(`Handoff tidak valid: ${msg}`);
  };
  const finite = (n, lo, hi, label) => {
    if (typeof n !== 'number' || !Number.isFinite(n) || n < lo || n > hi) {
      fail(`${label} harus angka valid dalam rentang [${lo}, ${hi}]`);
    }
  };

  if (!input || typeof input !== 'object') fail('root harus berupa objek JSON');
  if (input.app !== 'pill-previs' || input.version !== 2) {
    fail('app harus "pill-previs" dan version harus 2');
  }
  const sc = input.scene;
  const rg = input.renderGuide;
  if (!sc || typeof sc !== 'object') fail('scene tidak ditemukan');
  if (!rg || typeof rg !== 'object') fail('renderGuide tidak ditemukan');

  const out = rg.output;
  if (!out || typeof out !== 'object') fail('renderGuide.output tidak ditemukan');
  if (!VALID_ASPECTS.includes(out.aspect)) fail(`renderGuide.output.aspect tidak didukung (${out.aspect})`);
  if (!VALID_FPS.includes(out.fps)) fail(`renderGuide.output.fps harus salah satu dari ${VALID_FPS.join('/')}`);
  finite(out.durationSec, 1 / out.fps, 1800, 'renderGuide.output.durationSec');
  if (!Number.isInteger(out.width) || out.width < 64 || out.width > 1920 || out.width % 2 !== 0) {
    fail('renderGuide.output.width harus bilangan genap 64..1920');
  }
  if (!Number.isInteger(out.height) || out.height < 64 || out.height > 1920 || out.height % 2 !== 0) {
    fail('renderGuide.output.height harus bilangan genap 64..1920');
  }
  if (Math.abs(out.durationSec * out.fps - Math.round(out.durationSec * out.fps)) > 1e-5) {
    fail(`renderGuide.output.durationSec (${out.durationSec}) harus kelipatan 1 frame pada ${out.fps} fps`);
  }
  if (typeof out.flipHorizontalAtExport !== 'boolean') {
    fail('renderGuide.output.flipHorizontalAtExport harus boolean');
  }

  // Validate actors & markers
  if (!Array.isArray(sc.actors)) fail('scene.actors harus berupa array');
  const actorIds = new Set();
  for (const a of sc.actors) {
    if (!a.id || typeof a.id !== 'string') fail('setiap actor wajib memiliki id string');
    if (actorIds.has(a.id)) fail(`actor.id duplikat: ${a.id}`);
    actorIds.add(a.id);
    parseActorPath(a.path);
  }
  if (rg.markers && typeof rg.markers === 'object') {
    for (const [id, m] of Object.entries(rg.markers)) {
      if (!actorIds.has(id)) fail(`renderGuide.markers merujuk actor yang tidak ada: ${id}`);
      finite(m.heightM, 0.1, 10, `markers.${id}.heightM`);
      finite(m.radiusM, 0.02, 2, `markers.${id}.radiusM`);
      if (!HEX_COLOR.test(m.flatColor || '')) fail(`markers.${id}.flatColor harus #RRGGBB`);
      if (!HEX_COLOR.test(m.stripeColor || '')) fail(`markers.${id}.stripeColor harus #RRGGBB`);
    }
  }

  // Validate shots & cam.k
  if (!Array.isArray(sc.shots) || sc.shots.length < 1) fail('scene.shots minimal 1 shot');
  let sumDur = 0;
  const shotIds = new Set();
  for (const s of sc.shots) {
    if (!s.id || typeof s.id !== 'string') fail('setiap shot wajib memiliki id');
    if (shotIds.has(s.id)) fail(`shot.id duplikat: ${s.id}`);
    shotIds.add(s.id);
    finite(s.dur, 1 / out.fps, 600, `shot ${s.id}.dur`);
    if (Math.abs(s.dur * out.fps - Math.round(s.dur * out.fps)) > 1e-5) {
      fail(`shot ${s.id}.dur (${s.dur}) harus kelipatan 1 frame pada ${out.fps} fps`);
    }
    sumDur += s.dur;
    const ks = s.cam?.k;
    if (!Array.isArray(ks) || ks.length < 2) {
      fail(`shot ${s.id}.cam.k wajib berisi minimal 2 keyframe`);
    }
    let prevU = -1;
    for (const k of ks) {
      finite(k.u, 0, 1, `shot ${s.id}.cam.k.u`);
      if (k.u < prevU - 1e-9) fail(`shot ${s.id}.cam.k.u harus terurut menaik`);
      prevU = k.u;
      if (!Array.isArray(k.p) || k.p.length !== 3 || k.p.some((n) => !Number.isFinite(n))) {
        fail(`shot ${s.id}.cam.k.p harus vektor [x,y,z]`);
      }
      if (!Array.isArray(k.t) || k.t.length !== 3 || k.t.some((n) => !Number.isFinite(n))) {
        fail(`shot ${s.id}.cam.k.t harus vektor [x,y,z]`);
      }
      finite(k.mm, 10, 250, `shot ${s.id}.cam.k.mm`);
      if (k.rl !== undefined) finite(k.rl, -180, 180, `shot ${s.id}.cam.k.rl`);
    }
  }
  if (Math.abs(sumDur - out.durationSec) > 1e-4) {
    fail(`jumlah durasi shot (${sumDur}s) tidak cocok dengan renderGuide.output.durationSec (${out.durationSec}s)`);
  }

  return structuredClone(input);
}

/**
 * Build shot timeline evaluators from validated handoff project.
 */
export function buildShotTimeline(project) {
  let cursor = 0;
  return project.scene.shots.map((s) => {
    const start = cursor;
    const end = cursor + s.dur;
    cursor = end;
    const ks = s.cam.k;
    const us = ks.map((k) => k.u);
    return {
      id: s.id,
      name: s.name || s.id,
      start,
      end,
      dur: s.dur,
      px: makeMonotoneSpline(us, ks.map((k) => k.p[0])),
      py: makeMonotoneSpline(us, ks.map((k) => k.p[1])),
      pz: makeMonotoneSpline(us, ks.map((k) => k.p[2])),
      tx: makeMonotoneSpline(us, ks.map((k) => k.t[0])),
      ty: makeMonotoneSpline(us, ks.map((k) => k.t[1])),
      tz: makeMonotoneSpline(us, ks.map((k) => k.t[2])),
      mm: makeMonotoneSpline(us, ks.map((k) => k.mm)),
      rl: makeMonotoneSpline(us, ks.map((k) => k.rl || 0)),
    };
  });
}

export function locateHandoffShot(timeline, timeSec) {
  for (let i = 0; i < timeline.length; i++) {
    const sh = timeline[i];
    if (timeSec < sh.end - 1e-8 || i === timeline.length - 1) {
      const localTime = clamp(timeSec - sh.start, 0, sh.dur);
      const u = clamp(localTime / Math.max(1e-9, sh.dur), 0, 1);
      return {
        shot: sh,
        index: i,
        localTime,
        u,
        camera: {
          position: [sh.px(u), sh.py(u), sh.pz(u)],
          target: [sh.tx(u), sh.ty(u), sh.tz(u)],
          mm: sh.mm(u),
          rl: sh.rl(u),
        },
      };
    }
  }
  return null;
}

/**
 * Optional, opt-in tail-fit reference profile (shortens final segment only).
 * Never mutates the input master object.
 * Preserves [0, anchorSec] 1:1 (including all hard cuts before/at anchorSec),
 * and smoothly compresses [anchorSec, masterDur] -> [anchorSec, targetDur] across
 * actor paths, final shot(s) cam.k, and propAndEffectTracks so closing payoffs stay intact.
 */
export function applyTailFitProfile(masterInput, { targetDurationSec, anchorSec } = {}) {
  const master = validateHandoffProject(masterInput);
  const fps = master.renderGuide.output.fps;
  const masterDur = master.renderGuide.output.durationSec;

  if (typeof targetDurationSec !== 'number' || !Number.isFinite(targetDurationSec)) {
    throw new Error('Tail-fit tidak valid: targetDurationSec harus angka.');
  }
  if (targetDurationSec >= masterDur) {
    throw new Error(`Tail-fit tidak valid: targetDurationSec (${targetDurationSec}s) harus lebih kecil dari master (${masterDur}s).`);
  }
  if (Math.abs(targetDurationSec * fps - Math.round(targetDurationSec * fps)) > 1e-5) {
    throw new Error(`Tail-fit tidak valid: targetDurationSec (${targetDurationSec}s) harus kelipatan 1 frame pada ${fps} fps.`);
  }

  // Default anchor: start of the last shot (preserves all earlier cuts 1:1)
  const timeline = buildShotTimeline(master);
  const lastShot = timeline[timeline.length - 1];
  const resolvedAnchor = anchorSec !== undefined ? anchorSec : lastShot.start;

  if (typeof resolvedAnchor !== 'number' || !Number.isFinite(resolvedAnchor) || resolvedAnchor < 0) {
    throw new Error('Tail-fit tidak valid: anchorSec harus >= 0.');
  }
  if (resolvedAnchor >= targetDurationSec) {
    throw new Error(`Tail-fit tidak valid: anchorSec (${resolvedAnchor}s) harus < targetDurationSec (${targetDurationSec}s).`);
  }
  if (resolvedAnchor < lastShot.start - 1e-6) {
    throw new Error(
      `Tail-fit tidak valid: anchorSec (${resolvedAnchor}s) mendahului awal shot terakhir (${lastShot.start}s) dan akan menggeser cut sebelumnya.`
    );
  }

  const masterTail = masterDur - resolvedAnchor;
  const targetTail = targetDurationSec - resolvedAnchor;
  const scale = targetTail / masterTail;
  const mapTime = (t) => (t <= resolvedAnchor ? t : Number((resolvedAnchor + (t - resolvedAnchor) * scale).toFixed(4)));

  const out = structuredClone(master);

  // 1. Remap actor paths strictly for t > resolvedAnchor
  for (const a of out.scene.actors) {
    const pts = parseActorPath(a.path).map((p) => ({ ...p, t: mapTime(p.t) }));
    a.path = formatActorPath(pts);
  }

  // 2. Update last shot duration & remap its cam.k normalized u values
  const outLastShot = out.scene.shots[out.scene.shots.length - 1];
  const oldShotStart = lastShot.start;
  const oldShotDur = outLastShot.dur;
  const newShotDur = Number((targetDurationSec - oldShotStart).toFixed(6));
  if (Math.abs(newShotDur * fps - Math.round(newShotDur * fps)) > 1e-5) {
    throw new Error(`Tail-fit tidak valid: durasi shot terakhir (${newShotDur}s) bukan kelipatan frame pada ${fps} fps.`);
  }
  outLastShot.dur = newShotDur;
  for (const k of outLastShot.cam.k) {
    const tWorldOld = oldShotStart + k.u * oldShotDur;
    const tWorldNew = mapTime(tWorldOld);
    k.u = Number(clamp((tWorldNew - oldShotStart) / newShotDur, 0, 1).toFixed(6));
  }

  // 3. Remap generic propAndEffectTracks timestamps
  const tracks = out.renderGuide.propAndEffectTracks || [];
  for (const tr of tracks) {
    if (Array.isArray(tr.keys)) {
      tr.keys = tr.keys.map((row) => [mapTime(row[0]), ...row.slice(1)]);
    }
    if (Array.isArray(tr.fadeInSec)) tr.fadeInSec = tr.fadeInSec.map(mapTime);
    if (Array.isArray(tr.fadeOutSec)) tr.fadeOutSec = tr.fadeOutSec.map(mapTime);
    if (Array.isArray(tr.blendSec)) tr.blendSec = tr.blendSec.map(mapTime);
    if (tr.contactConstraint) {
      if (typeof tr.contactConstraint.startSec === 'number') {
        tr.contactConstraint.startSec = mapTime(tr.contactConstraint.startSec);
      }
      if (typeof tr.contactConstraint.endSec === 'number') {
        tr.contactConstraint.endSec = mapTime(tr.contactConstraint.endSec);
      }
    }
    if (tr.tracks && typeof tr.tracks === 'object') {
      for (const sub of Object.values(tr.tracks)) {
        if (!sub || typeof sub !== 'object') continue;
        if (Array.isArray(sub.keys)) {
          sub.keys = sub.keys.map((row) => [mapTime(row[0]), ...row.slice(1)]);
        }
        if (Array.isArray(sub.holdSec)) sub.holdSec = sub.holdSec.map(mapTime);
        if (sub.contactConstraint) {
          if (typeof sub.contactConstraint.startSec === 'number') {
            sub.contactConstraint.startSec = mapTime(sub.contactConstraint.startSec);
          }
          if (typeof sub.contactConstraint.endSec === 'number') {
            sub.contactConstraint.endSec = mapTime(sub.contactConstraint.endSec);
          }
        }
      }
    }
  }

  out.renderGuide.output.durationSec = targetDurationSec;
  out.renderGuide.tailFitProfile = {
    sourceDurationSec: masterDur,
    targetDurationSec,
    anchorSec: resolvedAnchor,
    tailScale: Number(scale.toFixed(6)),
    preservesEarlierCuts: true,
  };

  return validateHandoffProject(out);
}

/**
 * Build deterministic QC manifest for a handoff project.
 */
export function buildHandoffManifest(project) {
  const valid = validateHandoffProject(project);
  const out = valid.renderGuide.output;
  const timeline = buildShotTimeline(valid);
  const cuts = timeline.slice(1).map((sh) => ({
    atSec: Number(sh.start.toFixed(6)),
    atFrame: Math.round(sh.start * out.fps),
    toShotId: sh.id,
  }));
  return {
    schema: 'warkai-handoff-manifest/1',
    sceneId: valid.scene.sceneId || valid.scene.sceneName || 'untitled',
    revision: valid.renderGuide.revision || 'R01',
    output: {
      width: out.width,
      height: out.height,
      aspect: out.aspect,
      fps: out.fps,
      durationSec: out.durationSec,
      frames: Math.round(out.durationSec * out.fps),
      flipHorizontalAtExport: out.flipHorizontalAtExport,
      audio: false,
    },
    tailFitProfile: valid.renderGuide.tailFitProfile || null,
    cuts,
    shots: timeline.map((sh) => ({
      id: sh.id,
      name: sh.name,
      startSec: Number(sh.start.toFixed(6)),
      endSec: Number(sh.end.toFixed(6)),
      durationSec: sh.dur,
      startFrame: Math.round(sh.start * out.fps),
      endFrameExclusive: Math.round(sh.end * out.fps),
    })),
  };
}
