// SPDX-FileCopyrightText: 2026 Nexartis, LLC
// SPDX-License-Identifier: Apache-2.0

import { SELF, env } from 'cloudflare:test';
import { describe, expect, it, vi } from 'vitest';
import { serveDiscovery } from '../deployment/discovery';

const origin = 'https://registry.example.com';

describe('dedicated discovery deployment', () => {
	it('publishes only the interfaces it serves', async () => {
		const forward = vi.fn();
		const response = await serveDiscovery(new Request(origin), origin, forward);
		expect(await response.json()).toEqual({
			mode: 'discovery-only',
			health: '/health',
			list: '/list',
			search: '/search',
			lookup: '/lookup/{id}',
			publicKey: '/.well-known/keys/ed25519-v1'
		});
		expect(forward).not.toHaveBeenCalled();
	});

	it.each([
		'/list',
		'/search?q=demo',
		'/health?probe=secrets',
		'/lookup/agent-1',
		'/.well-known/keys/ed25519-v1'
	])('passes %s to the existing public read handler without session state', async (path) => {
		const req = new Request(origin + path, {
			headers: {
				Cookie: 'session=example',
				Authorization: 'example',
				'CF-Connecting-IP': '192.0.2.8',
				Origin: origin
			}
		});
		const response = await serveDiscovery(req, origin, async (read) => {
			expect(read.url).toBe(req.url);
			expect(read.headers.get('cookie')).toBeNull();
			expect(read.headers.get('authorization')).toBeNull();
			expect(read.headers.get('CF-Connecting-IP')).toBe('192.0.2.8');
			expect(read.headers.get('origin')).toBe(origin);
			return Response.json(
				{ error: 'wait' },
				{ status: 429, headers: { 'Retry-After': '20', 'Set-Cookie': 'example' } }
			);
		});
		expect(response.status).toBe(429);
		expect(response.headers.get('retry-after')).toBe('20');
		expect(response.headers.get('set-cookie')).toBeNull();
		expect(response.headers.get('cache-control')).toBe('no-store');
	});

	it.each([
		'/agents',
		'/api/admin',
		'/register',
		'/agentfacts/example?format=vc',
		'/lookup/x/y',
		'/.well-known/agent-card.json',
		'/a2a',
		'/mcp',
		'/auth/login',
		'/api/cron/probe',
		'/api/payments/verify-np'
	])('does not expose %s', async (path) => {
		const forward = vi.fn();
		expect((await serveDiscovery(new Request(origin + path), origin, forward)).status).toBe(404);
		expect(forward).not.toHaveBeenCalled();
	});

	it.each(['POST', 'PUT', 'PATCH', 'DELETE'])('holds %s even on a public path', async (method) => {
		const forward = vi.fn();
		expect(
			(await serveDiscovery(new Request(origin + '/list', { method }), origin, forward)).status
		).toBe(503);
		expect(forward).not.toHaveBeenCalled();
	});

	it('requires the configured secure origin', async () => {
		const forward = vi.fn();
		for (const host of [undefined, 'https://another.example.com', 'http://registry.example.com']) {
			expect((await serveDiscovery(new Request(origin + '/health'), host, forward)).status).toBe(
				503
			);
		}
		expect(forward).not.toHaveBeenCalled();
	});

	it('handles HEAD and preflight without advertising mutations', async () => {
		for (const method of ['HEAD', 'OPTIONS']) {
			const response = await serveDiscovery(
				new Request(origin + '/health', { method }),
				origin,
				async (read) => {
					expect(read.method).toBe(method);
					return new Response(null, {
						status: 204,
						headers: { 'Access-Control-Allow-Methods': 'POST, GET, DELETE' }
					});
				}
			);
			expect(response.status).toBe(204);
			expect(response.body).toBeNull();
			expect(response.headers.get('access-control-allow-methods')).toBe('GET, HEAD, OPTIONS');
		}
	});

	it('counts discoverable agents only in public health', async () => {
		const read = async () => {
			const response = await serveDiscovery(new Request(origin + '/health'), origin, (read) =>
				SELF.fetch(read)
			);
			expect(response.status).toBe(200);
			return ((await response.json()) as { agents: number }).agents;
		};
		const before = await read();
		const ids = ['private', 'unlisted', 'public', 'for_hire'];
		try {
			await env.DB.batch(
				ids.map((v) =>
					env.DB.prepare(
						'INSERT INTO agent_addrs(agent_id,public_key_hex,signature_hex,signer_id,visibility) VALUES (?,?,?,?,?)'
					).bind('reader-test-' + v, 'fixture', 'fixture', 'fixture', v)
				)
			);
			expect(await read()).toBe(before + 2);
		} finally {
			await env.DB.batch(
				ids.map((v) =>
					env.DB.prepare('DELETE FROM agent_addrs WHERE agent_id=?').bind('reader-test-' + v)
				)
			);
		}
	});
});
