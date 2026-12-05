import fs from 'node:fs';
import path from 'node:path';
import { initializeApp } from 'firebase-admin/app';
import { getFirestore } from 'firebase-admin/firestore';
import { onRequest } from 'firebase-functions/v2/https';
import { injectSeoIntoHtml, type RawSeoConfig } from './seoRenderer';

initializeApp();
const db = getFirestore();

const SEO_CACHE_TTL_MS = 30_000;
let cachedTemplateHtml: string | null = null;
let cachedSeo: { value: RawSeoConfig; fetchedAt: number } | null = null;

function getTemplateHtml(): string {
  if (cachedTemplateHtml !== null) return cachedTemplateHtml;
  const templatePath = path.resolve(__dirname, '../template/index.html');
  cachedTemplateHtml = fs.readFileSync(templatePath, 'utf8');
  return cachedTemplateHtml;
}

async function getLiveSeoConfig(): Promise<RawSeoConfig> {
  const now = Date.now();
  if (cachedSeo && now - cachedSeo.fetchedAt < SEO_CACHE_TTL_MS) {
    return cachedSeo.value;
  }

  try {
    const snap = await db.doc('platform_settings/global').get();
    const data = snap.exists ? snap.data() : undefined;
    const seo = ((data?.seo as RawSeoConfig | undefined) ?? {}) satisfies RawSeoConfig;
    cachedSeo = { value: seo, fetchedAt: now };
    return seo;
  } catch (error) {
    console.warn('Failed to fetch platform_settings/global for SSR SEO:', error);
    return cachedSeo?.value ?? {};
  }
}

export const renderSeoHtml = onRequest(
  {
    region: 'asia-southeast1',
    memory: '256MiB',
    maxInstances: 20,
  },
  async (req, res) => {
    const templateHtml = getTemplateHtml();
    const seo = await getLiveSeoConfig();

    const forwardedHost =
      (Array.isArray(req.headers['x-forwarded-host'])
        ? req.headers['x-forwarded-host'][0]
        : req.headers['x-forwarded-host']) || req.headers.host;

    const requestOrigin = forwardedHost
      ? `https://${forwardedHost}`
      : 'https://project-camerarent.web.app';

    const origin =
      typeof seo.canonicalUrl === 'string' && seo.canonicalUrl.trim()
        ? seo.canonicalUrl.trim().replace(/\/+$/, '')
        : requestOrigin;

    const requestPath = req.originalUrl || req.url || '/';
    const html = injectSeoIntoHtml(templateHtml, seo, origin, requestPath);

    res.status(200);
    res.set('Content-Type', 'text/html; charset=utf-8');
    res.set('Cache-Control', 'public, max-age=30, s-maxage=60');
    res.send(html);
  }
);

