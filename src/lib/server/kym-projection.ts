// SPDX-License-Identifier: Apache-2.0
import { resolveAndSign } from '$lib/crypto/sign-agent';
import { resolvePublicKey } from '$lib/utils/node-secrets';

type Environment = 'development' | 'production';

interface ProjectionEnv {
	ENVIRONMENT: Environment;
	NANDA_REGISTRY_URL: string;
	DB: D1Database;
	NANDA_NODE_CACHE?: KVNamespace;
	KYM_NANDA_ED25519_PRIVATE_KEY_v1?: unknown;
	NANDA_ED25519_PUBLIC_KEY_v1?: string;
}

interface Event {
	action: 'publish' | 'withdraw';
	environment: Environment;
	entityId: string;
	version: string;
	ownerDigest: string;
	cardDigest: string;
	eventId: string;
}

const fields = [
	'action',
	'environment',
	'entityId',
	'version',
	'ownerDigest',
	'cardDigest',
	'eventId'
];
const digest = /^[a-f0-9]{64}$/;

function valid(event: unknown, env: ProjectionEnv): event is Event {
	if (!event || typeof event !== 'object' || Array.isArray(event)) return false;
	const e = event as Record<string, string>;
	if (
		Object.keys(event).length !== fields.length ||
		!fields.every((k) => Object.hasOwn(e, k) && typeof e[k] === 'string')
	)
		return false;
	if (env.ENVIRONMENT !== 'development' && env.ENVIRONMENT !== 'production') return false;
	const registry =
		env.ENVIRONMENT === 'production'
			? 'https://nanda.nexartis.com'
			: 'https://nanda-dev.nexartis.com';
	return (
		env.NANDA_REGISTRY_URL === registry &&
		e.environment === env.ENVIRONMENT &&
		(e.action === 'publish' || e.action === 'withdraw') &&
		/^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,191}$/.test(e.entityId) &&
		e.entityId.split('/').every((s) => s && s !== '.' && s !== '..') &&
		/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/.test(e.version) &&
		digest.test(e.ownerDigest) &&
		digest.test(e.cardDigest) &&
		e.eventId === e.action + ':' + e.cardDigest
	);
}

async function signedAddress(env: ProjectionEnv, id: string) {
	const spki = await resolvePublicKey(env.NANDA_ED25519_PUBLIC_KEY_v1, env, 'v1');
	if (!spki) throw new Error('Registry identity unavailable');
	const key = await crypto.subtle.importKey(
		'spki',
		Uint8Array.from(atob(spki), (c) => c.charCodeAt(0)),
		'Ed25519',
		true,
		['verify']
	);
	const raw = new Uint8Array(await crypto.subtle.exportKey('raw', key));
	const expected = Array.from(raw, (b) => b.toString(16).padStart(2, '0')).join('');
	const result = await resolveAndSign(id, env);
	if (expected !== result.publicKeyHex) throw new Error('Registry identity mismatch');
	return result;
}

// Only a trusted KYM service binding may supply owner identity or approve a
// publication. No HTTP handler, user-controlled URL or federation credentials.
export async function applyProjection(env: ProjectionEnv, input: unknown) {
	if (!valid(input, env)) throw new Error('Invalid registry event');
	const { action, entityId, version, environment, ownerDigest, cardDigest, eventId } = input;
	const agentId = 'kym:' + entityId + '@' + version;
	const db = env.DB;
	const args = [agentId, environment, ownerDigest, cardDigest];
	const own = 'agent_id=?1 AND environment=?2 AND owner_digest=?3 AND card_digest=?4';
	const active =
		'SELECT 1 FROM kym_registry_projections WHERE ' + own + ' AND withdrawn_at IS NULL';
	const origin =
		environment === 'production' ? 'https://knowyourmodel.ai' : 'https://dev.knowyourmodel.ai';
	const url = origin + '/api/agents/' + encodeURIComponent(entityId);
	const apiUrl =
		origin + '/api/v1/agent-cards/' + encodeURIComponent(entityId) + '/revisions/' + version;
	const withdrawing = action === 'withdraw';
	// One D1 transaction orders first claim, state change and acknowledgement.
	// Existing registrations are never adopted, even when their IDs match.
	const statements = [
		db
			.prepare(
				`
        INSERT INTO kym_registry_projections(agent_id,environment,owner_digest,card_digest,withdrawn_at)
        SELECT ?1,?2,?3,?4, CASE WHEN ?5=1 THEN unixepoch() END
        WHERE NOT EXISTS (SELECT 1 FROM agent_addrs WHERE agent_id=?1)
        ON CONFLICT DO NOTHING`
			)
			.bind(...args, withdrawing ? 1 : 0)
	];
	const signature = withdrawing ? null : await signedAddress(env, agentId);
	if (!signature) {
		// Keep a tombstone even if publication has not arrived or the index was lost.
		// Only hide a row we own. Never erase its signature or reuse its ID.
		statements.push(
			db
				.prepare(
					`UPDATE kym_registry_projections SET withdrawn_at=unixepoch()
                WHERE ${own} AND withdrawn_at IS NULL`
				)
				.bind(...args),
			db
				.prepare(
					`UPDATE agent_addrs SET visibility='private',updated_at=unixepoch()
                WHERE agent_id=?1 AND source='kym' AND content_id=?4 AND version=?5 AND agent_url=?6 AND visibility<>'private'
                AND EXISTS (SELECT 1 FROM kym_registry_projections WHERE ${own} AND withdrawn_at IS NOT NULL)`
				)
				.bind(...args, version, url)
		);
	} else {
		const sig = signature;
		// Reindex a missing active row only. Never overwrite an existing visibility
		// decision or make a withdrawn generation visible again.
		statements.push(
			db
				.prepare(
					`
            INSERT INTO agent_addrs(agent_id,source,content_id,version,visibility,status,
                agent_url,api_url,public_key_hex,signature_hex,signer_id)
            SELECT ?1,'kym',?4,?5,'public','alive',?6,?7,?8,?9,?10
            WHERE EXISTS (${active}) ON CONFLICT(agent_id) DO NOTHING`
				)
				.bind(...args, version, url, apiUrl, sig.publicKeyHex, sig.signatureHex, sig.signerId)
		);
	}
	statements.push(
		db
			.prepare(
				`
        SELECT p.withdrawn_at IS NOT NULL AS withdrawn, a.agent_id IS NULL AS missing,
            a.source='kym' AND a.content_id=?4 AND a.version=?5 AND a.agent_url=?6 AS managed,
            a.visibility='private' AS hidden, a.visibility='public' AND a.status='alive' AND a.api_url=?7
                AND a.public_key_hex=?8 AND a.signature_hex=?9 AND a.signer_id=?10 AS visible
        FROM (SELECT * FROM kym_registry_projections WHERE ${own}) p
        LEFT JOIN agent_addrs a ON a.agent_id=p.agent_id`
			)
			.bind(
				...args,
				version,
				url,
				apiUrl,
				signature?.publicKeyHex ?? null,
				signature?.signatureHex ?? null,
				signature?.signerId ?? null
			)
	);
	const results = await db.batch<{
		withdrawn: number;
		missing: number;
		managed: number | null;
		hidden: number | null;
		visible: number | null;
	}>(statements);
	const row = results.at(-1)?.results[0];
	if (
		!row ||
		(withdrawing
			? !(row.withdrawn && (row.missing || (row.managed && row.hidden)))
			: row.withdrawn || !row.managed || !row.visible)
	) {
		throw new Error('Registry projection conflict');
	}
	return {
		action,
		environment,
		agentId,
		cardDigest,
		eventId,
		state: withdrawing ? 'withdrawn' : 'published'
	};
}
