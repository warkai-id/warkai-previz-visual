#!/usr/bin/env node
import { readFile } from 'node:fs/promises';
import {
  validateHandoffProject,
  applyTailFitProfile,
  buildHandoffManifest,
} from '../src/handoff.js';

function parseArgs(argv) {
  const opts = { input: null, manifest: false, tailFitSec: null, tailAnchorSec: undefined };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--manifest') opts.manifest = true;
    else if (a === '--tail-fit-sec') opts.tailFitSec = Number(argv[++i]);
    else if (a === '--tail-anchor-sec') opts.tailAnchorSec = Number(argv[++i]);
    else if (!a.startsWith('-') && !opts.input) opts.input = a;
  }
  return opts;
}

try {
  const opts = parseArgs(process.argv.slice(2));
  if (!opts.input) {
    throw new Error('Pemakaian: node scripts/validate-handoff.mjs <handoff.json> [--manifest] [--tail-fit-sec <target-seconds>] [--tail-anchor-sec <anchor-seconds>]');
  }
  const raw = JSON.parse(await readFile(opts.input, 'utf8'));
  let project = validateHandoffProject(raw);
  if (opts.tailFitSec !== null) {
    project = applyTailFitProfile(project, {
      targetDurationSec: opts.tailFitSec,
      anchorSec: opts.tailAnchorSec,
    });
  }
  const manifest = buildHandoffManifest(project);
  if (opts.manifest) {
    console.log(JSON.stringify(manifest, null, 2));
  } else {
    console.log(JSON.stringify({ valid: true, ...manifest }, null, 2));
  }
} catch (err) {
  console.error(err.message);
  process.exitCode = 1;
}
