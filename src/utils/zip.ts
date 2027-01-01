/**
 * Minimal ZIP writer: stored (uncompressed) entries only, which is all an
 * EPUB needs. Written by hand so the extension gains no dependency for it.
 */

export interface ZipEntry {
  readonly name: string;
  readonly data: string | Uint8Array;
}

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

export function crc32(data: Uint8Array): number {
  let crc = 0xffffffff;
  for (const byte of data) crc = CRC_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

const encoder = new TextEncoder();

// DOS date/time for 1980-01-01 00:00:00: deterministic output.
const DOS_TIME = 0;
const DOS_DATE = 0x0021;

export function createZipStore(entries: readonly ZipEntry[]): Uint8Array<ArrayBuffer> {
  // This writer has no ZIP64 records. Never wrap the directory count or offset
  // when a user selects an entire library.
  if (entries.length > 0xffff) throw new RangeError("Too many files for a ZIP archive.");
  const parts: Uint8Array[] = [];
  const central: Uint8Array[] = [];
  let offset = 0;

  const u16 = (v: number) => new Uint8Array([v & 0xff, (v >> 8) & 0xff]);
  const u32 = (v: number) =>
    new Uint8Array([v & 0xff, (v >> 8) & 0xff, (v >> 16) & 0xff, (v >>> 24) & 0xff]);

  for (const entry of entries) {
    const nameBytes = encoder.encode(entry.name);
    const data =
      typeof entry.data === "string" ? encoder.encode(entry.data) : new Uint8Array(entry.data);
    const crc = crc32(data);
    const size = data.length;

    const local = [
      u32(0x04034b50), // local file header signature
      u16(20), // version needed
      u16(0x0800), // flags: UTF-8 names
      u16(0), // method: stored
      u16(DOS_TIME),
      u16(DOS_DATE),
      u32(crc),
      u32(size),
      u32(size),
      u16(nameBytes.length),
      u16(0), // extra length
      nameBytes,
      data,
    ];
    for (const part of local) {
      parts.push(part);
      offset += part.length;
    }

    central.push(
      u32(0x02014b50), // central directory signature
      u16(20), // version made by
      u16(20), // version needed
      u16(0x0800),
      u16(0),
      u16(DOS_TIME),
      u16(DOS_DATE),
      u32(crc),
      u32(size),
      u32(size),
      u16(nameBytes.length),
      u16(0), // extra
      u16(0), // comment
      u16(0), // disk number
      u16(0), // internal attributes
      u32(0), // external attributes
      u32(offset - size - 30 - nameBytes.length), // local header offset
      nameBytes,
    );
  }

  const centralBytes = central.flat();
  const centralSize = centralBytes.reduce((sum, part) => sum + part.length, 0);
  const end = [
    u32(0x06054b50), // end of central directory signature
    u16(0),
    u16(0),
    u16(entries.length),
    u16(entries.length),
    u32(centralSize),
    u32(offset),
    u16(0), // comment length
  ];

  const total = offset + centralSize + end.reduce((sum, part) => sum + part.length, 0);
  if (total > 0xffffffff) throw new RangeError("ZIP archive too large.");
  const out = new Uint8Array(total);
  let at = 0;
  for (const part of [...parts, ...centralBytes, ...end]) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}
