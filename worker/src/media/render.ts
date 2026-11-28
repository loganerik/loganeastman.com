// Some pages send an empty shell and draw everything with JavaScript (no title, no preview picture in the HTML).
// Load those in Cloudflare's headless browser, then read what a person would see: the real title, the page's own
// preview picture or its largest image, and as a last resort a screenshot of the page itself.
import puppeteer from '@cloudflare/puppeteer';
import type { Env } from '../env';

export interface Rendered { title?: string; image?: string; shot?: ArrayBuffer }

export async function renderPage(env: Env, url: string): Promise<Rendered | null> {
  if (!env.BROWSER) return null;
  const browser = await puppeteer.launch(env.BROWSER as never);
  try {
    const page = await browser.newPage();
    await page.setViewport({ width: 1200, height: 900, deviceScaleFactor: 1 });
    await page.goto(url, { waitUntil: 'networkidle2', timeout: 25_000 }).catch(() => undefined); // keep whatever drew
    await new Promise((r) => setTimeout(r, 1500)); // maps and charts settle a beat after the network does
    const info = (await page.evaluate(`(() => {
      const meta = (s) => document.querySelector(s)?.getAttribute('content') || undefined;
      const imgs = [...document.images].filter((i) => i.naturalWidth >= 320 && i.naturalHeight >= 200 && !/logo|icon|sprite|avatar/i.test(i.currentSrc))
        .sort((a, b) => b.naturalWidth * b.naturalHeight - a.naturalWidth * a.naturalHeight);
      return {
        title: (meta('meta[property="og:title"]') || document.title || document.querySelector('h1')?.textContent || '').trim() || undefined,
        image: meta('meta[property="og:image"]') || meta('meta[name="twitter:image"]') || imgs[0]?.currentSrc || undefined,
      };
    })()`)) as { title?: string; image?: string };
    let shot: ArrayBuffer | undefined;
    if (!info.image) {
      const buf = (await page.screenshot({ type: 'jpeg', quality: 82 })) as Uint8Array;
      shot = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) as ArrayBuffer;
    }
    return { title: info.title, image: info.image ? new URL(info.image, url).toString() : undefined, shot };
  } finally {
    await browser.close().catch(() => undefined);
  }
}
