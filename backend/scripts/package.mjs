import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const backendDir = path.resolve(__dirname, "..");
const distDir = path.join(backendDir, "dist");
const sentinelPkg = path.join(backendDir, "node_modules", "@aws-sdk", "client-s3");

// Fixed DOS timestamp: 1980-01-01 00:00:00
const DOS_TIME = 0x0000;
const DOS_DATE = 0x0021;
const MAX_ZIP_ENTRIES = 65535;
const MAX_ZIP_OFFSET = 0xffffffff;

function collectFiles(absDir, relPrefix, out) {
  const entries = fs.readdirSync(absDir, { withFileTypes: true });
  for (const entry of entries) {
    const absPath = path.join(absDir, entry.name);
    const relPath = `${relPrefix}/${entry.name}`;
    if (entry.isDirectory()) {
      collectFiles(absPath, relPath, out);
    } else if (entry.isFile()) {
      out.push({ absPath, name: relPath.replaceAll("\\", "/") });
    }
  }
}

function buildDeterministicZip(fileEntries) {
  if (fileEntries.length > MAX_ZIP_ENTRIES) {
    throw new Error(
      `Too many zip entries (${fileEntries.length} > ${MAX_ZIP_ENTRIES}); ZIP64 is required.`
    );
  }

  const localParts = [];
  const centralParts = [];
  let offset = 0;

  for (const entry of fileEntries) {
    if (entry.name.includes("\\")) {
      throw new Error(`Invalid backslash in zip entry name: ${entry.name}`);
    }
    const nameBuf = Buffer.from(entry.name, "utf8");
    const rawData = fs.readFileSync(entry.absPath);
    const crc = zlib.crc32(rawData) >>> 0;
    const compressed = zlib.deflateRawSync(rawData, { level: 6 });

    const uncompressedSize = rawData.length;
    const compressedSize = compressed.length;

    if (offset > MAX_ZIP_OFFSET) {
      throw new Error("Archive exceeds 4 GiB ZIP32 offset limit; ZIP64 is required.");
    }

    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0); // local file header signature
    localHeader.writeUInt16LE(20, 4); // version needed to extract
    localHeader.writeUInt16LE(0x0800, 6); // UTF-8 filename flag
    localHeader.writeUInt16LE(8, 8); // compression method: deflate
    localHeader.writeUInt16LE(DOS_TIME, 10);
    localHeader.writeUInt16LE(DOS_DATE, 12);
    localHeader.writeUInt32LE(crc, 14);
    localHeader.writeUInt32LE(compressedSize, 18);
    localHeader.writeUInt32LE(uncompressedSize, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localHeader.writeUInt16LE(0, 28); // extra field length

    localParts.push(localHeader, nameBuf, compressed);

    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0); // central file header signature
    centralHeader.writeUInt16LE(20, 4); // version made by
    centralHeader.writeUInt16LE(20, 6); // version needed to extract
    centralHeader.writeUInt16LE(0x0800, 8); // UTF-8 filename flag
    centralHeader.writeUInt16LE(8, 10); // compression method: deflate
    centralHeader.writeUInt16LE(DOS_TIME, 12);
    centralHeader.writeUInt16LE(DOS_DATE, 14);
    centralHeader.writeUInt32LE(crc, 16);
    centralHeader.writeUInt32LE(compressedSize, 20);
    centralHeader.writeUInt32LE(uncompressedSize, 24);
    centralHeader.writeUInt16LE(nameBuf.length, 28);
    centralHeader.writeUInt16LE(0, 30); // extra field length
    centralHeader.writeUInt16LE(0, 32); // file comment length
    centralHeader.writeUInt16LE(0, 34); // disk number start
    centralHeader.writeUInt16LE(0, 36); // internal file attributes
    centralHeader.writeUInt32LE(0, 38); // external file attributes
    centralHeader.writeUInt32LE(offset, 42); // relative offset of local header

    centralParts.push(centralHeader, nameBuf);
    offset += localHeader.length + nameBuf.length + compressed.length;
  }

  const centralDirBuf = Buffer.concat(centralParts);
  if (offset > MAX_ZIP_OFFSET || centralDirBuf.length > MAX_ZIP_OFFSET) {
    throw new Error("Archive exceeds 4 GiB ZIP32 limit; ZIP64 is required.");
  }

  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0); // end of central dir signature
  eocd.writeUInt16LE(0, 4); // disk number
  eocd.writeUInt16LE(0, 6); // disk with central dir
  eocd.writeUInt16LE(fileEntries.length, 8); // entries on this disk
  eocd.writeUInt16LE(fileEntries.length, 10); // total entries
  eocd.writeUInt32LE(centralDirBuf.length, 12); // central dir size
  eocd.writeUInt32LE(offset, 16); // central dir offset
  eocd.writeUInt16LE(0, 20); // comment length

  return Buffer.concat([...localParts, centralDirBuf, eocd]);
}

function main() {
  if (!fs.existsSync(sentinelPkg)) {
    console.error("Missing node_modules/@aws-sdk/client-s3 — run `npm ci` first.");
    process.exit(1);
  }

  const entries = [
    {
      absPath: path.join(backendDir, "package.json"),
      name: "package.json",
    },
  ];

  collectFiles(path.join(backendDir, "src"), "src", entries);
  collectFiles(path.join(backendDir, "node_modules"), "node_modules", entries);

  entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

  const zipBuf = buildDeterministicZip(entries);
  const sha256 = createHash("sha256").update(zipBuf).digest("hex");

  fs.rmSync(distDir, { recursive: true, force: true });
  fs.mkdirSync(distDir, { recursive: true });

  for (const zipName of ["vault-api.zip", "github-oauth.zip", "frontend-serve.zip"]) {
    const outPath = path.join(distDir, zipName);
    fs.writeFileSync(outPath, zipBuf);
    console.log(`${zipName}: ${zipBuf.length} bytes, ${entries.length} entries, sha256=${sha256}`);
  }
}

main();
