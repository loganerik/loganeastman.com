import { describe, expect, it } from 'vitest';
import { fetchPageFactsOrShop, isChallengePage, parseHtmlFacts, shopifyFacts } from '../src/opengraph.ts';

const json = (v: unknown) => new Response(JSON.stringify(v), { headers: { 'content-type': 'application/json' } });
const product = { title: 'Weekly Case', vendor: 'Ikigai Cases', type: 'Pill Cases > Weekly Pill Organizers', price: 9000, variants: [{ price: 9000 }, { price: 9000 }], featured_image: '//cdn.shopify.com/s/files/weekly.png', images: ['//cdn.shopify.com/s/files/weekly.png', '//cdn.shopify.com/s/files/green.jpg', '//cdn.shopify.com/s/files/weekly.png'], description: '<p>Seven days.</p>' };
const wall = '<html><head><title>Verifying your connection...</title></head><body></body></html>';

const fakeFetch = (async (input: RequestInfo | URL) => {
  const u = String(input);
  if (u.endsWith('/products/weekly-case.js')) return json(product);
  if (u.endsWith('/cart.js')) return json({ currency: 'USD' });
  if (u.includes('/products/weekly-case')) return new Response(wall, { headers: { 'content-type': 'text/html' } });
  return new Response('nope', { status: 404 });
}) as typeof fetch;

describe('shopify fallback', () => {
  it('spots the "Verifying your connection" wall', () => {
    expect(isChallengePage({ url: '', final_url: '', jsonld: [], title: 'Verifying your connection...' })).toBe(true);
    expect(isChallengePage({ url: '', final_url: '', jsonld: [], title: 'Weekly Case' })).toBe(false);
  });

  it('reads the product feed', async () => {
    const f = await shopifyFacts('https://ikigaicases.com/products/weekly-case?variant=1', fakeFetch);
    expect(f?.title).toBe('Weekly Case');
    expect(f?.image).toBe('https://cdn.shopify.com/s/files/weekly.png');
    expect(f?.product).toEqual({ brand: 'Ikigai Cases', category: 'Pill Cases > Weekly Pill Organizers', price: 90, currency: 'USD' });
  });

  it('replaces a walled page with the feed', async () => {
    const f = await fetchPageFactsOrShop('https://ikigaicases.com/products/weekly-case', fakeFetch);
    expect(isChallengePage(f)).toBe(false);
    expect(f.product?.brand).toBe('Ikigai Cases');
  });

  it('leaves non-product pages alone', async () => {
    expect(await shopifyFacts('https://example.com/about', fakeFetch)).toBeNull();
  });

  it('lists the whole gallery, deduped, absolute', async () => {
    const f = await shopifyFacts('https://ikigaicases.com/products/weekly-case', fakeFetch);
    expect(f?.images).toEqual(['https://cdn.shopify.com/s/files/weekly.png', 'https://cdn.shopify.com/s/files/green.jpg']);
  });

  it('spots the other walls we have met', () => {
    for (const title of ['Just a moment...', 'Vercel Security Checkpoint', 'Attention Required! | Cloudflare', 'Pardon Our Interruption']) expect(isChallengePage({ url: '', final_url: '', jsonld: [], title })).toBe(true);
    expect(isChallengePage({ url: '', final_url: '', jsonld: [], description: 'fetch failed: timeout' })).toBe(true);
  });
});

describe('page photos', () => {
  it('collects og and JSON-LD product images', () => {
    const html = `<meta property="og:image" content="https://shop.test/a.jpg"><script type="application/ld+json">${JSON.stringify({ '@type': 'Product', name: 'X', image: ['https://shop.test/b.jpg', { '@type': 'ImageObject', url: 'https://shop.test/c.jpg' }, 'https://shop.test/a.jpg'] })}</script>`;
    expect(parseHtmlFacts(html).images).toEqual(['https://shop.test/a.jpg', 'https://shop.test/b.jpg', 'https://shop.test/c.jpg']);
  });
});
