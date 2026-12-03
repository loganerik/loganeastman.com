// The capture decisions that went wrong before: products filed under Other, product shots never cut out, the
// cutout picking a styled scene, Replicate community models. Each case is a regression we have seen.
import { describe, expect, it, vi } from 'vitest';
import { autoCutout } from '../src/media/policy';
import { pickCategory, pickProductPhoto, smallCopy } from '../src/processor/photos';
import { replicatePredict } from '../src/media/replicate';
import { keepDerivedArtwork } from '../src/vault/ops';
import { parseNote, serializeNote } from '@lem/vault-core';
import type { LlmProvider, StructuredArgs } from '../src/processor/llm/provider';

const fakeLlm = (answer: unknown | ((a: StructuredArgs<unknown>) => unknown)): LlmProvider & { calls: StructuredArgs<unknown>[] } => {
  const calls: StructuredArgs<unknown>[] = [];
  return {
    name: 'fake', calls,
    async structured<T>(args: StructuredArgs<T>): Promise<T> {
      calls.push(args as StructuredArgs<unknown>);
      const v = typeof answer === 'function' ? (answer as (a: StructuredArgs<unknown>) => unknown)(args as StructuredArgs<unknown>) : answer;
      if (v instanceof Error) throw v;
      return args.schema.parse(v);
    },
  };
};

describe('autoCutout', () => {
  it('cuts out a product shot found by rendering its page (the Edge Cupping bug)', () => {
    expect(autoCutout({ kind: 'product', foundSource: 'found-page', treatment: undefined })).toBe(true);
    expect(autoCutout({ kind: 'product', foundSource: 'found-page', treatment: 'paper' })).toBe(true);
  });
  it('cuts out an og product image, and any picture the owner picked', () => {
    expect(autoCutout({ kind: 'product', foundSource: 'found-og' })).toBe(true);
    expect(autoCutout({ kind: 'product', foundSource: undefined, treatment: 'cutout' })).toBe(true);
    expect(autoCutout({ kind: 'link', foundSource: 'found-screenshot', treatment: 'paper', forced: true })).toBe(true);
  });
  it('keeps maps, screenshots, logos and icons whole', () => {
    expect(autoCutout({ kind: 'link', foundSource: 'found-page' })).toBe(false);
    expect(autoCutout({ kind: 'product', foundSource: 'found-screenshot' })).toBe(false);
    expect(autoCutout({ kind: 'product', foundSource: 'found-logo' })).toBe(false);
    expect(autoCutout({ kind: 'product', foundSource: 'found-icon' })).toBe(false);
  });
  it('respects the owner keeping a picture whole', () => {
    expect(autoCutout({ kind: 'product', foundSource: undefined, treatment: 'paper' })).toBe(false);
    expect(autoCutout({ kind: 'link', foundSource: 'found-og', treatment: 'cover' })).toBe(false);
  });
  it('never cuts out covers or title art, even when asked', () => {
    for (const kind of ['book', 'album', 'film', 'tv']) expect(autoCutout({ kind, foundSource: 'found-og', forced: true })).toBe(false);
  });
});

describe('pickCategory', () => {
  const sections = ['Apparel', 'Books & Magazines', 'Home', 'Lifestyle & Skincare', 'Stationery', 'Accessories'];
  it('maps the answer onto an existing section, whatever its case', async () => {
    const llm = fakeLlm({ category: 'accessories' });
    expect(await pickCategory(llm, sections, { title: 'Weekly Case', brand: 'Ikigai Cases', shopType: 'Pill Cases > Weekly Pill Organizers' })).toBe('Accessories');
    expect(llm.calls[0]!.user).toContain('Pill Cases > Weekly Pill Organizers');
    expect(llm.calls[0]!.user).toContain('Accessories');
  });
  it('keeps a new section the model coins', async () => {
    expect(await pickCategory(fakeLlm({ category: 'Kitchenware' }), sections, { title: 'Chef knife' })).toBe('Kitchenware');
  });
  it('never files under Other', async () => {
    expect(await pickCategory(fakeLlm({ category: 'Other' }), sections, { title: 'Thing' })).toBeUndefined();
  });
  it('gives up quietly without a model, a title, or when the call fails', async () => {
    expect(await pickCategory(null, sections, { title: 'Thing' })).toBeUndefined();
    expect(await pickCategory(fakeLlm({ category: 'Home' }), sections, { title: '' })).toBeUndefined();
    expect(await pickCategory(fakeLlm(new Error('429')), sections, { title: 'Thing' })).toBeUndefined();
  });
});

describe('pickProductPhoto', () => {
  const photos = ['https://cdn.shopify.com/s/files/scene.png?v=1', 'https://cdn.shopify.com/s/files/green.jpg?v=2', 'https://cdn.shopify.com/s/files/swatch.jpg?v=3'];
  it('takes the model pick and shows it small copies', async () => {
    const llm = fakeLlm({ index: 1, reason: 'plain' });
    expect(await pickProductPhoto(llm, 'Weekly Case', photos)).toBe(1);
    expect(llm.calls[0]!.images).toEqual(photos.map((u) => smallCopy(u)));
    expect(llm.calls[0]!.images![0]).toContain('width=384');
  });
  it('falls back to the first photo', async () => {
    expect(await pickProductPhoto(fakeLlm({ index: 7, reason: 'x' }), 'T', photos)).toBe(0);
    expect(await pickProductPhoto(fakeLlm(new Error('down')), 'T', photos)).toBe(0);
    expect(await pickProductPhoto(null, 'T', photos)).toBe(0);
    const llm = fakeLlm({ index: 0, reason: '' });
    expect(await pickProductPhoto(llm, 'T', photos.slice(0, 1))).toBe(0);
    expect(llm.calls).toHaveLength(0); // one photo: nothing to choose, no call
  });
  it('leaves non-Shopify URLs as they are', () => {
    expect(smallCopy('https://example.com/a.jpg')).toBe('https://example.com/a.jpg');
  });
});

describe('replicatePredict', () => {
  const kv = () => { const m = new Map<string, string>(); return { get: async (k: string) => m.get(k) ?? null, put: async (k: string, v: string) => { m.set(k, v); }, m } as unknown as KVNamespace & { m: Map<string, string> }; };
  it('looks up a community model version, then posts to /v1/predictions (not the official-model route)', async () => {
    const seen: string[] = [];
    const f = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const u = String(input); seen.push(`${init?.method ?? 'GET'} ${u}`);
      if (u.endsWith('/v1/models/men1scus/birefnet')) return Response.json({ latest_version: { id: 'abc123' } });
      if (u.endsWith('/v1/predictions')) { expect(JSON.parse(String(init?.body)).version).toBe('abc123'); return Response.json({ id: 'p1', status: 'starting' }); }
      return new Response('nope', { status: 404 });
    }) as unknown as typeof fetch;
    const store = kv();
    const env = { REPLICATE_TOKEN: 't', KV: store };
    expect((await replicatePredict(env, 'men1scus/birefnet', { image: 'data:' }, f)).ok).toBe(true);
    expect(seen).toEqual(['GET https://api.replicate.com/v1/models/men1scus/birefnet', 'POST https://api.replicate.com/v1/predictions']);
    // the version is remembered: the second call skips the lookup
    seen.length = 0;
    await replicatePredict(env, 'men1scus/birefnet', { image: 'data:' }, f);
    expect(seen).toEqual(['POST https://api.replicate.com/v1/predictions']);
  });
  it('uses an explicit owner/name:version as given', async () => {
    const f = vi.fn(async (_i: RequestInfo | URL, init?: RequestInit) => { expect(JSON.parse(String(init?.body)).version).toBe('v9'); return Response.json({ id: 'p', status: 'starting' }); }) as unknown as typeof fetch;
    await replicatePredict({ REPLICATE_TOKEN: 't', KV: kv() }, 'someone/model:v9', {}, f);
    expect(f).toHaveBeenCalledTimes(1);
  });
});

describe('keepDerivedArtwork', () => {
  const note = (art: Record<string, unknown> | undefined, body = 'Text.') => serializeNote({ id: 'post_abcdef12', type: 'writing', title: 'River', ...(art ? { artwork: art } : {}) }, body);
  const withClip = note({ media: 'med_1279rkk095fw', treatment: 'cutout', full: '/m/med_1279rkk095fw/full-fb7f8840.webp', clip: '/m/med_1279rkk095fw/clip-b7a3984a.png', clip_size: [1200, 680] });
  it('a text save from an editor opened before the cutout keeps the cutout (the river bug)', () => {
    const stale = note({ media: 'med_1279rkk095fw', treatment: 'cutout', full: '/m/med_1279rkk095fw/full-fb7f8840.webp' }, 'Edited text.');
    const out = parseNote(keepDerivedArtwork(withClip, stale));
    expect(out.frontmatter.artwork).toMatchObject({ clip: '/m/med_1279rkk095fw/clip-b7a3984a.png', clip_size: [1200, 680] });
    expect(out.body.trim()).toBe('Edited text.');
  });
  it('a new picture or no artwork is written as sent', () => {
    const other = note({ media: 'med_aaaaaaaaaaaa', treatment: 'paper' });
    expect(keepDerivedArtwork(withClip, other)).toBe(other);
    const none = note(undefined);
    expect(keepDerivedArtwork(withClip, none)).toBe(none);
  });
});
