#!/usr/bin/env node
/**
 * Build-time fetcher for public products.
 * Called by prerender-routes.mjs to get all active public products for
 * generating crawler-readable HTML and sitemap.xml.
 *
 * Usage: node scripts/fetch-prerender-products.mjs
 * Returns: JSON array of product objects to stdout on success, empty array on failure.
 *
 * Environment:
 *   BUILD_API_URL - Required. The API base URL (e.g. http://localhost:5000)
 *   API_HOST - Optional. Used when BUILD_API_URL is relative
 *
 * Exit codes:
 *   0 - Success (products fetched or empty catalog)
 *   1 - Failure (network error, no API config, etc.)
 */

import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const FRONTEND_ROOT = join(__dirname, '..');
const CACHE_FILE = join(FRONTEND_ROOT, '.prerender-products-cache.json');
const CACHE_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours

// Determine API URL
const getApiUrl = () => {
  const envUrl = process.env.BUILD_API_URL || process.env.VITE_API_URL;
  if (envUrl) {
    if (/^https?:\/\//i.test(envUrl)) return envUrl.replace(/\/+$/, '');
  }
  const host = process.env.API_HOST || 'localhost:8000';
  return `http://${host}`;
};

/**
 * Fetch all public products from the API.
 * Returns null on failure, array on success.
 */
async function fetchPublicProducts(apiUrl) {
  try {
    // apiUrl is an origin; strip a trailing /api or slashes so the products
    // path is appended exactly once.
    const base = String(apiUrl || '').trim().replace(/\/+$/, '').replace(/\/api$/i, '');
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 15000);
    let response;
    try {
      response = await fetch(`${base}/api/products?mode=public&page=1&limit=1000`, {
        headers: { 'Accept': 'application/json' },
        signal: controller.signal
      });
    } finally {
      clearTimeout(timeoutId);
    }

    if (!response.ok) {
      console.error(`[prerender-products] API error: ${response.status} ${response.statusText}`);
      return null;
    }

    const data = await response.json();
    const items = Array.isArray(data?.items) ? data.items :
                  Array.isArray(data) ? data : [];

    // Validate products have required fields
    return items.filter(p => {
      const hasName = Boolean(p?.name?.trim?.());
      const hasSlug = Boolean(p?.slug?.trim?.());
      const hasPrice = Number.isFinite(Number(p?.price));
      return hasName && hasSlug && hasPrice;
    });
  } catch (error) {
    console.error(`[prerender-products] Fetch failed: ${error.message}`);
    return null;
  }
}

/**
 * Read the cache entry if still valid. Returns { products, timestamp } or null.
 */
function readCacheEntry() {
  if (!existsSync(CACHE_FILE)) return null;
  try {
    const cache = JSON.parse(readFileSync(CACHE_FILE, 'utf8'));
    const age = Date.now() - (cache.timestamp || 0);
    if (age < CACHE_TTL_MS && Array.isArray(cache.products)) {
      return { products: cache.products, timestamp: cache.timestamp };
    }
  } catch {
    // Invalid cache, ignore
  }
  return null;
}

/**
 * Read cached products if still valid.
 */
function readCachedProducts() {
  const entry = readCacheEntry();
  return entry ? entry.products : null;
}

/**
 * Write products to cache file.
 */
function writeCachedProducts(products) {
  try {
    const cache = { timestamp: Date.now(), products: products.map(p => ({
      id: p.id,
      slug: p.slug,
      name: p.name,
      sku: p.sku,
      price: p.price,
      originalPrice: p.originalPrice,
      image: p.image,
      description: p.description,
      stock: p.stock,
      category: p.category,
      brand: p.brand,
      rating: p.rating,
      freeShipping: p.freeShipping,
      saleEnabled: p.saleEnabled,
      saleDiscount: p.saleDiscount,
      tags: p.tags,
      featured: p.featured,
      status: p.status,
      visibility: p.visibility,
    })) };
    writeFileSync(CACHE_FILE, JSON.stringify(cache, null, 2));
  } catch (error) {
    console.error(`[prerender-products] Failed to write cache: ${error.message}`);
  }
}

/**
 * Main entry point for CLI usage.
 * Outputs JSON array to stdout on success, empty array on failure.
 */
const isCli = Boolean(
  process.argv && process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href
);

if (isCli) {
  const apiUrl = getApiUrl();

  if (!apiUrl) {
    console.error('[prerender-products] No API URL configured. Set BUILD_API_URL or API_HOST.');
    process.exit(1);
  }

  console.error(`[prerender-products] Fetching products from ${apiUrl}...`);

  const cached = readCachedProducts();
  if (cached && cached.length > 0) {
    console.error(`[prerender-products] Using ${cached.length} cached products`);
    process.stdout.write(JSON.stringify(cached));
    process.exit(0);
  }

  const products = await fetchPublicProducts(apiUrl);

  if (!products) {
    console.error('[prerender-products] Failed to fetch products or API unavailable');
    console.error('[prerender-products] ERROR: Cannot prerender without product catalog. Build will fail.');
    process.exit(1);
  }

  if (products.length === 0) {
    console.error('[prerender-products] WARNING: No public products found in catalog');
    console.error('[prerender-products] ERROR: Cannot publish prerender with empty catalog - this indicates a problem.');
    process.exit(1);
  }

  console.error(`[prerender-products] Fetched ${products.length} products`);
  writeCachedProducts(products);
  process.stdout.write(JSON.stringify(products));
  process.exit(0);
}

export { fetchPublicProducts, readCachedProducts, readCacheEntry, writeCachedProducts, getApiUrl };