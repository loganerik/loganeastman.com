import type { Env } from '../env';

/** Start a Replicate prediction. Official models take `/models/<owner>/<name>/predictions`; community models (the
 *  matting ones, like men1scus/birefnet) need a version id: `owner/name:version` is used as given, otherwise the
 *  model's latest version is looked up and remembered in KV for a day. */
export async function replicatePredict(env: Pick<Env, 'REPLICATE_TOKEN' | 'KV'>, model: string, input: Record<string, unknown>, fetchImpl: typeof fetch): Promise<Response> {
  const call = fetchImpl;
  const headers = { authorization: `Bearer ${env.REPLICATE_TOKEN}`, 'content-type': 'application/json', prefer: 'wait=60' };
  let [name, version] = model.split(':') as [string, string | undefined];
  if (!version) {
    const cacheKey = `replicate-version:${name}`;
    version = (await env.KV?.get(cacheKey).catch(() => null)) ?? undefined;
    if (!version) {
      const m = await call(`https://api.replicate.com/v1/models/${name}`, { headers: { authorization: headers.authorization } });
      if (!m.ok) throw new Error(`replicate model ${name}: ${m.status} ${(await m.text()).slice(0, 200)}`);
      version = ((await m.json()) as { latest_version?: { id?: string } }).latest_version?.id;
      if (version) await env.KV?.put(cacheKey, version, { expirationTtl: 86_400 }).catch(() => {});
    }
  }
  if (!version) return call(`https://api.replicate.com/v1/models/${name}/predictions`, { method: 'POST', headers, body: JSON.stringify({ input }) });
  return call('https://api.replicate.com/v1/predictions', { method: 'POST', headers, body: JSON.stringify({ version, input }) });
}

