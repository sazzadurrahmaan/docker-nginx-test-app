#!/usr/bin/env node
/**
 * xCloud Headless Regenerator Service
 * Listens for WordPress webhook events and surgically updates static pages.
 * Runs as a sidecar process inside the Docker container on port 8080.
 */
import http from 'http';
import { createHmac, timingSafeEqual } from 'crypto';
import { execFile } from 'child_process';
import { readFileSync, writeFileSync, renameSync, existsSync } from 'fs';
import { promisify } from 'util';
import { resolve, dirname } from 'path';
import { fileURLToPath } from 'url';
import { mapPost, POSTS_PER_PAGE } from './wp-data.js';
import { renderCards } from './card-html.js';

const execFileAsync = promisify(execFile);
const __dir = dirname(fileURLToPath(import.meta.url));

// A bad webhook or a transient fault must never take the sidecar (and with it
// the whole container) down — log and keep serving. Content-update failures
// are already caught per-event; these are the last-resort backstops.
process.on('uncaughtException', (err) => {
  console.error('[regenerator] uncaughtException (ignored):', err && err.stack || err);
});
process.on('unhandledRejection', (reason) => {
  console.error('[regenerator] unhandledRejection (ignored):', reason && reason.stack || reason);
});

const PORT = parseInt(process.env.REGENERATOR_PORT || '8080', 10);
const WEBHOOK_SECRET = process.env.WEBHOOK_SECRET || '';
const WP_API_URL = process.env.WP_API_URL || '';
const HTML_DIR = process.env.HTML_DIR || '/var/www/html';
const MANIFEST_PATH = resolve(__dir, '../dependency-manifest.json');

const dedup = new Map(); // eventKey → timestamp, for 60s dedup window

// Interactive WP core blocks → their view script module (relative to the WP root).
const INTERACTIVE_BLOCK_MODULES = {
  'wp-block-navigation': 'wp-includes/blocks/navigation/view.min.js',
  'wp-block-search': 'wp-includes/blocks/search/view.min.js',
  'wp-block-query': 'wp-includes/blocks/query/view.min.js',
  'wp-block-file': 'wp-includes/blocks/file/view.min.js',
  'wp-block-image': 'wp-includes/blocks/image/view.min.js',
};

const server = http.createServer(async (req, res) => {
  if (req.method === 'GET' && req.url === '/health') {
    res.writeHead(200);
    res.end(JSON.stringify({ ok: true, uptime: process.uptime() }));
    return;
  }

  if (req.method !== 'POST' || req.url !== '/api/regenerate') {
    res.writeHead(404);
    res.end();
    return;
  }

  let body = '';
  for await (const chunk of req) body += chunk;

  const sig = req.headers['x-xcloud-signature'] || '';
  const ts = req.headers['x-xcloud-timestamp'] || '';
  const event = req.headers['x-xcloud-event'] || '';

  if (!validateSignature(body, sig, ts)) {
    res.writeHead(401);
    res.end(JSON.stringify({ error: 'Invalid signature' }));
    return;
  }

  let payload;
  try {
    payload = JSON.parse(body);
  } catch {
    res.writeHead(400);
    res.end(JSON.stringify({ error: 'Invalid JSON' }));
    return;
  }

  const dedupKey = `${event}:${payload.payload?.id}:${payload.payload?.slug}`;
  const now = Date.now();
  if (dedup.has(dedupKey) && now - dedup.get(dedupKey) < 60_000) {
    res.writeHead(202);
    res.end(JSON.stringify({ ok: true, skipped: 'dedup' }));
    return;
  }
  dedup.set(dedupKey, now);
  // Clean up old dedup entries
  for (const [k, t] of dedup.entries()) {
    if (now - t > 60_000) dedup.delete(k);
  }

  res.writeHead(202);
  res.end(JSON.stringify({ ok: true, queued: true }));

  // Process asynchronously after responding
  handleEvent(payload, event).catch(err =>
    console.error('[regenerator] error processing event:', err.message)
  );
});

async function handleEvent(payload, eventType) {
  const category = payload.category || 'surgical';
  console.log(`[regenerator] ${eventType} → ${category} update, id=${payload.payload?.id}`);

  if (category === 'surgical') {
    await surgicalUpdate(payload);
  } else if (category === 'full') {
    await fullRebuild();
  }
  // 'code' category is handled by xCloud dashboard (triggers container rebuild from Git)
}

function pathFromLink(link) {
  if (!link) return null;
  try {
    const p = new URL(link).pathname;
    return p && p !== '/' ? p : null;
  } catch {
    return null;
  }
}

// Paths owned by generated routes (the /blog archive, the /api/* namespace that
// nginx proxies here) must never be overwritten by a surgical post/page update.
const RESERVED_PATHS = new Set(['/blog/', '/blog']);
function isReservedPath(p) {
  return RESERVED_PATHS.has(p) || p === '/api' || p.startsWith('/api/');
}

async function surgicalUpdate(payload) {
  const { id, post_type, slug, link } = payload.payload || {};
  if (!id || !slug) return;

  const manifest = loadManifest();
  const contentKey = `${post_type || 'post'}:${id}`;
  // Prefer the manifest; fall back to the real permalink path (handles
  // hierarchical pages), then to /{slug}/.
  const urls = manifest.content_to_urls[contentKey] || [pathFromLink(link) || `/${slug}/`];

  for (const urlPath of urls) {
    if (isReservedPath(urlPath)) {
      console.log(`[regenerator] skipping reserved path ${urlPath}`);
      continue;
    }
    try {
      await regeneratePage(urlPath, payload);
    } catch (err) {
      console.error(`[regenerator] failed to regenerate ${urlPath}:`, err.message);
    }
  }

  // A post also appears on listing pages (archive, homepage) — refresh those
  // card regions from fresh WP data so they don't go stale.
  if ((post_type || 'post') === 'post') {
    await refreshPostListings();
  }
}

// Replace the card region between the list sentinels emitted by the listing pages.
export function replaceListRegion(html, cards) {
  const re = /(<span[^>]*data-xcloud=["']list-start["'][^>]*><\/span>)[\s\S]*?(<span[^>]*data-xcloud=["']list-end["'][^>]*><\/span>)/;
  if (!re.test(html)) return html;
  return html.replace(re, `$1\n${cards}\n$2`);
}

// Refresh the post-listing pages (archive, homepage) recorded in the manifest by
// re-rendering their card grid from the latest WP posts. Uses the same mapPost +
// card renderer as the build, so the cards are identical.
export async function refreshPostListings() {
  const manifest = loadManifest();
  const listUrls = (manifest.lists && manifest.lists.posts) || [];
  if (listUrls.length === 0 || !WP_API_URL) return;

  let cards;
  try {
    const res = await fetch(`${WP_API_URL}/wp/v2/posts?per_page=${POSTS_PER_PAGE}&page=1&_embed=1&orderby=date&order=desc`);
    if (!res.ok) return;
    const raw = await res.json();
    cards = renderCards((Array.isArray(raw) ? raw : []).map(mapPost));
  } catch (err) {
    console.error('[regenerator] listing refresh fetch failed:', err.message);
    return;
  }

  for (const urlPath of listUrls) {
    const filePath = urlPathToFile(urlPath);
    if (!existsSync(filePath)) continue;
    try {
      const html = readFileSync(filePath, 'utf8');
      const updated = replaceListRegion(html, cards);
      if (updated !== html) {
        writeAtomic(filePath, updated);
        console.log(`[regenerator] refreshed listing ${urlPath}`);
      }
    } catch (err) {
      console.error(`[regenerator] listing refresh failed for ${urlPath}:`, err.message);
    }
  }
}

async function regeneratePage(urlPath, payload) {
  // Fetch fresh content from WP REST API
  const { id, post_type } = payload.payload || {};
  const type = post_type === 'page' ? 'pages' : 'posts';
  const wpData = await fetch(`${WP_API_URL}/wp/v2/${type}/${id}?_embed`).then(r => r.json());

  const filePath = urlPathToFile(urlPath);

  if (wpData.status === 'trash' || payload.event === 'post.deleted') {
    // Remove page — write a redirect or 410
    writeAtomic(filePath, generate410Html(urlPath));
    return;
  }

  const title = wpData.title?.rendered ?? '';
  const content = wpData.content?.rendered ?? '';
  const description = wpData.excerpt?.rendered?.replace(/<[^>]+>/g, '').trim() ?? '';

  // Prefer surgically patching the existing, fully-themed page: swap only the
  // content region (and <title>) so the original CSS, fonts, header and footer
  // are preserved. Fall back to a themed shell only when the page is brand new.
  let html;
  if (existsSync(filePath)) {
    const existing = readFileSync(filePath, 'utf8');
    html = patchContentRegion(existing, { title, content });
  } else {
    html = buildThemedHtml({ title, content, description, link: wpData.link });
  }

  // Ensure interactive blocks introduced by the update have their runtime loaded.
  html = ensureInteractivity(html, content);

  writeAtomic(filePath, html);
  console.log(`[regenerator] updated ${urlPath}`);
}

// If the updated content contains interactive WP core blocks, make sure the page
// loads the Interactivity API runtime + the needed block view modules. Existing
// tags are left untouched (only one <script type=importmap> is permitted).
function ensureInteractivity(html, content) {
  const base = String(WP_API_URL || '').replace(/\/wp-json\/?$/, '').replace(/\/$/, '');
  if (!base || !content) return html;

  const blocks = Object.keys(INTERACTIVE_BLOCK_MODULES).filter((cls) => content.includes(cls));
  if (blocks.length === 0) return html;

  let inject = '';
  if (!/<script[^>]+type=["']importmap["']/i.test(html)) {
    const importMap = {
      imports: {
        '@wordpress/interactivity': base + '/wp-includes/js/dist/interactivity.min.js',
        '@wordpress/interactivity-router': base + '/wp-includes/js/dist/interactivity-router.min.js',
      },
    };
    inject += `<script type="importmap">${JSON.stringify(importMap)}</script>\n`;
  }
  for (const cls of blocks) {
    const mod = INTERACTIVE_BLOCK_MODULES[cls];
    if (mod && !html.includes(mod)) {
      inject += `<script type="module" src="${base}/${mod}"></script>\n`;
    }
  }

  if (!inject) return html;
  return /<\/head>/i.test(html) ? html.replace(/<\/head>/i, inject + '</head>') : inject + html;
}

// Replace everything between the content sentinels emitted by the Astro layout,
// and refresh the document <title>. Leaves the rest of the page byte-for-byte.
function patchContentRegion(html, { title, content }) {
  const region = /(<span[^>]*data-xcloud=["']content-start["'][^>]*><\/span>)[\s\S]*?(<span[^>]*data-xcloud=["']content-end["'][^>]*><\/span>)/;
  const fresh = `$1\n<div class="wp-content entry-content">${content}</div>\n$2`;

  let out = region.test(html)
    ? html.replace(region, fresh)
    // Older builds without sentinels: patch the entry-content div if present,
    // otherwise leave the body untouched rather than destroying the layout.
    : html.replace(
        /(<div[^>]*class=["'][^"']*entry-content[^"']*["'][^>]*>)[\s\S]*?(<\/div>)/i,
        `$1${content}$2`
      );

  if (title) {
    out = out.replace(/<title>[\s\S]*?<\/title>/i, `<title>${escapeHtml(title)}</title>`);
  }
  return out;
}

// Build a full, themed HTML document for a page that does not exist yet. Reuses
// the <head> from the already-built index.html so the new page links the exact
// same stylesheets and fonts as the rest of the site.
function buildThemedHtml({ title, content, description, link }) {
  const head = headFromIndex({ title, description, link });
  return `<!doctype html>
<html lang="en">
<head>
${head}
</head>
<body>
<main>
<article>
<h1>${escapeHtml(title)}</h1>
<span data-xcloud="content-start"></span>
<div class="wp-content entry-content">${content}</div>
<span data-xcloud="content-end"></span>
</article>
</main>
</body>
</html>`;
}

// Extract the <head> contents of the built index.html and swap in this page's
// title / description / canonical. Falls back to a minimal head when index.html
// is unavailable (e.g. first boot before any build is served).
function headFromIndex({ title, description, link }) {
  const indexPath = resolve(HTML_DIR, 'index.html');
  let inner = '';
  if (existsSync(indexPath)) {
    const match = readFileSync(indexPath, 'utf8').match(/<head[^>]*>([\s\S]*?)<\/head>/i);
    if (match) {
      inner = match[1]
        .replace(/<title>[\s\S]*?<\/title>/i, '')
        .replace(/<link[^>]+rel=["']canonical["'][^>]*>/i, '')
        .replace(/<meta[^>]+name=["']description["'][^>]*>/i, '')
        .trim();
    }
  }
  if (!inner) {
    inner = '<meta charset="UTF-8">\n<meta name="viewport" content="width=device-width,initial-scale=1">';
  }
  return [
    inner,
    `<title>${escapeHtml(title)}</title>`,
    description ? `<meta name="description" content="${escapeHtml(description)}">` : '',
    link ? `<link rel="canonical" href="${escapeHtml(link)}">` : '',
  ].filter(Boolean).join('\n');
}

function generate410Html(urlPath) {
  return `<!doctype html><html><head><title>Gone</title></head><body><h1>410 Gone</h1></body></html>`;
}

async function fullRebuild() {
  console.log('[regenerator] full rebuild triggered');

  // Preferred path: hand off to xCloud (or any CI) to rebuild the container
  // image from Git. The nginx production stage has no Astro source or toolchain,
  // so running `astro build` in-place is not possible there.
  const hook = process.env.REBUILD_HOOK_URL || '';
  if (hook) {
    try {
      const res = await fetch(hook, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ reason: 'full-rebuild', at: Date.now() }),
      });
      console.log(`[regenerator] rebuild hook → HTTP ${res.status}`);
    } catch (err) {
      console.error('[regenerator] rebuild hook failed:', err.message);
    }
    return;
  }

  // Dev fallback only: rebuild in place when an Astro project is colocated.
  const projectRoot = resolve(__dir, '..');
  if (existsSync(resolve(projectRoot, 'package.json')) && existsSync(resolve(projectRoot, 'astro.config.mjs'))) {
    try {
      await execFileAsync('npm', ['run', 'build'], { cwd: projectRoot });
      console.log('[regenerator] local astro build complete');
    } catch (err) {
      console.error('[regenerator] local astro build failed:', err.message);
    }
    return;
  }

  console.warn(
    '[regenerator] full rebuild requested but REBUILD_HOOK_URL is not set and no ' +
    'local Astro project is present; skipping. Set REBUILD_HOOK_URL to trigger container rebuilds.'
  );
}

function validateSignature(body, signature, timestamp) {
  if (!WEBHOOK_SECRET) return false;
  const ts = parseInt(timestamp, 10);
  if (isNaN(ts) || Math.abs(Date.now() / 1000 - ts) > 300) return false;
  const expected = 'sha256=' + createHmac('sha256', WEBHOOK_SECRET).update(body).digest('hex');
  try {
    return timingSafeEqual(Buffer.from(signature), Buffer.from(expected));
  } catch {
    return false;
  }
}

function loadManifest() {
  if (!existsSync(MANIFEST_PATH)) return { content_to_urls: {}, url_to_content: {} };
  return JSON.parse(readFileSync(MANIFEST_PATH, 'utf8'));
}

function urlPathToFile(urlPath) {
  const normalized = urlPath.endsWith('/') ? urlPath + 'index.html' : urlPath + '.html';
  return resolve(HTML_DIR, '.' + normalized);
}

function writeAtomic(filePath, content) {
  const tmp = filePath + '.tmp.' + process.pid;
  writeFileSync(tmp, content, 'utf8');
  renameSync(tmp, filePath); // POSIX atomic rename
}

function escapeHtml(str) {
  return str.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

// Only start the server when run directly (not when imported by tests).
const isMain = process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1]);
if (isMain) {
  server.listen(PORT, () => {
    console.log(`[regenerator] listening on port ${PORT}`);
  });
}
