// Sorting a captured thing with one small model call each: which photo stands for it, which section it sits under.
// Which of a shop's photos should stand for the thing: the cutout works on a plain product shot and fails on a
// styled scene (a table of fruit and pills), so the model looks at small copies and picks the plain one.
import { z } from 'zod';
import type { LlmProvider } from './llm/provider';

/** A small copy of a shop photo for the model to look at (Shopify resizes on request; others as they are). */
export function smallCopy(url: string, width = 384): string {
  try {
    const u = new URL(url);
    if (/(^|\.)cdn\.shopify\.com$/.test(u.hostname) || u.pathname.includes('/cdn/shop/')) { u.searchParams.set('width', String(width)); return u.toString(); }
  } catch { /* not a URL */ }
  return url;
}

/** The index of the photo that shows the whole product plainly; 0 when there is nothing to choose or the model fails. */
export async function pickProductPhoto(llm: LlmProvider | null, title: string, photos: string[]): Promise<number> {
  const options = photos.slice(0, 8);
  if (!llm || options.length < 2) return 0;
  try {
    const r = await llm.structured({
      name: 'pick_photo',
      schema: z.object({ index: z.number().int(), reason: z.string() }),
      system: 'You choose the product photo that will be cut out of its background and shown on its own.',
      user: `Product: ${title}\nThere are ${options.length} photos, numbered 0 to ${options.length - 1} in the order shown. Pick the one that shows the whole product itself most plainly: one object, simple or plain background, nothing else competing for attention. Avoid lifestyle scenes, flat colour swatches, close-ups of a detail, size charts and text graphics.`,
      images: options.map((u) => smallCopy(u)),
    });
    return Number.isInteger(r.index) && r.index >= 0 && r.index < options.length ? r.index : 0;
  } catch {
    return 0;
  }
}

/** A product the identify step left without a section (bot wall, no model pick): one small model call files it under
 *  one of the site's sections, else a short shoppers' word. Never "Other": that is what the owner complained about. */
export async function pickCategory(llm: LlmProvider | null, sections: string[], t: { title: string; brand?: string; shopType?: string; description?: string; url?: string | null }): Promise<string | undefined> {
  if (!llm || !t.title) return undefined;
  try {
    const r = await llm.structured({
      name: 'categorize',
      schema: z.object({ category: z.string() }),
      system: 'You file products on a personal wishlist into sections. Answer with the section name only.',
      user: `Product: ${t.title}\nBrand: ${t.brand ?? '?'}\nShop's own type: ${t.shopType ?? '?'}\nDescription: ${(t.description ?? '').slice(0, 300)}\nURL: ${t.url ?? ''}\n\nSections: ${sections.join(', ')}. Pick the one that fits; if none fits, give a short plural shoppers' word (Accessories, Kitchenware, Wellness). Never "Other".`,
    });
    const c = r.category.trim();
    if (!c || /^other$/i.test(c)) return undefined;
    return sections.find((x) => x.toLowerCase() === c.toLowerCase()) ?? c;
  } catch { return undefined; }
}
