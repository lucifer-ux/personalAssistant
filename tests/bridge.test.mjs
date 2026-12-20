import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { OpenCodeClient, OpenCodeError, discoverOpenCodeServerUrl } from '../bridge/opencode.mjs';
import { BridgeWorkerClient, WorkerHttpError } from '../bridge/worker-client.mjs';
import { Bridge } from '../bridge/bridge.mjs';
import { loadConfig } from '../bridge/config.mjs';
import { handleBridgeRequest } from '../src/assistant.ts';

function jsonResponse(body, status = 200) {
	return new Response(body === undefined ? null : JSON.stringify(body), {
		status,
		headers: { 'Content-Type': 'application/json' },
	});
}

async function makeServiceFile() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'assistant-bridge-test-'));
	const file = path.join(dir, 'service.json');
	await writeFile(file, JSON.stringify({ password: 'test-secret-password' }), { mode: 0o600 });
	return { dir, file };
}

test('OpenCodeClient uses existing service basic auth and model policy without overrides', async () => {
	const { dir, file } = await makeServiceFile();
	const requests = [];
	const fetchImpl = async (url, init) => {
		requests.push({ url, init });
		if (url.endsWith('/api/info')) return jsonResponse({ version: '2.3.0' });
		if (url.endsWith('/api/session')) return jsonResponse({ data: { id: 'ses_1', title: 'demo', location: { directory: '/tmp/work' } } });
		if (url.endsWith('/api/session/ses_1/prompt')) return jsonResponse({ data: { id: 'inbox_1' } });
		if (url.includes('/api/session/ses_1/message')) {
			if (url.includes('cursor=page2')) {
				return jsonResponse({
					data: [
						{ id: 'm1', type: 'assistant', time: { created: 1 }, content: [{ type: 'text', text: 'old' }] },
						{ id: 'm0', type: 'user', time: { created: 0 }, text: 'old user' },
					],
					cursor: { next: null },
				});
			}
			return jsonResponse({
				data: [
					{
						id: 'm2', type: 'assistant', time: { created: 2 },
						content: [
							{ type: 'reasoning', text: 'hidden reasoning' },
							{ type: 'text', text: 'new answer' },
						],
					},
				],
				cursor: { next: 'page2' },
			});
		}
		if (url.endsWith('/api/session/ses_1/interrupt')) return jsonResponse({ interrupted: true });
		throw new Error(`Unexpected request ${url}`);
	};
	try {
		const client = new OpenCodeClient({ baseUrl: 'http://127.0.0.1:49374', serviceFile: file, fetchImpl });
		await client.health();
		const session = await client.createSession({ title: 'demo', directory: '/tmp/work' });
		assert.equal(session.id, 'ses_1');
		await client.prompt({ sessionId: 'ses_1', text: 'hello', metadata: { source: 'telegram', jobId: 'j1' } });
		const outcome = await client.getNewMessages('ses_1', 'm1');
		assert.equal(outcome.text, 'new answer');
		assert.equal(outcome.cursor, 'm2');
		assert.equal(outcome.error, null);
		const interrupt = await client.interrupt('ses_1');
		assert.equal(interrupt.interrupted, true);

		const expectedAuth = `Basic ${Buffer.from('opencode:test-secret-password').toString('base64')}`;
		for (const request of requests) {
			assert.equal(request.init.headers.Authorization, expectedAuth);
		}
		const createBody = JSON.parse(requests.find((request) => request.url.endsWith('/api/session')).init.body);
		assert.deepEqual(createBody, { title: 'demo', location: { directory: '/tmp/work' } });
		assert.equal('model' in createBody, false);
		assert.equal('agent' in createBody, false);
		const promptBody = JSON.parse(requests.find((request) => request.url.endsWith('/prompt')).init.body);
		assert.equal('model' in promptBody, false);
		assert.equal('agent' in promptBody, false);
		assert.equal(promptBody.text, 'hello');
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test('OpenCodeClient authentication errors do not expose service password', async () => {
	const { dir, file } = await makeServiceFile();
	const fetchImpl = async () => jsonResponse({ _tag: 'UnauthorizedError', message: 'Authentication required' }, 401);
	try {
		const client = new OpenCodeClient({ baseUrl: 'http://127.0.0.1:49374', serviceFile: file, fetchImpl });
		await assert.rejects(
			() => client.health(),
			(error) => error instanceof OpenCodeError && error.status === 401 && !String(error.message).includes('test-secret-password'),
		);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test('discoverOpenCodeServerUrl honors explicit URL and never launches a server', () => {
	assert.equal(discoverOpenCodeServerUrl({ OPENCODE_SERVER_URL: 'http://127.0.0.1:5555/' }), 'http://127.0.0.1:5555');
	// The command fallback may not find a service in tests; the observed loopback default is still used.
	assert.match(discoverOpenCodeServerUrl({}), /^http:\/\/(127\.0\.0\.1|localhost):\d+$/);
});

test('BridgeWorkerClient authenticates requests and reports conflicts', async () => {
	const requests = [];
	const client = new BridgeWorkerClient({
		baseUrl: 'https://worker.example',
		token: 'bridge-token',
		workerId: 'bridge-1',
		fetchImpl: async (url, init) => {
			requests.push({ url, init });
			if (url.endsWith('/heartbeat')) return jsonResponse({ ok: false, error: 'Lease lost' }, 409);
			return jsonResponse({ ok: true, job: null });
		},
	});
	const poll = await client.poll('task');
	assert.equal(poll.ok, true);
	assert.equal(requests[0].url, 'https://worker.example/internal/bridge/poll');
	assert.equal(requests[0].init.headers['X-Bridge-Token'], 'bridge-token');
	assert.equal(JSON.parse(requests[0].init.body).lane, 'task');
	await assert.rejects(
		() => client.heartbeat('job_1', 'lease_1'),
		(error) => error instanceof WorkerHttpError && error.status === 409,
	);
});

test('Worker bridge route requires the configured token and forwards authenticated payloads', async () => {
	const requests = [];
	const env = {
		BRIDGE_TOKEN: 'expected-bridge-token',
		ASSISTANT_DO: {
			idFromName: () => 'id',
			get: () => ({
				fetch: async (url, init) => {
					requests.push({ url, init });
					return jsonResponse({ ok: true, echoed: JSON.parse(init.body) });
				},
			}),
		},
	};
	const makeRequest = (path, body, headers = {}) => new Request(`https://worker.example${path}`, {
		method: 'POST',
		headers: { 'Content-Type': 'application/json', ...headers },
		body: JSON.stringify(body),
	});
	const unauthorized = await handleBridgeRequest(makeRequest('/internal/bridge/poll', { workerId: 'w', lane: 'task' }), env);
	assert.equal(unauthorized.status, 401);
	const wrongToken = await handleBridgeRequest(
		makeRequest('/internal/bridge/poll', { workerId: 'w', lane: 'task' }, { 'X-Bridge-Token': 'wrong' }),
		env,
	);
	assert.equal(wrongToken.status, 401);
	const accepted = await handleBridgeRequest(
		makeRequest('/internal/bridge/poll', { workerId: 'w', lane: 'task' }, { 'X-Bridge-Token': 'expected-bridge-token' }),
		env,
	);
	assert.equal(accepted.status, 200);
	const acceptedBody = await accepted.json();
	assert.equal(acceptedBody.echoed.workerId, 'w');
	assert.equal(requests[0].url, 'https://assistant/bridge/poll');
	const unknown = await handleBridgeRequest(
		makeRequest('/internal/bridge/unknown', {}, { 'X-Bridge-Token': 'expected-bridge-token' }),
		env,
	);
	assert.equal(unknown.status, 404);
	const getMethod = await handleBridgeRequest(new Request('https://worker.example/internal/bridge/poll'), env);
	assert.equal(getMethod.status, 405);
});

function makeBridgeHarness({ taskClaims = [], controlClaims = [], workerOverrides = {}, opencodeOverrides = {}, config = {}, logger = console, fetchSleep } = {}) {
	const worker = {
		taskClaims: [...taskClaims],
		controlClaims: [...controlClaims],
		polled: [],
		acks: [],
		heartbeats: [],
		events: [],
		reconciliations: [],
		heartbeatError: null,
		ackError: null,
		async poll(lane) {
			this.polled.push(lane);
			if (this.pollError) throw this.pollError;
			const queue = lane === 'task' ? this.taskClaims : this.controlClaims;
			return queue.shift() ?? { ok: true, job: null };
		},
		async heartbeat(jobId, leaseId) {
			this.heartbeats.push({ jobId, leaseId });
			if (this.heartbeatError) throw this.heartbeatError;
			return { ok: true };
		},
		async ack(jobId, leaseId, payload) {
			if (this.ackError) {
				const error = this.ackError;
				this.ackError = null;
				throw error;
			}
			this.acks.push({ jobId, leaseId, ...payload });
			return { ok: true };
		},
		async event(event) {
			this.events.push(event);
			return { ok: true };
		},
		async reconcile(payload) {
			this.reconciliations.push(payload);
			return { ok: true };
		},
		...workerOverrides,
	};
	const calls = { createSession: [], prompt: [], waitIdle: [], getNewMessages: [], listPermissions: [], replyPermission: [], interrupt: [] };
	const opencode = {
		async health() { return { version: '2.3.0' }; },
		async createSession(input) { calls.createSession.push(input); return { id: 'ses_new', title: input.title }; },
		async prompt(input) { calls.prompt.push(input); return { id: 'inbox_1' }; },
		async waitIdle(...args) { calls.waitIdle.push(args); return null; },
		async getNewMessages(...args) { calls.getNewMessages.push(args); return { text: 'answer', cursor: 'msg_2', error: null }; },
		async listPermissions(...args) { calls.listPermissions.push(args); return []; },
		async replyPermission(...args) { calls.replyPermission.push(args); return { decision: args[2] }; },
		async interrupt(...args) { calls.interrupt.push(args); return { interrupted: true }; },
		...opencodeOverrides,
	};
	const bridgeConfig = {
		opencodeWorkingDirectory: '/home/lucifer/workspace',
		heartbeatIntervalMs: 10,
		permissionPollIntervalMs: 5,
		idlePollIntervalMs: 15000,
		activeControlPollIntervalMs: 5,
		taskTimeoutMs: 60000,
		reconcileTimeoutMs: 1000,
		requestTimeoutMs: 1000,
		...config,
	};
	const bridge = new Bridge({
		config: bridgeConfig,
		opencode,
		worker,
		logger,
		fetchSleep: fetchSleep ?? (async () => {}),
	});
	return { bridge, worker, opencode, calls };
}

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test('Bridge handles create_session and prompt jobs with heartbeat and persisted cursor', async () => {
	const createClaim = { job: { id: 'job-create', type: 'create_session', lane: 'task', userId: 123, chatId: 123, payload: { name: 'demo' } }, leaseId: 'lease-create' };
	const promptClaim = {
		job: {
			id: 'job-prompt', type: 'prompt', lane: 'task', userId: 123, chatId: 123,
			payload: { sessionId: 'ses_new', text: 'hello', cursor: 'cursor_0' },
		},
		leaseId: 'lease-prompt',
	};
	const h = makeBridgeHarness({ taskClaims: [createClaim, promptClaim] });
	assert.equal(await h.bridge.tickTask(), true);
	assert.equal(h.calls.createSession.length, 1);
	assert.deepEqual(h.calls.createSession[0], { title: 'demo', directory: '/home/lucifer/workspace' });
	assert.equal(h.worker.acks[0].ok, true);
	assert.equal(h.worker.acks[0].result.sessionId, 'ses_new');

	assert.equal(await h.bridge.tickTask(), true);
	assert.equal(h.calls.prompt.length, 1);
	assert.equal(h.calls.prompt[0].sessionId, 'ses_new');
	assert.equal(h.calls.prompt[0].text, 'hello');
	assert.equal(h.calls.getNewMessages[0][1], 'cursor_0');
	assert.equal(h.worker.acks[1].result.text, 'answer');
	assert.equal(h.worker.acks[1].result.cursor, 'msg_2');
	assert.equal(await h.bridge.tickTask(), false);
});

test('Bridge keeps cancel and permission replies responsive while a prompt is waiting', async () => {
	let resolveWait;
	let waitStartedResolve;
	const waitStarted = new Promise((resolve) => { waitStartedResolve = resolve; });
	let permissionPolls = 0;
	const taskClaim = {
		job: {
			id: 'job-slow', type: 'prompt', lane: 'task', userId: 123, chatId: 123,
			payload: { sessionId: 'ses_slow', text: 'slow work', cursor: null },
		},
		leaseId: 'lease-slow',
	};
	const cancelClaim = {
		job: { id: 'job-cancel', type: 'cancel', lane: 'control', userId: 123, chatId: 123, payload: { sessionId: 'ses_slow' } },
		leaseId: 'lease-cancel',
	};
	const permissionClaim = {
		job: {
			id: 'job-perm-reply', type: 'permission_reply', lane: 'control', userId: 123, chatId: 123,
			payload: { sessionId: 'ses_slow', requestId: 'perm_1', decision: 'once' },
		},
		leaseId: 'lease-perm-reply',
	};
	const h = makeBridgeHarness({
		taskClaims: [taskClaim],
		controlClaims: [cancelClaim, permissionClaim],
		opencodeOverrides: {
			async waitIdle() {
				waitStartedResolve();
				await new Promise((resolve) => { resolveWait = resolve; });
			},
			async listPermissions() {
				permissionPolls += 1;
				return permissionPolls <= 3
					? [{ id: 'perm_1', action: 'shell', resources: ['echo hi'], message: 'Allow?' }]
					: [];
			},
			async interrupt(sessionId) {
				h.calls.interrupt.push([sessionId]);
				return { interrupted: true };
			},
			async replyPermission(sessionId, requestId, decision) {
				h.calls.replyPermission.push([sessionId, requestId, decision]);
				return { decision };
			},
		},
	});
	const taskPromise = h.bridge.tickTask();
	await waitStarted;
	await wait(25);
	assert.ok(h.worker.heartbeats.length >= 1, 'heartbeat should run while task is waiting');
	assert.equal(h.worker.events.length, 1, 'permission request forwarded once');
	assert.equal(h.worker.events[0].type, 'permission_requested');
	assert.equal(h.worker.events[0].request.id, 'perm_1');

	assert.equal(await h.bridge.tickControl(), true);
	assert.deepEqual(h.calls.interrupt[0], ['ses_slow']);
	assert.equal(h.worker.acks.at(-1).jobId, 'job-cancel');
	assert.equal(h.worker.acks.at(-1).result.interrupted, true);

	assert.equal(await h.bridge.tickControl(), true);
	assert.deepEqual(h.calls.replyPermission[0], ['ses_slow', 'perm_1', 'once']);
	assert.equal(h.worker.acks.at(-1).jobId, 'job-perm-reply');

	resolveWait();
	await taskPromise;
	const taskAck = h.worker.acks.find((ack) => ack.jobId === 'job-slow');
	assert.ok(taskAck);
	assert.equal(taskAck.ok, true);
	assert.equal(taskAck.result.text, 'answer');
});

test('Bridge retries transient poll errors and does not acknowledge after lease loss', async () => {
	const claim = {
		job: { id: 'job-1', type: 'prompt', lane: 'task', userId: 123, chatId: 123, payload: { sessionId: 'ses_1', text: 'hi', cursor: null } },
		leaseId: 'lease-1',
	};
	let pollCount = 0;
	const h = makeBridgeHarness({
		workerOverrides: {
			async poll(lane) {
				pollCount += 1;
				if (pollCount === 1) throw new Error('temporary network error');
				if (lane === 'task' && pollCount === 2) return claim;
				return { ok: true, job: null };
			},
		},
	});
	assert.equal(await h.bridge.tickTask(), false);
	assert.equal(await h.bridge.tickTask(), true);
	assert.equal(h.worker.acks.length, 1);
	assert.equal(h.worker.acks[0].jobId, 'job-1');

	let resolveWait;
	let heartbeatStartedResolve;
	const heartbeatStarted = new Promise((resolve) => { heartbeatStartedResolve = resolve; });
	const logs = [];
	const lostHarness = makeBridgeHarness({
		taskClaims: [{
			job: { id: 'job-lost', type: 'prompt', lane: 'task', userId: 123, chatId: 123, payload: { sessionId: 'ses_2', text: 'long', cursor: null } },
			leaseId: 'lease-lost',
		}],
		workerOverrides: {
			async heartbeat() {
				heartbeatStartedResolve();
				throw new WorkerHttpError('Lease lost', 409, { status: 'ambiguous' });
			},
		},
		opencodeOverrides: {
			async waitIdle() {
				await new Promise((resolve) => { resolveWait = resolve; });
			},
		},
		logger: { log: (message) => logs.push(message), error: (message) => logs.push(message) },
	});
	const lostPromise = lostHarness.bridge.tickTask();
	await Promise.race([heartbeatStarted, wait(100)]);
	await wait(25);
	resolveWait();
	await lostPromise;
	assert.equal(lostHarness.worker.acks.length, 0);
	assert.ok(logs.some((message) => message.includes('Lease was lost') || message.includes('not acknowledged')));
});

test('Bridge retries an idempotent acknowledgement after transient network failure', async () => {
	const h = makeBridgeHarness({
		taskClaims: [{
			job: { id: 'job-ack', type: 'create_session', lane: 'task', userId: 123, chatId: 123, payload: { name: 'ack' } },
			leaseId: 'lease-ack',
		}],
		workerOverrides: { ackError: new Error('connection reset') },
	});
	await h.bridge.tickTask();
	assert.equal(h.worker.acks.length, 1);
	assert.equal(h.worker.acks[0].jobId, 'job-ack');
});

test('Bridge startup health failure exits without starting a second OpenCode server', async () => {
	const h = makeBridgeHarness({
		opencodeOverrides: { async health() { throw new Error('OpenCode auth failed'); } },
	});
	await assert.rejects(() => h.bridge.run(), /OpenCode auth failed/);
	assert.equal(h.worker.polled.length, 0);
});
