/**
 * Pre-generate .br and .gz siblings for compressible static assets in
 * build/client so the server can serve them via `serveStatic({ precompressed: true })`
 * instead of shipping uncompressed bytes or compressing at runtime.
 */
import { readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { extname, join } from 'node:path';
import { brotliCompressSync, constants, gzipSync } from 'node:zlib';

const ROOT = new URL('../build/client', import.meta.url).pathname;

const COMPRESSIBLE_EXTENSIONS = new Set([
  '.js',
  '.mjs',
  '.css',
  '.html',
  '.json',
  '.svg',
  '.txt',
  '.xml',
  '.webmanifest',
  '.map',
  '.ttf',
  '.otf',
  '.wasm',
  '.bcmap',
]);

// Below this size compression saves less than a TCP segment.
const MIN_SIZE_BYTES = 1024;

const walk = (dir) => {
  const entries = [];

  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);

    if (entry.isDirectory()) {
      entries.push(...walk(path));
    } else {
      entries.push(path);
    }
  }

  return entries;
};

let count = 0;
let rawTotal = 0;
let brTotal = 0;

for (const file of walk(ROOT)) {
  const ext = extname(file).toLowerCase();

  if (!COMPRESSIBLE_EXTENSIONS.has(ext)) {
    continue;
  }

  const stats = statSync(file);

  if (stats.size < MIN_SIZE_BYTES) {
    continue;
  }

  const contents = readFileSync(file);

  const brotli = brotliCompressSync(contents, {
    params: {
      [constants.BROTLI_PARAM_QUALITY]: constants.BROTLI_MAX_QUALITY,
      [constants.BROTLI_PARAM_SIZE_HINT]: contents.length,
    },
  });

  const gzip = gzipSync(contents, { level: constants.Z_BEST_COMPRESSION });

  // Only keep siblings that actually save bytes.
  if (brotli.length < contents.length) {
    writeFileSync(`${file}.br`, brotli);
  }

  if (gzip.length < contents.length) {
    writeFileSync(`${file}.gz`, gzip);
  }

  count += 1;
  rawTotal += contents.length;
  brTotal += Math.min(brotli.length, contents.length);
}

console.log(
  `[Precompress]: ${count} files, ${(rawTotal / 1024 / 1024).toFixed(1)}MB -> ${(brTotal / 1024 / 1024).toFixed(1)}MB (brotli)`,
);
