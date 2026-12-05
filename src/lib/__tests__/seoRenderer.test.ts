import { describe, expect, it } from 'vitest';
import { injectSeoIntoHtml } from '../../../functions/src/seoRenderer';

const BASE_HTML = `<!doctype html>
<html lang="id" prefix="og: https://ogp.me/ns#">
  <head>
    <meta charset="UTF-8" />
    <!-- DYNAMIC_SEO_START -->
    <title>Fallback</title>
    <!-- DYNAMIC_SEO_END -->
  </head>
  <body></body>
</html>`;

describe('Firebase Functions SSR OpenGraph seoRenderer', () => {
  it('injects custom Firestore SEO values dynamically and escapes HTML special chars', () => {
    const out = injectSeoIntoHtml(
      BASE_HTML,
      {
        siteName: 'Studio "Lumiere"',
        siteTitle: 'Studio "Lumiere" — Sewa Kamera & Lensa',
        metaDescription: 'Sewa kamera <cinema> & lighting terpercaya.',
        metaKeywords: 'sewa kamera, lumiere',
        canonicalUrl: 'https://sewa.lumiere.id/',
        ogImageUrl: 'https://firebasestorage.googleapis.com/v0/b/demo/o/banner.jpg?alt=media',
        faviconUrl: 'https://firebasestorage.googleapis.com/v0/b/demo/o/fav.png?alt=media',
        twitterCard: 'summary_large_image',
        twitterHandle: '@lumiere_id',
        locale: 'en_US',
        themeColor: '#09090b',
      },
      'https://project-camerarent.web.app',
      '/catalog'
    );

    expect(out).toContain('<html lang="en" prefix="og: https://ogp.me/ns#">');
    expect(out).toContain('<title>Studio &quot;Lumiere&quot; — Sewa Kamera &amp; Lensa</title>');
    expect(out).toContain('content="Sewa kamera &lt;cinema&gt; &amp; lighting terpercaya."');
    expect(out).toContain(
      '<meta property="og:image" content="https://firebasestorage.googleapis.com/v0/b/demo/o/banner.jpg?alt=media" />'
    );
    expect(out).toContain('<meta property="og:url" content="https://sewa.lumiere.id/catalog" />');
    expect(out).toContain('<meta name="twitter:site" content="@lumiere_id" />');
    // Custom remote image omits hardcoded 1200x630 dimensions
    expect(out).not.toContain('<meta property="og:image:width" content="1200" />');
    expect(out).not.toContain('<title>Fallback</title>');
  });

  it('falls back to /og-preview.png with 1200x630 when Firestore ogImageUrl is empty', () => {
    const out = injectSeoIntoHtml(
      BASE_HTML,
      {
        siteName: 'Camerarent',
        siteTitle: 'Camerarent — Production Gear & Camera Rental',
        metaDescription: 'Katalog sewa kamera & lensa.',
        ogImageUrl: '',
        locale: 'id_ID',
      },
      'https://project-camerarent.web.app'
    );

    expect(out).toContain('<html lang="id" prefix="og: https://ogp.me/ns#">');
    expect(out).toContain(
      '<meta property="og:image" content="https://project-camerarent.web.app/og-preview.png" />'
    );
    expect(out).toContain('<meta property="og:image:width" content="1200" />');
    expect(out).toContain('<meta property="og:image:height" content="630" />');
    expect(out).toContain('<link rel="icon" type="image/svg+xml" href="/favicon.svg" />');
  });
});

