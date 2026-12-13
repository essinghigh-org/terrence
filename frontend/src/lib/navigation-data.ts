import { useSyncExternalStore } from "react";
import { AUTH_CHANGED_EVENT, AUTH_EXPIRED_EVENT, fetchAllApiPages, fetchApi, getAuthGeneration } from "./api";

function subscribeSession(listener: () => void): () => void {
  window.addEventListener(AUTH_CHANGED_EVENT, listener);
  window.addEventListener(AUTH_EXPIRED_EVENT, listener);
  return (): void => {
    window.removeEventListener(AUTH_CHANGED_EVENT, listener);
    window.removeEventListener(AUTH_EXPIRED_EVENT, listener);
  };
}

export function useNavigationSession(): number {
  return useSyncExternalStore(subscribeSession, getAuthGeneration, getAuthGeneration);
}

type Pending = {
  controller: AbortController;
  promise: Promise<unknown>;
  readers: number;
};
const pending = new Map<string, Pending>();

/**
 * Route and shell effects often read the same document concurrently. Keep a
 * single transport until it settles, including pagination. Each reader can
 * cancel independently. No settled response or bearer token is retained.
 */
async function shareRead<T>(
  key: string,
  load: (signal: Readonly<AbortSignal>) => Promise<T>,
  signal?: Readonly<AbortSignal>,
): Promise<T> {
  signal?.throwIfAborted();
  const session = getAuthGeneration();
  const id = `${session}:${key}`;
  let request = pending.get(id);
  if (request === undefined) {
    const controller = new AbortController();
    const promise = load(controller.signal).finally((): void => {
      if (pending.get(id)?.controller === controller) pending.delete(id);
    });
    request = { controller, promise, readers: 0 };
    pending.set(id, request);
  }

  const active = request;
  active.readers++;
  const result = await new Promise<unknown>((resolve, reject): void => {
    const cancel = (): void => {
      if (--active.readers === 0 && pending.get(id) === active) {
        pending.delete(id);
        active.controller.abort();
      }
      reject(signal?.reason instanceof Error ? signal.reason : new DOMException("Request cancelled", "AbortError"));
    };
    signal?.addEventListener("abort", cancel, { once: true });
    void active.promise.then(resolve, reject).finally((): void => {
      signal?.removeEventListener("abort", cancel);
    });
  });
  signal?.throwIfAborted();
  if (session !== getAuthGeneration()) throw new DOMException("The authentication session changed", "AbortError");
  // SAFETY: each key names exactly one JSON:API document or one paginated collection.
  return result as T;
}

export async function fetchNavigationData<T = unknown>(
  endpoint: string,
  options: Readonly<{ signal?: AbortSignal }> = {},
): Promise<T> {
  return shareRead(endpoint, async (signal): Promise<T> => fetchApi<T>(endpoint, { signal }), options.signal);
}

export type Organization = Readonly<{
  id: string;
  attributes: Readonly<{ name: string; "default-iac-binary"?: string }>;
}>;

export async function fetchOrganizationDirectory(signal?: Readonly<AbortSignal>): Promise<Organization[]> {
  return shareRead(
    "directory",
    async (transport): Promise<Organization[]> =>
      fetchAllApiPages<Organization>("/organizations?page[size]=100", transport),
    signal,
  );
}
