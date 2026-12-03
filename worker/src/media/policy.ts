// Pure decisions about pictures, kept apart from storage and commits so they can be tested on their own.
export const cutoutKinds = (kind: string | null | undefined) => !['book', 'album', 'film', 'tv'].includes(kind ?? '');

/** After a found or fetched picture is stored: should it be cut out? Covers and title art never; a found logo or icon
 *  never; a product's own shot (og image, or the picture found by rendering its page) yes; a map or screenshot lifted
 *  from a rendered page stays whole; an explicit treatment other than cutout (paper on a link, cover) is respected,
 *  except the paper placeholder a product shot gets while its cutout is on the way. */
export function autoCutout(o: { kind: string | null | undefined; foundSource?: string; treatment?: string; forced?: boolean }): boolean {
  if (!cutoutKinds(o.kind)) return false;
  if (o.forced) return true;
  const productShot = o.kind === 'product' && o.foundSource === 'found-page';
  if (o.foundSource && o.foundSource !== 'found-og' && !productShot) return false;
  return !o.treatment || o.treatment === 'cutout' || (productShot && o.treatment === 'paper');
}

