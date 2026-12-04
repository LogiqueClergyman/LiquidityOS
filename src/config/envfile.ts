import { chmodSync, existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';

/** Parse KEY=VALUE lines (no interpolation). Values are never logged. */
export function readEnvFile(file: string): Record<string, string> {
  if (!existsSync(file)) return {};
  const out: Record<string, string> = {};
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    const m = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/.exec(line);
    if (!m || !m[1]) continue;
    out[m[1]] = (m[2] ?? '').replace(/\s+#.*$/, '').replace(/^["']|["']$/g, '').trim();
  }
  return out;
}

/** Insert or replace keys in an env file, preserving other lines; file mode 0600. */
export function upsertEnvFile(file: string, values: Record<string, string>): void {
  const lines = existsSync(file) ? readFileSync(file, 'utf8').split('\n') : [];
  const pending = new Map(Object.entries(values));
  const next = lines.map((line) => {
    const m = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=/.exec(line);
    if (m?.[1] && pending.has(m[1])) {
      const v = pending.get(m[1])!;
      pending.delete(m[1]);
      return `${m[1]}=${v}`;
    }
    return line;
  });
  while (next.length && next[next.length - 1] === '') next.pop();
  for (const [k, v] of pending) next.push(`${k}=${v}`);
  const tmp = `${file}.tmp`;
  writeFileSync(tmp, `${next.join('\n')}\n`, { mode: 0o600 });
  renameSync(tmp, file);
  chmodSync(file, 0o600);
}

/** Remove keys from an env file (used to move owner secrets out of the agent's .env). */
export function removeEnvKeys(file: string, keys: string[]): void {
  if (!existsSync(file)) return;
  const drop = new Set(keys);
  const lines = readFileSync(file, 'utf8')
    .split('\n')
    .filter((line) => {
      const m = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=/.exec(line);
      return !(m?.[1] && drop.has(m[1]));
    });
  writeFileSync(file, lines.join('\n'), { mode: 0o600 });
  chmodSync(file, 0o600);
}
