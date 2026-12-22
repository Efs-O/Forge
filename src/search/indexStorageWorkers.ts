/**
 * Worker-thread scripts for off-main-thread search index loading and atomic saving.
 *
 * The index file is little-endian binary (version 7): a 32-byte prefix, a JSON
 * header, one JSON metadata line per chunk, raw float32 vectors and a SHA-256
 * digest of every byte before it. Every platform VS Code ships on is
 * little-endian, so vectors are copied as raw bytes with no byte-order step.
 */

export const LOAD_WORKER_SCRIPT = `
const { parentPort, workerData } = require('node:worker_threads');
const fs = require('node:fs/promises');
const crypto = require('node:crypto');

const MAGIC = 'FORGEIDX';
const PREFIX_BYTES = 32;
const DIGEST_BYTES = 32;
// One handle.read and one hash.update cannot take more than 2^31-1 bytes, so
// every region is read in slices no larger than this.
const READ_SLICE_BYTES = 64 * 1024 * 1024;

function isCompatible(p, e) {
  return p.version === e.version && p.workspaceRoot === e.workspaceRoot &&
    p.modelPath === e.modelPath && JSON.stringify(p.includeGlobs) === JSON.stringify(e.includeGlobs) &&
    JSON.stringify(p.excludeGlobs) === JSON.stringify(e.excludeGlobs) &&
    p.maxFileSizeKb === e.maxFileSizeKb && p.promptStyle === e.promptStyle;
}

// Reads exactly buf.length bytes at position, looping: a short read is legal
// and each slice stays under 2^31-1 bytes. When a hash is given, every slice
// read is folded into it in file order. Resolves false when the file ends
// early, which is corruption at this size.
async function readFilled(handle, buf, position, hash) {
  let done = 0;
  while (done < buf.length) {
    const want = Math.min(READ_SLICE_BYTES, buf.length - done);
    const { bytesRead } = await handle.read(buf, done, want, position + done);
    if (bytesRead === 0) return false;
    if (hash) hash.update(buf.subarray(done, done + bytesRead));
    done += bytesRead;
  }
  return true;
}

(async () => {
  const { indexPath, expected } = workerData;
  let handle = null;
  try {
    // Open first, then stat through the handle: another window can publish a
    // new index between a separate stat and this open, and the old size would
    // then mark a good file as corrupt.
    try {
      handle = await fs.open(indexPath, 'r');
    } catch (err) {
      if (err && err.code === 'ENOENT') {
        parentPort.postMessage({ ok: true, status: 'missing' });
        return;
      }
      parentPort.postMessage({ ok: true, status: 'read_error', message: err && err.message ? err.message : String(err) });
      return;
    }
    const stat = await handle.stat();
    const hash = crypto.createHash('sha256');
    const prefix = Buffer.alloc(PREFIX_BYTES);
    if (!(await readFilled(handle, prefix, 0, hash))) {
      parentPort.postMessage({ ok: true, status: 'corrupt', message: 'file is shorter than the 32-byte prefix' });
      return;
    }
    if (prefix.toString('ascii', 0, 8) !== MAGIC || prefix.readUInt32LE(8) !== expected.version) {
      parentPort.postMessage({ ok: true, status: 'incompatible' });
      return;
    }
    const dims = prefix.readUInt32LE(12);
    const count = prefix.readUInt32LE(16);
    const headerLength = prefix.readUInt32LE(20);
    const metadataLengthBig = prefix.readBigUInt64LE(24);
    // Every declared size is checked against the file size BEFORE anything is
    // allocated from it, so huge counts in a small file cannot exhaust memory.
    const expectedSize = BigInt(PREFIX_BYTES) + BigInt(headerLength) + metadataLengthBig +
      BigInt(count) * BigInt(dims) * 4n + BigInt(DIGEST_BYTES);
    if (expectedSize !== BigInt(stat.size)) {
      parentPort.postMessage({ ok: true, status: 'corrupt', message: 'declared sizes do not match the file size' });
      return;
    }
    const metadataLength = Number(metadataLengthBig);
    const headerBuf = Buffer.alloc(headerLength);
    if (!(await readFilled(handle, headerBuf, PREFIX_BYTES, hash))) {
      parentPort.postMessage({ ok: true, status: 'corrupt', message: 'header is truncated' });
      return;
    }
    let header;
    try {
      header = JSON.parse(headerBuf.toString('utf8'));
    } catch (err) {
      parentPort.postMessage({ ok: true, status: 'corrupt', message: 'header is not valid JSON: ' + (err && err.message ? err.message : String(err)) });
      return;
    }
    if (!header || typeof header !== 'object' || Array.isArray(header)) {
      parentPort.postMessage({ ok: true, status: 'corrupt', message: 'header is not a JSON object' });
      return;
    }
    // The compatibility check runs before the rest of the file is read, so a
    // stale index costs one header read, not a full parse.
    if (!isCompatible(header, expected)) {
      parentPort.postMessage({ ok: true, status: 'incompatible' });
      return;
    }
    const metadataBuf = Buffer.alloc(metadataLength);
    if (!(await readFilled(handle, metadataBuf, PREFIX_BYTES + headerLength, hash))) {
      parentPort.postMessage({ ok: true, status: 'corrupt', message: 'metadata block is truncated' });
      return;
    }
    // Vectors are copied as raw bytes into their own buffer: every platform
    // VS Code ships on is little-endian, so no byte-order conversion happens.
    const vectorBuffer = new ArrayBuffer(stat.size - PREFIX_BYTES - headerLength - metadataLength - DIGEST_BYTES);
    const vectorView = new Uint8Array(vectorBuffer);
    if (!(await readFilled(handle, vectorView, PREFIX_BYTES + headerLength + metadataLength, hash))) {
      parentPort.postMessage({ ok: true, status: 'corrupt', message: 'vector block is truncated' });
      return;
    }
    const digestBuf = Buffer.alloc(DIGEST_BYTES);
    if (!(await readFilled(handle, digestBuf, stat.size - DIGEST_BYTES))) {
      parentPort.postMessage({ ok: true, status: 'corrupt', message: 'digest is truncated' });
      return;
    }
    if (!hash.digest().equals(digestBuf)) {
      parentPort.postMessage({ ok: true, status: 'corrupt', message: 'SHA-256 digest does not match the file content' });
      return;
    }
    // Exactly count records, each ended by its newline; anything left after
    // the last record is corruption. M is 0 for an empty index.
    const chunksMeta = new Array(count);
    let lineStart = 0;
    for (let i = 0; i < count; i++) {
      const newlineAt = metadataBuf.indexOf(10, lineStart);
      if (newlineAt === -1) {
        parentPort.postMessage({ ok: true, status: 'corrupt', message: 'metadata record ' + i + ' is missing its newline terminator' });
        return;
      }
      const line = metadataBuf.toString('utf8', lineStart, newlineAt);
      let record;
      try {
        record = JSON.parse(line);
      } catch (err) {
        parentPort.postMessage({ ok: true, status: 'corrupt', message: 'metadata record ' + i + ' is not valid JSON: ' + (err && err.message ? err.message : String(err)) });
        return;
      }
      chunksMeta[i] = record;
      lineStart = newlineAt + 1;
    }
    if (lineStart !== metadataBuf.length) {
      parentPort.postMessage({ ok: true, status: 'corrupt', message: 'bytes remain after the last metadata record' });
      return;
    }
    parentPort.postMessage({ ok: true, status: 'loaded', header, chunksMeta, vectorBuffer, dims }, [vectorBuffer]);
  } catch (err) {
    parentPort.postMessage({ ok: true, status: 'read_error', message: err && err.message ? err.message : String(err) });
  } finally {
    if (handle) await handle.close().catch(() => {});
  }
})().catch((err) => {
  parentPort.postMessage({ ok: false, message: err && err.message ? err.message : String(err) });
});
`;

// Writes the temp file only. Publishing is the main thread's rename in
// saveIndexOffMainThread, reached only when the run was not aborted, so a
// cancelled save never touches the index file. Temp-file cleanup on failure
// is also the main thread's (its catch removes the temp path).
export const SAVE_WORKER_SCRIPT = `
const { parentPort, workerData } = require('node:worker_threads');
const fs = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');

const MAGIC = 'FORGEIDX';
const PREFIX_BYTES = 32;
const META_BATCH_BYTES = 256 * 1024;
const VECTOR_SLICE_BYTES = 8 * 1024 * 1024;
const NEWLINE = Buffer.from([10]);

// FileHandle.write may write fewer bytes than asked, so every write goes
// through this loop.
async function writeAll(handle, data, position) {
  let offset = 0;
  while (offset < data.length) {
    const { bytesWritten } = await handle.write(data, offset, data.length - offset, position + offset);
    offset += bytesWritten;
  }
}

(async () => {
  const { indexPath, tempPath, header, chunksMeta, vectorBuffer, dims } = workerData;
  await fs.mkdir(path.dirname(indexPath), { recursive: true });
  let handle = null;
  try {
    handle = await fs.open(tempPath, 'w');
    const count = chunksMeta.length;
    const vectorBytes = count * dims * 4;

    // First pass: the metadata length goes into the prefix, so it is summed
    // before the first write; the lines themselves are stringified again while
    // written, so no whole-metadata buffer is ever built.
    let metadataLength = 0;
    for (let i = 0; i < count; i++) {
      metadataLength += Buffer.byteLength(JSON.stringify(chunksMeta[i]), 'utf8') + 1;
    }

    const headerBuf = Buffer.from(JSON.stringify(header), 'utf8');
    const prefix = Buffer.alloc(PREFIX_BYTES);
    prefix.write(MAGIC, 0, 'ascii');
    prefix.writeUInt32LE(header.version, 8);
    prefix.writeUInt32LE(dims, 12);
    prefix.writeUInt32LE(count, 16);
    prefix.writeUInt32LE(headerBuf.length, 20);
    prefix.writeBigUInt64LE(BigInt(metadataLength), 24);

    // Writes run strictly in file order and every buffer is folded into the
    // digest as it is written, so the digest signs what was meant to be
    // written, not whatever reached the disk.
    const hash = crypto.createHash('sha256');
    let pos = 0;
    const writeAndHash = async (data) => {
      await writeAll(handle, data, pos);
      hash.update(data);
      pos += data.length;
    };
    await writeAndHash(prefix);
    await writeAndHash(headerBuf);

    // Metadata in batches; the reused batch buffer is hashed before refilling.
    const batch = Buffer.alloc(META_BATCH_BYTES);
    let batchLength = 0;
    const flushBatch = async () => {
      if (batchLength === 0) return;
      await writeAndHash(batch.subarray(0, batchLength));
      batchLength = 0;
    };
    for (let i = 0; i < count; i++) {
      const line = Buffer.from(JSON.stringify(chunksMeta[i]), 'utf8');
      if (batchLength + line.length + 1 > batch.length) {
        await flushBatch();
        if (line.length + 1 > batch.length) {
          // One record larger than the whole batch buffer: write it straight.
          await writeAndHash(line);
          await writeAndHash(NEWLINE);
          continue;
        }
      }
      line.copy(batch, batchLength);
      batchLength += line.length;
      batch[batchLength] = 10;
      batchLength += 1;
    }
    await flushBatch();

    // Vectors are copied as raw bytes: every platform VS Code ships on is
    // little-endian, so no byte-order conversion happens.
    const vectorView = Buffer.from(vectorBuffer);
    let vecOffset = 0;
    while (vecOffset < vectorBytes) {
      const sliceLength = Math.min(VECTOR_SLICE_BYTES, vectorBytes - vecOffset);
      await writeAndHash(vectorView.subarray(vecOffset, vecOffset + sliceLength));
      vecOffset += sliceLength;
    }

    await writeAll(handle, hash.digest(), pos);
    await handle.sync();
    await handle.close();
    handle = null;
  } finally {
    if (handle) await handle.close().catch(() => {});
  }
  parentPort.postMessage({ ok: true });
})().catch((err) => {
  parentPort.postMessage({ ok: false, message: err && err.message ? err.message : String(err) });
});
`;
