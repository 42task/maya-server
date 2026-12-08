import { createHmac, timingSafeEqual } from 'node:crypto';

type PositionColumns = { time: string; id: string };

export function optionalCursor(value: unknown, invalid: () => Error): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string' || !value || value.length > 128) throw invalid();
  return value;
}

export class TimeIdCursor {
  private readonly key: Buffer;
  private readonly invalid: () => Error;

  constructor(secret: string | Buffer, domain: string, invalid: () => Error) {
    this.invalid = invalid;
    this.key = createHmac('sha256', secret).update(domain).digest();
  }

  private sign(scope: readonly string[], encoded: string) {
    return createHmac('sha256', this.key).update(JSON.stringify([scope, encoded])).digest('base64url');
  }

  condition(cursor: string | null, scope: readonly string[], columns: PositionColumns) {
    if (cursor === null) return { sql: '', values: [] };
    // Only an ISO timestamp and a public item ID are in the signed position.
    const match = /^([A-Za-z0-9_-]{76})\.([A-Za-z0-9_-]{43})$/.exec(cursor);
    if (!match) throw this.invalid();
    const [, encoded, signature] = match;
    const expected = this.sign(scope, encoded);
    if (!timingSafeEqual(Buffer.from(signature, 'ascii'), Buffer.from(expected, 'ascii'))) throw this.invalid();
    const [time, id] = Buffer.from(encoded, 'base64url').toString('ascii').split('|');
    const sqlTime = time.slice(0, -1).replace('T', ' ');
    return {
      sql: `AND (${columns.time}<? OR (${columns.time}=? AND ${columns.id}<?))`,
      values: [sqlTime, sqlTime, id],
    };
  }

  page<T extends { id: string }>(rows: T[], limit: number, scope: readonly string[], timeOf: (item: T) => string) {
    const items = rows.slice(0, limit);
    if (rows.length <= limit) return { items, nextCursor: null };
    const last = items[limit - 1];
    const encoded = Buffer.from(timeOf(last) + '|' + last.id, 'ascii').toString('base64url');
    return { items, nextCursor: encoded + '.' + this.sign(scope, encoded) };
  }
}
