/**
 * Worker-thread scripts for off-main-thread search index loading and atomic saving.
 */

export const LOAD_WORKER_SCRIPT = `
const { parentPort, workerData } = require('node:worker_threads');
const fs = require('node:fs/promises');
const { StringDecoder } = require('node:string_decoder');

const STREAM_THRESHOLD_BYTES = 128 * 1024 * 1024;
const SLAB_CHUNKS = 4096;

function isCompatible(p, e) {
  return p.version === e.version && p.workspaceRoot === e.workspaceRoot &&
    p.modelPath === e.modelPath && JSON.stringify(p.includeGlobs) === JSON.stringify(e.includeGlobs) &&
    JSON.stringify(p.excludeGlobs) === JSON.stringify(e.excludeGlobs) &&
    p.maxFileSizeKb === e.maxFileSizeKb && p.promptStyle === e.promptStyle;
}

function stripEmbedding(c) {
  const meta = {};
  for (const key of Object.keys(c)) if (key !== 'embedding') meta[key] = c[key];
  return meta;
}

async function loadSmallJson(indexPath, expected) {
  let raw = await fs.readFile(indexPath, 'utf8');
  let parsed;
  try { parsed = JSON.parse(raw); raw = null; } catch (err) {
    return { ok: true, status: 'parse_error', message: err && err.message ? err.message : String(err) };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || !isCompatible(parsed, expected)) {
    return { ok: true, status: 'incompatible' };
  }
  const rawChunks = parsed.chunks;
  if (!Array.isArray(rawChunks)) return { ok: true, status: 'invalid', message: 'missing chunks' };
  const chunkCount = rawChunks.length;
  let dims = 0;
  if (chunkCount > 0) {
    const first = rawChunks[0];
    if (!first || typeof first !== 'object' || Array.isArray(first) || !Array.isArray(first.embedding)) {
      return { ok: true, status: 'invalid', message: 'invalid chunk embedding' };
    }
    dims = first.embedding.length;
  }
  const packed = new Float32Array(chunkCount * dims);
  const chunksMeta = new Array(chunkCount);
  for (let i = 0; i < chunkCount; i++) {
    const c = rawChunks[i];
    if (!c || typeof c !== 'object' || Array.isArray(c) || !Array.isArray(c.embedding) || c.embedding.length !== dims) {
      return { ok: true, status: 'invalid', message: 'invalid chunk or inconsistent embedding dimension' };
    }
    const emb = c.embedding;
    const base = i * dims;
    for (let j = 0; j < dims; j++) {
      if (typeof emb[j] !== 'number') return { ok: true, status: 'invalid', message: 'non-numeric embedding value' };
      packed[base + j] = emb[j];
    }
    chunksMeta[i] = stripEmbedding(c);
    rawChunks[i] = null;
  }
  const header = {};
  for (const key of Object.keys(parsed)) if (key !== 'chunks') header[key] = parsed[key];
  parsed = null;
  return { ok: true, status: 'loaded', header, chunksMeta, vectorBuffer: packed.buffer, dims };
}

async function loadLargeJsonStream(indexPath, expected, readBufferBytes) {
  const handle = await fs.open(indexPath, 'r');
  const decoder = new StringDecoder('utf8');
  const bufSize = typeof readBufferBytes === 'number' && readBufferBytes > 0 ? readBufferBytes : 4 * 1024 * 1024;
  const ioBuf = Buffer.allocUnsafe(bufSize);

  let mode = 'header';
  let depth = 0;
  let inString = false;
  let escaped = false;
  let captureKey = false;
  let keyStart = -1;
  let keyParts = [];
  let lastKey = '';

  let headerParts = [];
  let chunkParts = [];
  const chunksMeta = [];
  const slabs = [];
  let currentSlab = null;
  let slabOffset = 0;
  let dims = -1;

  const pushChunk = (c) => {
    if (!c || typeof c !== 'object' || Array.isArray(c) || !Array.isArray(c.embedding)) {
      return 'invalid chunk embedding';
    }
    if (dims === -1) dims = c.embedding.length;
    if (c.embedding.length !== dims) {
      return 'invalid chunk or inconsistent embedding dimension';
    }
    if (!currentSlab || slabOffset + dims > currentSlab.length) {
      currentSlab = new Float32Array(SLAB_CHUNKS * dims);
      slabs.push(currentSlab);
      slabOffset = 0;
    }
    const emb = c.embedding;
    for (let j = 0; j < dims; j++) {
      const v = emb[j];
      if (typeof v !== 'number') return 'non-numeric embedding value';
      currentSlab[slabOffset + j] = v;
    }
    slabOffset += dims;
    chunksMeta.push(stripEmbedding(c));
    return null;
  };

  try {
    while (true) {
      const { bytesRead } = await handle.read(ioBuf, 0, ioBuf.length, null);
      const str = bytesRead > 0 ? decoder.write(ioBuf.subarray(0, bytesRead)) : decoder.end();
      if (str.length === 0 && bytesRead === 0) break;

      let headerSliceStart = 0;
      let chunkSliceStart = 0;

      for (let i = 0; i < str.length; i++) {
        const code = str.charCodeAt(i);
        if (inString) {
          if (escaped) {
            escaped = false;
          } else if (code === 92) {
            escaped = true;
          } else if (code === 34) {
            inString = false;
            if (captureKey) {
              keyParts.push(str.slice(keyStart, i));
              lastKey = keyParts.join('');
              keyParts = [];
              captureKey = false;
            }
          }
          continue;
        }

        if (code === 34) {
          inString = true;
          if (mode === 'header' && depth === 1) {
            captureKey = true;
            keyStart = i + 1;
            keyParts = [];
          }
          continue;
        }

        if (mode === 'header') {
          if (code === 123) {
            depth++;
          } else if (code === 125) {
            depth--;
          } else if (code === 91) {
            if (depth === 1 && lastKey === 'chunks') {
              headerParts.push(str.slice(headerSliceStart, i + 1));
              mode = 'chunks';
              depth = 2;
              continue;
            }
            depth++;
          } else if (code === 93) {
            depth--;
          }
        } else if (mode === 'chunks') {
          if (depth === 2) {
            if (code === 123) {
              chunkSliceStart = i;
              depth = 3;
            } else if (code === 93) {
              mode = 'after_chunks';
              depth = 1;
              headerSliceStart = i;
            }
          } else {
            if (code === 123 || code === 91) depth++;
            else if (code === 125 || code === 93) {
              depth--;
              if (depth === 2) {
                chunkParts.push(str.slice(chunkSliceStart, i + 1));
                const chunkStr = chunkParts.join('');
                chunkParts = [];
                let parsedChunk;
                try {
                  parsedChunk = JSON.parse(chunkStr);
                } catch (err) {
                  return { ok: true, status: 'parse_error', message: err && err.message ? err.message : String(err) };
                }
                const errMsg = pushChunk(parsedChunk);
                if (errMsg) return { ok: true, status: 'invalid', message: errMsg };
              }
            }
          }
        } else {
          if (code === 123 || code === 91) depth++;
          else if (code === 125 || code === 93) depth--;
        }
      }

      if (mode === 'header' || mode === 'after_chunks') {
        headerParts.push(str.slice(headerSliceStart));
      } else if (mode === 'chunks' && depth >= 3) {
        chunkParts.push(str.slice(chunkSliceStart));
      }
      if (captureKey) {
        keyParts.push(str.slice(keyStart));
        keyStart = 0;
      }
      if (bytesRead === 0) break;
    }
  } finally {
    await handle.close();
  }

  if (mode !== 'after_chunks' || depth !== 0) {
    return { ok: true, status: 'parse_error', message: 'unexpected end of JSON index' };
  }

  let header;
  try {
    header = JSON.parse(headerParts.join(''));
  } catch (err) {
    return { ok: true, status: 'parse_error', message: err && err.message ? err.message : String(err) };
  }

  if (!header || typeof header !== 'object' || Array.isArray(header) || !isCompatible(header, expected)) {
    return { ok: true, status: 'incompatible' };
  }

  const finalDims = dims === -1 ? 0 : dims;
  const packed = new Float32Array(chunksMeta.length * finalDims);
  let outOffset = 0;
  for (let s = 0; s < slabs.length; s++) {
    const slab = slabs[s];
    const len = s === slabs.length - 1 ? slabOffset : slab.length;
    packed.set(slab.subarray(0, len), outOffset);
    outOffset += len;
    slabs[s] = null;
  }

  delete header.chunks;
  return { ok: true, status: 'loaded', header, chunksMeta, vectorBuffer: packed.buffer, dims: finalDims };
}

(async () => {
  const { indexPath, expected, streamThresholdBytes, readBufferBytes } = workerData;
  let stat;
  try {
    stat = await fs.stat(indexPath);
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      parentPort.postMessage({ ok: true, status: 'missing' });
      return;
    }
    parentPort.postMessage({ ok: true, status: 'read_error', message: err && err.message ? err.message : String(err) });
    return;
  }

  const threshold = typeof streamThresholdBytes === 'number' ? streamThresholdBytes : STREAM_THRESHOLD_BYTES;
  const reply = stat.size >= threshold
    ? await loadLargeJsonStream(indexPath, expected, readBufferBytes)
    : await loadSmallJson(indexPath, expected);

  if (reply.status === 'loaded') {
    parentPort.postMessage(reply, [reply.vectorBuffer]);
  } else {
    parentPort.postMessage(reply);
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

(async () => {
  const { indexPath, tempPath, header, chunksMeta, vectorBuffer, dims } = workerData;
  await fs.mkdir(path.dirname(indexPath), { recursive: true });
  let handle = null;
  try {
    handle = await fs.open(tempPath, 'w');
    const headerJson = JSON.stringify(header);
    let buf = headerJson.slice(0, -1) + ',"chunks":[';
    const count = chunksMeta.length;
    const parts = new Array(dims);
    for (let i = 0; i < count; i++) {
      const metaJson = JSON.stringify(chunksMeta[i]);
      const vec = new Float32Array(vectorBuffer, i * dims * 4, dims);
      for (let j = 0; j < dims; j++) {
        parts[j] = String(vec[j]);
      }
      const chunkJson = metaJson.slice(0, -1) + ',"embedding":[' + parts.join(',') + ']}';
      buf += (i > 0 ? ',' : '') + chunkJson;
      if (buf.length >= 262144) {
        await handle.write(buf, undefined, 'utf8');
        buf = '';
      }
    }
    buf += ']}';
    await handle.write(buf, undefined, 'utf8');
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
