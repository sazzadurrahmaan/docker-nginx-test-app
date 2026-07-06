// Canonical blog-card renderer. Used in THREE places so the markup is identical
// everywhere: BlogCard.astro (build), the archive Load More script (client), and
// the regenerator (webhook-time listing refresh). Copied verbatim by xch scaffold.
//
// Input is a normalized post (see mapPost in wp-data.js). All text is escaped, so
// it is safe to inject the returned string with set:html / innerHTML.

export function escHtml(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function renderCard(post) {
  const href = escHtml(post.path || `/${post.slug}/`);
  const title = escHtml(post.title);
  const excerpt = escHtml(post.excerpt);
  const date = escHtml(post.dateLabel || '');
  const cat = post.categories && post.categories[0];
  const catPart = cat ? `<span class="post-card__cat">${escHtml(cat.name)}</span>` : '';
  const media = post.image
    ? `<img src="${escHtml(post.image)}" alt="${escHtml(post.imageAlt)}" width="640" height="360" loading="lazy" />`
    : `<span class="post-card__placeholder">${title}</span>`;

  return (
    '<article class="post-card">' +
    `<a href="${href}" class="post-card__media">${media}</a>` +
    '<div class="post-card__body">' +
    `<div class="post-card__meta">${catPart}<time datetime="${escHtml(post.date)}">${date}</time></div>` +
    `<h3 class="post-card__title"><a href="${href}">${title}</a></h3>` +
    `<p class="post-card__excerpt">${excerpt}</p>` +
    `<a href="${href}" class="post-card__more">Read article →</a>` +
    '</div></article>'
  );
}

/** Render a full list of normalized posts as a card grid (newline-joined). */
export function renderCards(posts) {
  return (posts || []).map(renderCard).join('\n');
}
