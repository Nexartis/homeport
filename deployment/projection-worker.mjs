// SPDX-License-Identifier: Apache-2.0
import { WorkerEntrypoint } from 'cloudflare:workers';
import { applyProjection } from '../src/lib/server/kym-projection.ts';

// Separate, private service. Never export this entrypoint from discovery-worker.
export class KymProjection extends WorkerEntrypoint {
	async applyProjection(event) {
		try {
			return await applyProjection(this.env, event);
		} catch {
			throw new Error('Registry did not acknowledge the event');
		}
	}
}

// Mark this as a module Worker without providing a default HTTP surface.
export default {};
