// SPDX-FileCopyrightText: 2026 Nexartis, LLC
// SPDX-License-Identifier: Apache-2.0

declare global {
	// Augment @cloudflare/workers-types' global Env interface used by `cloudflare:workers`.
	// eslint-disable-next-line @typescript-eslint/no-empty-object-type
	interface Env extends App.Env {}

	namespace Cloudflare {
		// eslint-disable-next-line @typescript-eslint/no-empty-object-type
		interface Env extends App.Env {}
	}
}

export {};
