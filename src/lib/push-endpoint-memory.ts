import { PUSH_ENDPOINT_MEMORY } from '../constants/push';

/**
 * The endpoint this browser last registered with the server, kept in Cache Storage because both the service
 * worker and the panel can read it there. Both write it after the server confirms the device, and read it to
 * tell the server which device a subscription the browser replaced belongs to.
 */
export async function rememberEndpoint(endpoint: string) {
  const cache = await caches.open(PUSH_ENDPOINT_MEMORY.cacheName);
  await cache.put(PUSH_ENDPOINT_MEMORY.key, new Response(endpoint));
}

/** The endpoint last registered from this browser, or `null` when none was stored (or the storage is unavailable). */
export async function rememberedEndpoint(): Promise<string | null> {
  try {
    const cache = await caches.open(PUSH_ENDPOINT_MEMORY.cacheName);
    const stored = await cache.match(PUSH_ENDPOINT_MEMORY.key);
    return stored ? await stored.text() : null;
  } catch {
    return null;
  }
}
