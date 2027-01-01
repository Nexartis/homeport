// SPDX-FileCopyrightText: 2026 Nexartis, LLC
// SPDX-License-Identifier: Apache-2.0

import homeport from '../.cloudflare/output/v1/workers/default/bundle/index.js';
import { serveDiscovery } from './discovery.ts';

// Deliberately export fetch only. A discovery deployment must never inherit
// the full node's scheduled handler, jobs, admin UI or payment endpoints.
export default {
	fetch(request, env, ctx) {
		return serveDiscovery(request, env.NANDA_REGISTRY_URL, (read) =>
			homeport.fetch(read, env, ctx)
		);
	}
};
