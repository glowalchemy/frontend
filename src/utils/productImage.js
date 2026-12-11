import { toAbsoluteUrl } from '../api/client';

// Intentional warm-sand SVG placeholder (never an invisible 1x1 transparent pixel).
export const FALLBACK_IMAGE_DATA_URI =
    "data:image/svg+xml;utf8,%3Csvg xmlns='http://www.w3.org/2000/svg' width='160' height='160' viewBox='0 0 160 160'%3E%3Crect width='160' height='160' rx='12' fill='%23F5EFE6'/%3E%3Crect x='46' y='44' width='68' height='58' rx='8' fill='none' stroke='%23B8A99A' stroke-width='4'/%3E%3Ccircle cx='66' cy='64' r='6' fill='%23B8A99A'/%3E%3Cpath d='M52 96l20-20 14 14 10-10 12 16H52z' fill='%23D6C7B6'/%3E%3C/svg%3E";

function pickUrl(value) {
    if (typeof value === 'string') return value.trim();
    if (value && typeof value === 'object' && typeof value.url === 'string') {
        return value.url.trim();
    }
    return '';
}

function firstFromList(list) {
    if (!Array.isArray(list)) return '';
    for (const entry of list) {
        const u = pickUrl(entry);
        if (u) return u;
    }
    return '';
}

export function resolveProductPrimaryImage(product, selectedColor = '') {
    if (!product || typeof product !== 'object') return '';

    const colorKey = String(selectedColor || '').trim().toLowerCase();
    if (colorKey) {
        const variants = [
            ...(Array.isArray(product.management?.colorVariants) ? product.management.colorVariants : []),
            ...(Array.isArray(product.colorVariants) ? product.colorVariants : []),
        ];
        for (const v of variants) {
            const c1 = String(v?.color || '').trim().toLowerCase();
            const c2 = String(v?.colorName || '').trim().toLowerCase();
            if (c1 === colorKey || c2 === colorKey) {
                const vImg = firstFromList(v?.images);
                if (vImg) return toAbsoluteUrl(vImg);
            }
        }
    }

    const mediaImages = Array.isArray(product.management?.media?.images)
        ? product.management.media.images
        : [];
    const thumbId = product.management?.media?.thumbnailId ?? null;
    const mediaThumb = thumbId ? mediaImages.find((i) => i && i.id === thumbId) : null;

    const candidate =
        pickUrl(product.imageMedia?.url) ||
        pickUrl(product.image) ||
        pickUrl(product.img) ||
        pickUrl(mediaThumb?.url) ||
        firstFromList(mediaImages) ||
        firstFromList(product.galleryImages) ||
        firstFromList(product.images) ||
        '';

    if (candidate) return toAbsoluteUrl(candidate);

    const anyVariantImg = firstFromList(
        (Array.isArray(product.colorVariants) ? product.colorVariants : []).flatMap((v) => v?.images || []),
    );
    return anyVariantImg ? toAbsoluteUrl(anyVariantImg) : '';
}

export function resolveCartOrOrderItemImage(item) {
    if (!item || typeof item !== 'object') return '';
    const color = String(item.selectedColor || item.color || '').trim();
    const explicit =
        pickUrl(item.selectedImage) ||
        pickUrl(item.image) ||
        pickUrl(item.img);
    if (explicit) return toAbsoluteUrl(explicit);

    if (item.product && typeof item.product === 'object') {
        const fromProduct = resolveProductPrimaryImage(item.product, color);
        if (fromProduct) return fromProduct;
    }

    return resolveProductPrimaryImage(item, color);
}
