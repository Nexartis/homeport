// SPDX-FileCopyrightText: 2026 Nexartis, LLC
// SPDX-License-Identifier: Apache-2.0

import { describe, it, expect } from 'vitest';
import { SELF } from 'cloudflare:test';
import { installCacheShim } from '../src/lib/worker/cache-shim';
import { handle } from '../src/hooks.server';
import { createAuthHandle } from '../src/lib/auth/hooks';

describe('Workers for Platforms cache shim', () => {
	it('binds globalThis.caches to DEFAULT_CACHE when provided', async () => {
		const stored = new Response('cached-hit');
		const mockBinding = {
			match: async () => stored,
			put: async () => {},
			delete: async () => true
		};

		installCacheShim({ DEFAULT_CACHE: mockBinding });
		const cachesObj = globalThis.caches as unknown as {
			default: typeof mockBinding;
			open: (name: string) => Promise<typeof mockBinding>;
			match: (req: RequestInfo | URL) => Promise<Response | undefined>;
			has: (name: string) => Promise<boolean>;
			keys: () => Promise<string[]>;
		};

		expect(cachesObj.default).toBe(mockBinding);
		expect(await cachesObj.open('default')).toBe(mockBinding);
		expect(await cachesObj.match('https://example.com/a')).toBe(stored);
		expect(await cachesObj.has('default')).toBe(true);
		expect(await cachesObj.keys()).toEqual(['default']);

		// Restore no-op shim for subsequent tests
		installCacheShim(undefined);
	});

	it('installs a safe no-op cache when DEFAULT_CACHE is absent', async () => {
		installCacheShim(undefined);
		const cachesObj = globalThis.caches as unknown as {
			default: {
				match: (req: RequestInfo | URL) => Promise<Response | undefined>;
				put: (req: RequestInfo | URL, res: Response) => Promise<void>;
				delete: (req: RequestInfo | URL) => Promise<boolean>;
			};
			has: (name: string) => Promise<boolean>;
			keys: () => Promise<string[]>;
		};

		expect(await cachesObj.default.match('https://example.com/a')).toBeUndefined();
		await expect(
			cachesObj.default.put('https://example.com/a', new Response('ok'))
		).resolves.toBeUndefined();
		expect(await cachesObj.default.delete('https://example.com/a')).toBe(false);
		expect(await cachesObj.has('default')).toBe(false);
		expect(await cachesObj.keys()).toEqual([]);
	});
});

describe('immutable env & browser CSRF guard', () => {
	it('does not mutate a frozen env object in hooks.server.ts', async () => {
		const frozenEnv = Object.freeze({
			ENVIRONMENT: 'production',
			VITE_BASE_URL: ''
		}) as unknown as App.Env;

		const event = {
			request: new Request('https://tenant.example.com/health', { method: 'OPTIONS' }),
			url: new URL('https://tenant.example.com/health'),
			locals: {} as App.Locals,
			platform: { env: frozenEnv }
		} as unknown as Parameters<typeof handle>[0]['event'];

		const response = await handle({
			event,
			resolve: async () => new Response('ok')
		});

		expect(response.status).toBe(204);
		expect(event.locals.baseUrl).toBe('https://tenant.example.com');
		expect(response.headers.get('Access-Control-Allow-Origin')).toBe('https://tenant.example.com');
		expect(frozenEnv.VITE_BASE_URL).toBe('');
	});

	it('does not mutate a frozen env object in createAuthHandle', async () => {
		const frozenEnv = Object.freeze({
			SENTINEL_API_URL: 'https://sentinel.example.com/api',
			VITE_BASE_URL: ''
		}) as unknown as App.Env;

		const authHandle = createAuthHandle();
		const event = {
			request: new Request('https://tenant.example.com/'),
			url: new URL('https://tenant.example.com/'),
			cookies: {
				get: () => undefined,
				getAll: () => [],
				set: () => {},
				delete: () => {},
				parse: () => ({ name: '', value: '' }),
				serialize: () => ''
			},
			locals: {} as App.Locals,
			fetch: globalThis.fetch,
			platform: { env: frozenEnv }
		} as unknown as Parameters<typeof handle>[0]['event'];

		const res = await authHandle({
			event,
			resolve: async () => new Response('ok')
		});

		expect(res.status).toBe(200);
		expect(event.locals.baseUrl).toBe('https://tenant.example.com');
		expect(frozenEnv.VITE_BASE_URL).toBe('');
	});

	it('blocks cross-site browser POST form submissions via Origin header with 403', async () => {
		const res = await SELF.fetch('https://fake.host/api/cron/probe-scheduler', {
			method: 'POST',
			headers: {
				Origin: 'https://evil.example',
				Accept: 'application/json'
			}
		});
		expect(res.status).toBe(403);
		const body = (await res.json()) as { message: string };
		expect(body.message).toContain('Cross-site POST');
	});

	it('blocks cross-site browser POST form submissions via Sec-Fetch-Site header with 403', async () => {
		const res = await SELF.fetch('https://fake.host/api/cron/probe-scheduler', {
			method: 'POST',
			headers: {
				'Sec-Fetch-Site': 'cross-site',
				'Content-Type': 'application/x-www-form-urlencoded'
			}
		});
		expect(res.status).toBe(403);
	});

	it('blocks same-site browser POST form submissions via Sec-Fetch-Site header with 403', async () => {
		const res = await SELF.fetch('https://fake.host/api/cron/probe-scheduler', {
			method: 'POST',
			headers: {
				'Sec-Fetch-Site': 'same-site',
				'Content-Type': 'application/x-sveltekit-formdata'
			}
		});
		expect(res.status).toBe(403);
	});

	it('allows cookie-less cross-origin Bearer API DELETE without Content-Type to reach auth', async () => {
		const res = await SELF.fetch('https://fake.host/agents/nonexistent-agent', {
			method: 'DELETE',
			headers: {
				Origin: 'https://app.example.com',
				Authorization: 'Bearer wrong-key'
			}
		});
		expect(res.status).toBe(401);
	});
});
