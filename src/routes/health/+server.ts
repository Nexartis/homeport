/**
 * GET /health — Infrastructure health check
 *
 * @swagger
 * /health:
 *   get:
 *     summary: Health check
 *     description: >
 *       Checks D1 database, R2 storage, and KV cache. Returns 503 if any check fails.
 *       Pass `?probe=secrets` to additionally probe each declared secrets_store_secrets
 *       binding via `.get()` and report per-binding status (machine-readable, consumable
 *       by the tenant deploy-worker.yml post-provision assertions).
 *     tags:
 *       - System
 *     parameters:
 *       - in: query
 *         name: probe
 *         schema: { type: string, enum: [secrets] }
 *         description: When set to `secrets`, deep-probes each Secrets Store binding.
 *     responses:
 *       200:
 *         description: All systems operational
 *       503:
 *         description: One or more systems degraded
 */
import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { createDbClient } from '$lib/db/client';
import { agentAddrs } from '$lib/db/schema';
import { createLogger } from '$lib/utils/logger';
import { KV_SECRET_PREFIX } from '$lib/utils/resolve-secret';
import { SECRET_KEYS } from '$lib/utils/node-secrets';
import { inArray, sql } from 'drizzle-orm';
import { DISCOVERABLE_VISIBILITIES } from '$lib/types/agent-visibility';
import { getEnv } from '$lib/server/env';

const log = createLogger(undefined, 'health');

// Declared secrets_store_secrets bindings (mirrors cube.jsonc L113–144).
// Update here when cube.jsonc changes. Keep this list narrow to the names that
// MUST exist for a Pegasus-healthy deploy; optional bindings go in OPTIONAL_SECRET_BINDINGS.
const REQUIRED_SECRET_BINDINGS = [
	'KYM_NANDA_HMAC_SECRET',
	'KYM_NANDA_RADIUS_SECRET',
	'KYM_NANDA_ED25519_PRIVATE_KEY_v1',
	'CRON_AUTH_TOKEN',
	'NANDA_FEDERATION_ADMIN_KEY'
] as const;

// KYM_NANDA_ED25519_PRIVATE_KEY_v2 is an unprovisioned rotation slot — will
// be re-added to this list when the rotation is scheduled (requires matching
// public key in NANDA_ED25519_PUBLIC_KEY_v2 + /.well-known/keys/ed25519-v2).
const OPTIONAL_SECRET_BINDINGS = ['RESEND_API_KEY'] as const;

type SecretBindingName =
	| (typeof REQUIRED_SECRET_BINDINGS)[number]
	| (typeof OPTIONAL_SECRET_BINDINGS)[number];

// Maps each declared secret binding to its Path-2 KV fallback key under
// `__node_secrets:` (see src/lib/utils/node-secrets.ts & src/lib/email/resend.ts).
const SECRET_KV_KEYS: Record<SecretBindingName, string> = {
	KYM_NANDA_HMAC_SECRET: SECRET_KEYS.HMAC_SECRET,
	KYM_NANDA_RADIUS_SECRET: SECRET_KEYS.RADIUS_SECRET,
	KYM_NANDA_ED25519_PRIVATE_KEY_v1: SECRET_KEYS.ED25519_PRIVATE_KEY_V1,
	CRON_AUTH_TOKEN: SECRET_KEYS.CRON_AUTH_TOKEN,
	NANDA_FEDERATION_ADMIN_KEY: SECRET_KEYS.FEDERATION_ADMIN_KEY,
	RESEND_API_KEY: 'resend_api_key'
};

const OPTIONAL_SECRET_SET: ReadonlySet<string> = new Set(OPTIONAL_SECRET_BINDINGS);

type SecretStatus = 'ok' | 'missing' | 'probe_failed' | 'present' | 'optional';

const SECRET_PROBE_TIMEOUT_MS = 2000;

async function hasKvSecret(kv: KVNamespace | undefined, kvKey: string): Promise<boolean> {
	if (!kv) return false;
	const value = await kv.get(`${KV_SECRET_PREFIX}${kvKey}`);
	return typeof value === 'string' && value.length > 0;
}

/**
 * Classify a secret's presence across both provisioning paths without calling
 * Secrets Store `.get()`:
 *   1. Env / Secrets Store binding present -> 'present'
 *   2. Path-2 KV fallback (`__node_secrets:<key>`) present -> 'present'
 *   3. Otherwise -> 'optional' (for OPTIONAL_SECRET_BINDINGS) or 'missing'
 */
async function classifySecretBinding(
	binding: unknown,
	kv: KVNamespace | undefined,
	kvKey: string,
	isOptional: boolean
): Promise<'present' | 'missing' | 'optional'> {
	if (typeof binding === 'string' && binding.length > 0) return 'present';
	if (typeof binding === 'object' && binding !== null && 'get' in binding) return 'present';
	try {
		if (await hasKvSecret(kv, kvKey)) return 'present';
	} catch {
		// Fall through to missing/optional in presence mode
	}
	return isOptional ? 'optional' : 'missing';
}

/**
 * Deep-probe a secret across Secrets Store (via `.get()` with a 2s timeout) and
 * the Path-2 KV fallback (`__node_secrets:<key>`), matching `resolveSecret()`.
 */
async function probeSecretBinding(
	binding: unknown,
	kv: KVNamespace | undefined,
	kvKey: string,
	isOptional: boolean
): Promise<SecretStatus> {
	if (typeof binding === 'string' && binding.length > 0) return 'ok';

	let bindingFailed = false;
	if (typeof binding === 'object' && binding !== null && 'get' in binding) {
		let timer: ReturnType<typeof setTimeout> | undefined;
		try {
			const value = await Promise.race([
				(binding as { get: () => Promise<string> }).get(),
				new Promise<never>((_, reject) => {
					timer = setTimeout(() => reject(new Error('probe_timeout')), SECRET_PROBE_TIMEOUT_MS);
				})
			]);
			if (value && value.length > 0) return 'ok';
		} catch {
			bindingFailed = true;
		} finally {
			if (timer !== undefined) clearTimeout(timer);
		}
	}

	// Fall through to KV fallback (matches resolveSecret() semantics)
	try {
		if (await hasKvSecret(kv, kvKey)) return 'ok';
	} catch {
		return 'probe_failed';
	}

	if (bindingFailed) return 'probe_failed';
	return isOptional ? 'optional' : 'missing';
}

export const GET: RequestHandler = async ({ platform, url }) => {
	const env = getEnv(platform);
	const deepProbe = url.searchParams.get('probe') === 'secrets';

	// --- DB connectivity check + agent count ---
	let db: 'ok' | 'error' = 'error';
	let agentCount = 0;
	try {
		const dbClient = createDbClient(env.DB);
		// A public health check must not count private or unlisted registrations.
		const [row] = await dbClient
			.select({ cnt: sql<number>`COUNT(*)` })
			.from(agentAddrs)
			.where(inArray(agentAddrs.visibility, [...DISCOVERABLE_VISIBILITIES]));
		agentCount = row?.cnt ?? 0;
		db = 'ok';
	} catch (err) {
		log.error('GET', 'DB connectivity check failed', {
			error: err instanceof Error ? err.message : String(err)
		});
		db = 'error';
	}

	// --- R2 binding-presence check (verifies binding exists, not bucket reachability) ---
	const r2: 'ok' | 'error' = env.KYM_NANDA_EVIDENCE ? 'ok' : 'error';

	// --- KV binding-presence check (verifies binding exists, not namespace reachability) ---
	const kv: 'ok' | 'error' = env.NANDA_NODE_CACHE ? 'ok' : 'error';

	// --- Secrets bindings (per-binding report, presence by default; deep probe when requested) ---
	const envRec = env as unknown as Record<string, unknown>;
	const secrets: Record<string, SecretStatus> = {};
	const allBindings: readonly SecretBindingName[] = [
		...REQUIRED_SECRET_BINDINGS,
		...OPTIONAL_SECRET_BINDINGS
	];
	await Promise.all(
		allBindings.map(async (name) => {
			const isOptional = OPTIONAL_SECRET_SET.has(name);
			const kvKey = SECRET_KV_KEYS[name];
			secrets[name] = deepProbe
				? await probeSecretBinding(envRec[name], env.NANDA_NODE_CACHE, kvKey, isOptional)
				: await classifySecretBinding(envRec[name], env.NANDA_NODE_CACHE, kvKey, isOptional);
		})
	);
	// Only fold secrets into overall status when the caller explicitly asked for a
	// deep probe (?probe=secrets). Presence-only reporting is advisory so default
	// /health stays permissive for test runners and miniflare where bindings
	// aren't provisioned. Deploy-worker.yml should call /health?probe=secrets
	// for a 503-on-missing assertion.
	const requiredSecretsOk =
		!deepProbe || REQUIRED_SECRET_BINDINGS.every((name) => secrets[name] === 'ok');

	const overallStatus =
		db === 'ok' && r2 === 'ok' && kv === 'ok' && requiredSecretsOk ? 'ok' : 'degraded';

	const httpStatus = overallStatus === 'ok' ? 200 : 503;

	return json(
		{
			status: overallStatus,
			timestamp: new Date().toISOString(),
			environment: env.ENVIRONMENT,
			agents: agentCount,
			checks: {
				db,
				r2,
				kv,
				secrets
			},
			probe: {
				secrets: deepProbe ? 'deep' : 'presence'
			}
		},
		{ status: httpStatus }
	);
};
