import { z } from 'zod';
import { createDbClient } from '$lib/db/client';
import { searchDiscoveryAgents } from '$lib/db/repositories/registry';

const rpcId = z.union([z.string().max(256).regex(/\S/), z.int()]);
const searchPart = z.strictObject({
	mediaType: z.literal('application/json'),
	data: z.strictObject({
		operation: z.literal('search_agents'),
		arguments: z.strictObject({ query: z.string().max(256).trim().min(1) })
	})
});
const searchParams = z.strictObject({
	message: z.strictObject({
		role: z.literal('ROLE_USER'),
		messageId: z.string().max(256).regex(/\S/),
		parts: z.tuple([searchPart])
	})
});

/** Public, stateless A2A 1.0 binding. Never forward a rejected part to the action dispatcher. */
export async function handleDiscovery(
	headers: Headers,
	envelope: { jsonrpc?: unknown; id?: unknown; method?: unknown; params?: unknown },
	db: D1Database
): Promise<Response> {
	const parsedId = rpcId.safeParse(envelope.id);
	const id = parsedId.success ? parsedId.data : null;
	const error = (code: number, message: string) =>
		Response.json({ jsonrpc: '2.0', id, error: { code, message } });

	if (envelope.jsonrpc !== '2.0' || id === null || typeof envelope.method !== 'string') {
		return error(-32600, 'Invalid JSON-RPC request');
	}
	if (envelope.method !== 'SendMessage') {
		return error(-32601, 'Unsupported method. Discovery does not create tasks.');
	}
	if (
		headers.get('A2A-Version') !== '1.0' ||
		headers.get('Content-Type')?.split(';')[0].trim().toLowerCase() !== 'application/json'
	) {
		return error(-32600, 'Expected A2A-Version 1.0 and application/json');
	}

	const params = searchParams.safeParse(envelope.params);
	if (!params.success) {
		return error(-32602, 'Expected one search_agents JSON data part with a non-empty query');
	}

	try {
		const { query } = params.data.message.parts[0].data.arguments;
		const data = await searchDiscoveryAgents(createDbClient(db), query);
		const message = {
			role: 'ROLE_AGENT',
			messageId: crypto.randomUUID(),
			contextId: crypto.randomUUID(),
			parts: [{ mediaType: 'application/json', data }]
		};
		return Response.json({ jsonrpc: '2.0', id, result: { message } });
	} catch {
		return error(-32603, 'Registry search failed');
	}
}
