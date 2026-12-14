#!/usr/bin/env node
/**
 * Offline headless CLI renderer for pill-previs v2 + renderGuide handoff projects.
 * Uses local Three.js WebGL2 (headless Chrome/Chromium) + FFmpeg (H.264 / yuv420p, silent).
 * Produces clean MP4 (no overlay), timecoded QC contact sheet JPG, and QC manifest JSON.
 *
 * Usage:
 *   node scripts/render-handoff.mjs <input.json> --out <out.mp4>
 *     [--contact-sheet <sheet.jpg>] [--manifest <manifest.json>]
 *     [--tail-fit-sec <target-seconds>] [--tail-anchor-sec <anchor-seconds>]
 *     [--overwrite]
 *     [--sample-times "t0,t1,..."] [--sample-labels "L0|L1|..."]
 */

import { spawn } from 'node:child_process';
import { access, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';
import {
  validateHandoffProject,
  applyTailFitProfile,
  buildHandoffManifest,
} from '../src/handoff.js';
import {
  validateOutputTargets,
  createStagingSession,
} from './handoff-io.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');

function parseArgs(argv) {
  const opts = {
    input: null,
    out: null,
    contactSheet: null,
    manifest: null,
    tailFitSec: null,
    tailAnchorSec: undefined,
    overwrite: false,
    sampleTimes: [],
    sampleLabels: [],
    title: '',
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--out' || a === '-o') opts.out = argv[++i];
    else if (a === '--contact-sheet') opts.contactSheet = argv[++i];
    else if (a === '--manifest') opts.manifest = argv[++i];
    else if (a === '--tail-fit-sec') opts.tailFitSec = Number(argv[++i]);
    else if (a === '--tail-anchor-sec') opts.tailAnchorSec = Number(argv[++i]);
    else if (a === '--overwrite') opts.overwrite = true;
    else if (a === '--sample-times') opts.sampleTimes = argv[++i].split(',').map(Number);
    else if (a === '--sample-labels') opts.sampleLabels = argv[++i].split('|');
    else if (a === '--title') opts.title = argv[++i];
    else if (!a.startsWith('-') && !opts.input) opts.input = a;
  }
  return opts;
}

async function resolveFfmpeg() {
  if (process.env.WARKAI_FFMPEG) return process.env.WARKAI_FFMPEG;
  try {
    const localPath = (await readFile(path.join(REPO_ROOT, '.local/ffmpeg-path'), 'utf8')).trim();
    if (localPath) return localPath;
  } catch {}
  return 'ffmpeg';
}

async function findChrome() {
  const candidates = [
    process.env.WARKAI_CHROME,
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
    '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
  ].filter(Boolean);
  for (const c of candidates) {
    try { await access(c); return c; } catch {}
  }
  throw new Error('Chrome/Chromium tidak ditemukan. Atur WARKAI_CHROME=/path/to/chrome.');
}

async function readBody(req) {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  return Buffer.concat(chunks);
}

function defaultSamplesForManifest(manifest) {
  const dur = manifest.output.durationSec;
  const fps = manifest.output.fps;
  const endT = (manifest.output.frames - 1) / fps;
  const times = [0];
  const labels = ['00.00s f000 Start'];
  for (const c of manifest.cuts) {
    const pre = Math.max(0, (c.atFrame - 1) / fps);
    times.push(pre, c.atSec);
    labels.push(
      `${pre.toFixed(2)}s f${String(c.atFrame - 1).padStart(3, '0')} PreCut`,
      `${c.atSec.toFixed(2)}s f${String(c.atFrame).padStart(3, '0')} ${c.toShotId}`
    );
  }
  if (manifest.cuts.length === 0) {
    for (const frac of [0.25, 0.5, 0.75]) {
      const t = dur * frac;
      times.push(t);
      labels.push(`${t.toFixed(2)}s f${String(Math.round(t * fps)).padStart(3, '0')}`);
    }
  }
  times.push(endT);
  labels.push(`${endT.toFixed(2)}s f${String(manifest.output.frames - 1).padStart(3, '0')} End`);
  return { times, labels };
}

function buildHtml() {
  return `<!doctype html>
<html>
<head><meta charset="utf-8"><title>warkai-handoff-render</title></head>
<body style="margin:0;overflow:hidden;background:#000;">
<canvas id="c"></canvas>
<script type="module">
import * as THREE from 'three';
import {
  makeMonotoneSpline,
  createActorEvaluator,
  buildShotTimeline,
  locateHandoffShot,
  smoothstep,
} from '/src/handoff.js';

async function report(payload) {
  await fetch('/__done', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
}

function makeCapsuleMarker(spec) {
  const h = spec.heightM;
  const r = spec.radiusM;
  const cylH = Math.max(0.01, h - 2 * r);
  const g = new THREE.Group();
  const tc = document.createElement('canvas');
  tc.width = 64;
  tc.height = 512;
  const ctx = tc.getContext('2d');
  ctx.fillStyle = spec.flatColor;
  ctx.fillRect(0, 0, 64, 512);
  const sc = spec.stripeCenterHeightFraction ?? 0.5;
  const sh = spec.stripeHeightFraction ?? 0.104;
  ctx.fillStyle = spec.stripeColor;
  ctx.fillRect(0, (1 - (sc + sh / 2)) * 512, 64, sh * 512);
  const tex = new THREE.CanvasTexture(tc);
  tex.colorSpace = THREE.SRGBColorSpace;
  const geo = new THREE.CapsuleGeometry(r, cylH, 16, 32);
  const pos = geo.attributes.position;
  const uv = geo.attributes.uv;
  for (let i = 0; i < pos.count; i++) {
    uv.setY(i, Math.max(0, Math.min(1, (pos.getY(i) + h / 2) / h)));
  }
  uv.needsUpdate = true;
  const mesh = new THREE.Mesh(geo, new THREE.MeshStandardMaterial({ map: tex, roughness: 0.62, metalness: 0.04 }));
  mesh.position.y = h / 2;
  mesh.castShadow = true;
  mesh.receiveShadow = true;
  g.add(mesh);
  return g;
}

try {
  const payload = await (await fetch('/__project.json')).json();
  const project = payload.project;
  const meta = payload.sheetMeta;
  const sc = project.scene;
  const rg = project.renderGuide;
  const out = rg.output;
  const width = out.width;
  const height = out.height;
  const fps = out.fps;
  const totalFrames = Math.round(out.durationSec * fps);

  const canvas = document.getElementById('c');
  canvas.width = width;
  canvas.height = height;

  const renderer = new THREE.WebGLRenderer({ canvas, antialias: true, preserveDrawingBuffer: true });
  renderer.setSize(width, height, false);
  renderer.setPixelRatio(1);
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = THREE.PCFSoftShadowMap;
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 1.05;

  const scene = new THREE.Scene();
  const tracks = rg.propAndEffectTracks || [];
  const axialTrack = tracks.find((t) => t.kind === 'axial_rotation');
  const groundFxTrack = tracks.find((t) => t.kind === 'ground_fx_envelope');
  const handoffTrack = tracks.find((t) => t.kind === 'prop_handoff');
  const contactTrack = tracks.find((t) => t.kind === 'contact_pair');
  const spotEnvTrack = tracks.find((t) => t.kind === 'spot_envelope');

  scene.background = new THREE.Color(rg.environment?.background || (groundFxTrack ? '#d6ccb8' : '#cfc9be'));
  if (rg.environment?.fogColor && rg.environment?.fogDensity) {
    scene.fog = new THREE.FogExp2(rg.environment.fogColor, rg.environment.fogDensity);
  }

  const hemi = new THREE.HemisphereLight(0xfff7ec, 0x7c756b, axialTrack ? 0.55 : 0.95);
  scene.add(hemi);
  const keyLight = new THREE.DirectionalLight(0xfff4e0, axialTrack ? 0.55 : 1.15);
  keyLight.position.set(-3.2, 3.6, 1.5);
  keyLight.castShadow = true;
  keyLight.shadow.mapSize.set(1024, 1024);
  const dCam = groundFxTrack ? 12 : 6;
  keyLight.shadow.camera.left = -dCam;
  keyLight.shadow.camera.right = dCam;
  keyLight.shadow.camera.top = dCam;
  keyLight.shadow.camera.bottom = -dCam;
  scene.add(keyLight);

  const floor = new THREE.Mesh(
    new THREE.PlaneGeometry(80, 80),
    new THREE.MeshStandardMaterial({ color: rg.environment?.floorColor || '#b8ae9e', roughness: 0.9 })
  );
  floor.rotation.x = -Math.PI / 2;
  floor.position.y = -0.004;
  floor.receiveShadow = true;
  scene.add(floor);

  const markersSpec = rg.markers || {};
  const actorObjs = [];
  for (const a of sc.actors) {
    const spec = markersSpec[a.id];
    if (!spec) continue;
    const mesh = makeCapsuleMarker(spec);
    scene.add(mesh);
    actorObjs.push({ id: a.id, mesh, evalPos: createActorEvaluator(a.path) });
  }

  const overrides = rg.geometryOverrides?.propTransforms || {};
  for (const p of sc.props || []) {
    if (axialTrack && (p.id === axialTrack.propId || p.id === axialTrack.light?.propId)) continue;
    if (contactTrack && (p.id === contactTrack.tracks?.primary?.propId || p.id === contactTrack.tracks?.secondary?.propId)) continue;
    if (handoffTrack && p.id === handoffTrack.propId) continue;

    const ov = overrides[p.id];
    const mat = new THREE.MeshStandardMaterial({ color: p.color || '#888888', roughness: 0.78, metalness: 0.05 });
    if (ov) {
      const [w, h, d] = ov.dimensionsXYZm;
      const [cx, cy, cz] = ov.centerXYZm;
      const m = new THREE.Mesh(new THREE.BoxGeometry(w, h, d), mat);
      m.position.set(cx, cy, cz);
      m.castShadow = h > 0.03;
      m.receiveShadow = true;
      scene.add(m);
    } else if (p.type === 'doorway') {
      const g = new THREE.Group();
      const w = p.w || 1.1, h = p.h || 2.1, d = p.d || 0.2, pw = 0.09;
      const l = new THREE.Mesh(new THREE.BoxGeometry(pw, h, d), mat); l.position.set(-w / 2 + pw / 2, h / 2, 0);
      const r = new THREE.Mesh(new THREE.BoxGeometry(pw, h, d), mat); r.position.set(w / 2 - pw / 2, h / 2, 0);
      const top = new THREE.Mesh(new THREE.BoxGeometry(w, 0.12, d), mat); top.position.set(0, h - 0.06, 0);
      g.add(l, r, top);
      g.position.set(p.x, p.y || 0, p.z);
      g.rotation.y = THREE.MathUtils.degToRad(p.rot || 0);
      scene.add(g);
    } else if (p.type === 'slab') {
      const w = p.w || 1, h = p.h || 1, d = p.d || 1;
      const m = new THREE.Mesh(new THREE.BoxGeometry(w, h, d), mat);
      const isGroundSlab = p.flushGround === true || p.id === 'p_ground' || p.id === 'p_floor';
      const cy = isGroundSlab ? -h / 2 : (p.y !== undefined ? p.y : h / 2);
      m.position.set(p.x, cy, p.z);
      m.rotation.y = THREE.MathUtils.degToRad(p.rot || 0);
      m.castShadow = h > 0.05;
      m.receiveShadow = true;
      scene.add(m);
    } else if (p.type === 'cylinder') {
      const r = p.r || 0.15, h = p.h || 1.2;
      const m = new THREE.Mesh(new THREE.CylinderGeometry(r, r, h, 16), mat);
      m.position.set(p.x, (p.y || 0) + h / 2, p.z);
      m.castShadow = true;
      m.receiveShadow = true;
      scene.add(m);
    } else if (p.type === 'sphere') {
      const r = p.r || 0.25;
      const m = new THREE.Mesh(new THREE.SphereGeometry(r, 20, 16), mat);
      m.position.set(p.x, (p.y || 0) + r, p.z);
      m.castShadow = true;
      scene.add(m);
    }
  }

  // Generic track: axial_rotation (rotating sphere + attached indicator + optional fixed spotlight)
  let axialUpdater = null;
  if (axialTrack) {
    const [gx, gy, gz] = axialTrack.centerXYZm;
    const gr = axialTrack.radiusM || 0.125;
    const baseY = axialTrack.baseYM ?? (gy - gr - 0.08);
    const standH = Math.max(0.02, gy - gr - baseY + 0.02);
    const stand = new THREE.Mesh(
      new THREE.CylinderGeometry(0.015, 0.055, standH, 16),
      new THREE.MeshStandardMaterial({ color: '#474c52', roughness: 0.6 })
    );
    stand.position.set(gx, baseY + standH / 2, gz);
    scene.add(stand);

    const sphereGroup = new THREE.Group();
    sphereGroup.position.set(gx, gy, gz);
    const sphereMesh = new THREE.Mesh(
      new THREE.SphereGeometry(gr, 36, 24),
      new THREE.MeshStandardMaterial({ color: axialTrack.color || '#2e6f95', roughness: 0.72 })
    );
    sphereMesh.castShadow = true;
    sphereMesh.receiveShadow = true;
    sphereGroup.add(sphereMesh);
    for (let i = 0; i < 6; i++) {
      const ring = new THREE.Mesh(
        new THREE.TorusGeometry(gr + 0.001, 0.0015, 6, 40),
        new THREE.MeshStandardMaterial({ color: '#5898bd', roughness: 0.8 })
      );
      ring.rotation.y = (i * Math.PI) / 6;
      sphereGroup.add(ring);
    }
    const ind = axialTrack.indicator || { color: '#ff4737', radiusM: 0.024, localY: 0.02 };
    const ly = ind.localY || 0.02;
    const lz = -Math.sqrt(Math.max(0.0001, gr * gr - ly * ly)) - 0.002;
    const indicator = new THREE.Mesh(
      new THREE.CylinderGeometry(ind.radiusM || 0.024, ind.radiusM || 0.024, 0.004, 24),
      new THREE.MeshStandardMaterial({ color: ind.color || '#ff4737', roughness: 0.45 })
    );
    indicator.rotation.x = Math.PI / 2;
    indicator.position.set(0, ly, lz);
    sphereGroup.add(indicator);
    scene.add(sphereGroup);

    if (axialTrack.light) {
      const [fx, fy, fz] = axialTrack.light.centerXYZm;
      const dirX = Math.sign(gx - fx) || 1;
      const fg = new THREE.Group();
      fg.position.set(fx, fy, fz);
      const body = new THREE.Mesh(new THREE.CylinderGeometry(0.022, 0.026, 0.14, 16), new THREE.MeshStandardMaterial({ color: '#dbd8ce', roughness: 0.5 }));
      body.rotation.z = Math.PI / 2;
      const lens = new THREE.Mesh(new THREE.CylinderGeometry(0.024, 0.024, 0.01, 16), new THREE.MeshStandardMaterial({ color: '#fffce8', emissive: '#fff6c4', emissiveIntensity: 1.8 }));
      lens.rotation.z = Math.PI / 2;
      lens.position.x = dirX * 0.072;
      fg.add(body, lens);
      scene.add(fg);

      const spot = new THREE.SpotLight(0xfff5d6, 6.5, 2.5, Math.PI / 5.5, 0.35, 1.0);
      spot.position.set(fx + dirX * 0.08, fy, fz);
      spot.target.position.set(gx, gy, gz);
      scene.add(spot, spot.target);
    }

    const yawSpline = makeMonotoneSpline(
      axialTrack.keys.map((k) => k[0]),
      axialTrack.keys.map((k) => k[1])
    );
    axialUpdater = (t) => { sphereGroup.rotation.y = yawSpline(t); };
  }

  // Generic track: ground_fx_envelope (ground strips + particles + point wash)
  let groundFxUpdater = null;
  if (groundFxTrack) {
    const lt = groundFxTrack.groundStrips;
    const stripMats = [];
    const tg = new THREE.Group();
    if (lt) {
      for (const xSide of lt.xM) {
        for (let i = 0; i < lt.countPerSide; i++) {
          const z = lt.zFirstM + i * lt.spacingM;
          const m = new THREE.MeshBasicMaterial({ color: i % 2 === 0 ? lt.color : lt.accentColor, transparent: true, opacity: 0 });
          stripMats.push(m);
          const strip = new THREE.Mesh(new THREE.BoxGeometry(0.06, 0.015, 0.18), m);
          strip.position.set(xSide, 0.018, z);
          tg.add(strip);
        }
      }
      scene.add(tg);
    }
    const particleMat = new THREE.MeshBasicMaterial({ color: groundFxTrack.particles?.color || '#ffe0a2', transparent: true, opacity: 0 });
    const particles = [];
    const cnt = groundFxTrack.particles?.count || 20;
    for (let i = 0; i < cnt; i++) {
      const m = new THREE.Mesh(new THREE.SphereGeometry(0.026, 8, 8), particleMat);
      scene.add(m);
      particles.push({ mesh: m, phase: i / cnt, xOff: (((i * 37) % 100) / 100 - 0.5) * 0.5 });
    }
    const ww = groundFxTrack.washLight || { color: '#ffae57', maxIntensity: 3.0, offsetXYZm: [0, 0.2, 0.2] };
    const wash = new THREE.PointLight(new THREE.Color(ww.color), 0, 5.5, 1.4);
    scene.add(wash);
    const actor = actorObjs.find((a) => a.id === groundFxTrack.actorId) || actorObjs[0];
    groundFxUpdater = (t) => {
      const env = smoothstep(groundFxTrack.fadeInSec[0], groundFxTrack.fadeInSec[1], t) *
        (1 - smoothstep(groundFxTrack.fadeOutSec[0], groundFxTrack.fadeOutSec[1], t));
      for (let i = 0; i < stripMats.length; i++) stripMats[i].opacity = env * 0.85;
      particleMat.opacity = env * 0.7;
      const ap = actor ? actor.mesh.position : new THREE.Vector3();
      for (const d of particles) {
        const u = (d.phase + t * 0.85) % 1;
        d.mesh.position.set(ap.x + d.xOff * (0.4 + u), 0.03 + u * 0.25, ap.z - 0.15 - u * 1.4);
      }
      wash.position.set(ap.x + ww.offsetXYZm[0], ap.y + ww.offsetXYZm[1], ap.z + ww.offsetXYZm[2]);
      wash.intensity = ww.maxIntensity * env;
    };
  }

  // Generic track: prop_handoff (world anchor -> actor-relative offset)
  let handoffUpdater = null;
  if (handoffTrack) {
    const dims = handoffTrack.dimensionsXYZm || [0.16, 0.02, 0.12];
    const g = new THREE.Group();
    const m = new THREE.Mesh(
      new THREE.BoxGeometry(dims[0], dims[1], dims[2]),
      new THREE.MeshStandardMaterial({ color: handoffTrack.color || '#f7f7f2', roughness: 0.5 })
    );
    g.add(m);
    scene.add(g);
    const actor = actorObjs.find((a) => a.id === handoffTrack.actorId) || actorObjs[0];
    const [bx, by, bz] = handoffTrack.baseXYZm;
    const [ox, oy, oz] = handoffTrack.carryOffsetXYZm;
    handoffUpdater = (t) => {
      const b = smoothstep(handoffTrack.blendSec[0], handoffTrack.blendSec[1], t);
      const ap = actor ? actor.mesh.position : new THREE.Vector3();
      g.position.set(bx + (ap.x + ox - bx) * b, by + (oy - by) * b, bz + (ap.z + oz - bz) * b);
    };
  }

  // Generic track: contact_pair (primary + secondary prop with optional contact lock) + spot_envelope
  let contactUpdater = null;
  if (contactTrack) {
    const tr = contactTrack.tracks;
    const pX = makeMonotoneSpline(tr.primary.keys.map((k) => k[0]), tr.primary.keys.map((k) => k[1]));
    const pY = makeMonotoneSpline(tr.primary.keys.map((k) => k[0]), tr.primary.keys.map((k) => k[2]));
    const pZ = makeMonotoneSpline(tr.primary.keys.map((k) => k[0]), tr.primary.keys.map((k) => k[3]));
    const sX = makeMonotoneSpline(tr.secondary.keys.map((k) => k[0]), tr.secondary.keys.map((k) => k[1]));
    const sY = makeMonotoneSpline(tr.secondary.keys.map((k) => k[0]), tr.secondary.keys.map((k) => k[2]));
    const sZ = makeMonotoneSpline(tr.secondary.keys.map((k) => k[0]), tr.secondary.keys.map((k) => k[3]));
    const pDims = tr.primary.dimensionsXYZm || [0.05, 0.03, 0.08];
    const sDims = tr.secondary.dimensionsXYZm || [0.025, 0.005, 0.30];
    const primaryG = new THREE.Group();
    primaryG.add(new THREE.Mesh(new THREE.BoxGeometry(pDims[0], pDims[1], pDims[2]), new THREE.MeshStandardMaterial({ color: tr.primary.color || '#d0b88a', roughness: 0.5 })));
    scene.add(primaryG);
    const secondaryG = new THREE.Group();
    const shaft = new THREE.Mesh(new THREE.BoxGeometry(sDims[0], sDims[1], sDims[2]), new THREE.MeshStandardMaterial({ color: tr.secondary.color || '#eac74e', roughness: 0.4 }));
    shaft.position.z = sDims[2] / 2;
    secondaryG.add(shaft);
    if (Array.isArray(tr.secondary.axisUnit)) {
      secondaryG.quaternion.setFromUnitVectors(new THREE.Vector3(0, 0, 1), new THREE.Vector3(...tr.secondary.axisUnit).normalize());
    }
    scene.add(secondaryG);
    const cc = tr.secondary.contactConstraint;
    let sLight = null;
    if (spotEnvTrack) {
      sLight = new THREE.SpotLight(0xffdfb0, 0, 3.0, Math.PI / 4.5, 0.65, 1.2);
      const lp = spotEnvTrack.positionXYZm || [-0.5, 0.1, 1.0];
      const lt = spotEnvTrack.targetXYZm || [0.5, 0.02, 1.0];
      sLight.position.set(lp[0], lp[1], lp[2]);
      sLight.target.position.set(lt[0], lt[1], lt[2]);
      scene.add(sLight, sLight.target);
    }
    contactUpdater = (t) => {
      const px = pX(t), py = pY(t), pz = pZ(t);
      primaryG.position.set(px, py, pz);
      if (cc && t >= cc.startSec - 1e-6 && t <= cc.endSec + 1e-6) {
        secondaryG.position.set(px + cc.offsetXYZm[0], py + cc.offsetXYZm[1], pz + cc.offsetXYZm[2]);
      } else {
        secondaryG.position.set(sX(t), sY(t), sZ(t));
      }
      if (sLight && spotEnvTrack) {
        sLight.intensity = (spotEnvTrack.maxIntensity || 2.8) *
          smoothstep(spotEnvTrack.fadeInSec[0], spotEnvTrack.fadeInSec[1], t) *
          (1 - smoothstep(spotEnvTrack.fadeOutSec[0], spotEnvTrack.fadeOutSec[1], t));
      }
    };
  }

  const timeline = buildShotTimeline(project);
  const camera = new THREE.PerspectiveCamera(45, width / height, 0.01, 150);
  camera.filmGauge = 36;
  const camFx = rg.cameraEffects || null;

  const sampleFrames = (meta.sampleTimes || []).map((st, idx) => ({
    frame: Math.max(0, Math.min(totalFrames - 1, Math.round(st * fps))),
    label: (meta.sampleLabels && meta.sampleLabels[idx]) || (st.toFixed(2) + 's'),
    img: null,
  }));
  const sampleByFrame = new Map();
  for (const sf of sampleFrames) {
    if (!sampleByFrame.has(sf.frame)) sampleByFrame.set(sf.frame, []);
    sampleByFrame.get(sf.frame).push(sf);
  }

  for (let f = 0; f < totalFrames; f++) {
    const t = f / fps;
    for (const a of actorObjs) {
      const [ax, ay, az] = a.evalPos(t);
      a.mesh.position.set(ax, ay, az);
    }
    if (axialUpdater) axialUpdater(t);
    if (groundFxUpdater) groundFxUpdater(t);
    if (handoffUpdater) handoffUpdater(t);
    if (contactUpdater) contactUpdater(t);

    const loc = locateHandoffShot(timeline, t);
    let [px, py, pz] = loc.camera.position;
    let [tx, ty, tz] = loc.camera.target;
    let rl = loc.camera.rl || 0;
    if (camFx?.verticalBobHz && camFx?.verticalBobAmpM) {
      const w = Math.PI * 2 * camFx.verticalBobHz;
      const dy = Math.sin(w * t) * camFx.verticalBobAmpM;
      py += dy;
      ty += dy * 0.3;
    }
    camera.position.set(px, py, pz);
    camera.setFocalLength(loc.camera.mm);
    camera.lookAt(tx, ty, tz);
    if (Math.abs(rl) > 1e-5) camera.rotateZ(THREE.MathUtils.degToRad(rl));

    renderer.render(scene, camera);

    if (sampleByFrame.has(f)) {
      const snap = document.createElement('canvas');
      snap.width = width;
      snap.height = height;
      const sctx = snap.getContext('2d');
      if (out.flipHorizontalAtExport) {
        sctx.translate(width, 0);
        sctx.scale(-1, 1);
      }
      sctx.drawImage(canvas, 0, 0);
      for (const sf of sampleByFrame.get(f)) sf.img = snap;
    }

    const blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/png'));
    const r = await fetch('/__frame?index=' + f, { method: 'POST', headers: { 'Content-Type': 'image/png' }, body: blob });
    if (!r.ok) throw new Error('Frame upload gagal pada frame ' + f);
  }

  if (sampleFrames.length > 0 && meta.wantSheet) {
    const isLandscape = width >= height;
    const cellW = isLandscape ? 426 : 270;
    const cellH = Math.round((cellW * height) / width);
    const pad = 10, barH = 28, headH = 44;
    const cols = Math.min(isLandscape ? 3 : 4, sampleFrames.length);
    const rows = Math.ceil(sampleFrames.length / cols);
    const sheet = document.createElement('canvas');
    sheet.width = cols * (cellW + pad) + pad;
    sheet.height = headH + rows * (cellH + barH + pad) + pad;
    const ctx = sheet.getContext('2d');
    ctx.fillStyle = '#151b1c';
    ctx.fillRect(0, 0, sheet.width, sheet.height);
    ctx.fillStyle = '#c3e5b4';
    ctx.font = 'bold 16px system-ui, sans-serif';
    ctx.fillText(meta.title || 'warkai-previz-visual QC sheet', pad, 28);
    for (let i = 0; i < sampleFrames.length; i++) {
      const sf = sampleFrames[i];
      const col = i % cols, row = Math.floor(i / cols);
      const x = pad + col * (cellW + pad), y = headH + row * (cellH + barH + pad);
      ctx.fillStyle = '#20282a';
      ctx.fillRect(x, y, cellW, barH);
      ctx.fillStyle = '#eef2ec';
      ctx.font = '12px ui-monospace, monospace';
      ctx.fillText(sf.label, x + 8, y + 18);
      if (sf.img) ctx.drawImage(sf.img, x, y + barH, cellW, cellH);
    }
    const jpgBlob = await new Promise((resolve) => sheet.toBlob(resolve, 'image/jpeg', 0.92));
    if (jpgBlob) await fetch('/__sheet', { method: 'POST', headers: { 'Content-Type': 'image/jpeg' }, body: jpgBlob });
  }

  await report({ ok: true, frames: totalFrames });
} catch (err) {
  await report({ ok: false, error: err?.stack || err?.message || String(err) });
}
</script>
</body>
</html>`;
}

async function resolveFfprobe(ffmpegBin) {
  if (process.env.WARKAI_FFPROBE) return process.env.WARKAI_FFPROBE;
  if (ffmpegBin && path.isAbsolute(ffmpegBin)) {
    const sibling = path.join(path.dirname(ffmpegBin), 'ffprobe');
    try { await access(sibling); return sibling; } catch {}
  }
  return 'ffprobe';
}

async function probeFrameCount(ffprobeBin, videoPath) {
  return new Promise((resolve, reject) => {
    const p = spawn(ffprobeBin, [
      '-v', 'error',
      '-select_streams', 'v:0',
      '-count_packets',
      '-show_entries', 'stream=nb_read_packets,nb_frames',
      '-of', 'json',
      videoPath,
    ], { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '', err = '';
    p.stdout.on('data', (d) => { out += d.toString(); });
    p.stderr.on('data', (d) => { err += d.toString(); });
    p.on('error', reject);
    p.on('close', (code) => {
      if (code !== 0) return reject(new Error(`ffprobe gagal (${code}): ${err.trim()}`));
      try {
        const parsed = JSON.parse(out);
        const st = parsed?.streams?.[0];
        const n = Number(st?.nb_frames || st?.nb_read_packets);
        if (!Number.isInteger(n) || n <= 0) {
          return reject(new Error(`ffprobe tidak mengembalikan jumlah frame valid: ${out.trim()}`));
        }
        resolve(n);
      } catch (e) {
        reject(new Error(`Output ffprobe tidak valid: ${e.message}`));
      }
    });
  });
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (!opts.input || !opts.out) {
    console.error('Pemakaian: node scripts/render-handoff.mjs <input.json> --out <out.mp4> [--contact-sheet <sheet.jpg>] [--manifest <manifest.json>] [--tail-fit-sec <target-seconds>] [--tail-anchor-sec <anchor-seconds>] [--overwrite]');
    process.exit(1);
  }
  const inputPath = path.resolve(opts.input);
  const { targets } = validateOutputTargets({
    inputPath,
    overwrite: opts.overwrite,
    outputs: [
      { role: 'video', path: opts.out },
      opts.contactSheet ? { role: 'contactSheet', path: opts.contactSheet } : null,
      opts.manifest ? { role: 'manifest', path: opts.manifest } : null,
    ],
  });

  const raw = JSON.parse(await readFile(inputPath, 'utf8'));
  let project = validateHandoffProject(raw);
  if (opts.tailFitSec !== null) {
    project = applyTailFitProfile(project, {
      targetDurationSec: opts.tailFitSec,
      anchorSec: opts.tailAnchorSec,
    });
  }
  const manifest = buildHandoffManifest(project);
  const outCfg = manifest.output;
  const defSamples = defaultSamplesForManifest(manifest);
  const sampleTimes = opts.sampleTimes.length ? opts.sampleTimes : defSamples.times;
  const sampleLabels = opts.sampleLabels.length ? opts.sampleLabels : defSamples.labels;

  const staging = await createStagingSession(targets, { overwrite: opts.overwrite });
  const stagedMp4 = staging.stagedPath('video');
  const stagedSheet = staging.stagedPath('contactSheet');

  const ffmpegBin = await resolveFfmpeg();
  const ffprobeBin = await resolveFfprobe(ffmpegBin);
  const ff = spawn(ffmpegBin, [
    '-hide_banner', '-loglevel', 'error', '-y',
    '-f', 'image2pipe', '-framerate', String(outCfg.fps), '-vcodec', 'png', '-i', 'pipe:0',
    '-an',
    ...(outCfg.flipHorizontalAtExport ? ['-vf', 'hflip'] : []),
    '-c:v', 'libx264', '-preset', 'medium', '-crf', '19', '-pix_fmt', 'yuv420p',
    '-frames:v', String(outCfg.frames),
    '-movflags', '+faststart',
    stagedMp4,
  ], { stdio: ['pipe', 'ignore', 'pipe'] });
  let ffErr = '';
  ff.stderr.on('data', (d) => { ffErr = (ffErr + d.toString()).slice(-2000); });
  const ffDone = new Promise((resolve, reject) => {
    ff.on('close', (c) => (c === 0 ? resolve() : reject(new Error(`FFmpeg gagal (${c}): ${ffErr}`))));
    ff.on('error', reject);
  });

  let received = 0, resolveDone, rejectDone;
  const donePromise = new Promise((res, rej) => { resolveDone = res; rejectDone = rej; });

  const bridge = {
    name: 'warkai-handoff-bridge',
    configureServer(server) {
      server.middlewares.use(async (req, res, next) => {
        if (req.url === '/__render.html') {
          res.statusCode = 200;
          res.setHeader('Content-Type', 'text/html; charset=utf-8');
          res.end(await server.transformIndexHtml(req.url, buildHtml()));
          return;
        }
        if (req.url === '/__project.json') {
          res.statusCode = 200;
          res.setHeader('Content-Type', 'application/json');
          res.end(JSON.stringify({
            project,
            sheetMeta: {
              wantSheet: Boolean(stagedSheet),
              sampleTimes,
              sampleLabels,
              title: opts.title || `${manifest.sceneId} · ${outCfg.width}x${outCfg.height} ${outCfg.fps}fps (${outCfg.durationSec}s)`,
            },
          }));
          return;
        }
        if (req.url?.startsWith('/__frame') && req.method === 'POST') {
          try {
            const buf = await readBody(req);
            await new Promise((resolve, reject) => ff.stdin.write(buf, (e) => (e ? reject(e) : resolve())));
            received++;
            res.statusCode = 200;
            res.end('ok');
          } catch (e) {
            res.statusCode = 500;
            res.end(e.message);
            rejectDone(e);
          }
          return;
        }
        if (req.url === '/__sheet' && req.method === 'POST') {
          const buf = await readBody(req);
          if (stagedSheet) {
            await writeFile(stagedSheet, buf);
          }
          res.statusCode = 200;
          res.end('ok');
          return;
        }
        if (req.url === '/__done' && req.method === 'POST') {
          const buf = await readBody(req);
          res.statusCode = 200;
          res.end('ok');
          try { resolveDone(JSON.parse(buf.toString('utf8'))); } catch (e) { rejectDone(e); }
          return;
        }
        next();
      });
    },
  };

  const server = await createServer({
    root: REPO_ROOT,
    plugins: [bridge],
    server: { host: '127.0.0.1', port: 0, strictPort: false },
    logLevel: 'error',
  });
  await server.listen();
  const port = server.httpServer.address().port;
  const profileDir = await mkdtemp(path.join(tmpdir(), 'warkai-handoff-chrome-'));
  const chrome = spawn(await findChrome(), [
    '--headless=new', '--no-first-run', '--no-default-browser-check',
    '--disable-background-networking', '--disable-sync', '--disable-extensions',
    '--mute-audio', '--enable-webgl', '--ignore-gpu-blocklist',
    `--user-data-dir=${profileDir}`,
    `http://127.0.0.1:${port}/__render.html`,
  ], { stdio: ['ignore', 'ignore', 'pipe'] });
  let chromeErr = '';
  chrome.stderr.on('data', (d) => { chromeErr = (chromeErr + d.toString()).slice(-1500); });
  chrome.on('exit', (code) => {
    if (code !== null && code !== 0) rejectDone(new Error(`Chrome berhenti (${code}): ${chromeErr}`));
  });

  const timer = setTimeout(() => rejectDone(new Error('Render handoff melewati batas 180 detik')), 180_000);
  try {
    const res = await donePromise;
    if (!res.ok) throw new Error(res.error || 'Render gagal');
    ff.stdin.end();
    await ffDone;
    const probedFrames = await probeFrameCount(ffprobeBin, stagedMp4);
    await staging.commit({
      expectedFrames: outCfg.frames,
      receivedFrames: received,
      probedFrames,
      manifestObj: manifest,
      requireContactSheet: Boolean(stagedSheet),
    });
    console.log(JSON.stringify({
      ok: true,
      video: staging.finalPath('video'),
      contactSheet: staging.finalPath('contactSheet'),
      manifest: staging.finalPath('manifest'),
      frames: probedFrames,
      ...outCfg,
      tailFitProfile: manifest.tailFitProfile,
    }, null, 2));
  } catch (err) {
    await staging.abort();
    throw err;
  } finally {
    clearTimeout(timer);
    try { ff.stdin.destroy(); } catch {}
    chrome.kill('SIGTERM');
    setTimeout(() => { try { chrome.kill('SIGKILL'); } catch {} }, 1500).unref();
    await server.close().catch(() => {});
    await rm(profileDir, { recursive: true, force: true }).catch(() => {});
  }
}

main().catch((err) => {
  console.error(err?.message || err);
  process.exit(1);
});
