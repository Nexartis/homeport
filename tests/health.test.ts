// SPDX-FileCopyrightText: 2026 Nexartis, LLC
// SPDX-License-Identifier: Apache-2.0

import { describe, it, expect } from 'vitest';
import { env } from 'cloudflare:test';
import { GET } from '../src/routes/health/+server';
import { KV_SECRET_PREFIX } from '../src/lib/utils/resolve-secret';
import { SECRET_KEYS } from '../src/lib/utils/node-secrets';

interface HealthPayload {
	status: 'ok' | 'degraded';
	environment: string;
	agents: number;
	checks: {
		db: 'ok' | 'error';
		r2: 'ok' | 'error';
		kv: 'ok' | 'error';
		secrets: Record<string, string>;
	};
	probe: {
		secrets: 'presence' | 'deep';
	};
}

function makeMockKv(entries: Record<string, string> = {}): KVNamespace {
	const store = new Map(Object.entries(entries));
	return {
		get: async (key: string) => store.get(key) ?? null
	} as unknown as KVNamespace;
}

function makeKvSeededWithRequiredSecrets(extra: Record<string, string> = {}): KVNamespace {
	return makeMockKv({
		[`${KV_SECRET_PREFIX}${SECRET_KEYS.HMAC_SECRET}`]: 'kv-hmac',
		[`${KV_SECRET_PREFIX}${SECRET_KEYS.RADIUS_SECRET}`]: 'kv-radius',
		[`${KV_SECRET_PREFIX}${SECRET_KEYS.ED25519_PRIVATE_KEY_V1}`]: 'kv-ed25519',
		[`${KV_SECRET_PREFIX}${SECRET_KEYS.CRON_AUTH_TOKEN}`]: 'kv-cron',
		[`${KV_SECRET_PREFIX}${SECRET_KEYS.FEDERATION_ADMIN_KEY}`]: 'kv-fed',
		...extra
	});
}

async function callHealth(
	envOverrides: Record<string, unknown>,
	query = ''
): Promise<{ status: number; body: HealthPayload }> {
	const url = new URL(`https://homeport.example.com/health${query}`);
	const event = {
		url,
		platform: {
			env: {
				DB: env.DB,
				KYM_NANDA_EVIDENCE: {},
				NANDA_NODE_CACHE: makeMockKv(),
				ENVIRONMENT: 'production',
				...envOverrides
			}
		}
	};
	const res = await GET(event as unknown as Parameters<typeof GET>[0]);
	const body = (await res.json()) as HealthPayload;
	return { status: res.status, body };
}

describe('GET /health secret checks', () => {
	it('reports KV-backed required secrets as present and unset optional RESEND_API_KEY as optional', async () => {
		const { status, body } = await callHealth({
			NANDA_NODE_CACHE: makeKvSeededWithRequiredSecrets()
		});

		expect(status).toBe(200);
		expect(body.status).toBe('ok');
		expect(body.probe.secrets).toBe('presence');
		expect(body.checks.secrets).toEqual({
			KYM_NANDA_HMAC_SECRET: 'present',
			KYM_NANDA_RADIUS_SECRET: 'present',
			KYM_NANDA_ED25519_PRIVATE_KEY_v1: 'present',
			CRON_AUTH_TOKEN: 'present',
			NANDA_FEDERATION_ADMIN_KEY: 'present',
			RESEND_API_KEY: 'optional'
		});
	});

	it('returns 200 ok on ?probe=secrets when all 5 required secrets are resolved via KV fallback', async () => {
		const { status, body } = await callHealth(
			{ NANDA_NODE_CACHE: makeKvSeededWithRequiredSecrets() },
			'?probe=secrets'
		);

		expect(status).toBe(200);
		expect(body.status).toBe('ok');
		expect(body.probe.secrets).toBe('deep');
		expect(body.checks.secrets).toEqual({
			KYM_NANDA_HMAC_SECRET: 'ok',
			KYM_NANDA_RADIUS_SECRET: 'ok',
			KYM_NANDA_ED25519_PRIVATE_KEY_v1: 'ok',
			CRON_AUTH_TOKEN: 'ok',
			NANDA_FEDERATION_ADMIN_KEY: 'ok',
			RESEND_API_KEY: 'optional'
		});
	});

	it('reports RESEND_API_KEY as ok on ?probe=secrets when set in KV fallback', async () => {
		const { status, body } = await callHealth(
			{
				NANDA_NODE_CACHE: makeKvSeededWithRequiredSecrets({
					[`${KV_SECRET_PREFIX}resend_api_key`]: 're_test_key'
				})
			},
			'?probe=secrets'
		);

		expect(status).toBe(200);
		expect(body.checks.secrets.RESEND_API_KEY).toBe('ok');
	});

	it('returns 503 degraded on ?probe=secrets when a required secret is missing in both env and KV', async () => {
		const { status, body } = await callHealth({ NANDA_NODE_CACHE: makeMockKv() }, '?probe=secrets');

		expect(status).toBe(503);
		expect(body.status).toBe('degraded');
		expect(body.checks.secrets.KYM_NANDA_HMAC_SECRET).toBe('missing');
		expect(body.checks.secrets.RESEND_API_KEY).toBe('optional');
	});

	it('reports probe_failed when a Secrets Store binding throws and no KV fallback exists', async () => {
		const failingBinding = {
			get: async () => {
				throw new Error('Secrets Store unavailable');
			}
		};
		const okBinding = { get: async () => 'secret-val' };

		const { status, body } = await callHealth(
			{
				NANDA_NODE_CACHE: makeMockKv(),
				KYM_NANDA_HMAC_SECRET: failingBinding,
				KYM_NANDA_RADIUS_SECRET: okBinding,
				KYM_NANDA_ED25519_PRIVATE_KEY_v1: okBinding,
				CRON_AUTH_TOKEN: okBinding,
				NANDA_FEDERATION_ADMIN_KEY: okBinding
			},
			'?probe=secrets'
		);

		expect(status).toBe(503);
		expect(body.status).toBe('degraded');
		expect(body.checks.secrets.KYM_NANDA_HMAC_SECRET).toBe('probe_failed');
		expect(body.checks.secrets.KYM_NANDA_RADIUS_SECRET).toBe('ok');
	});

	it('falls through to KV fallback on ?probe=secrets if Secrets Store binding throws', async () => {
		const failingBinding = {
			get: async () => {
				throw new Error('Secrets Store unavailable');
			}
		};

		const { status, body } = await callHealth(
			{
				NANDA_NODE_CACHE: makeKvSeededWithRequiredSecrets(),
				KYM_NANDA_HMAC_SECRET: failingBinding
			},
			'?probe=secrets'
		);

		expect(status).toBe(200);
		expect(body.status).toBe('ok');
		expect(body.checks.secrets.KYM_NANDA_HMAC_SECRET).toBe('ok');
	});
});
