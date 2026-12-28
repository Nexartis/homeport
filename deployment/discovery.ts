// SPDX-FileCopyrightText: 2026 Nexartis, LLC
// SPDX-License-Identifier: Apache-2.0

const METHODS = 'GET, HEAD, OPTIONS';
const PUBLIC_READS = new Set(['/health', '/list', '/search', '/.well-known/keys/ed25519-v1']);

function reply(body: object, status: number, head: boolean) {
	return new Response(head ? null : JSON.stringify(body), {
		status,
		headers: {
			'Content-Type': 'application/json',
			'Cache-Control': 'no-store',
			'X-Content-Type-Options': 'nosniff'
		}
	});
}

/** Delegate only public, read-only discovery to the normal Homeport handlers. */
export async function serveDiscovery(
	request: Request,
	registryUrl: string | undefined,
	forward: (request: Request) => Promise<Response>
): Promise<Response> {
	const url = new URL(request.url);
	const head = request.method === 'HEAD';
	if (!registryUrl || url.origin !== registryUrl || url.protocol !== 'https:') {
		return reply({ error: 'Registry origin unavailable' }, 503, head);
	}
	const read = request.method === 'GET' || head;
	if (!read && request.method !== 'OPTIONS') {
		return reply({ error: 'This registry is read-only' }, 503, false);
	}
	if (url.pathname === '/' && read) {
		return reply(
			{
				mode: 'discovery-only',
				health: '/health',
				list: '/list',
				search: '/search',
				lookup: '/lookup/{id}',
				publicKey: '/.well-known/keys/ed25519-v1'
			},
			200,
			head
		);
	}
	if (!PUBLIC_READS.has(url.pathname) && !/^\/lookup\/[^/]+$/.test(url.pathname)) {
		return reply({ error: 'Not found' }, 404, head);
	}

	// This endpoint has no authenticated operations. Do not refresh sessions
	// or meter account keys on an anonymous discovery request.
	const headers = new Headers({ Accept: 'application/json' });
	for (const name of ['Origin', 'CF-Connecting-IP']) {
		const value = request.headers.get(name);
		if (value) headers.set(name, value);
	}
	const response = await forward(new Request(url.href, { method: request.method, headers }));
	const outgoing = new Headers(response.headers);
	outgoing.delete('Set-Cookie');
	outgoing.set('Cache-Control', 'no-store');
	outgoing.set('Access-Control-Allow-Methods', METHODS);
	outgoing.set('Access-Control-Allow-Headers', 'Accept');
	return new Response(head ? null : response.body, { status: response.status, headers: outgoing });
}
