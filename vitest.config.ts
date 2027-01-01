import path from 'node:path';
import { cloudflareTest } from '@cloudflare/vitest-plugin';
import { defineConfig } from 'vitest/config';

export default defineConfig({
	plugins: [
		cloudflareTest({
			// Use a test-specific wrangler config that replaces secrets_store_secrets
			// with plain vars. Miniflare merges configs rather than replacing them, so
			// providing overrides in miniflare.bindings can't override SecretsStoreSecret
			// objects from the main wrangler.jsonc.
			wrangler: { configPath: './wrangler.test.jsonc' }
		})
	],
	resolve: {
		alias: {
			$lib: path.resolve(import.meta.dirname, './src/lib')
		}
	},
	test: {
		include: ['tests/**/*.test.ts'],
		globals: true,
		setupFiles: ['./tests/setup.ts'],
		fileParallelism: false,
		maxWorkers: 1,
		isolate: false,
		onUnhandledError(error) {
			// SvelteKit 3.7's render_endpoint wraps handler() in nested async returns
			// inside record_span(), causing workerd to emit a transient unhandledrejection
			// event for SvelteKit control-flow 4xx HttpError throws before SvelteKit's
			// catch block converts them into the expected HTTP 4xx response.
			// All real errors (standard Errors, 5xx HttpErrors, etc.) remain fatal.
			const candidate = error as unknown as {
				constructor?: unknown;
				status?: unknown;
				body?: { status?: unknown; message?: unknown };
			};
			if (
				candidate?.constructor === 'Function<HttpError>' &&
				typeof candidate.status === 'number' &&
				candidate.status >= 400 &&
				candidate.status < 500 &&
				typeof candidate.body?.message === 'string'
			) {
				return false;
			}
		}
	}
});
