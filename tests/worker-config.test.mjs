import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, access } from 'node:fs/promises';
import { constants } from 'node:fs';
import { isAssistantCommand } from '../src/assistant.ts';

test('assistant command parsing recognizes only explicit commands', () => {
	assert.equal(isAssistantCommand('/new demo'), true);
	assert.equal(isAssistantCommand('/sessions'), true);
	assert.equal(isAssistantCommand('/use ses_1'), true);
	assert.equal(isAssistantCommand('/status@my_bot'), true);
	assert.equal(isAssistantCommand('/cancel'), true);
	assert.equal(isAssistantCommand('/assistant_off'), true);
	assert.equal(isAssistantCommand('/newsletter hello'), false);
	assert.equal(isAssistantCommand('ordinary text'), false);
	assert.equal(isAssistantCommand('/newish'), false);
});

test('bridge systemd unit keeps credentials in a user-owned environment file outside source and Nix store', async () => {
	const unit = await readFile(new URL('../deploy/personal-assistant-bridge.service', import.meta.url), 'utf8');
	assert.match(unit, /EnvironmentFile=%h\/\.config\/personal-assistant-bridge\/bridge\.env/);
	assert.match(unit, /ExecStart=.*bridge\/run\.mjs/);
	assert.match(unit, /Restart=on-failure/);
	assert.match(unit, /WantedBy=default\.target/);
	assert.match(unit, /ProtectHome=read-only/);
	assert.doesNotMatch(unit, /ProtectHome=read-write/);
	assert.doesNotMatch(unit, /BRIDGE_TOKEN\s*=/);
	assert.doesNotMatch(unit, /password/i);
	const match = unit.match(/^ExecStart=(\S+)\s/m);
	assert.ok(match, 'ExecStart binary should be present');
	await access(match[1], constants.X_OK);
});

test('Worker configuration keeps existing newsletter binding and adds additive assistant migration', async () => {
	const config = JSON.parse(await readFile(new URL('../wrangler.jsonc', import.meta.url), 'utf8'));
	const bindings = config.durable_objects.bindings;
	assert.ok(bindings.some((binding) => binding.name === 'EMAIL_APPROVAL_DO' && binding.class_name === 'EmailApprovalDurableObject'));
	assert.ok(bindings.some((binding) => binding.name === 'ASSISTANT_DO' && binding.class_name === 'AssistantDurableObject'));
	assert.ok(config.migrations.some((migration) => migration.tag === 'email-approval-v1'));
	assert.ok(config.migrations.some((migration) => migration.tag === 'assistant-v1' && migration.new_sqlite_classes.includes('AssistantDurableObject')));
});
