const SECRET_SEED = /S[A-Z2-7]{55}/;

export function toEvidenceJson(value: unknown): string {
  const json = JSON.stringify(value, (_k, v) => (typeof v === 'bigint' ? v.toString() : v), 2) + '\n';
  if (SECRET_SEED.test(json)) throw new Error('refusing to write evidence that contains a secret seed');
  return json;
}

export function upsertEnv(text: string, values: Record<string, string>): string {
  const pending = new Map(Object.entries(values));
  const lines = text.split('\n').filter((l, i, all) => l !== '' || i < all.length - 1).map(line => {
    const key = line.split('=', 1)[0];
    if (!pending.has(key)) return line;
    const v = pending.get(key)!;
    pending.delete(key);
    return `${key}=${v}`;
  });
  for (const [k, v] of pending) lines.push(`${k}=${v}`);
  return lines.join('\n') + '\n';
}
