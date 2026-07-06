// WordPress headless data layer for the generated frontend.
// Copied verbatim into projects as src/utils/wp-content.js by `xch scaffold`.
// Single source of truth — see packages/headless-kit/test/wp-data.test.js.
//
// Pattern adapted from a production headless WordPress + Astro site: one config
// value drives everything, raw REST responses (fetched with _embed) are
// normalized into clean shapes, and list endpoints read the X-WP-TotalPages /
// X-WP-Total headers for pagination.

const RAW_BASE =
  (typeof import.meta !== 'undefined' && import.meta.env && import.meta.env.WP_API_URL) ||
  (typeof process !== 'undefined' && process.env && process.env.WP_API_URL) ||
  '';

export const WP_API = String(RAW_BASE).replace(/\/$/, '');
export const POSTS_PER_PAGE = 9;

// ---------------------------------------------------------------------------
// Text helpers
// ---------------------------------------------------------------------------

const ENTITIES = {
  '&amp;': '&', '&#038;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"',
  '&#8217;': '’', '&#8216;': '‘', '&#8220;': '“', '&#8221;': '”',
  '&#8211;': '–', '&#8212;': '—', '&#8230;': '…',
  '&#039;': "'", '&#39;': "'", '&nbsp;': ' ',
};

/** Decode the common WordPress-rendered HTML entities. */
export function decode(s) {
  return String(s || '').replace(/&(?:amp|#038|lt|gt|quot|#8217|#8216|#8220|#8221|#8211|#8212|#8230|#039|#39|nbsp);/g, (m) => ENTITIES[m] ?? m);
}

/** Strip HTML tags and decode entities (for plain-text excerpts). */
export function stripTags(s) {
  return decode(String(s || '').replace(/<[^>]*>/g, '')).trim();
}

/** Format an ISO date as e.g. "Jun 18, 2026". */
export function fmtDate(iso) {
  const d = new Date(iso);
  return Number.isNaN(d.getTime())
    ? ''
    : d.toLocaleDateString('en-US', { year: 'numeric', month: 'short', day: 'numeric' });
}

// ---------------------------------------------------------------------------
// Normalizers
// ---------------------------------------------------------------------------

/** Derive a site-relative path from a WP permalink, preserving hierarchy
 * (e.g. a child page link .../parent/child/ → "/parent/child/"). Falls back to
 * "/{slug}/" when the link is missing. */
export function linkToPath(link, slug) {
  try {
    const p = new URL(link).pathname;
    return p && p !== '/' ? p : `/${slug}/`;
  } catch {
    return `/${slug}/`;
  }
}

/** Turn a normalized permalink path into a getStaticPaths route param.
 * Astro 5+ no longer decodes params and percent-encodes them itself when it
 * emits routes, so the param must be the DECODED path. linkToPath() yields the
 * encoded pathname (e.g. /caf%C3%A9/ from new URL().pathname); handing that to
 * getStaticPaths verbatim would double-encode it to /caf%25C3%25A9/, which 404s
 * against the single-encoded links/sitemap. Decode (slashes survive) so Astro
 * re-encodes exactly once and the route matches the links. */
export function pathToParam(path, slug) {
  const trimmed = String(path || (slug ? `/${slug}/` : '')).replace(/^\/+|\/+$/g, '');
  try {
    return decodeURIComponent(trimmed);
  } catch {
    return trimmed; // malformed %-sequence: leave as-is rather than throw the build
  }
}

/** Normalize a raw WP REST post (fetched with _embed) into a clean shape. */
export function mapPost(p) {
  const media = p._embedded?.['wp:featuredmedia']?.[0];
  const author = p._embedded?.author?.[0];
  const terms = (p._embedded?.['wp:term']?.[0] ?? []).map((t) => ({ id: t.id, name: decode(t.name), slug: t.slug }));
  return {
    id: p.id,
    type: p.type || 'post',
    slug: p.slug,
    link: p.link || '',
    path: linkToPath(p.link, p.slug),
    title: decode(p.title?.rendered ?? ''),
    excerpt: stripTags(p.excerpt?.rendered ?? '').replace(/\s*\[…\]\s*$/, '…'),
    content: p.content?.rendered ?? '',
    date: p.date,
    dateLabel: fmtDate(p.date),
    image: media?.source_url ?? null,
    imageAlt: decode(media?.alt_text || p.title?.rendered || ''),
    author: decode(author?.name ?? ''),
    authorAvatar: author?.avatar_urls?.['96'] ?? author?.avatar_urls?.['48'] ?? null,
    categories: terms,
  };
}

/** Normalize a raw WP REST page (no categories/author chrome). */
export function mapPage(p) {
  const media = p._embedded?.['wp:featuredmedia']?.[0];
  return {
    id: p.id,
    type: p.type || 'page',
    slug: p.slug,
    link: p.link || '',
    path: linkToPath(p.link, p.slug),
    title: decode(p.title?.rendered ?? ''),
    excerpt: stripTags(p.excerpt?.rendered ?? ''),
    content: p.content?.rendered ?? '',
    date: p.date,
    dateLabel: fmtDate(p.date),
    image: media?.source_url ?? null,
    imageAlt: decode(media?.alt_text || p.title?.rendered || ''),
    categories: [],
  };
}

// ---------------------------------------------------------------------------
// Fetchers (use the global fetch; SSG-friendly)
// ---------------------------------------------------------------------------

export async function wpFetch(path) {
  const res = await fetch(`${WP_API}${path}`);
  if (!res.ok) throw new Error(`WP fetch failed ${res.status}: ${path}`);
  const totalPages = Number(res.headers.get('x-wp-totalpages') || '1');
  const total = Number(res.headers.get('x-wp-total') || '0');
  return { data: await res.json(), totalPages, total };
}

/** One page of posts, optionally filtered by category id. */
export async function getPosts({ page = 1, perPage = POSTS_PER_PAGE, category } = {}) {
  const params = new URLSearchParams({ per_page: String(perPage), page: String(page), _embed: '1', orderby: 'date', order: 'desc' });
  if (category) params.set('categories', String(category));
  const { data, totalPages, total } = await wpFetch(`/wp/v2/posts?${params.toString()}`);
  return { posts: (Array.isArray(data) ? data : []).map(mapPost), totalPages, total };
}

/** Every published item of a type — used by getStaticPaths. */
async function getAll(type, mapper) {
  const all = [];
  let page = 1;
  let totalPages = 1;
  do {
    const { data, totalPages: tp } = await wpFetch(`/wp/v2/${type}?per_page=100&page=${page}&_embed=1&orderby=date&order=desc`);
    totalPages = tp;
    all.push(...(Array.isArray(data) ? data : []).map(mapper));
    page++;
  } while (page <= totalPages);
  return all;
}

export const getAllPosts = () => getAll('posts', mapPost);
export const getAllPages = () => getAll('pages', mapPage);

export async function getPostBySlug(slug) {
  const { data } = await wpFetch(`/wp/v2/posts?slug=${encodeURIComponent(slug)}&_embed=1`);
  return Array.isArray(data) && data[0] ? mapPost(data[0]) : null;
}

export async function getPageBySlug(slug) {
  const { data } = await wpFetch(`/wp/v2/pages?slug=${encodeURIComponent(slug)}&_embed=1`);
  return Array.isArray(data) && data[0] ? mapPage(data[0]) : null;
}

/** Non-empty categories, most-used first (drops "Uncategorized"). */
export async function getCategories() {
  const { data } = await wpFetch(`/wp/v2/categories?per_page=100&orderby=count&order=desc`);
  return (Array.isArray(data) ? data : [])
    .filter((c) => c.count > 0 && c.slug !== 'uncategorized')
    .map((c) => ({ id: c.id, name: decode(c.name), slug: c.slug, count: c.count }));
}

// Back-compat aliases (earlier generated pages used these names).
export const fetchPosts = ({ perPage = POSTS_PER_PAGE, page = 1 } = {}) => getPosts({ page, perPage }).then((r) => r.posts);
export const fetchPostBySlug = getPostBySlug;
export const fetchPageBySlug = getPageBySlug;
