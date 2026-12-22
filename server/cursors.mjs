// Signed page cursors, one format for every paged route. A cursor holds the
// position to continue after, so nothing is stored for it on the server.
import { createHmac, timingSafeEqual } from 'node:crypto';
import { problem } from './store.mjs';

/**
 * `kind` names what is paged. A cursor of another kind, or a changed one, is
 * invalid. `scope` is everything else the pages depend on, such as reader,
 * access and filters: a cursor of another scope is stale. The cursor holds only
 * a keyed digest of the scope; its position is readable, so it may name only
 * what the page has shown. A cursor has no age limit, since it grants nothing:
 * every page applies the reader's access and the window again.
 */
export function createCursors({ secret }) {
  if (secret == null || Buffer.byteLength(secret) < 32) throw new TypeError('A cursor secret of at least 32 bytes is required.');
  const sign = (...parts) => createHmac('sha256', secret).update(JSON.stringify(parts)).digest('base64url');
  const digest = (kind, scope) => sign('scope', kind, scope).slice(0, 22);
  return {
    /** The cursor that continues after `position`. */
    issue(kind, scope, position) {
      const data = Buffer.from(JSON.stringify([digest(kind, scope), position])).toString('base64url');
      return `${data}.${sign('cursor', kind, data)}`;
    },
    /** The position in a cursor this server issued for `kind` and `scope`. */
    read(cursor, kind, scope) {
      if (typeof cursor !== 'string' || cursor.length > 2048) throw problem('invalid_cursor');
      const [data, signature, extra] = cursor.split('.');
      if (!data || !signature || extra !== undefined) throw problem('invalid_cursor');
      const expected = Buffer.from(sign('cursor', kind, data)), actual = Buffer.from(signature);
      if (actual.length !== expected.length || !timingSafeEqual(expected, actual)) throw problem('invalid_cursor');
      const [scoped, position] = JSON.parse(Buffer.from(data, 'base64url').toString('utf8'));
      if (scoped !== digest(kind, scope)) throw problem('stale_cursor', 409, 'These results changed. Reload them and try again.');
      return position;
    },
  };
}
