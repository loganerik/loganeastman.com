import type { APIRoute } from 'astro';
import { index, type Rec } from '../../../lib/content';
import { slugOf } from '../../../lib/urls';
import { linkCard, instagramCard } from '../../../lib/share/card';
import { shareForReview } from '../../../lib/share/data';
import type { Review } from '@lem/vault-core';

export async function getStaticPaths() {
  const idx = await index();
  return idx.ofType<Review>('review').flatMap((rv) => [
    { params: { file: `${slugOf(rv)}.png` }, props: { path: rv.path, ig: false } },
    { params: { file: `${slugOf(rv)}-instagram.png` }, props: { path: rv.path, ig: true } },
  ]);
}
export const GET: APIRoute = async ({ props }) => {
  const idx = await index();
  const s = shareForReview(idx.byPath.get(props.path as string) as Rec<Review>, idx, { instagram: !!props.ig });
  const buf = await (props.ig ? instagramCard(s) : linkCard(s));
  return new Response(new Uint8Array(buf), { headers: { 'content-type': 'image/png' } });
};
