/**
 * GET /resolve/:agent_id — Lean Index AgentAddr resolution
 * Phase 6 — Agent Bali
 *
 * Returns the signed AgentAddr record for a given agent_id.
 * Reads the current D1 registration without accessing signing keys or populating caches.
 *
 * @swagger
 * /resolve/{agent_id}:
 *   get:
 *     summary: Resolve agent via Lean Index
 *     description: Returns signed AgentAddr record with endpoint URL, trust score, and Ed25519 signature.
 *     tags:
 *       - Resolution
 *     parameters:
 *       - in: path
 *         name: agent_id
 *         required: true
 *         schema:
 *           type: string
 *     responses:
 *       200:
 *         description: Signed AgentAddr
 *       404:
 *         description: Agent not indexed
 */

import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { createDbClient } from '$lib/db/client';
import { LeanIndexService } from '$lib/services/lean-index';
import { getEnv } from '$lib/server/env';

export const GET: RequestHandler = async ({ params, platform }) => {
	const env = getEnv(platform);
	const db = createDbClient(env.DB);
	const agentId = decodeURIComponent(params.agent_id);

	const address = await LeanIndexService.getVisibleAddress(db, agentId);
	const headers = { 'Cache-Control': 'no-store' };
	if (!address) return json({ error: 'Agent not found' }, { status: 404, headers });
	if (address.expires_at !== undefined && address.expires_at <= Math.floor(Date.now() / 1000)) {
		return json({ error: 'Agent revoked or expired' }, { status: 410, headers });
	}

	return json(address, {
		headers: {
			...headers,
			'X-NANDA-Node': 'nexartis',
			'X-NANDA-Cached': 'false'
		}
	});
};
