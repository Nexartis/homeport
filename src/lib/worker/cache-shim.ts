// SPDX-FileCopyrightText: 2026 Nexartis, LLC
// SPDX-License-Identifier: Apache-2.0

import { env as workerEnv } from 'cloudflare:workers';

type CacheBinding = {
	match(request: RequestInfo | URL, options?: CacheQueryOptions): Promise<Response | undefined>;
	put(request: RequestInfo | URL, response: Response): Promise<void>;
	delete(request: RequestInfo | URL, options?: CacheQueryOptions): Promise<boolean>;
};

const noOpCache = {
	match: async () => undefined,
	put: async () => {},
	delete: async () => false,
	keys: async () => []
};

/**
 * Install a Workers for Platforms compatible `globalThis.caches` shim.
 *
 * Workers running inside a dispatch namespace do not have direct access to
 * `caches.default` and receive an optional `DEFAULT_CACHE` binding from the
 * dispatcher instead. Installing the shim ensures code accessing `caches`
 * uses `DEFAULT_CACHE` when present and falls back to a safe no-op cache
 * otherwise.
 */
export function installCacheShim(env: { DEFAULT_CACHE?: CacheBinding } | undefined): void {
	const defaultCache = env?.DEFAULT_CACHE;
	const shim = defaultCache
		? {
				default: defaultCache,
				open: async () => defaultCache,
				match: async (request: RequestInfo | URL, options?: CacheQueryOptions) =>
					defaultCache.match(request, options),
				delete: async () => false,
				has: async (cacheName: string) => cacheName === 'default',
				keys: async () => ['default']
			}
		: {
				default: noOpCache,
				open: async () => noOpCache,
				match: async () => undefined,
				delete: async () => false,
				has: async () => false,
				keys: async () => []
			};

	try {
		Object.defineProperty(globalThis, 'caches', {
			value: shim,
			writable: true,
			enumerable: true,
			configurable: true
		});
	} catch {
		// Fallback if caches is non-configurable in a host runtime
		(globalThis as Record<string, unknown>).caches = shim;
	}
}

// Install eagerly at module initialization time before downstream modules load.
try {
	installCacheShim(workerEnv);
} catch {
	// Outside workerd (e.g., static analysis), defer until fetch/scheduled.
}
