import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  validateOutputTargets,
  createStagingSession,
} from '../scripts/handoff-io.mjs';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');

test('validateOutputTargets rejects input-output collisions including relative aliases and symlinks', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'warkai-io-test-'));
  try {
    const master = path.join(dir, 'master.json');
    await writeFile(master, '{"master":true}', 'utf8');

    // Direct match (even with overwrite: true!)
    assert.throws(
      () =>
        validateOutputTargets({
          inputPath: master,
          overwrite: true,
          outputs: [{ role: 'manifest', path: master }],
        }),
      /tidak boleh sama dengan file input/
    );

    // Relative alias match
    const relAlias = path.join(dir, '.', '..', path.basename(dir), 'master.json');
    assert.throws(
      () =>
        validateOutputTargets({
          inputPath: master,
          overwrite: true,
          outputs: [{ role: 'video', path: relAlias }],
        }),
      /tidak boleh sama dengan file input/
    );

    // Symlink pointing to input
    const linkToMaster = path.join(dir, 'alias-manifest.json');
    await symlink(master, linkToMaster);
    assert.throws(
      () =>
        validateOutputTargets({
          inputPath: master,
          overwrite: true,
          outputs: [{ role: 'manifest', path: linkToMaster }],
        }),
      /tidak boleh sama dengan file input/
    );

    // Master file remains bit-for-bit untouched
    assert.equal(await readFile(master, 'utf8'), '{"master":true}');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('validateOutputTargets rejects output-output collisions including symlinks', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'warkai-io-test-'));
  try {
    const master = path.join(dir, 'master.json');
    await writeFile(master, '{}', 'utf8');

    const outA = path.join(dir, 'out.mp4');
    assert.throws(
      () =>
        validateOutputTargets({
          inputPath: master,
          outputs: [
            { role: 'video', path: outA },
            { role: 'manifest', path: outA },
          ],
        }),
      /bertabrakan/
    );

    // Symlink alias between two outputs
    const linkB = path.join(dir, 'out-link.mp4');
    await symlink(outA, linkB);
    assert.throws(
      () =>
        validateOutputTargets({
          inputPath: master,
          overwrite: true,
          outputs: [
            { role: 'video', path: outA },
            { role: 'contactSheet', path: linkB },
          ],
        }),
      /bertabrakan/
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('validateOutputTargets rejects overwriting existing files by default and allows explicit overwrite', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'warkai-io-test-'));
  try {
    const master = path.join(dir, 'master.json');
    const existingMp4 = path.join(dir, 'existing.mp4');
    await writeFile(master, '{"ok":1}', 'utf8');
    await writeFile(existingMp4, 'EXISTING_VIDEO_DATA', 'utf8');

    assert.throws(
      () =>
        validateOutputTargets({
          inputPath: master,
          overwrite: false,
          outputs: [{ role: 'video', path: existingMp4 }],
        }),
      /sudah ada.*--overwrite/
    );

    // Existing file stays untouched
    assert.equal(await readFile(existingMp4, 'utf8'), 'EXISTING_VIDEO_DATA');

    // Explicit overwrite succeeds
    const res = validateOutputTargets({
      inputPath: master,
      overwrite: true,
      outputs: [{ role: 'video', path: existingMp4 }],
    });
    assert.equal(res.targets.video.finalPath, existingMp4);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('createStagingSession blocks partial/mismatched frame renders and leaves no final or temp artifacts', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'warkai-io-test-'));
  try {
    const master = path.join(dir, 'master.json');
    await writeFile(master, '{"locked":true}', 'utf8');

    const outVideo = path.join(dir, 'clip.mp4');
    const outSheet = path.join(dir, 'sheet.jpg');
    const outManifest = path.join(dir, 'manifest.json');

    const { targets } = validateOutputTargets({
      inputPath: master,
      outputs: [
        { role: 'video', path: outVideo },
        { role: 'contactSheet', path: outSheet },
        { role: 'manifest', path: outManifest },
      ],
    });

    // Case 1: receivedFrames < expectedFrames
    const s1 = await createStagingSession(targets);
    await writeFile(s1.stagedPath('video'), 'PARTIAL_MP4');
    await writeFile(s1.stagedPath('contactSheet'), 'PARTIAL_JPG');
    await assert.rejects(
      () =>
        s1.commit({
          expectedFrames: 120,
          receivedFrames: 85,
          probedFrames: 85,
          manifestObj: { schema: 'warkai-handoff-manifest/1' },
          requireContactSheet: true,
        }),
      /Render parsial ditolak/
    );
    assert.equal(fs.existsSync(outVideo), false);
    assert.equal(fs.existsSync(outSheet), false);
    assert.equal(fs.existsSync(outManifest), false);
    assert.equal(fs.existsSync(s1.stagedPath('video')), false);

    // Case 2: probedFrames mismatch
    const s2 = await createStagingSession(targets);
    await writeFile(s2.stagedPath('video'), 'TRUNCATED_MP4');
    await writeFile(s2.stagedPath('contactSheet'), 'JPG_OK');
    await assert.rejects(
      () =>
        s2.commit({
          expectedFrames: 120,
          receivedFrames: 120,
          probedFrames: 119,
          manifestObj: { schema: 'warkai-handoff-manifest/1' },
          requireContactSheet: true,
        }),
      /Verifikasi frame MP4 gagal/
    );
    assert.equal(fs.existsSync(outVideo), false);
    assert.equal(fs.existsSync(outManifest), false);

    // Case 3: exact frame match publishes atomically
    const s3 = await createStagingSession(targets);
    await writeFile(s3.stagedPath('video'), 'COMPLETE_MP4');
    await writeFile(s3.stagedPath('contactSheet'), 'COMPLETE_JPG');
    await s3.commit({
      expectedFrames: 120,
      receivedFrames: 120,
      probedFrames: 120,
      manifestObj: { schema: 'warkai-handoff-manifest/1', frames: 120 },
      requireContactSheet: true,
    });
    assert.equal(await readFile(outVideo, 'utf8'), 'COMPLETE_MP4');
    assert.equal(await readFile(outSheet, 'utf8'), 'COMPLETE_JPG');
    assert.equal(JSON.parse(await readFile(outManifest, 'utf8')).frames, 120);
    assert.equal(await readFile(master, 'utf8'), '{"locked":true}');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('render-handoff CLI rejects input collision and default overwrite before modifying files', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'warkai-cli-test-'));
  try {
    const fixtureSrc = path.join(ROOT, 'examples', 'handoff', 'corridor-glide-6s.json');
    const masterCopy = path.join(dir, 'project.json');
    const masterText = await readFile(fixtureSrc, 'utf8');
    await writeFile(masterCopy, masterText, 'utf8');

    const outMp4 = path.join(dir, 'out.mp4');
    const cli = path.join(ROOT, 'scripts', 'render-handoff.mjs');

    // Reject manifest == input
    const r1 = spawnSync(process.execPath, [cli, masterCopy, '--out', outMp4, '--manifest', masterCopy], {
      encoding: 'utf8',
    });
    assert.notEqual(r1.status, 0);
    assert.match(r1.stderr, /tidak boleh sama dengan file input/);
    assert.equal(await readFile(masterCopy, 'utf8'), masterText);

    // Reject default overwrite of existing output
    await writeFile(outMp4, 'KEEP_ME', 'utf8');
    const r2 = spawnSync(process.execPath, [cli, masterCopy, '--out', outMp4], {
      encoding: 'utf8',
    });
    assert.notEqual(r2.status, 0);
    assert.match(r2.stderr, /sudah ada.*--overwrite/);
    assert.equal(await readFile(outMp4, 'utf8'), 'KEEP_ME');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('two overlapping sessions targeting the same outputs do not clobber each other in default mode', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'warkai-race-test-'));
  try {
    const master = path.join(dir, 'master.json');
    await writeFile(master, '{"master":1}', 'utf8');

    const outVideo = path.join(dir, 'clip.mp4');
    const outSheet = path.join(dir, 'sheet.jpg');
    const outManifest = path.join(dir, 'manifest.json');
    const outputs = [
      { role: 'video', path: outVideo },
      { role: 'contactSheet', path: outSheet },
      { role: 'manifest', path: outManifest },
    ];

    // Both sessions pass preflight before either finishes rendering
    const preA = validateOutputTargets({ inputPath: master, overwrite: false, outputs });
    const preB = validateOutputTargets({ inputPath: master, overwrite: false, outputs });
    const sessA = await createStagingSession(preA.targets, { overwrite: false });
    const sessB = await createStagingSession(preB.targets, { overwrite: false });

    await writeFile(sessA.stagedPath('video'), 'SESSION_A_VIDEO', 'utf8');
    await writeFile(sessA.stagedPath('contactSheet'), 'SESSION_A_SHEET', 'utf8');
    await writeFile(sessB.stagedPath('video'), 'SESSION_B_VIDEO', 'utf8');
    await writeFile(sessB.stagedPath('contactSheet'), 'SESSION_B_SHEET', 'utf8');

    // Session A publishes first and succeeds
    await sessA.commit({
      expectedFrames: 30,
      receivedFrames: 30,
      probedFrames: 30,
      manifestObj: { owner: 'A', frames: 30 },
      requireContactSheet: true,
    });

    // Session B must fail with no-clobber and leave Session A's files untouched
    await assert.rejects(
      () =>
        sessB.commit({
          expectedFrames: 30,
          receivedFrames: 30,
          probedFrames: 30,
          manifestObj: { owner: 'B', frames: 30 },
          requireContactSheet: true,
        }),
      /no-clobber/
    );

    assert.equal(await readFile(outVideo, 'utf8'), 'SESSION_A_VIDEO');
    assert.equal(await readFile(outSheet, 'utf8'), 'SESSION_A_SHEET');
    assert.equal(JSON.parse(await readFile(outManifest, 'utf8')).owner, 'A');
    assert.equal(fs.existsSync(sessB.stagedPath('video')), false);
    assert.equal(fs.existsSync(sessB.stagedPath('contactSheet')), false);
    assert.equal(fs.existsSync(sessB.stagedPath('manifest')), false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('mid-promotion collision on second output rolls back only session-owned files and preserves pre-existing output', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'warkai-midfail-test-'));
  try {
    const master = path.join(dir, 'master.json');
    await writeFile(master, '{"master":2}', 'utf8');

    const outVideo = path.join(dir, 'clip.mp4');
    const outSheet = path.join(dir, 'sheet.jpg');
    const outManifest = path.join(dir, 'manifest.json');

    const { targets } = validateOutputTargets({
      inputPath: master,
      overwrite: false,
      outputs: [
        { role: 'video', path: outVideo },
        { role: 'contactSheet', path: outSheet },
        { role: 'manifest', path: outManifest },
      ],
    });
    const sess = await createStagingSession(targets, { overwrite: false });
    await writeFile(sess.stagedPath('video'), 'NEW_VIDEO_DATA', 'utf8');
    await writeFile(sess.stagedPath('contactSheet'), 'NEW_SHEET_DATA', 'utf8');

    // Another process creates the second output (contactSheet) after preflight
    await writeFile(outSheet, 'EXTERNAL_EXISTING_SHEET', 'utf8');

    // Commit promotes video (1st), then fails on contactSheet (2nd):
    // must roll back video, preserve external contactSheet, and never publish manifest
    await assert.rejects(
      () =>
        sess.commit({
          expectedFrames: 30,
          receivedFrames: 30,
          probedFrames: 30,
          manifestObj: { frames: 30 },
          requireContactSheet: true,
        }),
      /no-clobber.*contactSheet/
    );

    assert.equal(fs.existsSync(outVideo), false, 'session-owned video must be rolled back');
    assert.equal(await readFile(outSheet, 'utf8'), 'EXTERNAL_EXISTING_SHEET', 'pre-existing sheet must stay untouched');
    assert.equal(fs.existsSync(outManifest), false, 'manifest must not be published');
    assert.equal(fs.existsSync(sess.stagedPath('video')), false);
    assert.equal(fs.existsSync(sess.stagedPath('contactSheet')), false);
    assert.equal(fs.existsSync(sess.stagedPath('manifest')), false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
