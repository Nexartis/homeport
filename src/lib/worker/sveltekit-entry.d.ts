// SPDX-FileCopyrightText: 2026 Nexartis, LLC
// SPDX-License-Identifier: Apache-2.0

declare const worker: {
	fetch(
		request: Request,
		env: App.Env,
		ctx: ExecutionContext
	): Response | Promise<Response>;
};

export default worker;
