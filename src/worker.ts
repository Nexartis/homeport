// SPDX-FileCopyrightText: 2026 Nexartis, LLC
// SPDX-License-Identifier: Apache-2.0

import { installCacheShim } from './lib/worker/cache-shim';
import sveltekitWorker from './lib/worker/sveltekit-entry.js';

interface ScheduledTask {
	name: string;
	path: string;
}

const SCHEDULED_TASKS: readonly ScheduledTask[] = [
	// Hourly tasks (0 * * * *)
	{ name: 'sweep-intents', path: '/api/cron/sweep-intents' },
	{ name: 'probe-scheduler', path: '/api/cron/probe-scheduler' },
	// Phase 4: Sweep deprecated agents past sunset date -> tombstone
	{ name: 'sweep-sunset', path: '/api/cron/sweep-sunset' },
	// Daily tasks — compliance scan (runs every trigger, scanner is idempotent)
	{ name: 'compliance-scan', path: '/api/compliance/scan' },
	// Phase 6: Federation v2 gossip push + tombstone GC
	{ name: 'gossip-push', path: '/api/cron/gossip-push' }
];

async function resolveCronToken(env: App.Env): Promise<string | null> {
	let cronToken: string | null | undefined =
		typeof env.CRON_AUTH_TOKEN === 'object' && env.CRON_AUTH_TOKEN
			? await env.CRON_AUTH_TOKEN.get()
			: env.CRON_AUTH_TOKEN;

	// KV fallback for Pegasus deployments
	if (!cronToken && env.NANDA_NODE_CACHE) {
		cronToken = await env.NANDA_NODE_CACHE.get('__node_secrets:cron_auth_token');
	}

	return cronToken || null;
}

export default {
	async fetch(request: Request, env: App.Env, ctx: ExecutionContext): Promise<Response> {
		installCacheShim(env);
		return sveltekitWorker.fetch(request, env, ctx);
	},

	async scheduled(
		_controller: ScheduledController,
		env: App.Env,
		ctx: ExecutionContext
	): Promise<void> {
		installCacheShim(env);

		const baseUrl = env.VITE_BASE_URL?.replace(/\/+$/, '');
		let cronToken: string | null;
		try {
			cronToken = await resolveCronToken(env);
		} catch (err) {
			console.error(
				'[Cron] Failed to resolve CRON_AUTH_TOKEN:',
				err instanceof Error ? err.message : String(err)
			);
			return;
		}

		if (!baseUrl) {
			console.error('[Cron] VITE_BASE_URL not configured — skipping scheduled tasks');
			return;
		}

		if (!cronToken) {
			console.error('[Cron] CRON_AUTH_TOKEN not configured — skipping scheduled tasks');
			return;
		}

		const headers = {
			'Content-Type': 'application/json',
			'X-Cron-Auth': cronToken
		};

		console.log(`[scheduled] cron triggered (env=${env.ENVIRONMENT || 'unknown'})`);

		for (const task of SCHEDULED_TASKS) {
			try {
				const response = await sveltekitWorker.fetch(
					new Request(`${baseUrl}${task.path}`, { method: 'POST', headers }),
					env,
					ctx
				);
				const data = await response.json();
				console.log(`[Cron] ${task.name}:`, JSON.stringify(data));
			} catch (err) {
				console.error(
					`[Cron] ${task.name} failed:`,
					err instanceof Error ? err.message : String(err)
				);
			}
		}
	}
};
