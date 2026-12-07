#!/usr/bin/env node
/**
 * Build-time route-specific HTML generation ("prerendered shells").
 *
 * The app is still a client-rendered SPA — this script does NOT render
 * React. It clones the built dist/index.html once per static public route
 * and swaps only the <head> metadata (title, description, canonical,
 * robots, Open Graph, Twitter, JSON-LD) using src/config/seo.js as the
 * single source of truth. Each route is emitted as
 * dist/<route>/index.html so a standard nginx setup
 * (`try_files $uri $uri/ /index.html` + `index index.html`) serves the
 * correct initial HTML on direct loads, while unknown paths (product
 * slugs, client-side navigations) still fall back to the SPA shell.
 *
 * Runs automatically after `vite build` (see package.json "build").
 */
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  PAGE_SEO,
  NOINDEX_PATHS,
  SEO_SITE,
  resolvePageSeo,
  buildPageJsonLd,
  buildProductJsonLd,
} from '../src/config/seo.js';
import {
  fetchPublicProducts as fetchCatalogProducts,
  readCacheEntry,
  writeCachedProducts,
} from './fetch-prerender-products.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const DIST = join(__dirname, '..', 'dist');
const TEMPLATE_PATH = join(DIST, 'index.html');

/* ------------------------------ helpers ------------------------------ */

const escapeHtml = (value) =>
  String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');

/** Replace the content attribute of the first <meta ...> matching attr="key". */
const setMeta = (html, attr, key, content) => {
  const pattern = new RegExp(
    `(<meta\\s+${attr}="${key}"\\s+content=")[^"]*(")`,
    'i',
  );
  if (pattern.test(html)) {
    return html.replace(pattern, `$1${escapeHtml(content)}$2`);
  }
  // Tag missing entirely — insert before </head>.
  const tag = `<meta ${attr}="${key}" content="${escapeHtml(content)}" />`;
  return html.replace('</head>', `    ${tag}\n  </head>`);
};

const removeMeta = (html, attr, key) =>
  html.replace(new RegExp(`<meta\\s+${attr}="${key}"[^>]*/?>\\s*`, 'gi'), '');

const setCanonical = (html, href) =>
  html.replace(
    /(<link\s+rel="canonical"\s+href=")[^"]*(")/i,
    `$1${escapeHtml(href)}$2`,
  );

const setTitle = (html, title) =>
  html.replace(/<title>[^<]*<\/title>/i, `<title>${escapeHtml(title)}</title>`);

const setJsonLd = (html, payload) => {
  // Strip any previously injected prerendered JSON-LD, then add the route's.
  let out = html.replace(
    /<script[^>]*type="application\/ld\+json"[^>]*id="glowalchemy-jsonld"[^>]*>[\s\S]*?<\/script>/gi,
    '',
  );
  if (!payload) return out;
  // Escape "<" so JSON can never break out of the script element.
  const json = JSON.stringify(payload).replace(/</g, '\\u003c');
  const tag = `    <script type="application/ld+json" id="glowalchemy-jsonld">${json}</script>\n`;
  return out.replace('</head>', `${tag}  </head>`);
};

/**
 * Inject a VISIBLE no-JS fallback inside #root.
 *
 * React's createRoot replaces the container's children on mount (and
 * main.jsx empties #root explicitly before rendering), so JavaScript users
 * never see duplicate content and there is no hydration conflict — the
 * fallback lives inside the mount node, not beside it. With JavaScript
 * disabled the fallback remains fully readable: product names, images,
 * INR prices and links are plain server-rendered HTML.
 *
 * The catalog source (live API vs. build cache + timestamp) is stamped as
 * an HTML comment so cached builds are never silent about staleness.
 */
const FB_START = '<!--prerender-fallback-->';
const FB_END = '<!--/prerender-fallback-->';

const injectFallbackContent = (html, content, catalogSource) => {
  const block = `${FB_START}\n<!-- prerender catalog source: ${catalogSource} -->\n<div id="prerender-fallback">${content}</div>\n${FB_END}`;
  const rootTag = '<div id="root"></div>';
  if (html.includes(rootTag)) {
    return html.replace(rootTag, `<div id="root">${block}</div>`);
  }
  return html;
};

/**
 * dist/index.html is both the template AND the '/' output — strip any
 * previously injected fallback (and its style block) so rerunning the
 * script without a fresh vite build stays idempotent and the catalog-source
 * marker always reflects the current run.
 */
const sanitizeTemplate = (html) =>
  html
    .replace(
      new RegExp(`<div id="root">${FB_START}[\\s\\S]*?${FB_END}</div>`),
      '<div id="root"></div>',
    )
    .replace(/<style id="prerender-fallback-style">[\s\S]*?<\/style>/, '');

/** Minimal readable styling for the no-JS fallback (hidden once React mounts). */
const FALLBACK_STYLE = `
    <style id="prerender-fallback-style">
      #prerender-fallback {
        max-width: 1100px;
        margin: 0 auto;
        padding: 1.5rem 1rem 3rem;
        font-family: system-ui, -apple-system, sans-serif;
        color: #1f2937;
      }
      #prerender-fallback .prerender-product-card {
        display: block;
        margin-bottom: 1rem;
        padding: 1rem;
        border: 1px solid #e5e7eb;
        border-radius: 8px;
        text-decoration: none;
        color: inherit;
      }
      #prerender-fallback .prerender-product-name {
        font-size: 1.1rem;
        font-weight: 600;
        margin-bottom: 0.5rem;
      }
      #prerender-fallback .prerender-product-price {
        font-weight: 600;
        color: #143D2B;
      }
      #prerender-fallback .prerender-product-image {
        max-width: 80px;
        max-height: 80px;
        object-fit: contain;
        margin-right: 1rem;
        vertical-align: middle;
      }
      #prerender-fallback .prerender-product-main {
        display: flex;
        align-items: center;
      }
      #prerender-fallback h2 {
        font-size: 1.4rem;
        margin-bottom: 1rem;
      }
    </style>
  `;

/** Slugs become URL paths AND filesystem paths — only the backend's
 *  slug alphabet ([a-z0-9-]) is accepted, defense in depth against
 *  traversal or malformed routes. */
const SAFE_SLUG = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const isSafeSlug = (slug) => SAFE_SLUG.test(String(slug || '').trim()) && String(slug).trim().length <= 200;

/**
 * Resolve the build-time API origin. Accepts a bare origin or a URL that
 * already includes /api (e.g. VITE_API_URL); relative values fall back to
 * the local backend default.
 */
const resolveApiOrigin = () => {
  const raw = String(
    process.env.API_URL || process.env.BUILD_API_URL || process.env.VITE_API_URL || '',
  ).trim().replace(/\/+$/, '').replace(/\/api$/i, '');
  if (/^https?:\/\//i.test(raw)) return raw;
  return 'http://localhost:8000';
};

/**
 * Backend asset URLs are absolute and host-relative to the request — at
 * build time that host is the local API. Production serves /api on the
 * storefront origin, so proxy asset paths are re-based onto SEO_SITE.domain.
 * External (non-/api/upload) URLs are left untouched.
 */
const rewriteAssetHost = (value) => {
  const raw = String(value || '').trim();
  const m = /^(https?:\/\/[^/]+)(\/api\/upload\/\S*)$/i.exec(raw);
  return m ? `${SEO_SITE.domain}${m[2]}` : raw;
};

const rewriteProductAssetUrls = (product) => ({
  ...product,
  image: rewriteAssetHost(product.image),
  galleryImages: Array.isArray(product.galleryImages)
    ? product.galleryImages.map(rewriteAssetHost)
    : product.galleryImages,
  media: Array.isArray(product.media)
    ? product.media.map((m) => (m && typeof m === 'object' ? { ...m, url: rewriteAssetHost(m.url) } : m))
    : product.media,
});

/**
 * QA/test product guard — the schema has no dedicated test flag, so obvious
 * test identifiers are excluded even if a record is accidentally published
 * (status=active + visibility=public). Word/segment boundaries prevent
 * false positives like "contest" or "latest".
 */
const TEST_TOKEN = /(^|[-_\s])(test|qa|dummy|demo|lorem|fake)(?=[-_\s]|$)/i;
const isTestProduct = (p) => {
  const fields = [p.slug, p.sku, p.name];
  if (Array.isArray(p.tags)) fields.push(...p.tags);
  return fields.some((v) => typeof v === 'string' && TEST_TOKEN.test(v));
};

/** Re-check public visibility fields when present (covers cached entries). */
const isPublicCatalogItem = (p) => {
  if (p.status != null && !['active', 'published'].includes(String(p.status))) return false;
  if (p.visibility != null && p.visibility !== '' && p.visibility !== 'public') return false;
  return true;
};

/**
 * Fetch public products at build time.
 * Tries the live catalog API first; on failure falls back to the last
 * successful fetch cache (24h TTL) so builds are resilient to API downtime.
 * Cached output is never silent: the cache timestamp is stamped into the
 * generated HTML and the build log. Returns { items, source }.
 */
const fetchPublicProducts = async () => {
  const apiOrigin = resolveApiOrigin();
  let items = await fetchCatalogProducts(apiOrigin);
  let source = 'live-api';
  if (items === null) {
    console.error('[prerender] ERROR: catalog API unavailable — falling back to cached catalog (stale-data risk)');
    const entry = readCacheEntry();
    items = entry ? entry.products : null;
    source = entry ? `cache@${new Date(entry.timestamp).toISOString()}` : 'none';
    if (items && items.length) {
      console.error(`[prerender] WARNING: building from cache saved ${new Date(entry.timestamp).toISOString()} — verify catalog freshness before deploy`);
    }
  } else if (items.length) {
    writeCachedProducts(items);
  }
  if (!Array.isArray(items)) return { items: [], source: 'none' };

  const valid = items
    .filter((p) => p && isSafeSlug(p.slug) && p.name && Number.isFinite(Number(p.price)))
    .filter(isPublicCatalogItem)
    .filter((p) => !isTestProduct(p))
    .map(rewriteProductAssetUrls);

  if (items.length !== valid.length) {
    console.error(`[prerender] Filtered ${items.length - valid.length} invalid/non-public/test product(s)`);
  }
  return { items: valid, source };
};

/**
 * Generate HTML content for ProductListing page.
 */
const generateProductListingContent = (products) => {
  const productCards = products.slice(0, 20).map(product => {
    const price = Number(product.price) || 0;
    const displayPrice = `₹${price.toLocaleString('en-IN')}`;
    const isOnSale = product.saleEnabled && product.saleDiscount;
    const finalPrice = isOnSale
      ? `₹${Math.round(price * (1 - product.saleDiscount / 100)).toLocaleString('en-IN')}`
      : null;

    const imageUrl = product.image || 'https://glowalchemycare.com/glowalchemy-logo.png';
    const productUrl = `${SEO_SITE.domain}/${product.slug}`;

    return `
      <a href="${escapeHtml(productUrl)}" class="prerender-product-card">
        <div class="prerender-product-main">
          <img src="${escapeHtml(imageUrl)}" alt="${escapeHtml(product.name)}" class="prerender-product-image" />
          <div>
            <h3 class="prerender-product-name">${escapeHtml(product.name)}</h3>
            ${isOnSale ? `<div class="prerender-product-price"><s>₹${price.toLocaleString('en-IN')}</s> ${finalPrice}</div>` : `<div class="prerender-product-price">${displayPrice}</div>`}
          </div>
        </div>
      </a>
    `;
  }).join('\n');

  return `
    <div class="prerender-homepage-products">
      <h2>Featured Products</h2>
      ${productCards}
    </div>
  `;
};

/**
 * Generate HTML for a product detail page.
 */
const generateProductDetailContent = (product) => {
  const price = Number(product.price) || 0;
  const displayPrice = `₹${price.toLocaleString('en-IN')}`;
  const isOnSale = product.saleEnabled && product.saleDiscount && price > 0;
  const finalPrice = isOnSale
    ? `₹${Math.round(price * (1 - product.saleDiscount / 100)).toLocaleString('en-IN')}`
    : null;

  const imageUrl = product.image || 'https://glowalchemycare.com/glowalchemy-logo.png';

  return `
    <div style="padding: 2rem; max-width: 600px; margin: 0 auto; font-family: inherit; color: inherit;">
      <h1 style="font-size: 1.5rem; margin-bottom: 1rem;">${escapeHtml(product.name)}</h1>
      <img src="${escapeHtml(imageUrl)}" alt="${escapeHtml(product.name)}" style="max-width: 100%; height: auto; margin-bottom: 1rem;" />
      ${product.description ? `<p style="margin-bottom: 1rem;">${escapeHtml(product.description)}</p>` : ''}
      ${isOnSale
        ? `<p style="font-size: 1.5rem; font-weight: 500; color: #143D2B; margin-bottom: 1rem;">
            <s>₹${price.toLocaleString('en-IN')}</s> <span>${finalPrice}</span>
          </p>`
        : `<p style="font-size: 1.5rem; font-weight: 500; color: #143D2B; margin-bottom: 1rem;">${displayPrice}</p>`
      }
      <p style="color: #666; font-size: 0.9rem;">Availability: ${Number(product.stock) > 0 ? 'In Stock' : 'Out of Stock'}</p>
      <p style="font-size: 0.9rem; color: #888; margin-top: 2rem;">Product details, price, and availability are accurate as of build time.</p>
    </div>
  `;
};

/**
 * Generate sitemap.xml content.
 */
const generateSitemapXml = (staticRoutes, products) => {
  const today = new Date().toISOString().split('T')[0];

  const staticUrls = staticRoutes
    .filter(r => !r.startsWith('/admin') && !r.startsWith('/login') && !r.startsWith('/register') &&
                    !r.startsWith('/forgot') && !r.startsWith('/reset') && !r.startsWith('/profile') &&
                    !r.startsWith('/orders') && !r.startsWith('/checkout') && !r.startsWith('/payment') &&
                    !r.startsWith('/summary') && !r.startsWith('/wishlist'))
    .map(route => `
  <url>
    <loc>${escapeHtml(SEO_SITE.domain)}${route === '/' ? '/' : route}</loc>
    <lastmod>${today}</lastmod>
    <changefreq>weekly</changefreq>
    <priority>${route === '/' ? '1.0' : '0.8'}</priority>
  </url>`).join('\n');

  const productUrls = products
    .filter(p => p && p.slug && p.name)
    .map(p => {
      const route = `/${escapeHtml(String(p.slug).trim())}`;
      return `
  <url>
    <loc>${escapeHtml(SEO_SITE.domain)}${route}</loc>
    <lastmod>${today}</lastmod>
    <changefreq>weekly</changefreq>
    <priority>0.7</priority>
  </url>`;
    }).join('\n');

  return `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
${staticUrls}
${productUrls}
</urlset>`;
};

/* --------------------------- route collection ------------------------ */

// Derive the concrete route list from the centralized config — no second
// copy of the route table. PAGE_SEO `paths` arrays hold the public routes;
// NOINDEX_PATHS covers auth/checkout/account/admin.
const routeSet = new Set();
for (const entry of PAGE_SEO) {
  for (const p of entry.paths || []) routeSet.add(p);
}
for (const p of NOINDEX_PATHS) routeSet.add(p);
// Admin sub-pages that are real routes (the rest redirect to /admin).
routeSet.add('/admin/reviews');
routeSet.add('/admin/settings');

// Normalize: strip trailing slashes (except root) and de-duplicate.
const routes = [...routeSet]
  .map((p) => (p === '/' ? '/' : p.replace(/\/+$/, '')))
  .filter((p, i, arr) => arr.indexOf(p) === i)
  .sort();

// Separate public routes for sitemap generation: everything that is not
// noindex and not under /admin. (routes only contains declared PAGE_SEO
// paths + NOINDEX_PATHS + two admin pages, so prefix PAGE_SEO entries like
// /ProductListing are still exact declared paths and must stay included.)
const publicRoutes = routes.filter(r => !NOINDEX_PATHS.some(noindex =>
  r === noindex || r.startsWith(`${noindex}/`)
) && r !== '/admin' && !r.startsWith('/admin/'));

/* ------------------------------ render ------------------------------- */

const template = sanitizeTemplate(readFileSync(TEMPLATE_PATH, 'utf8'));
let written = 0;
const failures = [];

// Fetch public products at build time
console.error('[prerender] Fetching public products from API...');
const { items: publicProducts, source: catalogSource } = await fetchPublicProducts();
console.error(`[prerender] Catalog source: ${catalogSource}`);

if (publicProducts.length === 0) {
  console.error('[prerender] ERROR: No public products fetched. Build will fail.');
  console.error('[prerender] This indicates either:');
  console.error('[prerender]   1. Backend API is not running');
  console.error('[prerender]   2. No products are marked as active/visibility=public');
  console.error('[prerender]   3. Database is empty');
  process.exit(1);
}

console.error(`[prerender] Fetched ${publicProducts.length} public products`);

// Create a map for quick product lookup by slug
const productBySlug = new Map();
for (const p of publicProducts) {
  const slug = String(p.slug || '').trim();
  if (slug) productBySlug.set(slug, p);
}

// Add product routes for processing
const productRoutes = publicProducts
  .filter(p => p && p.slug && p.name)
  .map(p => `/${p.slug}`);
const allRoutes = [...routes, ...productRoutes];

for (const route of allRoutes) {
  try {
    const config = resolvePageSeo(route);

    // For product detail pages (single-segment paths not in static routes)
    if (!config && route.split('/').filter(Boolean).length === 1) {
      const slug = route.slice(1);
      const product = productBySlug.get(slug);

      if (product) {
        const canonicalUrl = `${SEO_SITE.domain}${route}`;

        let html = template;
        // Pass RAW values — setTitle/setMeta escape once. Pre-escaping here
        // would double-escape (& -> &amp;amp; style corruption in <title>).
        const title = `${product.name} – GlowAlchemy Care`;
        const description = product.description || product.name || '';

        html = setTitle(html, title);
        html = setMeta(html, 'name', 'description', description);
        html = setCanonical(html, canonicalUrl);
        html = removeMeta(html, 'name', 'robots');

        html = setMeta(html, 'property', 'og:title', title);
        html = setMeta(html, 'property', 'og:description', description);
        html = setMeta(html, 'property', 'og:url', canonicalUrl);
        html = setMeta(html, 'property', 'og:type', 'Product');
        html = setMeta(html, 'property', 'og:image', product.image || SEO_SITE.defaultImage);
        html = setMeta(html, 'property', 'og:site_name', SEO_SITE.name);

        const productJsonLd = buildProductJsonLd(product);
        html = setJsonLd(html, productJsonLd);

        // Inject visible no-JS fallback inside #root (React replaces it on mount)
        const bodyContent = generateProductDetailContent(product);
        html = html.replace('</head>', `${FALLBACK_STYLE}</head>`);
        html = injectFallbackContent(html, bodyContent, catalogSource);

        // Write to dist/<slug>/index.html
        const outPath = join(DIST, slug, 'index.html');
        mkdirSync(dirname(outPath), { recursive: true });
        writeFileSync(outPath, html);
        written += 1;
        continue;
      }
      // Product not found - skip, SPA will handle 404
      continue;
    }

    if (!config) {
      failures.push(`${route}: resolvePageSeo returned null`);
      continue;
    }

    const canonicalUrl = `${SEO_SITE.domain}${route === '/' ? '/' : route}`;
    const title = config.title || SEO_SITE.name;
    const description = config.description || '';
    const image = SEO_SITE.defaultImage;

    let html = template;
    html = setTitle(html, title);
    html = setMeta(html, 'name', 'description', description);
    html = setCanonical(html, canonicalUrl);

    if (config.noindex) {
      // Ensure the directive exists exactly once for direct loads.
      html = removeMeta(html, 'name', 'robots');
      html = setMeta(html, 'name', 'robots', 'noindex, nofollow');
    } else {
      html = removeMeta(html, 'name', 'robots');
    }

    html = setMeta(html, 'property', 'og:title', title);
    html = setMeta(html, 'property', 'og:description', description);
    html = setMeta(html, 'property', 'og:url', canonicalUrl);
    html = setMeta(html, 'property', 'og:type', config.schemaType || 'website');
    html = setMeta(html, 'property', 'og:image', image);
    html = setMeta(html, 'property', 'og:site_name', SEO_SITE.name);
    html = setMeta(html, 'property', 'og:locale', SEO_SITE.ogLocale);

    html = setMeta(html, 'name', 'twitter:card', 'summary_large_image');
    html = setMeta(html, 'name', 'twitter:title', title);
    html = setMeta(html, 'name', 'twitter:description', description);
    html = setMeta(html, 'name', 'twitter:image', image);

    html = setJsonLd(html, buildPageJsonLd(config));

    // Inject body content for ProductListing and Homepage
    let bodyContent = '';
    if (route === '/ProductListing' || route === '/ProductListing/') {
      bodyContent = generateProductListingContent(publicProducts);
    } else if (route === '/') {
      bodyContent = generateProductListingContent(publicProducts);
    }

    if (bodyContent) {
      html = html.replace('</head>', `${FALLBACK_STYLE}</head>`);
      html = injectFallbackContent(html, bodyContent, catalogSource);
    }

    // '/' -> dist/index.html ; '/about' -> dist/about/index.html ; etc.
    const outPath =
      route === '/'
        ? join(DIST, 'index.html')
        : join(DIST, ...route.split('/').filter(Boolean), 'index.html');
    mkdirSync(dirname(outPath), { recursive: true });
    writeFileSync(outPath, html);
    written += 1;
  } catch (err) {
    failures.push(`${route}: ${err.message}`);
  }
}

// Generate sitemap.xml
console.error('[prerender] Generating sitemap.xml...');
const sitemapXml = generateSitemapXml(publicRoutes, publicProducts);
writeFileSync(join(DIST, 'sitemap.xml'), sitemapXml);
console.error('[prerender] Sitemap written with static routes and product URLs');

console.log(`[prerender] wrote ${written} route HTML files to dist/`);
if (failures.length) {
  console.error('[prerender] failures:', failures);
  process.exit(1);
}
