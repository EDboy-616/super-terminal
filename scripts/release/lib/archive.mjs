import { deflateRawSync } from "node:zlib";
import { assertOk, assertSafeArchivePath } from "./release.mjs";

const CRC_TABLE = new Uint32Array(256);
for (let value = 0; value < 256; value += 1) {
  let current = value;
  for (let bit = 0; bit < 8; bit += 1) {
    current = current & 1 ? 0xedb88320 ^ (current >>> 1) : current >>> 1;
  }
  CRC_TABLE[value] = current >>> 0;
}

export function crc32(data) {
  let crc = 0xffffffff;
  for (const byte of data) {
    crc = CRC_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function normalizeEntries(entries) {
  return entries
    .map((entry) => {
      const path = assertSafeArchivePath(entry.path);
      const mode = entry.mode ?? 0o644;
      assertOk(Number.isInteger(mode) && mode >= 0 && mode <= 0o777, `Invalid archive mode for ${path}`);
      return { ...entry, path, mode, data: Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(entry.data) };
    })
    .sort((left, right) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0));
}

function writeAscii(buffer, value, offset, length, label) {
  const bytes = Buffer.from(value, "ascii");
  assertOk(bytes.length <= length, `${label} exceeds ${length} bytes`);
  bytes.copy(buffer, offset);
}

function writeOctal(buffer, value, offset, length, label) {
  const encoded = value.toString(8).padStart(length - 1, "0");
  assertOk(encoded.length === length - 1, `${label} does not fit in tar header`);
  writeAscii(buffer, `${encoded}\0`, offset, length, label);
}

function splitTarName(path) {
  if (Buffer.byteLength(path) <= 100) return { name: path, prefix: "" };
  for (let index = path.lastIndexOf("/"); index > 0; index = path.lastIndexOf("/", index - 1)) {
    const prefix = path.slice(0, index);
    const name = path.slice(index + 1);
    if (Buffer.byteLength(prefix) <= 155 && Buffer.byteLength(name) <= 100) {
      return { name, prefix };
    }
  }
  throw new Error(`Archive path is too long for ustar: ${path}`);
}

function tarHeader(entry, size) {
  const header = Buffer.alloc(512);
  const { name, prefix } = splitTarName(entry.path);
  writeAscii(header, name, 0, 100, "tar name");
  writeOctal(header, entry.mode, 100, 8, "tar mode");
  writeOctal(header, 0, 108, 8, "tar uid");
  writeOctal(header, 0, 116, 8, "tar gid");
  writeOctal(header, size, 124, 12, "tar size");
  writeOctal(header, 0, 136, 12, "tar mtime");
  writeAscii(header, "        ", 148, 8, "tar checksum placeholder");
  writeAscii(header, "0", 156, 1, "tar typeflag");
  writeAscii(header, "ustar\0", 257, 6, "tar magic");
  writeAscii(header, "00", 263, 2, "tar version");
  writeAscii(header, prefix, 345, 155, "tar prefix");
  let checksum = 0;
  for (const byte of header) checksum += byte;
  writeAscii(header, `${checksum.toString(8).padStart(6, "0")}\0 `, 148, 8, "tar checksum");
  return header;
}

function gzip(buffer) {
  const header = Buffer.from([0x1f, 0x8b, 0x08, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x03]);
  const compressed = deflateRawSync(buffer, { level: 9 });
  const footer = Buffer.alloc(8);
  footer.writeUInt32LE(crc32(buffer), 0);
  footer.writeUInt32LE(buffer.length >>> 0, 4);
  return Buffer.concat([header, compressed, footer]);
}

export function createTarGz(entries) {
  const chunks = [];
  for (const entry of normalizeEntries(entries)) {
    assertOk(entry.data.length <= 0o77777777777, `Tar entry is too large: ${entry.path}`);
    chunks.push(tarHeader(entry, entry.data.length), entry.data);
    const padding = (512 - (entry.data.length % 512)) % 512;
    if (padding) chunks.push(Buffer.alloc(padding));
  }
  chunks.push(Buffer.alloc(1024));
  return gzip(Buffer.concat(chunks));
}

export function createZip(entries) {
  const normalized = normalizeEntries(entries);
  const localChunks = [];
  const centralChunks = [];
  let offset = 0;

  for (const entry of normalized) {
    assertOk(entry.data.length <= 0xffffffff, `Zip entry is too large: ${entry.path}`);
    const name = Buffer.from(entry.path, "utf8");
    const compressed = deflateRawSync(entry.data, { level: 9 });
    const checksum = crc32(entry.data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6);
    local.writeUInt16LE(8, 8);
    local.writeUInt16LE(0, 10);
    local.writeUInt16LE(0x21, 12);
    local.writeUInt32LE(checksum, 14);
    local.writeUInt32LE(compressed.length, 18);
    local.writeUInt32LE(entry.data.length, 22);
    local.writeUInt16LE(name.length, 26);
    local.writeUInt16LE(0, 28);
    localChunks.push(local, name, compressed);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE((3 << 8) | 20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(8, 10);
    central.writeUInt16LE(0, 12);
    central.writeUInt16LE(0x21, 14);
    central.writeUInt32LE(checksum, 16);
    central.writeUInt32LE(compressed.length, 20);
    central.writeUInt32LE(entry.data.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE(((0o100000 | entry.mode) * 0x10000) >>> 0, 38);
    central.writeUInt32LE(offset, 42);
    centralChunks.push(central, name);
    offset += local.length + name.length + compressed.length;
  }

  const centralDirectory = Buffer.concat(centralChunks);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(0, 4);
  end.writeUInt16LE(0, 6);
  end.writeUInt16LE(normalized.length, 8);
  end.writeUInt16LE(normalized.length, 10);
  end.writeUInt32LE(centralDirectory.length, 12);
  end.writeUInt32LE(offset, 16);
  end.writeUInt16LE(0, 20);
  return Buffer.concat([...localChunks, centralDirectory, end]);
}
