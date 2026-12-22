import type { APIRoute } from 'astro';
import { index, feedPosts, type Rec } from '../../../lib/content';
import { slugOf } from '../../../lib/urls';
import { shareImage } from '../../../lib/share/card';
import { shareForFeed } from '../../../lib/share/data';
import type { Feed } from '@lem/vault-core';

export async function getStaticPaths() {
  const idx = await index();
  return feedPosts(idx).flatMap((p) => [
    { params: { file: `${slugOf(p)}.png` }, props: { path: p.path, ig: false } },
    { params: { file: `${slugOf(p)}-instagram.png` }, props: { path: p.path, ig: true } },
  ]);
}
export const GET: APIRoute = async ({ props, params }) => {
  const idx = await index();
  const s = shareForFeed(idx.byPath.get(props.path as string) as Rec<Feed>, idx);
  return shareImage(s, !!props.ig, `/og/notes/${params.file}`);
};
