// SPDX-FileCopyrightText: 2026 Nexartis, LLC
// SPDX-License-Identifier: Apache-2.0

// The adapter builds the Worker locally. Environment bindings and routes
// remain in wrangler.jsonc for the selected deployment target.
export default {
	worker: {
		name: 'homeport',
		compatibilityDate: '2026-03-01',
		compatibilityFlags: ['nodejs_compat']
	}
};
