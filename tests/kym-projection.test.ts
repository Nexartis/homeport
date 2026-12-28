// SPDX-License-Identifier: Apache-2.0
import { env } from 'cloudflare:test';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import initial from '../drizzle/migrations/0000_initial.sql?raw';
import migration from '../drizzle/migrations/0009_kym_registry_projections.sql?raw';
import { _clearKeyCache } from '../src/lib/crypto/sign-agent';
import { createDbClient } from '../src/lib/db/client';
import { applyProjection } from '../src/lib/server/kym-projection';
import { listAgents, lookupAgent, searchAgents } from '../src/lib/services/registry';

const cardDigest = 'a'.repeat(64);
const ownerDigest = 'b'.repeat(64);
const publish = {
	environment: 'development',
	action: 'publish',
	entityId: 'test:registry/fixture',
	version: '2.0.0',
	ownerDigest,
	cardDigest,
	eventId: 'publish:' + cardDigest
};
const withdraw = { ...publish, action: 'withdraw', eventId: 'withdraw:' + cardDigest };
const agentId = 'kym:test:registry/fixture@2.0.0';
const d1 = env.DB;
const db = createDbClient(d1);
const binding = {
	DB: d1,
	ENVIRONMENT: 'development' as const,
	NANDA_REGISTRY_URL: 'https://nanda-dev.nexartis.com',
	KYM_NANDA_ED25519_PRIVATE_KEY_v1: '',
	NANDA_ED25519_PUBLIC_KEY_v1: ''
};
const project = (event: unknown) => applyProjection(binding, event);
const stored = () => d1.prepare('SELECT * FROM agent_addrs WHERE agent_id=?').bind(agentId).first();
const ledger = () =>
	d1.prepare('SELECT * FROM kym_registry_projections WHERE agent_id=?').bind(agentId).first();
const clear = async () => {
	_clearKeyCache();
	await d1.prepare('DELETE FROM agent_addrs WHERE agent_id=?').bind(agentId).run();
	await d1.prepare('DROP TABLE IF EXISTS kym_registry_projections').run();
};

describe('private KYM service binding', () => {
	beforeEach(async () => {
		await clear();
		const facts = initial
			.split('--> statement-breakpoint')
			.find((sql) => sql.includes('CREATE TABLE `agent_facts`'));
		if (!facts) throw new Error('Missing AgentFacts test schema');
		await d1.prepare(facts.replace('CREATE TABLE', 'CREATE TABLE IF NOT EXISTS')).run();
		for (const query of migration.split('--> statement-breakpoint')) await d1.prepare(query).run();
		const pair = (await crypto.subtle.generateKey('Ed25519', true, [
			'sign',
			'verify'
		])) as CryptoKeyPair;
		binding.KYM_NANDA_ED25519_PRIVATE_KEY_v1 = btoa(
			String.fromCharCode(
				...new Uint8Array(await crypto.subtle.exportKey('pkcs8', pair.privateKey))
			)
		);
		binding.NANDA_ED25519_PUBLIC_KEY_v1 = btoa(
			String.fromCharCode(...new Uint8Array(await crypto.subtle.exportKey('spki', pair.publicKey)))
		);
	});
	afterEach(clear);
	it('acknowledges only the pinned revision, and hides it from every read after withdrawal', async () => {
		const [first, duplicate] = await Promise.all([project(publish), project(publish)]);
		expect(first).toEqual({
			action: 'publish',
			environment: 'development',
			agentId,
			cardDigest,
			eventId: publish.eventId,
			state: 'published'
		});
		expect(duplicate).toEqual(first);
		expect(
			(await searchAgents(db, 'fixture')).filter((row) => row.agent_id === agentId)
		).toHaveLength(1);
		const visible = await lookupAgent(db, agentId);
		expect(visible?.agent_url).toBe(
			'https://dev.knowyourmodel.ai/api/agents/test%3Aregistry%2Ffixture'
		);
		expect(visible?.api_url).toBe(
			'https://dev.knowyourmodel.ai/api/v1/agent-cards/test%3Aregistry%2Ffixture/revisions/2.0.0'
		);
		expect(JSON.stringify(visible)).not.toContain(ownerDigest);
		const before = await stored();
		const receipt = await project(withdraw);
		expect(receipt).toEqual({
			...first,
			action: 'withdraw',
			eventId: withdraw.eventId,
			state: 'withdrawn'
		});
		expect(await project(withdraw)).toEqual(receipt);
		expect(await stored()).toMatchObject({
			signature_hex: before?.signature_hex,
			visibility: 'private'
		});
		expect(await lookupAgent(db, agentId)).toBeNull();
		expect((await listAgents(db)).some((row) => row.agent_id === agentId)).toBe(false);
		expect((await searchAgents(db, 'fixture')).some((row) => row.agent_id === agentId)).toBe(false);
		await expect(project(publish)).rejects.toThrow('conflict');
	});

	it('permits a rebuild only while the exact publication remains active', async () => {
		const receipt = await project(publish);
		const remove = () => d1.prepare('DELETE FROM agent_addrs WHERE agent_id=?').bind(agentId).run();
		await remove();
		expect(await project(publish)).toEqual(receipt);
		await project(withdraw);
		await remove();
		await expect(project(publish)).rejects.toThrow('conflict');
		expect(await stored()).toBeNull();
	});

	it('preserves an earlier withdrawal without invoking signing', async () => {
		const virgin = {
			DB: d1,
			ENVIRONMENT: binding.ENVIRONMENT,
			NANDA_REGISTRY_URL: binding.NANDA_REGISTRY_URL
		};
		const r = await applyProjection(virgin, withdraw);
		expect(r.state).toBe('withdrawn');
		await expect(project(publish)).rejects.toThrow('conflict');
		expect(await stored()).toBeNull();
	});

	it('serializes racing publications and withdrawals to a hidden final state', async () => {
		const [, second] = await Promise.allSettled([project(publish), project(withdraw)]);
		expect(second.status).toBe('fulfilled');
		expect((await ledger())?.withdrawn_at).toEqual(expect.any(Number));
		expect(await lookupAgent(db, agentId)).toBeNull();
	});

	it('never claims a historical registration', async () => {
		await d1
			.prepare(
				"INSERT INTO agent_addrs(agent_id,public_key_hex,signature_hex,signer_id,visibility) VALUES (?,'prior','signature','signer','private')"
			)
			.bind(agentId)
			.run();
		const before = await stored();
		await expect(project(publish)).rejects.toThrow('conflict');
		await expect(project(withdraw)).rejects.toThrow('conflict');
		expect(await ledger()).toBeNull();
		expect(await stored()).toEqual(before);
	});

	it('retains owner, revision, and local visibility decisions', async () => {
		await project(publish);
		const before = await stored();
		const other = 'c'.repeat(64);
		await expect(project({ ...withdraw, ownerDigest: other })).rejects.toThrow('conflict');
		await expect(
			project({ ...withdraw, cardDigest: other, eventId: 'withdraw:' + other })
		).rejects.toThrow('conflict');
		await expect(project({ ...publish, version: '3' })).rejects.toThrow('conflict');
		expect(await stored()).toEqual(before);
		await d1
			.prepare("UPDATE agent_addrs SET visibility='private' WHERE agent_id=?")
			.bind(agentId)
			.run();
		await expect(project(publish)).rejects.toThrow('conflict');
		expect(await lookupAgent(db, agentId)).toBeNull();
	});

	it('rejects invalid event identity, untrusted fields and environment drift before writing', async () => {
		for (const invalid of [
			{ eventId: withdraw.eventId },
			{ action: 'upsert' },
			{ agentUrl: 'https://example.invalid' },
			{ version: '../x' },
			{ entityId: 'a/../b' },
			{ entityId: 'a@v' },
			{ environment: 'production' },
			{ ownerDigest: '' }
		])
			await expect(project({ ...publish, ...invalid })).rejects.toThrow('Invalid');
		await expect(
			applyProjection({ ...binding, NANDA_REGISTRY_URL: 'https://nanda.nexartis.com' }, publish)
		).rejects.toThrow('Invalid');
		expect(await ledger()).toBeNull();
	});

	it.each(['signature_hex', 'signer_id', 'public_key_hex'])(
		'refuses to acknowledge changed %s but permits withdrawal',
		async (field) => {
			await project(publish);
			await d1
				.prepare(`UPDATE agent_addrs SET ${field}='changed' WHERE agent_id=?`)
				.bind(agentId)
				.run();
			const before = await stored();
			await expect(project(publish)).rejects.toThrow('conflict');
			expect(await stored()).toEqual(before);
			const receipt = await applyProjection(
				{
					DB: d1,
					ENVIRONMENT: binding.ENVIRONMENT,
					NANDA_REGISTRY_URL: binding.NANDA_REGISTRY_URL
				},
				withdraw
			);
			expect(receipt.state).toBe('withdrawn');
			expect(await lookupAgent(db, agentId)).toBeNull();
		}
	);

	it('checks the public signing identity before writing any state', async () => {
		const unrelated = (await crypto.subtle.generateKey('Ed25519', true, [
			'sign',
			'verify'
		])) as CryptoKeyPair;
		const wrong = btoa(
			String.fromCharCode(
				...new Uint8Array(await crypto.subtle.exportKey('spki', unrelated.publicKey))
			)
		);
		await expect(
			applyProjection({ ...binding, NANDA_ED25519_PUBLIC_KEY_v1: wrong }, publish)
		).rejects.toThrow('identity mismatch');
		expect(await ledger()).toBeNull();
		expect(await stored()).toBeNull();
	});
});
