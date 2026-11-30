import { crc32, deflateRawSync, inflateRawSync } from 'node:zlib';

/**
 * Just enough of the zip format to read a bundle's files and add some without
 * touching the rest: the entries already there keep their bytes and offsets,
 * the new ones go between them and the central directory, which is rewritten
 * with both. Recompressing a bundle (megabytes of code and source maps) would
 * cost a builder far more than the files it adds. No zip64: Lambda takes at
 * most 250 MB of code, and `plat build` writes plain zips.
 */

export interface ZipEntry {
  name: string;
  method: number;
  compressedSize: number;
  offset: number;
  /** The entry's central directory record, as it was. */
  record: Uint8Array;
}

export interface ZipDirectory {
  entries: Map<string, ZipEntry>;
  /** Where the central directory starts, which is where the entries' data ends. */
  centralOffset: number;
}

const EOCD = 0x06054b50;
const CENTRAL = 0x02014b50;
const LOCAL = 0x04034b50;
/** 2020-01-01 00:00 in DOS form, as `plat build` stamps its entries. */
const DOS_DATE = ((2020 - 1980) << 9) | (1 << 5) | 1;

const view = (b: Uint8Array) => new DataView(b.buffer, b.byteOffset, b.byteLength);

export function readZip(zip: Uint8Array): ZipDirectory {
  const v = view(zip);
  let end = -1;
  for (let i = zip.length - 22; i >= Math.max(0, zip.length - 22 - 0xffff); i--)
    if (v.getUint32(i, true) === EOCD) {
      end = i;
      break;
    }
  if (end < 0) throw new Error('not a zip file');
  const count = v.getUint16(end + 10, true);
  const centralOffset = v.getUint32(end + 16, true);
  if (count === 0xffff || centralOffset === 0xffffffff) throw new Error('zip64 archives are not supported');
  const entries = new Map<string, ZipEntry>();
  let at = centralOffset;
  for (let n = 0; n < count; n++) {
    if (v.getUint32(at, true) !== CENTRAL) throw new Error('corrupt zip central directory');
    const nameLength = v.getUint16(at + 28, true);
    const size = 46 + nameLength + v.getUint16(at + 30, true) + v.getUint16(at + 32, true);
    const name = new TextDecoder().decode(zip.subarray(at + 46, at + 46 + nameLength));
    entries.set(name, {
      name,
      method: v.getUint16(at + 10, true),
      compressedSize: v.getUint32(at + 20, true),
      offset: v.getUint32(at + 42, true),
      record: zip.subarray(at, at + size),
    });
    at += size;
  }
  return { entries, centralOffset };
}

/** An entry's contents. */
export function entryData(zip: Uint8Array, entry: ZipEntry): Uint8Array {
  const v = view(zip);
  if (v.getUint32(entry.offset, true) !== LOCAL) throw new Error(`corrupt zip entry ${entry.name}`);
  const start =
    entry.offset + 30 + v.getUint16(entry.offset + 26, true) + v.getUint16(entry.offset + 28, true);
  const data = zip.subarray(start, start + entry.compressedSize);
  if (entry.method === 0) return data;
  if (entry.method === 8) return inflateRawSync(data);
  throw new Error(`zip entry ${entry.name} uses compression method ${entry.method}`);
}

/**
 * `zip` with `files` added (deflated), its own entries left as they were.
 * The new entries copy the first existing entry's "made by" and file
 * attributes, so Lambda extracts them with the same permissions.
 */
export function appendToZip(
  zip: Uint8Array,
  dir: ZipDirectory,
  files: ReadonlyArray<readonly [name: string, data: Uint8Array]>,
): Uint8Array {
  const model = dir.entries.values().next().value?.record;
  const madeBy = model ? view(model).getUint16(4, true) : 20;
  const attributes = model ? view(model).getUint32(38, true) : 0;
  const locals: Uint8Array[] = [];
  const centrals: Uint8Array[] = [];
  let offset = dir.centralOffset;
  for (const [name, data] of files) {
    const nameBytes = new TextEncoder().encode(name);
    const packed = deflateRawSync(data, { level: 6 });
    const crc = crc32(data);
    const local = new Uint8Array(30 + nameBytes.length);
    const l = view(local);
    l.setUint32(0, LOCAL, true);
    l.setUint16(4, 20, true);
    l.setUint16(8, 8, true);
    l.setUint16(12, DOS_DATE, true);
    l.setUint32(14, crc, true);
    l.setUint32(18, packed.length, true);
    l.setUint32(22, data.length, true);
    l.setUint16(26, nameBytes.length, true);
    local.set(nameBytes, 30);
    const central = new Uint8Array(46 + nameBytes.length);
    const c = view(central);
    c.setUint32(0, CENTRAL, true);
    c.setUint16(4, madeBy, true);
    c.setUint16(6, 20, true);
    c.setUint16(10, 8, true);
    c.setUint16(14, DOS_DATE, true);
    c.setUint32(16, crc, true);
    c.setUint32(20, packed.length, true);
    c.setUint32(24, data.length, true);
    c.setUint16(28, nameBytes.length, true);
    c.setUint32(38, attributes, true);
    c.setUint32(42, offset, true);
    central.set(nameBytes, 46);
    locals.push(local, packed);
    centrals.push(central);
    offset += local.length + packed.length;
  }
  const records = [...[...dir.entries.values()].map((e) => e.record), ...centrals];
  const centralSize = records.reduce((n, r) => n + r.length, 0);
  if (records.length >= 0xffff || offset + centralSize > 0xffffffff)
    throw new Error('zip too large without zip64');
  const eocd = new Uint8Array(22);
  const e = view(eocd);
  e.setUint32(0, EOCD, true);
  e.setUint16(8, records.length, true);
  e.setUint16(10, records.length, true);
  e.setUint32(12, centralSize, true);
  e.setUint32(16, offset, true);
  const parts = [zip.subarray(0, dir.centralOffset), ...locals, ...records, eocd];
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}
