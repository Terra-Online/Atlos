import { lstatSync, statfsSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as pause } from 'node:timers/promises';

import { directory, validKey, hash } from './storage.ts';

export class InUse extends Error {}

function lock(file: string, mode: 'read' | 'write' | 'clean') {
  const stat = lstatSync(file, { throwIfNoEntry: false });
  if (stat && !stat.isFile()) throw Error('Unsafe lock file ' + file);
  const db = new DatabaseSync(file);
  try {
    db.exec(
      mode === 'read'
        ? 'BEGIN; SELECT count(*) FROM sqlite_schema'
        : mode === 'write'
          ? 'BEGIN IMMEDIATE'
          : 'BEGIN EXCLUSIVE',
    );
    return db;
  } catch (error) {
    db.close();
    if (!(error instanceof Error && 'errcode' in error && error.errcode === 5)) throw error;
  }
}

async function acquire(file: string, mode: 'read' | 'write' | 'clean', wait = mode !== 'clean') {
  for (;;) {
    const db = lock(file, mode);
    if (db) return db;
    if (!wait) throw new InUse('Cache in use. Stop active builds or readers before cleaning.');
    await pause(35);
  }
}

// Keep the original shared lock for live readers. A separate SQLite lock
// per output lets unrelated writers progress and releases on process exit.
export async function lease(root: string, mode: 'read' | 'write' | 'clean' = 'read') {
  const db = await acquire(join(await directory(root), 'access.sqlite'), mode);
  return () => db.close();
}

// A tool may own a mutable conversion cache across several artifact publications.
// Acquire this resource before any per-output lock and release it with the session.
export async function exclusive(root: string, name: string) {
  const locks = await directory(join(root, 'locks'));
  const db = await acquire(join(locks, 'resource-' + hash(name) + '.sqlite'), 'write');
  return () => db.close();
}

export async function withKey<T>(root: string, key: string, fn: () => Promise<T>) {
  const locks = await directory(join(root, 'locks'));
  const db = await acquire(join(locks, key + '.sqlite'), 'write');
  try {
    return await fn();
  } finally {
    db.close();
  }
}

// A downloader can outlive the scheduling process. It holds read transactions
// on both files while writing. Serialize admissions separately so a new writer
// waits for any surviving child before reusing its reservation.
export async function scratch<T>(
  root: string,
  key: string,
  bytes: number,
  reserve: number,
  work: (leases: string[]) => Promise<T>,
) {
  const release = await exclusive(root, key);
  try {
    const file = join(root, 'locks', key + '.sqlite');
    (await acquire(file, 'clean', true)).close();
    return await withKey(root, key, () =>
      withBudget(root, key, bytes, reserve, () => work([join(root, 'access.sqlite'), file])),
    );
  } finally {
    release();
  }
}

// This journal is never held across an await. A reservation without a live
// writer is stale, even if the previous process died before its finally block.
async function account(root: string, key: string, bytes: number | undefined, reserve: number) {
  const db = await acquire(join(root, 'reservations.sqlite'), 'write');
  try {
    db.exec(
      'CREATE TABLE IF NOT EXISTS reservations (id TEXT PRIMARY KEY, bytes INTEGER NOT NULL)',
    );
    const remove = db.prepare('DELETE FROM reservations WHERE id = ?');
    remove.run(key);
    if (bytes !== undefined) {
      let reserved = 0;
      for (const row of db.prepare('SELECT id, bytes FROM reservations').all()) {
        if (typeof row.id !== 'string' || !validKey(row.id) || typeof row.bytes !== 'number')
          throw Error('Invalid reservation');
        const idle = lock(join(root, 'locks', row.id + '.sqlite'), 'clean');
        if (idle) {
          idle.close();
          remove.run(row.id);
        } else reserved += row.bytes;
      }
      checkSpace(root, bytes, reserve + reserved);
      db.prepare('INSERT INTO reservations VALUES (?, ?)').run(key, bytes);
    }
    db.exec('COMMIT');
  } finally {
    db.close();
  }
}

export function checkSpace(root: string, bytes: number, reserved: number) {
  const { bavail, bsize } = statfsSync(root);
  const free = bavail * bsize;
  if (
    !Number.isSafeInteger(bytes) ||
    bytes < 0 ||
    !Number.isSafeInteger(reserved) ||
    reserved < 0 ||
    free < bytes + reserved
  )
    throw Error(
      'Insufficient disk space. Available ' +
        free +
        ' bytes, need ' +
        bytes +
        ' additional bytes plus ' +
        reserved +
        ' reserved',
    );
}

export async function withBudget<T>(
  root: string,
  key: string,
  bytes: number,
  reserve: number,
  fn: () => Promise<T>,
) {
  await account(root, key, bytes, reserve);
  try {
    return await fn();
  } finally {
    await account(root, key, undefined, reserve);
  }
}
