import { describe, it, expect, beforeEach } from 'vitest';
import type { Cookies } from '@sveltejs/kit';
import { __resetJwksCacheForTests } from '@nexartis/sentinel-sdk/core';
import { validateSessionFromCookies, COOKIE_NAMES } from '../src/lib/auth/hooks';

function base64UrlEncode(input: Uint8Array | string): string {
	const bytes = typeof input === 'string' ? new TextEncoder().encode(input) : input;
	let binary = '';
	for (const b of bytes) binary += String.fromCharCode(b);
	return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function makeUnsignedJwt(payload: Record<string, unknown>, alg = 'none'): string {
	const header = base64UrlEncode(JSON.stringify({ alg, typ: 'JWT' }));
	const body = base64UrlEncode(JSON.stringify(payload));
	return `${header}.${body}.forged_signature`;
}

async function createEd25519TestFixture(kid = 'test-ed25519-kid') {
	const keyPair = (await crypto.subtle.generateKey('Ed25519', true, [
		'sign',
		'verify'
	])) as CryptoKeyPair;
	const publicJwk = (await crypto.subtle.exportKey('jwk', keyPair.publicKey)) as JsonWebKey;
	const jwks = {
		keys: [
			{
				...publicJwk,
				kid,
				alg: 'EdDSA',
				use: 'sig'
			}
		]
	};

	async function signJwt(payload: Record<string, unknown>): Promise<string> {
		const header = base64UrlEncode(JSON.stringify({ alg: 'EdDSA', typ: 'JWT', kid }));
		const body = base64UrlEncode(JSON.stringify(payload));
		const signingInput = `${header}.${body}`;
		const sig = new Uint8Array(
			await crypto.subtle.sign(
				'Ed25519',
				keyPair.privateKey,
				new TextEncoder().encode(signingInput)
			)
		);
		return `${signingInput}.${base64UrlEncode(sig)}`;
	}

	const mockFetch: typeof globalThis.fetch = async (input) => {
		const url =
			typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
		if (url.endsWith('/.well-known/jwks.json')) {
			return new Response(JSON.stringify(jwks), {
				status: 200,
				headers: { 'Content-Type': 'application/json' }
			});
		}
		return new Response('Not Found', { status: 404 });
	};

	return { signJwt, mockFetch, jwks };
}

function makeCookies(initial: Record<string, string>): Cookies {
	const store = new Map<string, string>(Object.entries(initial));
	return {
		get: (name: string) => store.get(name),
		getAll: () => Array.from(store.entries()).map(([name, value]) => ({ name, value })),
		set: (name: string, value: string) => {
			store.set(name, value);
		},
		delete: (name: string) => {
			store.delete(name);
		},
		parse: (str: string) => {
			const [pair] = str.split(';');
			const eq = pair.indexOf('=');
			return eq >= 0
				? { name: pair.slice(0, eq).trim(), value: pair.slice(eq + 1).trim() }
				: { name: pair.trim(), value: '' };
		},
		serialize: (name: string, value: string) => `${name}=${value}`
	};
}

describe('Sentinel cookie verification (JWKS fail-closed)', () => {
	beforeEach(() => {
		__resetJwksCacheForTests();
	});

	const now = Math.floor(Date.now() / 1000);
	const platform = {
		env: {
			SENTINEL_API_URL: 'https://sentinel.example.com/api',
			VITE_BASE_URL: 'https://homeport.example.com'
		}
	};

	it('rejects a crafted unsigned JWT cookie with roles: ["admin"]', async () => {
		const { mockFetch } = await createEd25519TestFixture();
		const forged = makeUnsignedJwt(
			{
				sub: 'attacker-1',
				email: 'attacker@example.com',
				roles: ['admin'],
				iat: now - 10,
				exp: now + 900
			},
			'EdDSA'
		);
		const cookies = makeCookies({ [COOKIE_NAMES.ACCESS_TOKEN]: forged });

		const user = await validateSessionFromCookies(cookies, platform, mockFetch);
		expect(user).toBeNull();
	});

	it('rejects a crafted unsigned JWT cookie with platform_admin: true', async () => {
		const { mockFetch } = await createEd25519TestFixture();
		const forged = makeUnsignedJwt({
			sub: 'attacker-2',
			email: 'attacker@example.com',
			platform_admin: true,
			iat: now - 10,
			exp: now + 900
		});
		const cookies = makeCookies({ [COOKIE_NAMES.ACCESS_TOKEN]: forged });

		const user = await validateSessionFromCookies(cookies, platform, mockFetch);
		expect(user).toBeNull();
	});

	it('rejects a JWT signed by an unknown Ed25519 key', async () => {
		const trusted = await createEd25519TestFixture('trusted-kid');
		const attacker = await createEd25519TestFixture('trusted-kid');
		const forged = await attacker.signJwt({
			iss: 'nexartis',
			aud: 'nexartis',
			jti: 'jti-attacker-3',
			sub: 'attacker-3',
			email: 'attacker@example.com',
			platform_admin: true,
			iat: now - 10,
			exp: now + 900
		});
		const cookies = makeCookies({ [COOKIE_NAMES.ACCESS_TOKEN]: forged });

		const user = await validateSessionFromCookies(cookies, platform, trusted.mockFetch);
		expect(user).toBeNull();
	});

	it('fails closed when SENTINEL_API_URL and SENTINEL_JWKS_URL are missing', async () => {
		const { signJwt, mockFetch } = await createEd25519TestFixture();
		const validJwt = await signJwt({
			iss: 'nexartis',
			aud: 'nexartis',
			jti: 'jti-user-1',
			sub: 'user-1',
			email: 'admin@example.com',
			platform_admin: true,
			iat: now - 10,
			exp: now + 900
		});
		const cookies = makeCookies({ [COOKIE_NAMES.ACCESS_TOKEN]: validJwt });

		const user = await validateSessionFromCookies(cookies, { env: {} }, mockFetch);
		expect(user).toBeNull();
	});

	it('accepts a valid Ed25519-signed JWT with platform_admin: true and maps admin role', async () => {
		const { signJwt, mockFetch } = await createEd25519TestFixture();
		const validJwt = await signJwt({
			iss: 'nexartis',
			aud: 'nexartis',
			jti: 'jti-admin-1',
			sub: 'admin-sub-1',
			email: 'admin@example.com',
			roles: ['user'],
			platform_admin: true,
			iat: now - 10,
			exp: now + 900
		});
		const cookies = makeCookies({ [COOKIE_NAMES.ACCESS_TOKEN]: validJwt });

		const user = await validateSessionFromCookies(cookies, platform, mockFetch);
		expect(user).toEqual({
			isAuthenticated: true,
			id: 'admin-sub-1',
			email: 'admin@example.com',
			roles: ['user', 'admin'],
			platformAdmin: true
		});
	});
});
