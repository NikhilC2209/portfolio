// Shrink images before they land in git.
//
//   node scripts/shrink-images.mjs <file...>   shrink the given files in place
//   node scripts/shrink-images.mjs --all       every image under src/content/feed
//
// Long edge is capped at MAX_EDGE, EXIF orientation is applied and then all
// metadata (including GPS) is stripped. JPEGs are re-encoded at QUALITY, PNGs
// losslessly at compressionLevel 9.
//
// A file is only rewritten when it had to be resized or the re-encode saves at
// least MIN_SAVING of its size; re-encoding an already-compressed JPEG shaves a
// percent or two every time, and that threshold is what stops repeated runs from
// slowly degrading it.
//
// MAX_BYTES is a hard ceiling, and it overrides MIN_SAVING: a file over the
// ceiling is pushed through the quality/scale ladder in `attempts()` until it
// fits, because a file that merely "saved nothing" is still a CI failure. Keep
// MAX_BYTES in step with MAX_KB in .github/workflows/image-size.yml -- that
// check is the backstop for this script, so if the two disagree the hook will
// happily pass something CI then rejects.
//
// Exits non-zero if any file cannot be brought under MAX_BYTES, so the
// pre-commit hook blocks the commit instead of letting CI catch it later.
import { readdir, readFile, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import sharp from 'sharp';

const MAX_EDGE = 2000;
const QUALITY = 85;
const MIN_SAVING = 0.1;
const MAX_BYTES = 1536 * 1024; // keep in step with MAX_KB in .github/workflows/image-size.yml
const FEED_DIR = 'src/content/feed';
const EXT = /\.(jpe?g|png)$/i;

// Encodings to try, in order, stopping at the first that fits MAX_BYTES. The
// first entry is the preferred result and the only one used when the file is
// already under the ceiling; the rest trade quality, then dimensions, for size.
function* attempts(isPng) {
  if (isPng) {
    yield { edge: MAX_EDGE, png: { compressionLevel: 9 } };
    for (const quality of [90, 80, 70, 60]) {
      yield { edge: MAX_EDGE, png: { compressionLevel: 9, palette: true, quality } };
    }
    for (const edge of [1600, 1200]) {
      yield { edge, png: { compressionLevel: 9, palette: true, quality: 70 } };
    }
  } else {
    yield { edge: MAX_EDGE, jpeg: { quality: QUALITY, mozjpeg: true } };
    for (const quality of [75, 65, 55]) {
      yield { edge: MAX_EDGE, jpeg: { quality, mozjpeg: true } };
    }
    for (const edge of [1600, 1200]) {
      yield { edge, jpeg: { quality: 70, mozjpeg: true } };
    }
  }
}

function encode(input, attempt) {
  const pipeline = sharp(input)
    .rotate() // rotate() with no angle applies EXIF orientation
    .resize({
      width: attempt.edge,
      height: attempt.edge,
      fit: 'inside',
      withoutEnlargement: true,
    });
  const encoded = attempt.png ? pipeline.png(attempt.png) : pipeline.jpeg(attempt.jpeg);
  return encoded.toBuffer({ resolveWithObject: true });
}

async function shrink(file) {
  const input = await readFile(file);
  const meta = await sharp(input).metadata();
  const isPng = (meta.format ?? path.extname(file).slice(1).toLowerCase()) === 'png';

  // Compare long edges rather than width/height: EXIF rotation can swap the two,
  // which would otherwise read as a resize on every run.
  const srcEdge = Math.max(meta.width ?? 0, meta.height ?? 0);

  let best = null;
  let first = true;
  for (const attempt of attempts(isPng)) {
    const output = await encode(input, attempt);
    if (!best || output.data.length < best.data.length) best = output;

    if (output.data.length <= MAX_BYTES) {
      const resized = Math.max(output.info.width, output.info.height) < srcEdge;
      // Nothing gained and nothing needed: leave the original byte-for-byte.
      if (first && !resized && output.data.length > input.length * (1 - MIN_SAVING)) {
        return { file, skipped: true, before: input.length };
      }
      await writeFile(file, output.data);
      return {
        file,
        before: input.length,
        after: output.data.length,
        from: `${meta.width}x${meta.height}`,
        to: `${output.info.width}x${output.info.height}`,
      };
    }
    first = false;
  }

  // Every attempt is still over the ceiling. Write the smallest so the next run
  // starts from it, and report the file as over budget.
  await writeFile(file, best.data);
  return {
    file,
    over: true,
    before: input.length,
    after: best.data.length,
    from: `${meta.width}x${meta.height}`,
    to: `${best.info.width}x${best.info.height}`,
  };
}

const mb = (n) => `${(n / 1024 / 1024).toFixed(2)} MB`;

let files = process.argv.slice(2);
if (files[0] === '--all') {
  files = (await readdir(FEED_DIR)).filter((f) => EXT.test(f)).map((f) => path.join(FEED_DIR, f));
}
files = files.filter((f) => EXT.test(f));
if (files.length === 0) {
  console.log('shrink-images: nothing to do');
  process.exit(0);
}

let saved = 0;
const over = [];
for (const file of files) {
  if (!(await stat(file).catch(() => null))) continue;
  const r = await shrink(file);
  if (r.skipped) {
    console.log(`  kept   ${file} (${mb(r.before)})`);
    continue;
  }
  saved += r.before - r.after;
  console.log(`  shrunk ${file}  ${r.from} → ${r.to}  ${mb(r.before)} → ${mb(r.after)}`);
  if (r.over) over.push(r);
}
if (saved > 0) console.log(`shrink-images: saved ${mb(saved)}`);

if (over.length > 0) {
  console.error(
    `\nshrink-images: ${over.length} file(s) still over the ${MAX_BYTES / 1024} KB limit:`,
  );
  for (const r of over) console.error(`  ${r.file} — ${mb(r.after)}`);
  console.error('Crop, redraw at a smaller size, or convert to JPEG/WebP by hand.');
  process.exit(1);
}
