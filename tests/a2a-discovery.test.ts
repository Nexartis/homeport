import { HomeportClient, SDK_VERSION } from '@nexartis/homeport-sdk';
import { env, SELF } from 'cloudflare:test';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

const origin = 'https://discovery.example.test';
const endpoint = `${origin}/a2a`;
const headers = {
	Origin: origin,
	'Content-Type': 'application/json',
	'A2A-Version': '1.0',
	'CF-Connecting-IP': '192.0.2.72'
};
const part = {
	mediaType: 'application/json',
	data: { operation: 'search_agents', arguments: { query: 'a2a-fixture' } }
};
const message = { role: 'ROLE_USER', messageId: 'request-message', parts: [part] };
const request = { jsonrpc: '2.0', id: 0, method: 'SendMessage', params: { message } };

function post(body: unknown, requestHeaders: Record<string, string> = headers) {
	return SELF.fetch(endpoint, {
		method: 'POST',
		headers: requestHeaders,
		body: JSON.stringify(body)
	});
}

const fixtures = [
	['a2a-fixture-1', 'public', 'alive'],
	['a2a-fixture-2', 'for_hire', 'alive'],
	['a2a-fixture-3', 'unlisted', 'alive'],
	['a2a-fixture-4', 'private', 'alive'],
	['a2a-fixture-5', 'public', 'dead'],
	...Array.from({ length: 11 }, (_, i) => [`a2a-limit-${10 + i}`, 'public', 'alive'])
];

beforeAll(async () => {
	await env.DB.batch(
		fixtures.map(([id, visibility, status]) =>
			env.DB.prepare(
				`INSERT INTO agent_addrs
				 (agent_id, visibility, status, public_key_hex, signature_hex, signer_id,
				  private_url, tags, capabilities, mcp_metadata)
				 VALUES (?, ?, ?, 'fixture', 'fixture', 'fixture', 'https://a2a-hidden.example.test',
				 '["a2a-tag"]', '["a2a-capability"]', '{"endpoint":"a2a-hidden"}')`
			).bind(id, visibility, status)
		)
	);
});

afterAll(async () => {
	await env.DB.batch(
		fixtures.map(([id]) => env.DB.prepare('DELETE FROM agent_addrs WHERE agent_id = ?').bind(id))
	);
});

afterEach(() => {
	vi.unstubAllGlobals();
});

describe('Homeport SDK against the built Worker', () => {
	function peer() {
		// Route the real SDK's network calls to Miniflare. Both card and RPC
		// responses come from the Worker and its local D1, with no external I/O.
		const transport = vi.fn((url: string, init: RequestInit) => {
			if (url !== endpoint && url !== `${origin}/.well-known/agent-card.json`) {
				throw new Error('Unexpected peer URL');
			}
			const localHeaders = new Headers(init.headers);
			localHeaders.set('CF-Connecting-IP', headers['CF-Connecting-IP']);
			return SELF.fetch(url, { method: init.method, body: init.body, headers: localHeaders });
		});
		vi.stubGlobal('fetch', transport);
		const client = new HomeportClient({ baseUrl: origin });
		return { client, transport };
	}

	it('accepts the serving origin card and projects only discoverable IDs and names', async () => {
		expect(SDK_VERSION).toBe('1.4.0');
		const { client, transport } = peer();
		expect(await client.federation.searchAgents(endpoint, ' A2A-Fixture ')).toEqual({
			results: [
				{ id: 'a2a-fixture-1', name: 'a2a-fixture-1' },
				{ id: 'a2a-fixture-2', name: 'a2a-fixture-2' }
			],
			total: 2,
			limit: 10
		});
		expect(transport.mock.calls.map(([url]) => url)).toEqual([
			`${origin}/.well-known/agent-card.json`,
			endpoint
		]);
	});

	it('advertises only the implemented transport at the serving origin', async () => {
		const response = await SELF.fetch(`${origin}/.well-known/agent-card.json`);
		expect(await response.json()).toMatchObject({
			supportedInterfaces: [{ url: endpoint, protocolBinding: 'JSONRPC', protocolVersion: '1.0' }]
		});
	});

	it('searches decoded string elements once and skips malformed or non-array fields', async () => {
		const { client } = peer();
		const insert = env.DB.prepare(
			`INSERT INTO agent_addrs (agent_id, public_key_hex, signature_hex, signer_id, tags, capabilities)
			VALUES (?, 'fixture', 'fixture', 'fixture', ?, ?)`
		);
		const ids = ['a2a-decoded', 'a2a-legacy', 'a2a-empty'];
		const term = 'say"hello';
		await env.DB.batch([
			insert.bind(ids[0], JSON.stringify([term, term]), JSON.stringify(['caps"only'])),
			insert.bind(ids[1], 'invalid-legacy', JSON.stringify({ label: 'private-field' })),
			insert.bind(ids[2], '[]', JSON.stringify([{ label: 'private-field' }]))
		]);
		try {
			for (const query of [term, 'caps"only']) {
				expect(await client.federation.searchAgents(endpoint, query)).toEqual({
					results: [{ id: ids[0], name: ids[0] }],
					total: 1,
					limit: 10
				});
			}
			for (const query of ['[]', 'invalid-legacy', 'private-field']) {
				expect(await client.federation.searchAgents(endpoint, query)).toMatchObject({
					total: 0,
					results: []
				});
			}
		} finally {
			await env.DB.batch(
				ids.map((id) => env.DB.prepare('DELETE FROM agent_addrs WHERE agent_id = ?').bind(id))
			);
		}
	});

	it('reports the full total, literal search and successful zero hits separately', async () => {
		const { client } = peer();
		for (const query of ['a2a-tag', 'a2a-capability']) {
			const page = await client.federation.searchAgents(endpoint, query);
			expect(page).toMatchObject({ total: 13, limit: 10 });
			expect(page.results).toHaveLength(10);
		}
		for (const query of ['a2a-hidden', 'a2a-fixture-%']) {
			expect(await client.federation.searchAgents(endpoint, query)).toEqual({
				results: [],
				total: 0,
				limit: 10
			});
		}
	});

	it('surfaces invalid arguments as an RPC error and refuses text discovery on the card', async () => {
		const { client } = peer();
		await expect(client.federation.searchAgents(endpoint, 'x'.repeat(257))).rejects.toMatchObject({
			reason: 'rpc',
			rpcCode: -32602
		});
		await expect(
			client.federation.sendMessage({ endpoint, skill: 'agent-discovery', text: 'hello' })
		).rejects.toMatchObject({ reason: 'not-callable' });
	});

	it('reports a registry failure instead of publishing an invalid ID or returning zero hits', async () => {
		const { client } = peer();
		const invalidId = '  \t ';
		await env.DB.prepare(
			`INSERT INTO agent_addrs
			 (agent_id, public_key_hex, signature_hex, signer_id, tags)
			 VALUES (?, 'fixture', 'fixture', 'fixture', '["a2a-invalid-id"]')`
		)
			.bind(invalidId)
			.run();
		try {
			await expect(
				client.federation.searchAgents(endpoint, 'a2a-invalid-id')
			).rejects.toMatchObject({
				reason: 'rpc',
				rpcCode: -32603
			});
		} finally {
			await env.DB.prepare('DELETE FROM agent_addrs WHERE agent_id = ?').bind(invalidId).run();
		}
	});
});

describe('A2A discovery boundary', () => {
	it('allows the version header on the discovery endpoint', async () => {
		const response = await SELF.fetch(endpoint, { method: 'OPTIONS' });
		expect(response.headers.get('Access-Control-Allow-Headers')).toContain('A2A-Version');
	});

	it('echoes numeric zero without generating a task', async () => {
		const body = await (await post(request)).json();
		expect(body).toMatchObject({
			jsonrpc: '2.0',
			id: 0,
			result: { message: { role: 'ROLE_AGENT', contextId: expect.any(String) } }
		});
		expect(body).not.toHaveProperty('result.task');
	});

	it.each(['GetTask', 'CancelTask', 'SendStreamingMessage', 'tasks/get', 'tasks/cancel'])(
		'rejects %s before action dispatch',
		async (method) => {
			const response = await post({ ...request, method, params: { id: 'unsupported' } });
			expect(response.status).toBe(200);
			expect(await response.json()).toEqual({
				jsonrpc: '2.0',
				id: 0,
				error: { code: -32601, message: expect.any(String) }
			});
		}
	);

	it('requires the version, JSON transport and a valid request ID', async () => {
		for (const badHeaders of [
			{ ...headers, 'A2A-Version': '0.3' },
			{ ...headers, 'Content-Type': 'text/plain' }
		]) {
			expect(await (await post(request, badHeaders)).json()).toMatchObject({
				id: 0,
				error: { code: -32600 }
			});
		}
		expect(await (await post({ ...request, id: {} })).json()).toMatchObject({
			id: null,
			error: { code: -32600 }
		});
	});

	const text = JSON.stringify({ action: 'delegation.check', delegationId: 'fixture' });
	it.each([
		{ ...message, role: 'ROLE_AGENT' },
		{ ...message, messageId: ' ' },
		{ ...message, parts: [part, part] },
		{ ...message, parts: [{ text }] },
		{ ...message, parts: [{ ...part, text }] },
		{ ...message, parts: [{ ...part, mediaType: 'text/plain' }] },
		{ ...message, parts: [{ ...part, data: { ...part.data, operation: 'delegation.grant' } }] },
		{ ...message, parts: [{ ...part, data: { ...part.data, arguments: { query: '  ' } } }] }
	])('rejects invalid or mixed structured messages %#', async (invalid) => {
		const response = await post({ ...request, params: { message: invalid } });
		expect(await response.json()).toMatchObject({ id: 0, error: { code: -32602 } });
	});

	it('preserves authentication for custom text actions', async () => {
		const response = await post({
			...request,
			method: 'message/send',
			params: { message: { role: 'user', parts: [{ text }] } }
		});
		expect(response.status).toBe(400);
		expect(await response.json()).toMatchObject({ id: 0, error: { code: -32001 } });
	});
});
