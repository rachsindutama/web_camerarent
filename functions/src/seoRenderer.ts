export interface RawSeoConfig {
  siteName?: string;
  siteTitle?: string;
  metaDescription?: string;
  metaKeywords?: string;
  canonicalUrl?: string;
  robots?: string;
  themeColor?: string;
  faviconUrl?: string;
  ogImageUrl?: string;
  twitterCard?: 'summary_large_image' | 'summary' | string;
  twitterHandle?: string;
  locale?: string;
}

const FALLBACK_SITE_NAME = 'CameraRent';
const FALLBACK_TITLE = 'CameraRent — Rental Kamera & Perlengkapan Produksi Foto Video';
const FALLBACK_DESCRIPTION =
  'Katalog penyewaan kamera, lensa, lighting, dan perlengkapan produksi foto video.';

export function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function guessMimeType(url: string): string {
  const lower = url.toLowerCase().split('?')[0];
  if (lower.endsWith('.svg')) return 'image/svg+xml';
  if (lower.endsWith('.png')) return 'image/png';
  if (lower.endsWith('.webp')) return 'image/webp';
  if (lower.endsWith('.ico')) return 'image/x-icon';
  if (lower.endsWith('.jpg') || lower.endsWith('.jpeg')) return 'image/jpeg';
  return '';
}

function cleanStr(val: unknown, fallback = ''): string {
  return typeof val === 'string' && val.trim() ? val.trim() : fallback;
}

function resolveAbsoluteUrl(rawUrl: string, origin: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed) return '';
  if (/^https?:\/\//i.test(trimmed)) return trimmed;
  if (trimmed.startsWith('/')) return `${origin.replace(/\/+$/, '')}${trimmed}`;
  return `${origin.replace(/\/+$/, '')}/${trimmed}`;
}

export function buildSeoHeadTags(
  seo: RawSeoConfig,
  origin: string,
  requestUrl?: string
): string {
  const normalizedOrigin = origin.replace(/\/+$/, '');
  const siteName = cleanStr(seo.siteName, FALLBACK_SITE_NAME);
  const title = cleanStr(seo.siteTitle, siteName || FALLBACK_TITLE);
  const description = cleanStr(seo.metaDescription, FALLBACK_DESCRIPTION);
  const keywords = cleanStr(seo.metaKeywords);
  const robots = cleanStr(seo.robots, 'index,follow');
  const themeColor = cleanStr(seo.themeColor, '#18181b');
  const locale = cleanStr(seo.locale, 'id_ID');
  const twitterCard = seo.twitterCard === 'summary' ? 'summary' : 'summary_large_image';
  const twitterHandle = cleanStr(seo.twitterHandle);

  const rawCanonical = cleanStr(seo.canonicalUrl, normalizedOrigin).replace(/\/+$/, '');
  const ogUrl = requestUrl
    ? resolveAbsoluteUrl(requestUrl, rawCanonical || normalizedOrigin)
    : `${rawCanonical || normalizedOrigin}/`;
  const canonical = rawCanonical ? `${rawCanonical}/` : `${normalizedOrigin}/`;

  const favicon = cleanStr(seo.faviconUrl, '/favicon.svg');
  const faviconMime = guessMimeType(favicon);

  const customOgImage = cleanStr(seo.ogImageUrl);
  const ogImage = customOgImage
    ? resolveAbsoluteUrl(customOgImage, normalizedOrigin)
    : `${normalizedOrigin}/og-preview.png`;
  const isDefaultPreview = ogImage.endsWith('/og-preview.png');
  const ogImageMime = guessMimeType(ogImage) || 'image/png';

  const lines: string[] = [
    `<meta name="title" content="${escapeHtml(title)}" />`,
    `<meta name="description" content="${escapeHtml(description)}" />`,
    ...(keywords ? [`<meta name="keywords" content="${escapeHtml(keywords)}" />`] : []),
    `<meta name="robots" content="${escapeHtml(robots)}" />`,
    `<meta name="theme-color" content="${escapeHtml(themeColor)}" />`,
    `<link rel="canonical" href="${escapeHtml(canonical)}" />`,
    `<meta property="og:type" content="website" />`,
    `<meta property="og:locale" content="${escapeHtml(locale)}" />`,
    `<meta property="og:site_name" content="${escapeHtml(siteName)}" />`,
    `<meta property="og:url" content="${escapeHtml(ogUrl)}" />`,
    `<meta property="og:title" content="${escapeHtml(title)}" />`,
    `<meta property="og:description" content="${escapeHtml(description)}" />`,
    `<meta property="og:image" content="${escapeHtml(ogImage)}" />`,
    `<meta property="og:image:secure_url" content="${escapeHtml(ogImage)}" />`,
    `<meta property="og:image:type" content="${escapeHtml(ogImageMime)}" />`,
    ...(isDefaultPreview
      ? [
          `<meta property="og:image:width" content="1200" />`,
          `<meta property="og:image:height" content="630" />`,
        ]
      : []),
    `<meta property="og:image:alt" content="${escapeHtml(title)}" />`,
    `<meta name="twitter:card" content="${escapeHtml(twitterCard)}" />`,
    ...(twitterHandle
      ? [`<meta name="twitter:site" content="${escapeHtml(twitterHandle)}" />`]
      : []),
    `<meta name="twitter:title" content="${escapeHtml(title)}" />`,
    `<meta name="twitter:description" content="${escapeHtml(description)}" />`,
    `<meta name="twitter:image" content="${escapeHtml(ogImage)}" />`,
    faviconMime
      ? `<link rel="icon" type="${escapeHtml(faviconMime)}" href="${escapeHtml(favicon)}" />`
      : `<link rel="icon" href="${escapeHtml(favicon)}" />`,
    `<link rel="apple-touch-icon" href="${escapeHtml(favicon)}" />`,
    `<title>${escapeHtml(title)}</title>`,
  ];

  return lines.map((line) => `    ${line}`).join('\n');
}

export function injectSeoIntoHtml(
  templateHtml: string,
  seo: RawSeoConfig,
  origin: string,
  requestUrl?: string
): string {
  const htmlLang = cleanStr(seo.locale, 'id_ID').toLowerCase().startsWith('id') ? 'id' : 'en';
  let output = templateHtml.replace(
    /<html\b([^>]*?)\blang="[^"]*"/i,
    `<html$1lang="${htmlLang}"`
  );

  const seoBlock = `<!-- DYNAMIC_SEO_START -->\n${buildSeoHeadTags(
    seo,
    origin,
    requestUrl
  )}\n    <!-- DYNAMIC_SEO_END -->`;

  return output.replace(/<!--\s*DYNAMIC_SEO_START\s*-->[\s\S]*?<!--\s*DYNAMIC_SEO_END\s*-->/, seoBlock);
}

