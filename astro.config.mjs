import { defineConfig } from 'astro/config';

// Mirror = pixel-faithful static capture. Every captured page lives in public/
// and is served verbatim (Astro never re-processes its markup). Astro only wraps
// the build and the 404 route.
export default defineConfig({
  output: 'static',
  site: 'https://wordpressforc-qou7.x-cloud.app',
  trailingSlash: 'always',
});
