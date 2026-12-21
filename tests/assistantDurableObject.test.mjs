import test from 'node:test';
import assert from 'node:assert/strict';
import { AssistantDurableObject } from '../src/assistantDurableObject.ts';
import { makeDoHarness, doCall, listValues } from './helpers.mjs';

function createHarness(options = {}) {
	let currentTime = options.startTime ?? 1_800_000_000_000;
	const getNow = () => currentTime;
	const harness = makeDoHarness({ now: getNow, env: options.env });
	const instance = new AssistantDurableObject(harness.state, harness.env, getNow);
	let nextUpdate = 1;
	const sendText = (text, overrides = {}) => doCall(instance, '/telegram/text', {
		updateId: nextUpdate++,
		userId: 123,
		chatId: 123,
		chatType: 'private',
		text,
		...overrides,
	});
	const claim = (lane, workerId = 'bridge-a') => doCall(instance, '/bridge/poll', { workerId, lane });
	const heartbeat = (jobId, leaseId, workerId = 'bridge-a') => doCall(instance, '/bridge/heartbeat', { workerId, jobId, leaseId });
	const ack = (jobId, leaseId, { ok, result, error, executionIdle, workerId = 'bridge-a' } = {}) => doCall(instance, '/bridge/ack', {
		workerId, jobId, leaseId, ok, result, error, ...(executionIdle !== undefined ? { executionIdle } : {}),
	});
	const event = (body) => doCall(instance, '/bridge/event', body);
	const callback = (data, overrides = {}) => doCall(instance, '/telegram/callback', {
		updateId: nextUpdate++,
		callbackQueryId: `cb-${nextUpdate}`,
		userId: 123,
		chatId: 123,
		chatType: 'private',
		data,
		...overrides,
	});
	return {
		instance,
		storage: harness.storage,
		env: harness.env,
		sendText,
		claim,
		heartbeat,
		ack,
		event,
		callback,
		advance: (ms) => { currentTime += ms; },
		now: getNow,
	};
}

async function createSelectedSession(h, name = 'general') {
	await h.sendText(`/new ${name}`);
	const claim = await h.claim('task');
	assert.equal(claim.status, 200);
	assert.equal(claim.payload.job.type, 'create_session');
	const sessionId = 'ses_created_1';
	const ackResult = await h.ack(claim.payload.job.id, claim.payload.leaseId, {
		ok: true,
		result: { sessionId, title: name, cursor: null },
	});
	assert.equal(ackResult.status, 200);
	return sessionId;
}

test('assistant commands and text reject unauthorized users and non-private chats', async () => {
	const h = createHarness();
	const wrongUser = await h.sendText('/new secret', { userId: 999, chatId: 999 });
	assert.equal(wrongUser.status, 403);
	const groupChat = await h.sendText('/new secret', { chatType: 'group', chatId: -100123 });
	assert.equal(groupChat.status, 403);
	const textWrong = await h.sendText('hello', { userId: 999, chatId: 999 });
	assert.equal(textWrong.status, 403);
	assert.equal((await listValues(h.storage, 'job:')).length, 0);
	const inactive = await h.sendText('hello');
	assert.equal(inactive.status, 200);
	assert.equal(inactive.payload.handled, false);
	assert.equal(inactive.payload.routeToNewsletter, true);
	assert.equal((await listValues(h.storage, 'job:')).length, 0);
});

test('/new persists a job before dedupe and duplicate Telegram updates create one job', async () => {
	const h = createHarness();
	const first = await doCall(h.instance, '/telegram/text', {
		updateId: 10, userId: 123, chatId: 123, chatType: 'private', text: '/new alpha',
	});
	assert.equal(first.status, 200);
	assert.equal(first.payload.handled, true);
	const duplicate = await doCall(h.instance, '/telegram/text', {
		updateId: 10, userId: 123, chatId: 123, chatType: 'private', text: '/new alpha',
	});
	assert.equal(duplicate.payload.duplicate, true);
	const jobs = await listValues(h.storage, 'job:');
	assert.equal(jobs.length, 1);
	assert.equal(jobs[0].status, 'pending');
	assert.equal(jobs[0].type, 'create_session');
	assert.equal(jobs[0].lane, 'task');
	const user = await h.storage.get('user:123');
	assert.equal(user.assistantMode, true);
	const outbox = await listValues(h.storage, 'outbox:');
	assert.ok(outbox.some((message) => message.text.includes('Creating OpenCode session')));
	const status = await h.sendText('/status');
	assert.equal(status.payload.handled, true);
});

test('session mapping, selection, assistant off, explicit newsletter fallback and status', async () => {
	const h = createHarness();
	const sessionId = await createSelectedSession(h, 'daily');
	let user = await h.storage.get('user:123');
	assert.equal(user.selectedSessionId, sessionId);
	assert.equal(user.sessions[sessionId].name, 'daily');
	assert.equal(user.sessions[sessionId].lastMessageCursor, null);

	await h.sendText('/sessions');
	let outbox = await listValues(h.storage, 'outbox:');
	assert.ok(outbox.at(-1).text.includes(sessionId));
	assert.ok(outbox.at(-1).text.includes('(selected)'));

	await h.sendText('/use missing');
	outbox = await listValues(h.storage, 'outbox:');
	assert.ok(outbox.at(-1).text.includes('was not found'));

	await h.sendText('/assistant_off');
	user = await h.storage.get('user:123');
	assert.equal(user.assistantMode, false);
	const offText = await h.sendText('newsletter please');
	assert.equal(offText.payload.handled, false);
	assert.equal(offText.payload.routeToNewsletter, true);

	await h.sendText('/use daily');
	user = await h.storage.get('user:123');
	assert.equal(user.assistantMode, true);
	const onText = await h.sendText('keep working');
	assert.equal(onText.payload.handled, true);
	const jobs = (await listValues(h.storage, 'job:')).filter((job) => job.type === 'prompt');
	assert.equal(jobs.length, 1);
	assert.equal(jobs[0].payload.sessionId, sessionId);
	assert.equal(jobs[0].payload.text, 'keep working');

	const status = await h.sendText('/status');
	assert.equal(status.payload.handled, true);
	outbox = await listValues(h.storage, 'outbox:');
	assert.ok(outbox.at(-1).text.includes('Assistant mode: ON'));
	assert.ok(outbox.at(-1).text.includes('Queued tasks: 1'));
});

test('leases heartbeat, one active task limit, cursor persistence, ack idempotency', async () => {
	const h = createHarness();
	const sessionId = await createSelectedSession(h, 'chat');
	await h.sendText('first prompt');
	await h.sendText('second prompt');
	const allJobs = await listValues(h.storage, 'job:');
	const promptJobs = allJobs.filter((job) => job.type === 'prompt').sort((a, b) => a.createdAt - b.createdAt);
	assert.equal(promptJobs.length, 2);

	const claim = await h.claim('task');
	assert.equal(claim.status, 200);
	assert.equal(claim.payload.job.type, 'prompt');
	assert.equal(claim.payload.job.payload.text, 'first prompt');
	assert.equal(claim.payload.job.payload.cursor, null);
	const { job, leaseId } = claim.payload;
	const blocked = await h.claim('task', 'bridge-b');
	assert.equal(blocked.payload.job, null);

	h.advance(10_000);
	const hb = await h.heartbeat(job.id, leaseId);
	assert.equal(hb.status, 200);
	assert.equal(hb.payload.expiresAt, h.now() + 30_000);
	const oldLease = await h.heartbeat(job.id, 'lease_wrong');
	assert.equal(oldLease.status, 409);

	const ack1 = await h.ack(job.id, leaseId, {
		ok: true,
		result: { sessionId, text: 'first answer', cursor: 'msg_1' },
		executionIdle: true,
	});
	assert.equal(ack1.status, 200);
	const ackDuplicate = await h.ack(job.id, leaseId, {
		ok: true,
		result: { sessionId, text: 'first answer', cursor: 'msg_1' },
		executionIdle: true,
	});
	assert.equal(ackDuplicate.status, 200);
	assert.equal(ackDuplicate.payload.duplicate, true);
	const replyMessages = (await listValues(h.storage, 'outbox:')).filter((message) => message.text === 'first answer');
	assert.equal(replyMessages.length, 1);

	const user = await h.storage.get('user:123');
	assert.equal(user.sessions[sessionId].lastMessageCursor, 'msg_1');

	const nextClaim = await h.claim('task');
	assert.equal(nextClaim.status, 200);
	assert.equal(nextClaim.payload.job.payload.text, 'second prompt');
	assert.equal(nextClaim.payload.job.payload.cursor, 'msg_1');

	const statusWhileActive = await h.sendText('/status');
	const outbox = await listValues(h.storage, 'outbox:');
	assert.ok(outbox.at(-1).text.includes('Active task: prompt (leased)'));
	assert.ok(outbox.at(-1).text.includes('Lease remaining'));
	assert.equal(statusWhileActive.payload.handled, true);

	const cancelCommand = await h.sendText('/cancel');
	assert.equal(cancelCommand.payload.handled, true);
	const cancelClaim = await h.claim('control');
	assert.equal(cancelClaim.status, 200);
	assert.equal(cancelClaim.payload.job.type, 'cancel');
	assert.equal(cancelClaim.payload.job.payload.sessionId, sessionId);
	const cancelAck = await h.ack(cancelClaim.payload.job.id, cancelClaim.payload.leaseId, {
		ok: true,
		result: { sessionId, interrupted: true },
	});
	assert.equal(cancelAck.status, 200);
	assert.ok((await listValues(h.storage, 'outbox:')).at(-1).text.includes('Cancellation sent'));

	const nextAck = await h.ack(nextClaim.payload.job.id, nextClaim.payload.leaseId, {
		ok: true,
		result: { sessionId, text: 'second answer', cursor: 'msg_2' },
		executionIdle: true,
	});
	assert.equal(nextAck.status, 200);
});

test('expired leases become ambiguous, are not replayed, and old worker acks are rejected', async () => {
	const h = createHarness({ env: { ASSISTANT_LEASE_TTL_MS: 1000 } });
	await h.sendText('/new stale');
	const claim = await h.claim('task');
	assert.equal(claim.status, 200);
	const { job, leaseId } = claim.payload;
	h.advance(1001);
	const expiredHeartbeat = await h.heartbeat(job.id, leaseId);
	assert.equal(expiredHeartbeat.status, 409);
	const expiredAck = await h.ack(job.id, leaseId, { ok: true, result: { sessionId: 'late' } });
	assert.equal(expiredAck.status, 409);
	const stored = await h.storage.get(`job:${job.id}`);
	assert.equal(stored.status, 'ambiguous');
	assert.equal(stored.error.includes('not replayed'), true);
	const replay = await h.claim('task', 'bridge-restarted');
	assert.equal(replay.payload.job, null);
	assert.ok((await listValues(h.storage, 'outbox:')).some((message) => message.text.includes('will not be replayed automatically')));

	await h.sendText('/new fresh');
	const freshClaim = await h.claim('task', 'bridge-restarted');
	assert.equal(freshClaim.status, 200);
	assert.equal(freshClaim.payload.job.type, 'create_session');
	assert.notEqual(freshClaim.payload.job.id, job.id);
});

test('pending jobs survive a bridge restart and are claimed once', async () => {
	const h = createHarness();
	const sessionId = await createSelectedSession(h, 'resume');
	await h.sendText('pending while bridge offline');
	const pendingBefore = (await listValues(h.storage, 'job:')).find((job) => job.type === 'prompt');
	assert.equal(pendingBefore.status, 'pending');
	const firstPoll = await h.claim('task', 'bridge-old');
	assert.equal(firstPoll.status, 200);
	const { job, leaseId } = firstPoll.payload;
	// Simulate a clean reconnection before lease expiry: the same live lease is not handed to another worker.
	const secondPoll = await h.claim('task', 'bridge-new');
	assert.equal(secondPoll.payload.job, null);
	const ack = await h.ack(job.id, leaseId, {
		ok: true,
		result: { sessionId, text: 'recovered answer', cursor: 'msg_recovered' },
		executionIdle: true,
	});
	assert.equal(ack.status, 200);
	const user = await h.storage.get('user:123');
	assert.equal(user.sessions[sessionId].lastMessageCursor, 'msg_recovered');
});

test('permission events create expiring bound buttons; callbacks validate owner, chat, expiry and dedupe', async () => {
	const h = createHarness({ env: { ALLOWED_TELEGRAM_USER_ID: '123,456', PERMISSION_TTL_MS: 5000 } });
	const sessionId = await createSelectedSession(h, 'permissions');
	await h.sendText('do something requiring permission');
	const claim = await h.claim('task');
	const { job, leaseId } = claim.payload;
	const requestPayload = {
		workerId: 'bridge-a', jobId: job.id, leaseId, type: 'permission_requested', sessionId,
		request: { id: 'perm-1', action: 'shell', resources: ['rm -rf build'], message: 'Allow command?' },
	};
	const event = await h.event(requestPayload);
	assert.equal(event.status, 200);
	assert.ok(event.payload.permissionToken);
	const duplicateEvent = await h.event(requestPayload);
	assert.equal(duplicateEvent.payload.deduplicated, true);
	const outbox = await listValues(h.storage, 'outbox:');
	const permissionMessage = outbox.find((message) => message.replyMarkup);
	assert.ok(permissionMessage);
	const buttons = permissionMessage.replyMarkup.inline_keyboard.flat();
	assert.equal(buttons.length, 2);
	assert.ok(buttons[0].callback_data.includes(':once'));
	assert.ok(buttons[1].callback_data.includes(':reject'));
	const binding = await h.storage.get(`permission:${event.payload.permissionToken}`);
	assert.equal(binding.userId, 123);
	assert.equal(binding.chatId, 123);
	assert.equal(binding.sessionId, sessionId);
	assert.equal(binding.requestId, 'perm-1');
	assert.equal(binding.expiresAt, h.now() + 5000);
	const permissionMessages = (await listValues(h.storage, 'outbox:')).filter((message) => message.replyMarkup);
	assert.equal(permissionMessages.length, 1);

	const wrongUser = await h.callback(buttons[0].callback_data, { userId: 456, chatId: 456 });
	assert.equal(wrongUser.status, 200);
	assert.equal(wrongUser.payload.handled, false);
	assert.equal((await listValues(h.storage, 'job:')).filter((item) => item.type === 'permission_reply').length, 0);

	const disallowedUser = await h.callback(buttons[0].callback_data, { userId: 999, chatId: 999 });
	assert.equal(disallowedUser.status, 403);
	const groupCallback = await h.callback(buttons[0].callback_data, { chatType: 'group', chatId: -100 });
	assert.equal(groupCallback.status, 403);
	assert.equal((await listValues(h.storage, 'job:')).filter((item) => item.type === 'permission_reply').length, 0);

	const duplicateWrong = await h.callback(buttons[0].callback_data, { userId: 123, chatId: 123, callbackQueryId: 'cb-once' });
	assert.equal(duplicateWrong.payload.handled, true);
	const duplicateCallback = await h.callback(buttons[0].callback_data, { userId: 123, chatId: 123, callbackQueryId: 'cb-once' });
	assert.equal(duplicateCallback.payload.duplicate, true);
	const replyJobs = (await listValues(h.storage, 'job:')).filter((item) => item.type === 'permission_reply');
	assert.equal(replyJobs.length, 1);
	assert.equal(replyJobs[0].payload.decision, 'once');
	assert.equal(replyJobs[0].lane, 'control');

	const again = await h.callback(buttons[1].callback_data, { userId: 123, chatId: 123, callbackQueryId: 'cb-again' });
	assert.equal(again.payload.handled, false);
	assert.match(again.payload.answer, /already been answered/);
	assert.equal((await listValues(h.storage, 'job:')).filter((item) => item.type === 'permission_reply').length, 1);

	const controlClaim = await h.claim('control');
	assert.equal(controlClaim.payload.job.type, 'permission_reply');
	const controlAck = await h.ack(controlClaim.payload.job.id, controlClaim.payload.leaseId, {
		ok: true, result: { decision: 'once' },
	});
	assert.equal(controlAck.status, 200);
	assert.ok((await listValues(h.storage, 'outbox:')).some((message) => message.text.includes('approved once')));
	await h.ack(job.id, leaseId, { ok: true, result: { sessionId, text: 'done', cursor: 'm2' }, executionIdle: true });
});

test('expired permission callback is rejected without creating a job', async () => {
	const h = createHarness({ env: { PERMISSION_TTL_MS: 100 } });
	const sessionId = await createSelectedSession(h, 'expiry');
	await h.sendText('needs approval');
	const claim = await h.claim('task');
	const { job, leaseId } = claim.payload;
	const event = await h.event({
		workerId: 'bridge-a', jobId: job.id, leaseId, type: 'permission_requested', sessionId,
		request: { id: 'perm-exp', action: 'edit', resources: ['file'], message: 'Allow?' },
	});
	const token = event.payload.permissionToken;
	const outboxMessage = (await listValues(h.storage, 'outbox:')).find((message) => message.replyMarkup);
	const button = outboxMessage.replyMarkup.inline_keyboard.flat()[0].callback_data;
	h.advance(101);
	const expired = await h.callback(button, { callbackQueryId: 'cb-expired' });
	assert.equal(expired.payload.handled, false);
	assert.match(expired.payload.answer, /expired/);
	assert.equal((await listValues(h.storage, 'job:')).filter((item) => item.type === 'permission_reply').length, 0);
	const stored = await h.storage.get(`permission:${token}`);
	assert.equal(stored.status, 'expired');
});

test('outbox flush retries after Telegram failure and clears after success', async () => {
	const h = createHarness();
	await h.sendText('/new outbox');
	const originalFetch = globalThis.fetch;
	let calls = 0;
	let shouldFail = true;
	globalThis.fetch = async () => {
		calls += 1;
		if (shouldFail) return new Response('fail', { status: 500 });
		return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'Content-Type': 'application/json' } });
	};
	try {
		await h.instance.alarm();
		const pendingAfterFailure = await listValues(h.storage, 'outbox:');
		assert.equal(pendingAfterFailure.length, 1);
		assert.equal(pendingAfterFailure[0].attempts, 1);
		shouldFail = false;
		h.advance(10_000);
		await h.instance.alarm();
		assert.equal((await listValues(h.storage, 'outbox:')).length, 0);
		assert.ok(calls >= 2);
	} finally {
		globalThis.fetch = originalFetch;
	}
});

test('uncertain execution blocks new tasks until reconciliation clears the barrier', async () => {
	const h = createHarness({ env: { ASSISTANT_LEASE_TTL_MS: 1000 } });
	const sessionId = await createSelectedSession(h, 'reconcile');
	await h.sendText('first risky prompt');
	await h.sendText('second queued prompt');
	const claim = await h.claim('task');
	assert.equal(claim.status, 200);
	assert.equal(claim.payload.job.type, 'prompt');
	const { job, leaseId } = claim.payload;
	let execution = await h.storage.get(`execution:${sessionId}`);
	assert.equal(execution.state, 'running');
	assert.equal(execution.jobId, job.id);

	h.advance(1001);
	const blockedPoll = await h.claim('task', 'bridge-restarted');
	assert.equal(blockedPoll.status, 200);
	assert.equal(blockedPoll.payload.job, null);
	assert.equal(blockedPoll.payload.reconciliations.length, 1);
	assert.equal(blockedPoll.payload.reconciliations[0].sessionId, sessionId);
	execution = await h.storage.get(`execution:${sessionId}`);
	assert.equal(execution.state, 'uncertain');
	const pendingPrompts = (await listValues(h.storage, 'job:')).filter((item) => item.type === 'prompt' && item.status === 'pending');
	assert.equal(pendingPrompts.length, 1);

	const stillUncertain = await h.instance.fetch(new Request('https://assistant/bridge/reconcile', {
		method: 'POST', headers: { 'Content-Type': 'application/json' },
		body: JSON.stringify({ workerId: 'bridge-restarted', sessionId, jobId: job.id, status: 'uncertain', detail: 'still active' }),
	}));
	assert.equal(stillUncertain.status, 200);
	const blockedAgain = await h.claim('task', 'bridge-restarted');
	assert.equal(blockedAgain.payload.job, null);
	assert.equal(blockedAgain.payload.reconciliations[0].sessionId, sessionId);
	assert.equal((await listValues(h.storage, 'job:')).filter((item) => item.type === 'prompt' && item.status === 'leased').length, 0);

	const reconciled = await h.instance.fetch(new Request('https://assistant/bridge/reconcile', {
		method: 'POST', headers: { 'Content-Type': 'application/json' },
		body: JSON.stringify({ workerId: 'bridge-restarted', sessionId, jobId: job.id, status: 'reconciled' }),
	}));
	assert.equal(reconciled.status, 200);
	assert.equal(await h.storage.get(`execution:${sessionId}`), undefined);
	const nextClaim = await h.claim('task', 'bridge-restarted');
	assert.equal(nextClaim.payload.job.type, 'prompt');
	assert.equal(nextClaim.payload.job.payload.text, 'second queued prompt');
});

test('failed prompt without idle confirmation creates a blocking execution barrier', async () => {
	const h = createHarness();
	const sessionId = await createSelectedSession(h, 'failed');
	await h.sendText('prompt that times out');
	const claim = await h.claim('task');
	const failedAck = await h.ack(claim.payload.job.id, claim.payload.leaseId, {
		ok: false,
		error: 'OpenCode task timed out; execution state remains uncertain',
		executionIdle: false,
	});
	assert.equal(failedAck.status, 200);
	const execution = await h.storage.get(`execution:${sessionId}`);
	assert.equal(execution.state, 'uncertain');
	await h.sendText('next prompt');
	const blocked = await h.claim('task');
	assert.equal(blocked.payload.job, null);
	assert.equal(blocked.payload.reconciliations[0].sessionId, sessionId);
	await h.instance.fetch(new Request('https://assistant/bridge/reconcile', {
		method: 'POST', headers: { 'Content-Type': 'application/json' },
		body: JSON.stringify({ workerId: 'bridge-a', sessionId, jobId: claim.payload.job.id, status: 'reconciled' }),
	}));
	const unblocked = await h.claim('task');
	assert.equal(unblocked.payload.job.payload.text, 'next prompt');
});

test('retrying an ack after an outcome crash completes session update and notification exactly once', async () => {
	const h = createHarness();
	await h.sendText('/new recoverable');
	const claim = await h.claim('task');
	const originalApply = h.instance.applyJobOutcome.bind(h.instance);
	let applyCalls = 0;
	h.instance.applyJobOutcome = async (job) => {
		applyCalls += 1;
		if (applyCalls === 1) throw new Error('simulated crash before outcome');
		return originalApply(job);
	};
	const failedAck = await h.ack(claim.payload.job.id, claim.payload.leaseId, {
		ok: true,
		result: { sessionId: 'ses_recoverable', title: 'recoverable', cursor: null },
	});
	assert.equal(failedAck.status, 500);
	const interrupted = await h.storage.get(`job:${claim.payload.job.id}`);
	assert.equal(interrupted.status, 'completed');
	assert.equal(interrupted.outcomeApplied, false);
	h.instance.applyJobOutcome = originalApply;

	const retryAck = await h.ack(claim.payload.job.id, claim.payload.leaseId, {
		ok: true,
		result: { sessionId: 'ses_recoverable', title: 'recoverable', cursor: null },
	});
	assert.equal(retryAck.status, 200);
	assert.equal(retryAck.payload.duplicate, true);
	const user = await h.storage.get('user:123');
	assert.ok(user.sessions.ses_recoverable);
	assert.equal(user.selectedSessionId, 'ses_recoverable');
	const createdMessages = (await listValues(h.storage, 'outbox:')).filter((message) => message.text.includes('Created and selected'));
	assert.equal(createdMessages.length, 1);

	const thirdAck = await h.ack(claim.payload.job.id, claim.payload.leaseId, {
		ok: true,
		result: { sessionId: 'ses_recoverable', title: 'recoverable', cursor: null },
	});
	assert.equal(thirdAck.status, 200);
	assert.equal((await listValues(h.storage, 'outbox:')).filter((message) => message.text.includes('Created and selected')).length, 1);
});

test('retrying an ack after a partial prompt outcome does not duplicate notifications or corrupt the cursor', async () => {
	const h = createHarness();
	const sessionId = await createSelectedSession(h, 'cursor');
	await h.sendText('partial outcome');
	const claim = await h.claim('task');
	const originalQueue = h.instance.queueOutbox.bind(h.instance);
	let threw = false;
	h.instance.queueOutbox = async (input) => {
		if (!threw && input.dedupeId?.endsWith(':prompt')) {
			threw = true;
			throw new Error('simulated crash after cursor write');
		}
		return originalQueue(input);
	};
	const failedAck = await h.ack(claim.payload.job.id, claim.payload.leaseId, {
		ok: true,
		result: { sessionId, text: 'final answer', cursor: 'cursor_final' },
		executionIdle: true,
	});
	assert.equal(failedAck.status, 500);
	let user = await h.storage.get('user:123');
	assert.equal(user.sessions[sessionId].lastMessageCursor, 'cursor_final');
	assert.equal((await listValues(h.storage, 'outbox:')).filter((message) => message.text === 'final answer').length, 0);
	h.instance.queueOutbox = originalQueue;
	const retryAck = await h.ack(claim.payload.job.id, claim.payload.leaseId, {
		ok: true,
		result: { sessionId, text: 'final answer', cursor: 'cursor_final' },
		executionIdle: true,
	});
	assert.equal(retryAck.status, 200);
	user = await h.storage.get('user:123');
	assert.equal(user.sessions[sessionId].lastMessageCursor, 'cursor_final');
	assert.equal((await listValues(h.storage, 'outbox:')).filter((message) => message.text === 'final answer').length, 1);
});
