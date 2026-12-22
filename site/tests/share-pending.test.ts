import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtemp, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { hold, mediaKey, noteRefused, pendingOf, refusedOf, reset, settle } from '../src/lib/share/pending.ts';

const full = '/m/med_69ty70jmbe8d/full-cade6715.webp';
const thumb = '/m/med_69ty70jmbe8d/thumb-4f336179.webp';
const exists = (p: string) => stat(p).then(() => true, () => false);

describe('pictures the live site does not serve yet', () => {
  it('knows the site\'s own derived pictures from anything else', () => {
    expect(mediaKey(full)).toBe('med_69ty70jmbe8d/full-cade6715.webp');
    expect(mediaKey('https://loganeastman.com' + full)).toBe('med_69ty70jmbe8d/full-cade6715.webp');
    expect(mediaKey('https://image.tmdb.org/t/p/w780/abc.jpg')).toBeNull();
    expect(mediaKey('file:///theme/assets/cats.webp')).toBeNull();
  });
  it('remembers a 404 on its own picture, and nothing else', () => {
    noteRefused(full, 404);
    noteRefused(thumb, 500); // the site was down: not "new in this build"
    noteRefused('https://image.tmdb.org/t/p/w780/gone.jpg', 404); // someone else's picture is gone for good
    expect(refusedOf([full, thumb])).toEqual([full]);
    expect(refusedOf('https://image.tmdb.org/t/p/w780/gone.jpg')).toEqual([]);
    expect(refusedOf(undefined)).toEqual([]);
  });
});

describe('the list the first pass leaves for the second', () => {
  let dir = ''; let list = '';
  beforeEach(async () => { dir = await mkdtemp(path.join(tmpdir(), 'share-')); list = path.join(dir, 'pending.tsv'); await mkdir(path.join(dir, 'dist/og/notes'), { recursive: true }); });
  afterEach(() => rm(dir, { recursive: true, force: true }));
  const published = new Set(['med_69ty70jmbe8d/full-cade6715.webp', 'med_69ty70jmbe8d/thumb-4f336179.webp']);
  const card = '/og/notes/2026-12-12-0hj6rz6z41vt.png';
  const insta = '/og/notes/2026-12-12-0hj6rz6z41vt-instagram.png';

  it('waits only for pictures this build publishes', () => {
    const lines = [
      JSON.stringify({ card: insta, pictures: [full, thumb] }),
      JSON.stringify({ card: '/og/reviews/old-instagram.png', pictures: ['/m/med_000000000000/full-00000000.webp'] }), // on no page: never served
      'not json',
    ].join('\n');
    expect(pendingOf(lines, published)).toEqual([{ card: insta, pictures: [full, thumb] }]);
    expect(pendingOf('', published)).toEqual([]);
  });

  it('writes nothing down outside the deploy\'s first pass', async () => {
    await hold(insta, [full], '');
    expect(await settle(path.join(dir, 'dist'), published, 'https://loganeastman.com', '')).toEqual([]);
    expect(await exists(list)).toBe(false);
  });

  it('holds the Instagram image back, keeps the link preview, and lists what the second pass will redraw', async () => {
    const dist = path.join(dir, 'dist');
    await writeFile(path.join(dist, card), 'png');
    await writeFile(path.join(dist, insta), 'png');
    await writeFile(path.join(dist, 'og/notes/other-instagram.png'), 'png');
    await hold(card, [full], list);
    await hold(insta, [full], list);
    await hold('/og/notes/other.png', [], list); // had its picture: not listed
    const waiting = await settle(dist, published, 'https://loganeastman.com/', list);
    expect(waiting.map((w) => w.card)).toEqual([card, insta]);
    expect(await exists(path.join(dist, insta))).toBe(false); // "appears after the next build", not a half-made image
    expect(await exists(path.join(dist, card))).toBe(true); // a preview without its picture beats a broken one
    expect(await exists(path.join(dist, 'og/notes/other-instagram.png'))).toBe(true);
    expect(await readFile(list, 'utf8')).toBe(`${card}\thttps://loganeastman.com${full}\n${insta}\thttps://loganeastman.com${full}\n`);
  });

  it('leaves no list when nothing waits, so the deploy skips the second pass', async () => {
    const dist = path.join(dir, 'dist');
    await writeFile(path.join(dist, insta), 'png');
    await hold(insta, ['/m/med_000000000000/full-00000000.webp'], list);
    expect(await settle(dist, published, 'https://loganeastman.com', list)).toEqual([]);
    expect(await exists(list)).toBe(false);
    expect(await exists(path.join(dist, insta))).toBe(true);
  });

  it('starts each build with an empty list', async () => {
    await hold(insta, [full], list);
    await reset(list);
    expect(await exists(list)).toBe(false);
  });
});
