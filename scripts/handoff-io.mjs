import fs from 'node:fs';
import { copyFile, link, mkdir, rename, rm, stat, unlink, writeFile } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import path from 'node:path';

/**
 * Resolve a path to its canonical real path even when the target file (or
 * nested parent directories) do not exist yet, or when the target itself is
 * a symlink (including a dangling symlink).
 */
export function canonicalizePath(targetPath) {
  let abs = path.resolve(targetPath);

  // Follow direct symlinks (including dangling symlinks) up to 16 hops
  for (let hop = 0; hop < 16; hop++) {
    let lst = null;
    try {
      lst = fs.lstatSync(abs);
    } catch {
      break;
    }
    if (!lst.isSymbolicLink()) break;
    const linkTarget = fs.readlinkSync(abs);
    abs = path.resolve(path.dirname(abs), linkTarget);
  }

  // Walk upward to the deepest existing ancestor and realpathSync it
  const tail = [];
  let cur = abs;
  while (true) {
    try {
      const realBase = fs.realpathSync(cur);
      return tail.length ? path.join(realBase, ...tail.reverse()) : realBase;
    } catch {
      const parent = path.dirname(cur);
      if (parent === cur) return abs;
      tail.push(path.basename(cur));
      cur = parent;
    }
  }
}

function pathExistsOrSymlink(p) {
  try {
    fs.lstatSync(p);
    return true;
  } catch {
    return false;
  }
}

/**
 * Guard master input & existing output files:
 *  - Rejects any output path resolving to the same canonical path as input (including aliases/symlinks).
 *  - Rejects any two outputs resolving to the same canonical path.
 *  - Rejects overwriting any existing file unless `overwrite: true` is explicitly passed.
 */
export function validateOutputTargets({ inputPath, outputs, overwrite = false }) {
  if (!inputPath) throw new Error('Path input wajib diisi.');
  const realInput = canonicalizePath(inputPath);
  const seenOutputs = new Map();
  const resolved = {};

  for (const item of outputs) {
    if (!item || !item.path) continue;
    const absOut = path.resolve(item.path);
    const realOut = canonicalizePath(absOut);

    if (realOut === realInput) {
      throw new Error(
        `Path tidak aman: output ${item.role} tidak boleh sama dengan file input (${item.path}).`
      );
    }
    if (seenOutputs.has(realOut)) {
      const prevRole = seenOutputs.get(realOut);
      throw new Error(
        `Path bertabrakan: output ${item.role} menunjuk target yang sama dengan output ${prevRole} (${item.path}).`
      );
    }
    seenOutputs.set(realOut, item.role);

    if (!overwrite && pathExistsOrSymlink(absOut)) {
      throw new Error(
        `File output ${item.role} sudah ada (${item.path}). Tolak overwrite default; gunakan --overwrite untuk menimpa secara eksplisit.`
      );
    }

    resolved[item.role] = {
      role: item.role,
      finalPath: absOut,
      realPath: realOut,
    };
  }

  return { realInput, targets: resolved };
}

/**
 * Promote a single staged file to its final path.
 * - When overwrite is false (default): uses POSIX atomic no-clobber hard link
 *   (fallback: COPYFILE_EXCL) so a file created after preflight is never clobbered.
 * - When overwrite is true: uses rename().
 */
async function promoteStagedFile(tempPath, finalPath, overwrite) {
  if (overwrite) {
    await rename(tempPath, finalPath);
    return;
  }
  try {
    await link(tempPath, finalPath);
    await unlink(tempPath).catch(() => {});
  } catch (err) {
    if (err?.code === 'EXDEV' || err?.code === 'ENOTSUP' || err?.code === 'EPERM') {
      await copyFile(tempPath, finalPath, fs.constants.COPYFILE_EXCL);
      await unlink(tempPath).catch(() => {});
      return;
    }
    throw err;
  }
}

/**
 * Staging session for render outputs (video, contactSheet, manifest).
 * All files are written to sibling temporary paths first and promoted per-file
 * in order (video -> contactSheet -> manifest, manifest strictly last) only
 * after render completion and exact frame-count verification.
 *
 * In default no-overwrite mode, each file promotion uses an atomic no-clobber
 * operation (exclusive hard link / COPYFILE_EXCL). If promotion fails partway
 * through, only final files promoted by THIS session are rolled back; pre-existing
 * files created by other sessions are never modified or deleted.
 */
export async function createStagingSession(targets, { overwrite = false } = {}) {
  const token = `${process.pid}-${randomBytes(4).toString('hex')}`;
  const staged = {};

  for (const [role, info] of Object.entries(targets)) {
    const dir = path.dirname(info.finalPath);
    const base = path.basename(info.finalPath);
    await mkdir(dir, { recursive: true });
    staged[role] = {
      ...info,
      tempPath: path.join(dir, `.warkai-tmp-${token}-${base}`),
    };
  }

  let finished = false;

  async function cleanupTemps() {
    await Promise.all(
      Object.values(staged).map((s) => rm(s.tempPath, { force: true }).catch(() => {}))
    );
  }

  async function abort() {
    if (finished) return;
    finished = true;
    await cleanupTemps();
  }

  async function commit({ expectedFrames, receivedFrames, probedFrames, manifestObj, requireContactSheet = false }) {
    if (finished) throw new Error('Sesi staging sudah ditutup.');
    if (!Number.isInteger(expectedFrames) || expectedFrames <= 0) {
      await abort();
      throw new Error(`Jumlah frame target tidak valid (${expectedFrames}).`);
    }
    if (receivedFrames !== expectedFrames) {
      await abort();
      throw new Error(
        `Render parsial ditolak: diterima ${receivedFrames} frame, seharusnya ${expectedFrames} frame. Output tidak dipublikasikan.`
      );
    }
    if (probedFrames !== undefined && probedFrames !== expectedFrames) {
      await abort();
      throw new Error(
        `Verifikasi frame MP4 gagal: hasil probe ${probedFrames} frame, seharusnya ${expectedFrames} frame. Output tidak dipublikasikan.`
      );
    }

    if (staged.video) {
      const st = await stat(staged.video.tempPath).catch(() => null);
      if (!st || st.size <= 0) {
        await abort();
        throw new Error('File video staged kosong atau tidak ditemukan. Output tidak dipublikasikan.');
      }
    }

    if (requireContactSheet && staged.contactSheet) {
      const st = await stat(staged.contactSheet.tempPath).catch(() => null);
      if (!st || st.size <= 0) {
        await abort();
        throw new Error('Contact sheet staged kosong atau tidak ditemukan. Output tidak dipublikasikan.');
      }
    }

    if (staged.manifest && manifestObj !== undefined) {
      await writeFile(staged.manifest.tempPath, JSON.stringify(manifestObj, null, 2), 'utf8');
    }

    // Per-file promotion with manifest strictly last; rollback only session-owned finals on failure
    const promotedByThisSession = [];
    try {
      for (const role of ['video', 'contactSheet', 'manifest']) {
        if (!staged[role]) continue;
        try {
          await promoteStagedFile(staged[role].tempPath, staged[role].finalPath, overwrite);
          promotedByThisSession.push(staged[role].finalPath);
        } catch (err) {
          if (err?.code === 'EEXIST') {
            throw new Error(
              `Publish ditolak (no-clobber): file output ${role} sudah dibuat proses lain (${staged[role].finalPath}). Gunakan --overwrite untuk menimpa.`
            );
          }
          throw err;
        }
      }
      finished = true;
    } catch (err) {
      // Rollback ONLY final files promoted by this session (never touch pre-existing files)
      for (const finalFile of promotedByThisSession.reverse()) {
        await rm(finalFile, { force: true }).catch(() => {});
      }
      await cleanupTemps();
      finished = true;
      throw err;
    }
  }

  return {
    stagedPath(role) {
      return staged[role]?.tempPath || null;
    },
    finalPath(role) {
      return staged[role]?.finalPath || null;
    },
    commit,
    abort,
  };
}
