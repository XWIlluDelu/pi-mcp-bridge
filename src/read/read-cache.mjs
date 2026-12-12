import { randomUUID } from 'node:crypto';
import { contextSelection } from './read-schema.mjs';
import {
  MAX_IMAGE_CHARS,
  imageKey,
  READ_SNAPSHOT_LIMIT,
  ReadSnapshots,
} from './read-snapshots.mjs';
import { renderPreparedContextRead } from './read-render.mjs';
import { navigationIndex, navigationRow, nestedCall } from './read-navigation.mjs';

const encodeHandle = (...parts) => Buffer.from(JSON.stringify(parts)).toString('base64url');
const validToken = (token) => typeof token === 'string' && /^[0-9a-f-]{36}$/.test(token);
const validIndex = (index) => Number.isSafeInteger(index) && index >= 0;

function decodeHandle(value, error) {
  try {
    if (/^[A-Za-z0-9_-]+$/.test(value)) {
      const parts = JSON.parse(Buffer.from(value, 'base64url').toString());
      if (Array.isArray(parts) && parts.length === 3) return parts;
    }
  } catch {}
  throw new Error(error);
}

// Immutable sanitized history, not a version-dependent acceleration cache.
// Missing snapshots are never reacquired to reconstruct an old cursor.
export class ContextReadCache extends ReadSnapshots {
  constructor({ maxBytes = READ_SNAPSHOT_LIMIT, maxEntries = 64 } = {}) {
    super(maxBytes, maxEntries);
  }
  lookup(cursor) {
    const [token, offset, part] = decodeHandle(cursor, 'INVALID_CURSOR');
    if (!validToken(token) || !validIndex(offset) || !validIndex(part) || (!offset && !part))
      throw new Error('INVALID_CURSOR');
    const entry = this.entries.get(token);
    if (!entry) throw new Error('STALE_CURSOR');
    if (offset >= entry.length || (entry.snapshot.documents && part))
      throw new Error('INVALID_CURSOR');
    return { position: { token, offset, part }, entry };
  }
  reference(ref) {
    const [tag, token, index] = decodeHandle(ref, 'INVALID_READ_REFERENCE');
    if (tag !== 'ref' || !validToken(token) || !validIndex(index))
      throw new Error('INVALID_READ_REFERENCE');
    const entry = this.entries.get(token);
    if (!entry) throw new Error('STALE_READ_REFERENCE');
    const document = entry.snapshot.documents?.[index];
    if (!document) throw new Error('INVALID_READ_REFERENCE');
    return { token, entry, document };
  }
  target(args) {
    if (args.session_id !== undefined) return args.session_id;
    const { entry } = args.refs ? this.reference(args.refs[0]) : this.lookup(args.cursor);
    return entry.identity.session_id;
  }
  expand(refs, identity, includeImages = false) {
    const resolved = refs.map((ref) => this.reference(ref));
    const expected = JSON.stringify(identity);
    if (resolved.some((r) => JSON.stringify(r.entry.identity) !== expected))
      throw new Error('INVALID_READ_REFERENCE');
    if (resolved.some(({ document }) => document.request)) {
      if (refs.length !== 1) throw new Error('INVALID_READ_REFERENCE');
      return { sourceRequest: resolved[0].document.request };
    }
    for (const { token, entry } of resolved) this.touch(token, entry);
    const images = [];
    let remaining = MAX_IMAGE_CHARS;
    const units = [...Map.groupBy(resolved, ({ token }) => token).values()].flatMap((capture) => {
      const selected = new Map();
      const { snapshot, images: attached } = capture[0].entry;
      const { units } = snapshot;
      for (const { document } of capture) {
        if (document.positions) {
          for (const position of document.positions) selected.set(position, { position });
        } else selected.set(`${document.position}:${document.ordinal}`, document);
      }
      return [...selected.values()]
        .filter(({ position, ordinal }) => ordinal === undefined || !selected.has(position))
        .sort((a, b) => a.position - b.position || (a.ordinal ?? -1) - (b.ordinal ?? -1))
        .map((source) => {
          const { position, ordinal } = source;
          const unit = units[position];
          if (ordinal !== undefined)
            return {
              type: 'nested_call',
              source: { ...unit.source, nested_call_index: ordinal },
              nested_call: nestedCall(units, source),
            };
          if (includeImages && attached)
            for (const image of attached[imageKey(unit.source)] ?? []) {
              if (images.length === 4) break;
              if (image.data.length > remaining) continue;
              remaining -= image.data.length;
              images.push({ ...image });
            }
          return unit;
        });
    });
    const { documents, order, query, ...snapshot } = resolved[0].entry.snapshot;
    return { ...snapshot, units, attachments: images, presentation: 'source', expanded_refs: refs };
  }
  get(args, identity) {
    const { position, entry } = this.lookup(args.cursor),
      snapshot = entry.snapshot,
      selection = contextSelection(snapshot.request ?? {}),
      leaf = snapshot.request?.leaf_id !== undefined ? snapshot.request.leaf_id : snapshot.leaf_id;
    if (
      JSON.stringify(identity) !== JSON.stringify(entry.identity) ||
      (args.session_id !== undefined && args.session_id !== snapshot.session_id) ||
      (args.view !== undefined && args.view !== (snapshot.view ?? 'session')) ||
      (snapshot.view === 'runtime' && [args.range, args.leaf_id].some((v) => v !== undefined)) ||
      (args.leaf_id !== undefined && args.leaf_id !== leaf) ||
      ['range', 'content'].some((field) =>
        Object.entries(args[field] ?? {}).some(
          ([key, value]) => value !== undefined && value !== selection[field]?.[key],
        ),
      )
    )
      throw new Error('STALE_CURSOR');
    this.touch(position.token, entry);
    return { token: position.token, snapshot, cursor: position };
  }
  render(snapshot, args, options = {}) {
    const { token = randomUUID(), identity, images, readPins, ...page } = options;
    let rows;
    if (snapshot.documents) {
      const ref = (index) => encodeHandle('ref', token, index);
      const { order, query } = snapshot;
      rows = {
        length: order.length,
        at: (offset) => navigationRow(snapshot, order[offset], ref, query),
      };
    }
    const result = renderPreparedContextRead(snapshot, args, {
      ...page,
      rows,
      encode: (offset, part) => encodeHandle(token, offset, part),
    });
    if (result.next_cursor || rows?.length) {
      if (
        !this.entries.has(token) &&
        !this.insert(token, { snapshot, identity, images }, rows?.length ?? snapshot.units.length)
      )
        throw new Error('READ_SNAPSHOT_TOO_LARGE');
      if (readPins) {
        const entry = this.entries.get(token);
        entry.pins++;
        readPins.push(() => {
          entry.pins--;
        });
      }
    }
    return result;
  }
  navigate({ images, ...snapshot }, args, options, query) {
    const capture = { ...snapshot, request: args };
    return this.render(
      {
        ...capture,
        ...navigationIndex(capture, query),
        presentation: 'preview',
        query,
      },
      args,
      { ...options, images },
    );
  }
}
