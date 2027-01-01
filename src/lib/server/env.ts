// SPDX-FileCopyrightText: 2026 Nexartis, LLC
// SPDX-License-Identifier: Apache-2.0

import { env as cfEnv, waitUntil as cfWaitUntil } from 'cloudflare:workers';

/**
 * Resolve the Cloudflare Worker environment bindings.
 *
 * `@sveltejs/adapter-cloudflare@10.x` exposes bindings through the
 * `cloudflare:workers` virtual module rather than `event.platform.env`.
 * When unit tests invoke handlers directly with a mock `platform.env`, prefer
 * that explicit test override (including `{}`), and otherwise read from
 * `cloudflare:workers`.
 */
export function getEnv(platform?: { env?: App.Env | Record<string, unknown> }): App.Env {
	if (platform && 'env' in platform && platform.env !== undefined) {
		return platform.env as App.Env;
	}
	return cfEnv;
}

/**
 * Schedule background work with Cloudflare's `waitUntil`.
 * Returns the promise only when neither `platform.context.waitUntil` nor
 * `cloudflare:workers` `waitUntil` can accept it, so callers can await it.
 */
export function scheduleWaitUntil(
	promise: Promise<unknown>,
	platform?: App.Platform
): Promise<unknown> | void {
	if (platform?.context?.waitUntil) {
		platform.context.waitUntil(promise);
		return;
	}
	try {
		cfWaitUntil(promise);
		return;
	} catch {
		return promise;
	}
}
