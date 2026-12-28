import { env, SELF } from 'cloudflare:test';
import { beforeAll, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { createDbClient } from '$lib/db/client';
import { agentAddrs, agentFacts } from '$lib/db/schema';
import { execExportAgent, execGetAgentFacts } from '$lib/mcp/executors';
import { LeanIndexService } from '$lib/services/lean-index';
import baseline from '../drizzle/migrations/0000_initial.sql?raw';

const db = createDbClient(env.DB);
const index = new LeanIndexService(db, env.NANDA_NODE_CACHE);
const statuses = ['public', 'for_hire', 'unlisted', 'private', 'unknown'];

async function seed(id: string, visibility: string) {
	await db.insert(agentAddrs).values({
		agentId: id,
		agentUrl: `https://${id}.example.com`,
		signatureHex: `signature-${id}`,
		publicKeyHex: `public-key-${id}`,
		signerId: `signer-${id}`,
		visibility
	});
	await db.insert(agentFacts).values({
		agentId: id,
		factsJson: JSON.stringify({ agent_name: id }),
		vcJson: JSON.stringify({ subject: id }),
		vcExpiresAt: Math.floor(Date.now() / 1000) + 3600
	});
}

beforeAll(async () => {
	// tests/setup.ts provides agent_addrs. Use the actual baseline for related tables.
	const tables = [
		'agent_facts',
		'certificates',
		'reputation_snapshots',
		'probe_runs',
		'resolution_log'
	];
	const statements = baseline.split('--> statement-breakpoint').map((sql) => sql.trim());
	for (const table of tables) {
		const sql = statements.find((stmt) => stmt.startsWith(`CREATE TABLE \`${table}\``));
		if (!sql) throw new Error(`Missing table ${table}`);
		await env.DB.prepare(sql.replace('CREATE TABLE', 'CREATE TABLE IF NOT EXISTS')).run();
	}
	for (const status of statuses) await seed(`matrix-${status}`, status);
});

function read(path: string) {
	return SELF.fetch(`https://fake.host${path}`, {
		headers: { Accept: path.startsWith('/agents') ? 'text/html' : 'application/json' }
	});
}

describe('Public registration visibility', () => {
	it.each(['/agents', '/agents?q=matrix-', '/search?q=matrix-', '/list'])(
		'lists only discoverable registrations on %s',
		async (path) => {
			const res = await read(path);
			expect(res.status).toBe(200);
			const text = await res.text();
			expect(text).toContain('matrix-public');
			expect(text).toContain('matrix-for_hire');
			expect(text).not.toMatch(/matrix-(private|unlisted|unknown)/);
		}
	);

	it.each(statuses)('applies exact-ID policy to %s registrations', async (visibility) => {
		const id = `matrix-${visibility}`;
		const hidden = visibility === 'private' || visibility === 'unknown';
		const expected = hidden ? 404 : 200;
		for (const path of [
			`/lookup/${id}`,
			`/agents/${id}`,
			`/agentfacts/${id}`,
			`/agentfacts/${id}?format=vc`
		]) {
			const res = await read(path);
			expect(res.status, path).toBe(expected);
			if (!hidden) expect(await res.text()).toContain(id);
		}
		const address = await read(`/resolve/${id}`);
		expect(address.status).toBe(expected);
		expect(address.headers.get('cache-control')).toContain('no-store');
		if (!hidden) {
			expect(await address.json()).toMatchObject({
				agent_id: id,
				public_key_hex: `public-key-${id}`,
				signature_hex: `signature-${id}`,
				signer_id: `signer-${id}`
			});
		}
		const adaptive = await SELF.fetch('https://fake.host/resolve', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ agent_id: id })
		});
		expect(adaptive.status).toBe(expected);
		const facts = await execGetAgentFacts(db, { agent_id: id });
		const exported = await execExportAgent(db, { agent_id: id, target_protocol: 'a2a' });
		expect('error' in facts).toBe(hidden);
		expect('error' in exported).toBe(hidden);
	});

	it('rechecks the stored identity and visibility despite a warm address cache', async () => {
		const id = 'cache-reclassification';
		await seed(id, 'public');
		const where = eq(agentAddrs.agentId, id);
		await index.resolve(id);
		expect((await index.resolve(id))?.cached).toBe(true);

		await db.update(agentAddrs).set({ signerId: 'current-signer' }).where(where);
		expect(await (await read(`/resolve/${id}`)).json()).toMatchObject({
			signer_id: 'current-signer'
		});
		expect(await index.resolve(id)).toMatchObject({
			cached: false,
			agent_addr: { signer_id: 'current-signer' }
		});

		await db.update(agentAddrs).set({ visibility: 'private' }).where(where);
		expect(await index.resolve(id)).toBeNull();
		expect((await read(`/resolve/${id}`)).status).toBe(404);
		await db.update(agentAddrs).set({ expiresAt: 1 }).where(where);
		expect((await read(`/resolve/${id}`)).status).toBe(404);
		await db.update(agentAddrs).set({ visibility: 'unlisted' }).where(where);
		expect((await read(`/resolve/${id}`)).status).toBe(410);
	});
});
