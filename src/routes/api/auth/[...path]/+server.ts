/**
 * ⚠️  CUBESTORE ROUTE FILE — DO NOT MODIFY
 * This file is managed by cubes-driver.js and will be overwritten on every deployment.
 *
 * Auth API Catch-all Handler
 *
 * Exposes Sentinel SDK auth endpoints (start-login, register, poll, claim, logout, etc.)
 * via a single catch-all route at /api/auth/[...path].
 */
import { createAuthHandlers } from '@nexartis/sentinel-sdk/sveltekit/handlers';
import type { RequestHandler } from './$types';
import { getEnv } from '$lib/server/env';

const handlers = createAuthHandlers();

function withWorkerEnv(handler: RequestHandler): RequestHandler {
	return (event) => {
		const resolvedEnv = getEnv(event.platform);
		const effectiveEnv =
			event.locals?.baseUrl && resolvedEnv
				? { ...resolvedEnv, VITE_BASE_URL: event.locals.baseUrl }
				: resolvedEnv;
		return handler({
			...event,
			platform: effectiveEnv ? { ...event.platform, env: effectiveEnv } : event.platform
		});
	};
}

export const GET: RequestHandler = withWorkerEnv(handlers.GET as unknown as RequestHandler);
export const POST: RequestHandler = withWorkerEnv(handlers.POST as unknown as RequestHandler);
