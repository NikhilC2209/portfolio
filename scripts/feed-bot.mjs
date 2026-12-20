// Turns a "Feed post" issue (.github/ISSUE_TEMPLATE/feed-post.yml) into a feed post.
// Run by .github/workflows/feed-post.yml:
//
//   node scripts/feed-bot.mjs build              write the post and its pictures into src/content/feed
//   node scripts/feed-bot.mjs wait <sha> <slug>  wait for Cloudflare Pages to build <sha>, comment the link
//   node scripts/feed-bot.mjs failed             comment a link to the failed workflow run
//
// MODE (preview | publish) decides what the comments say and where the link points.
//
// To try it locally, point GITHUB_EVENT_PATH at a saved issue event; with no
// GITHUB_TOKEN the comments are printed instead of posted:
//   GITHUB_EVENT_PATH=event.json FEED_ALLOW_ANY_URL=1 node scripts/feed-bot.mjs build
import { appendFile, readdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import sharp from 'sharp';

const FEED_DIR = 'src/content/feed';
const TZ = process.env.FEED_TZ || 'America/New_York';
const SITE = (process.env.SITE_URL || 'https://c0smos.dev').replace(/\/$/, '');
const PAGES_HOST = process.env.PAGES_HOST || 'portfolio-3kw.pages.dev';
const MODE = process.env.MODE || 'preview';
const REPO = process.env.GITHUB_REPOSITORY;
const TOKEN = process.env.GITHUB_TOKEN;
const MARKER = '<!-- feed-bot -->';

const event = JSON.parse(await readFile(process.env.GITHUB_EVENT_PATH, 'utf8'));
const issue = event.issue;
const branch = `post/${issue.number}`;

// Field labels, exactly as in the issue form. GitHub writes the submitted form as
// "### <label>" followed by the answer, or "_No response_" when it was left empty.
const F = {
  title: 'Title',
  text: 'Text',
  photos: 'Photos',
  photoText: 'Photo descriptions',
  tags: 'Tags',
  date: 'Date',
  layout: 'Layout',
  size: 'Heading size',
  mediaKind: 'Media kind',
  mediaTitle: 'Media title',
  mediaStatus: 'Media status',
  rating: 'Rating',
  mediaMeta: 'Media details',
  linkUrl: 'Link URL',
  linkTitle: 'Link title',
  quote: 'Quote',
  quoteBy: 'Quote by',
  quoteSource: 'Quote source',
};

// Dropdowns left empty are submitted as "None" rather than "_No response_". Only these
// fields treat it as empty: "None" typed into a text field is a real answer.
const DROPDOWNS = new Set([F.layout, F.size, F.mediaKind, F.rating]);

// A mistake in the issue: commented back to it rather than treated as a crash.
class UserError extends Error {}

// ---------------------------------------------------------------- GitHub

async function gh(method, url, body) {
  const res = await fetch(`https://api.github.com${url}`, {
    method,
    headers: {
      Authorization: `Bearer ${TOKEN}`,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      ...(body && { 'Content-Type': 'application/json' }),
    },
    body: body && JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`${method} ${url}: ${res.status} ${await res.text()}`);
  return res.status === 204 ? null : res.json();
}

// The bot keeps one comment per issue. Progress updates edit it in place; results
// (notify) replace it with a new comment, because only a new comment sends a
// notification to the phone.
async function say(text, { notify = false } = {}) {
  const body = `${MARKER}\n${text}`;
  if (!TOKEN) {
    console.log(`--- comment${notify ? ' (notify)' : ''} ---\n${text}\n---`);
    return;
  }
  const comments = await gh('GET', `/repos/${REPO}/issues/${issue.number}/comments?per_page=100`);
  const mine = comments.filter((c) => c.user?.type === 'Bot' && c.body?.startsWith(MARKER));
  if (!notify && mine.length) {
    await gh('PATCH', `/repos/${REPO}/issues/comments/${mine.at(-1).id}`, { body });
    return;
  }
  for (const c of mine) await gh('DELETE', `/repos/${REPO}/issues/comments/${c.id}`);
  await gh('POST', `/repos/${REPO}/issues/${issue.number}/comments`, { body });
}

async function output(values) {
  const lines = Object.entries(values).map(([k, v]) => `${k}=${v}`);
  if (process.env.GITHUB_OUTPUT) await appendFile(process.env.GITHUB_OUTPUT, lines.join('\n') + '\n');
  else console.log(lines.join('\n'));
}

const runUrl = () =>
  `${process.env.GITHUB_SERVER_URL || 'https://github.com'}/${REPO}/actions/runs/${process.env.GITHUB_RUN_ID}`;

// ---------------------------------------------------------------- reading the form

function parseForm(body) {
  const labels = new Set(Object.values(F));
  const out = {};
  let current = null;
  let buf = [];
  const flush = () => {
    if (!current) return;
    const value = buf.join('\n').trim();
    const empty = value === '_No response_' || (DROPDOWNS.has(current) && value === 'None');
    out[current] = empty ? '' : value;
  };
  for (const line of body.replace(/\r\n/g, '\n').split('\n')) {
    const m = line.match(/^### (.+?)\s*$/);
    if (m && labels.has(m[1])) {
      flush();
      current = m[1];
      buf = [];
    } else if (current) {
      buf.push(line);
    }
  }
  flush();
  return out;
}

// Pictures attached on GitHub arrive as ![name](url) or, from some clients, <img src="url">.
const IMG_RE = /!\[([^\]]*)\]\((\S+?)\)|<img\b[^>]*?\bsrc=["']([^"']+)["'][^>]*>/gi;
const findImages = (text) =>
  [...text.matchAll(IMG_RE)].map((m) => ({ match: m[0], alt: m[1] ?? '', url: m[2] ?? m[3] }));

// GitHub names an attachment after its file ("IMG_1234", "image"), which is no use as alt text.
const realAlt = (alt) =>
  /^(image|img[_-]?\d.*|screenshot.*|.*\.(jpe?g|png|heic|webp|gif))$/i.test(alt.trim()) ? '' : alt.trim();

const GITHUB_UPLOAD =
  /^https:\/\/(github\.com\/user-attachments\/|github\.com\/[^/]+\/[^/]+\/assets\/|(private-)?user-images\.githubusercontent\.com\/)/;

function localTime(iso) {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-CA', {
      timeZone: TZ,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    })
      .formatToParts(new Date(iso))
      .map((p) => [p.type, p.value]),
  );
  return `${parts.year}-${parts.month}-${parts.day}T${parts.hour}:${parts.minute}`;
}

function parseDate(value, errors) {
  if (!value) return localTime(issue.created_at);
  const m = value.match(/^(\d{4}-\d{2}-\d{2})(?:[ T](\d{1,2}):(\d{2}))?$/);
  if (!m || Number.isNaN(Date.parse(m[1]))) {
    errors.push(`**Date** should look like \`2026-12-18 21:30\` (or just \`2026-12-18\`), not \`${value}\`.`);
    return localTime(issue.created_at);
  }
  return `${m[1]}T${(m[2] ?? '12').padStart(2, '0')}:${m[3] ?? '00'}`;
}

const slugify = (s) =>
  s
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 50)
    .replace(/-+$/, '');

// Downloads one attached picture into FEED_DIR as <name>.jpg/.png. Anything that
// isn't a JPEG or PNG (WebP, GIF, HEIC where sharp can read it) becomes a JPEG,
// since the shrink script and the rest of the feed only deal in those two.
async function download(url, name) {
  if (!GITHUB_UPLOAD.test(url) && !process.env.FEED_ALLOW_ANY_URL) {
    throw new UserError(`Only pictures attached on GitHub are used; this one isn't: ${url}`);
  }
  let res = await fetch(url);
  // Attachments in a private repo need the token; public ones are served without it.
  if (!res.ok && TOKEN) res = await fetch(url, { headers: { Authorization: `Bearer ${TOKEN}` } });
  if (!res.ok) throw new UserError(`Couldn't download ${url} (HTTP ${res.status}).`);
  const input = Buffer.from(await res.arrayBuffer());

  let meta;
  try {
    meta = await sharp(input).metadata();
  } catch {
    throw new UserError(`${url} isn't a picture I can read. If it's HEIC, attach it as a JPEG.`);
  }
  let data = input;
  let ext = meta.format === 'png' ? 'png' : 'jpg';
  if (meta.format !== 'jpeg' && meta.format !== 'png') {
    data = await sharp(input).rotate().jpeg({ quality: 90, mozjpeg: true }).toBuffer();
  }
  const file = `${name}.${ext}`;
  await writeFile(path.join(FEED_DIR, file), data);
  return file;
}

// ---------------------------------------------------------------- build

async function build() {
  const f = parseForm(issue.body ?? '');
  const errors = [];
  const date = parseDate(f[F.date], errors);

  const media =
    f[F.mediaKind] || f[F.mediaTitle]
      ? {
          title: f[F.mediaTitle] || f[F.title],
          kind: f[F.mediaKind],
          status: f[F.mediaStatus],
          rating: f[F.rating] ? Number(f[F.rating]) : undefined,
          meta: f[F.mediaMeta],
        }
      : undefined;
  if (media && !media.kind) errors.push('A media card needs a **Media kind** (game, film, show…).');
  if (media && !media.title) errors.push('A media card needs a **Media title**.');
  if (!media && (f[F.mediaStatus] || f[F.rating] || f[F.mediaMeta])) {
    errors.push('Media status, rating and details need a **Media kind** and **Media title** too.');
  }

  let link;
  if (f[F.linkUrl]) {
    let url;
    try {
      url = new URL(f[F.linkUrl]);
      if (!/^https?:$/.test(url.protocol)) throw new Error();
      link = { url: url.href, title: f[F.linkTitle] || url.hostname.replace(/^www\./, '') };
    } catch {
      errors.push(`**Link URL** isn't a web address: \`${f[F.linkUrl]}\`.`);
    }
  } else if (f[F.linkTitle]) {
    errors.push('**Link title** needs a **Link URL**.');
  }

  let quote;
  if (f[F.quote] || f[F.quoteBy] || f[F.quoteSource]) {
    quote = { text: f[F.quote], by: f[F.quoteBy], source: f[F.quoteSource] };
    if (!quote.text) errors.push('A quote needs the **Quote** itself.');
    if (!quote.by) errors.push('A quote needs **Quote by**: who said it.');
  }

  const photos = findImages(f[F.photos] ?? '');
  const descriptions = (f[F.photoText] ?? '')
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)
    .map((l) => {
      const i = l.indexOf('|');
      return i < 0 ? { alt: l } : { alt: l.slice(0, i).trim(), caption: l.slice(i + 1).trim() || undefined };
    });
  if (descriptions.length > Math.max(photos.length, 1)) {
    errors.push(`There are ${descriptions.length} photo descriptions for ${photos.length} photo(s).`);
  }
  const isGallery = photos.length >= 2 && !media && !link && !quote;

  if (errors.length) throw new UserError(errors.map((e) => `- ${e}`).join('\n'));

  // File name: <date>-<slug>, slug from whatever names the post.
  const titleSource =
    f[F.title] || media?.title || link?.title || quote?.by || (f[F.text] ?? '').replace(IMG_RE, '').split(/\s+/).slice(0, 6).join(' ');
  let base = `${date.slice(0, 10)}-${slugify(titleSource) || 'post'}`;
  const existing = new Set(await readdir(FEED_DIR));
  if (existing.has(`${base}.md`)) base = `${base}-${issue.number}`;

  // Pictures: the Photos field first, then any dropped into the text.
  const files = [];
  let n = 0;
  const fetchAs = async (url) => {
    n += 1;
    const file = await download(url, n === 1 ? base : `${base}-${n}`);
    files.push(file);
    return file;
  };
  const photoFiles = [];
  for (const p of photos) photoFiles.push(await fetchAs(p.url));

  let text = (f[F.text] ?? '').trim();
  for (const img of findImages(text)) {
    const file = await fetchAs(img.url);
    text = text.replace(img.match, `![${realAlt(img.alt)}](./${file})`);
  }

  // ---- frontmatter (JSON strings are valid YAML double-quoted strings)
  const q = JSON.stringify;
  const fm = [`date: ${date}`];
  if (f[F.title] && !media) fm.push(`title: ${q(f[F.title])}`);
  if (photoFiles.length && !isGallery) {
    fm.push(`image: ./${photoFiles[0]}`);
    if (descriptions[0]?.alt) fm.push(`alt: ${q(descriptions[0].alt)}`);
  }
  if (f[F.layout]) fm.push(`orientation: ${f[F.layout].toLowerCase()}`);
  if (f[F.size]) fm.push(`size: ${f[F.size]}`);
  if (!isGallery && descriptions[0]?.caption) fm.push(`caption: ${q(descriptions[0].caption)}`);
  if (media) {
    fm.push('media:', `  title: ${q(media.title)}`, `  kind: ${media.kind}`);
    if (media.status) fm.push(`  status: ${q(media.status)}`);
    if (media.rating !== undefined) fm.push(`  rating: ${media.rating}`);
    if (media.meta) fm.push(`  meta: ${q(media.meta)}`);
  }
  if (link) fm.push('link:', `  url: ${q(link.url)}`, `  title: ${q(link.title)}`);
  if (isGallery) {
    fm.push('gallery:');
    photoFiles.forEach((file, i) => {
      fm.push(`  - src: ./${file}`);
      if (descriptions[i]?.alt) fm.push(`    alt: ${q(descriptions[i].alt)}`);
      if (descriptions[i]?.caption) fm.push(`    caption: ${q(descriptions[i].caption)}`);
    });
  }
  if (quote) {
    fm.push('quote:', `  text: ${q(quote.text)}`, `  by: ${q(quote.by)}`);
    if (quote.source) fm.push(`  source: ${q(quote.source)}`);
  }
  const tags = (f[F.tags] ?? '').split(',').map((t) => t.trim()).filter(Boolean);
  if (tags.length) fm.push(`tags: ${q(tags)}`);

  // Extra photos on a post whose tile only takes one picture go under the text.
  if (!isGallery && photoFiles.length > 1) {
    const extra = photoFiles.slice(1).map((file, i) => `![${descriptions[i + 1]?.alt ?? ''}](./${file})`);
    text = [text, ...extra].filter(Boolean).join('\n\n');
  }

  await writeFile(path.join(FEED_DIR, `${base}.md`), `---\n${fm.join('\n')}\n---\n${text ? `\n${text}\n` : ''}`);
  files.push(`${base}.md`);

  const title = (f[F.title] || media?.title || link?.title || quote?.by || base).replace(/\s+/g, ' ').slice(0, 72);
  await output({ slug: base, title, files: files.map((x) => path.posix.join(FEED_DIR, x)).join(' ') });
  await say(
    MODE === 'publish'
      ? `⏳ Publishing \`${base}\`…`
      : `⏳ Building a preview of \`${base}\`: the link appears here in a couple of minutes.`,
  );
}

// ---------------------------------------------------------------- wait for Cloudflare

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function wait(sha, slug) {
  const page = `/feed/${slug}`;
  const deadline = Date.now() + 20 * 60 * 1000;
  let run;
  while (Date.now() < deadline) {
    const { check_runs } = await gh('GET', `/repos/${REPO}/commits/${sha}/check-runs?per_page=100`);
    run = check_runs.find((r) => r.app?.slug?.startsWith('cloudflare'));
    if (run?.status === 'completed') break;
    await sleep(15000);
  }

  if (!run) {
    await say(`⚠️ Cloudflare Pages never started building \`${sha.slice(0, 7)}\`. Check the project's build settings.`, { notify: true });
    await output({ commented: 'true' });
    process.exit(1);
  }
  if (run.status !== 'completed') {
    await say(`⚠️ Cloudflare is still building after 20 minutes: [build logs](${run.details_url})`, { notify: true });
    await output({ commented: 'true' });
    process.exit(1);
  }
  if (run.conclusion !== 'success') {
    await say(
      `❌ The Cloudflare build failed: [build logs](${run.details_url}).\n\nIf it's the post's fault (the log mentions \`src/content/feed\`), edit the issue to fix it and it rebuilds.`,
      { notify: true },
    );
    await output({ commented: 'true' });
    process.exit(1);
  }

  if (MODE === 'publish') {
    await say(`✅ Published: **${SITE}${page}**`, { notify: true });
    if (TOKEN) await gh('PATCH', `/repos/${REPO}/issues/${issue.number}`, { state: 'closed', state_reason: 'completed' });
    return;
  }
  // The branch alias stays the same across edits; the per-commit URL is this exact build.
  const alias = `https://${branch.toLowerCase().replace(/[^a-z0-9]/g, '-')}.${PAGES_HOST}`;
  const exact = run.output?.summary?.match(/Preview URL:[\s\S]*?href='([^']+)'/)?.[1];
  await say(
    [
      `👀 **Preview: ${alias}${page}**`,
      `On the feed: ${alias}/feed`,
      exact ? `<sub>This exact build: ${exact.replace(/\/$/, '')}${page}</sub>` : null,
      '',
      'Edit the issue to change the post; it rebuilds. Comment `/publish` to put it on the site, or close the issue to throw it away.',
    ]
      .filter((l) => l !== null)
      .join('\n'),
    { notify: true },
  );
}

// ---------------------------------------------------------------- main

const [cmd, ...args] = process.argv.slice(2);
try {
  if (cmd === 'build') await build();
  else if (cmd === 'wait') await wait(args[0], args[1]);
  else if (cmd === 'failed') await say(`❌ Something went wrong: [workflow run](${runUrl()})`, { notify: true });
  else throw new Error(`unknown command: ${cmd}`);
} catch (err) {
  if (!(err instanceof UserError)) throw err;
  await say(`✋ The post needs a fix before it can be built. Edit the issue and it'll try again:\n\n${err.message}`, {
    notify: true,
  });
  await output({ commented: 'true' });
  process.exit(1);
}
