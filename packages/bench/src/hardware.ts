import { execFileSync } from 'node:child_process';
import { statfsSync } from 'node:fs';
import { cpus, platform, totalmem } from 'node:os';
import type pg from 'pg';

/**
 * Hardware and Postgres description stamped on every benchmark report (spec §8: every published
 * figure states CPU, RAM, disk, Postgres version, settings and Docker limits). OS-specific calls are
 * best effort: a failing command yields 'unknown' / null, never an exception.
 */
export interface Hardware {
  cpu: string;
  cores: number;
  ramGb: number;
  disk: string;
  postgresVersion: string;
  dockerLimits: string | null;
  pgSettings: Record<string, string>;
}

/** Settings always reported, whatever their source (sizing and durability). */
export const KEY_PG_SETTINGS = [
  'shared_buffers',
  'effective_cache_size',
  'work_mem',
  'maintenance_work_mem',
  'max_wal_size',
  'min_wal_size',
  'checkpoint_timeout',
  'wal_buffers',
  'max_connections',
  'max_parallel_workers_per_gather',
  'max_worker_processes',
  'random_page_cost',
  'effective_io_concurrency',
  'fsync',
  'synchronous_commit',
  'full_page_writes',
  'jit',
  'autovacuum',
  'default_statistics_target',
] as const;

/** Runs a command, returns trimmed stdout or null on any failure (missing binary, non-zero exit). */
export function tryExec(cmd: string, args: string[], timeoutMs = 10_000): string | null {
  try {
    return execFileSync(cmd, args, { encoding: 'utf8', timeout: timeoutMs, stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch {
    return null;
  }
}

/** `diskutil info /` (macOS) -> "<media name>, <protocol>, SSD|HDD"; null when nothing parses. */
export function parseDiskutil(text: string): string | null {
  const field = (name: string): string | null => {
    const m = new RegExp(`^\\s*${name}:\\s*(.+)$`, 'm').exec(text);
    return m ? m[1]!.trim() : null;
  };
  const media = field('Device / Media Name');
  const protocol = field('Protocol');
  const ssd = field('Solid State');
  const parts = [media, protocol, ssd === null ? null : ssd === 'Yes' ? 'SSD' : 'HDD'].filter((x): x is string => !!x);
  return parts.length ? parts.join(', ') : null;
}

/** `docker info --format '{{json .}}'` -> "Docker Desktop 28.4.0 VM: 10 CPUs, 6.28 GiB". */
export function parseDockerInfo(json: string): string | null {
  try {
    const o = JSON.parse(json) as { NCPU?: number; MemTotal?: number; ServerVersion?: string; OperatingSystem?: string };
    if (o.NCPU === undefined || o.MemTotal === undefined) return null;
    return `${o.OperatingSystem ?? 'docker'} ${o.ServerVersion ?? ''} VM: ${o.NCPU} CPUs, ${(o.MemTotal / 2 ** 30).toFixed(2)} GiB`.replace('  ', ' ');
  } catch {
    return null;
  }
}

/** `docker inspect --format '{{json .HostConfig}}'` -> "container memory limit none, cpus none". */
export function parseContainerLimits(json: string): string | null {
  try {
    const h = JSON.parse(json) as { Memory?: number; NanoCpus?: number; ShmSize?: number };
    const mem = h.Memory ? `${(h.Memory / 2 ** 30).toFixed(2)} GiB` : 'none (VM bound)';
    const cpu = h.NanoCpus ? `${h.NanoCpus / 1e9}` : 'none (VM bound)';
    const shm = h.ShmSize ? `, shm ${(h.ShmSize / 2 ** 20).toFixed(0)} MiB` : '';
    return `container memory limit ${mem}, cpus ${cpu}${shm}`;
  } catch {
    return null;
  }
}

function disk(): string {
  let model: string | null = null;
  if (platform() === 'darwin') model = parseDiskutil(tryExec('diskutil', ['info', '/']) ?? '');
  else model = tryExec('sh', ['-c', "lsblk -dno MODEL,ROTA 2>/dev/null | head -1"]);
  let free = '';
  try {
    const s = statfsSync('/');
    free = `, ${((s.bavail * s.bsize) / 2 ** 30).toFixed(0)} GiB free of ${((s.blocks * s.bsize) / 2 ** 30).toFixed(0)} GiB`;
  } catch {
    /* statfs unavailable */
  }
  return `${model ?? 'unknown'}${free}`;
}

/** Docker VM + container limits, or null when Postgres is not in a container (`container` null). */
export function dockerLimits(container: string | null): string | null {
  if (!container) return null;
  const info = parseDockerInfo(tryExec('docker', ['info', '--format', '{{json .}}']) ?? '');
  const lim = parseContainerLimits(tryExec('docker', ['inspect', '--format', '{{json .HostConfig}}', container]) ?? '');
  return `${info ?? 'docker info unavailable'}; ${container}: ${lim ?? 'inspect unavailable'}`;
}

export async function captureHardware(pool: pg.Pool, container: string | null): Promise<Hardware> {
  const c = cpus();
  const v = await pool.query('SHOW server_version');
  const s = await pool.query(
    `SELECT name, current_setting(name) AS setting, source FROM pg_settings
     WHERE (source NOT IN ('default', 'override') OR name = ANY ($1)) ORDER BY name`,
    [KEY_PG_SETTINGS],
  );
  const pgSettings: Record<string, string> = {};
  for (const r of s.rows) {
    // client/session-level noise is not a server setting
    if (['client_encoding', 'application_name', 'DateStyle', 'TimeZone', 'lc_messages', 'lc_monetary', 'lc_numeric', 'lc_time'].includes(r.name)) continue;
    pgSettings[r.name] = `${r.setting}${r.source === 'default' ? '' : ` [${r.source}]`}`;
  }
  return {
    cpu: c[0]?.model ?? 'unknown',
    cores: c.length,
    ramGb: Math.round((totalmem() / 2 ** 30) * 10) / 10,
    disk: disk(),
    postgresVersion: v.rows[0].server_version,
    dockerLimits: dockerLimits(container),
    pgSettings,
  };
}
