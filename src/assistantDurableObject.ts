interface AssistantStorageLike {
	get<T>(key: string): Promise<T | undefined>;
	put<T>(key: string, value: T): Promise<void>;
	delete(key: string): Promise<boolean>;
	list<T>(options?: { prefix?: string; limit?: number }): Promise<Map<string, T>>;
	setAlarm?(scheduledTime: number): Promise<void>;
	getAlarm?(): Promise<number | null>;
}

interface AssistantStateLike {
	storage: AssistantStorageLike;
}

export interface AssistantDurableObjectEnv {
	TELEGRAM_BOT_TOKEN: string;
	ALLOWED_TELEGRAM_USER_ID?: string;
	TELEGRAM_API_BASE?: string;
	PERMISSION_TTL_MS?: string | number;
	ASSISTANT_LEASE_TTL_MS?: string | number;
}

type JobLane = 'task' | 'control';
type JobStatus = 'pending' | 'leased' | 'completed' | 'failed' | 'ambiguous';
type JobType = 'create_session' | 'prompt' | 'cancel' | 'permission_reply';

interface SessionMapping {
	id: string;
	name: string;
	title: string;
	createdAt: number;
	updatedAt: number;
	lastMessageCursor: string | null;
}

interface UserState {
	userId: number;
	assistantMode: boolean;
	selectedSessionId: string | null;
	sessions: Record<string, SessionMapping>;
	updatedAt: number;
}

interface JobLease {
	leaseId: string;
	workerId: string;
	heartbeatAt: number;
	expiresAt: number;
}

interface AssistantJob {
	id: string;
	lane: JobLane;
	type: JobType;
	userId: number;
	chatId: number;
	payload: Record<string, unknown>;
	status: JobStatus;
	createdAt: number;
	updatedAt: number;
	sequence: number;
	attempts: number;
	lease?: JobLease;
	lastLeaseId?: string;
	result?: Record<string, unknown>;
	error?: string;
	executionIdle?: boolean;
	outcomeApplied?: boolean;
}

interface ExecutionBarrier {
	sessionId: string;
	jobId: string;
	state: 'running' | 'uncertain';
	reason?: string;
	updatedAt: number;
	notifiedUncertain?: boolean;
}

interface OutboxMessage {
	id: string;
	chatId: number;
	text: string;
	replyMarkup?: Record<string, unknown>;
	dedupeId?: string;
	createdAt: number;
	attempts: number;
	nextAttemptAt: number;
}

interface PermissionBinding {
	token: string;
	jobId: string;
	sessionId: string;
	requestId: string;
	userId: number;
	chatId: number;
	action: string;
	resources: string[];
	message: string;
	createdAt: number;
	expiresAt: number;
	status: 'pending' | 'answered' | 'expired';
	decision?: 'once' | 'reject';
	answeredAt?: number;
}

interface DedupeRecord {
	at: number;
	response: Record<string, unknown>;
}

const DEFAULT_PERMISSION_TTL_MS = 10 * 60 * 1000;
const MAX_OUTBOX_TEXT = 4000;
const MAX_OUTBOX_ATTEMPTS_BEFORE_BACKOFF = 5;
const COMMAND_PATTERN = /^\/(new|sessions|use|status|cancel|assistant_off)(?:@\w+)?(?:\s+([\s\S]*))?$/;
const PERMISSION_CALLBACK_PATTERN = /^pa:([a-zA-Z0-9_-]+):(once|reject)$/;

function jsonResponse(body: unknown, status = 200): Response {
	return new Response(JSON.stringify(body), {
		status,
		headers: { 'Content-Type': 'application/json' },
	});
}

function randomToken(): string {
	return crypto.randomUUID().replace(/-/g, '');
}

function parsePositiveNumber(value: string | number | undefined, fallback: number): number {
	const parsed = typeof value === 'number' ? value : Number(value);
	return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function truncate(value: unknown, maxLength: number): string {
	const text = typeof value === 'string' ? value : '';
	return text.length > maxLength ? `${text.slice(0, maxLength - 1)}…` : text;
}

function splitTelegramText(text: string): string[] {
	const normalized = text.trim() ? text : 'OpenCode completed the task without a text response.';
	const chunks: string[] = [];
	let remaining = normalized;
	while (remaining.length > MAX_OUTBOX_TEXT) {
		let cut = remaining.lastIndexOf('\n', MAX_OUTBOX_TEXT);
		if (cut < MAX_OUTBOX_TEXT / 2) cut = MAX_OUTBOX_TEXT;
		chunks.push(remaining.slice(0, cut));
		remaining = remaining.slice(cut).replace(/^\n+/, '');
	}
	if (remaining) chunks.push(remaining);
	return chunks;
}

export class AssistantDurableObject {
	state: AssistantStateLike;
	env: AssistantDurableObjectEnv;
	now: () => number;
	flushing: boolean;

	constructor(state: AssistantStateLike, env: AssistantDurableObjectEnv, now: () => number = () => Date.now()) {
		this.state = state;
		this.env = env;
		this.now = now;
		this.flushing = false;
	}

	get storage(): AssistantStorageLike {
		return this.state.storage;
	}

	async fetch(request: Request): Promise<Response> {
		const url = new URL(request.url);
		let body: Record<string, unknown>;
		try {
			body = (await request.json()) as Record<string, unknown>;
		} catch {
			return jsonResponse({ ok: false, error: 'Invalid JSON body' }, 400);
		}
		try {
			if (url.pathname === '/bridge/poll') return await this.handlePoll(body);
			if (url.pathname === '/bridge/heartbeat') return await this.handleHeartbeat(body);
			if (url.pathname === '/bridge/ack') return await this.handleAck(body);
			if (url.pathname === '/bridge/event') return await this.handleBridgeEvent(body);
			if (url.pathname === '/bridge/reconcile') return await this.handleReconcile(body);
			if (url.pathname === '/telegram/text') return await this.handleTelegramText(body);
			if (url.pathname === '/telegram/callback') return await this.handleTelegramCallback(body);
			return jsonResponse({ ok: false, error: 'Not Found' }, 404);
		} catch (error) {
			console.error('Assistant Durable Object request failed:', error instanceof Error ? error.message : 'unknown error');
			return jsonResponse({ ok: false, error: 'Internal assistant error' }, 500);
		}
	}

	async alarm(): Promise<void> {
		await this.sweepExpiredLeases();
		await this.flushOutbox();
		await this.scheduleAlarm();
	}

	isAllowedUser(userId: number): boolean {
		const allowed = (this.env.ALLOWED_TELEGRAM_USER_ID ?? '')
			.split(',')
			.map((id) => id.trim())
			.filter(Boolean);
		return allowed.includes(String(userId));
	}

	isAuthorizedUpdate(userId: unknown, chatType: unknown): boolean {
		return typeof userId === 'number' && chatType === 'private' && this.isAllowedUser(userId);
	}

	async getUser(userId: number): Promise<UserState> {
		const existing = await this.storage.get<UserState>(`user:${userId}`);
		if (existing) return existing;
		return {
			userId,
			assistantMode: false,
			selectedSessionId: null,
			sessions: {},
			updatedAt: this.now(),
		};
	}

	async saveUser(user: UserState): Promise<void> {
		user.updatedAt = this.now();
		await this.storage.put(`user:${user.userId}`, user);
	}

	async listJobs(): Promise<AssistantJob[]> {
		const entries = await this.storage.list<AssistantJob>({ prefix: 'job:' });
		return [...entries.values()].sort((a, b) => a.sequence - b.sequence || a.createdAt - b.createdAt || a.id.localeCompare(b.id));
	}

	async getJob(jobId: string): Promise<AssistantJob | undefined> {
		return this.storage.get<AssistantJob>(`job:${jobId}`);
	}

	async putJob(job: AssistantJob): Promise<void> {
		await this.storage.put(`job:${job.id}`, job);
	}

	async getExecution(sessionId: string): Promise<ExecutionBarrier | undefined> {
		return this.storage.get<ExecutionBarrier>(`execution:${sessionId}`);
	}

	async putExecution(execution: ExecutionBarrier): Promise<void> {
		await this.storage.put(`execution:${execution.sessionId}`, execution);
	}

	async listExecutions(): Promise<ExecutionBarrier[]> {
		const entries = await this.storage.list<ExecutionBarrier>({ prefix: 'execution:' });
		return [...entries.values()].sort((a, b) => a.updatedAt - b.updatedAt || a.sessionId.localeCompare(b.sessionId));
	}

	async deleteExecution(sessionId: string): Promise<void> {
		await this.storage.delete(`execution:${sessionId}`);
	}

	async notifyExecutionUncertain(execution: ExecutionBarrier, text: string): Promise<void> {
		if (execution.notifiedUncertain) return;
		execution.notifiedUncertain = true;
		await this.putExecution(execution);
		const job = await this.getJob(execution.jobId);
		if (!job) return;
		await this.queueOutbox({
			chatId: job.chatId,
			text,
			dedupeId: `execution:${execution.jobId}:uncertain`,
		});
	}

	async createJob(input: {
		lane: JobLane;
		type: JobType;
		userId: number;
		chatId: number;
		payload: Record<string, unknown>;
	}): Promise<AssistantJob> {
		const now = this.now();
		const sequence = ((await this.storage.get<number>('meta:jobSequence')) ?? 0) + 1;
		await this.storage.put('meta:jobSequence', sequence);
		const job: AssistantJob = {
			id: `job_${randomToken()}`,
			lane: input.lane,
			type: input.type,
			userId: input.userId,
			chatId: input.chatId,
			payload: input.payload,
			status: 'pending',
			createdAt: now,
			updatedAt: now,
			sequence,
			attempts: 0,
		};
		await this.putJob(job);
		await this.scheduleAlarm();
		return job;
	}

	async queueOutbox(input: {
		chatId: number;
		text: string;
		replyMarkup?: Record<string, unknown>;
		dedupeId?: string;
	}): Promise<OutboxMessage[]> {
		const now = this.now();
		const messages: OutboxMessage[] = [];
		const chunks = input.replyMarkup ? [input.text] : splitTelegramText(input.text);
		for (let index = 0; index < chunks.length; index += 1) {
			const text = chunks[index];
			let key: string;
			let id: string;
			let dedupeId: string | undefined;
			if (input.dedupeId) {
				dedupeId = chunks.length > 1 ? `${input.dedupeId}:${index}` : input.dedupeId;
				if (await this.storage.get(`outboxDone:${dedupeId}`)) continue;
				let mapping = await this.storage.get<{ sequence: number; id: string }>(`outboxMap:${dedupeId}`);
				if (!mapping) {
					const sequence = ((await this.storage.get<number>('meta:outboxSequence')) ?? 0) + 1;
					await this.storage.put('meta:outboxSequence', sequence);
					mapping = { sequence, id: `msg_${randomToken()}` };
					await this.storage.put(`outboxMap:${dedupeId}`, mapping);
				}
				id = mapping.id;
				key = `outbox:${String(mapping.sequence).padStart(13, '0')}:${id}`;
			} else {
				id = `msg_${randomToken()}`;
				const sequence = ((await this.storage.get<number>('meta:outboxSequence')) ?? 0) + 1;
				await this.storage.put('meta:outboxSequence', sequence);
				key = `outbox:${String(sequence).padStart(13, '0')}:${id}`;
			}
			const message: OutboxMessage = {
				id,
				chatId: input.chatId,
				text,
				replyMarkup: input.replyMarkup,
				dedupeId,
				createdAt: now,
				attempts: 0,
				nextAttemptAt: now,
			};
			await this.storage.put(key, message);
			messages.push(message);
		}
		await this.scheduleAlarm();
		return messages;
	}

	async scheduleAlarm(): Promise<void> {
		if (!this.storage.setAlarm) return;
		let earliest: number | null = null;
		const outbox = await this.storage.list<OutboxMessage>({ prefix: 'outbox:' });
		for (const message of outbox.values()) {
			if (earliest === null || message.nextAttemptAt < earliest) earliest = message.nextAttemptAt;
		}
		const jobs = await this.listJobs();
		for (const job of jobs) {
			if (job.status === 'leased' && job.lease) {
				if (earliest === null || job.lease.expiresAt < earliest) earliest = job.lease.expiresAt;
			}
		}
		if (earliest !== null) {
			const scheduled = Math.max(earliest, this.now());
			await this.storage.setAlarm(scheduled);
		}
	}

	async flushOutbox(): Promise<void> {
		if (this.flushing) return;
		this.flushing = true;
		try {
			const entries = await this.storage.list<OutboxMessage>({ prefix: 'outbox:' });
			const messages = [...entries.entries()].sort((a, b) => a[0].localeCompare(b[0]));
			const now = this.now();
			let sent = 0;
			for (const [key, message] of messages) {
				if (message.nextAttemptAt > now) continue;
				if (sent >= 20) break;
				if (message.dedupeId && await this.storage.get(`outboxDone:${message.dedupeId}`)) {
					await this.storage.delete(key);
					continue;
				}
				try {
					const base = this.env.TELEGRAM_API_BASE || 'https://api.telegram.org';
					const response = await fetch(`${base}/bot${this.env.TELEGRAM_BOT_TOKEN}/sendMessage`, {
						method: 'POST',
						headers: { 'Content-Type': 'application/json' },
						body: JSON.stringify({
							chat_id: message.chatId,
							text: message.text,
							...(message.replyMarkup ? { reply_markup: message.replyMarkup } : {}),
						}),
					});
					const payload = (await response.json().catch(() => null)) as { ok?: boolean } | null;
					if (!response.ok || !payload?.ok) throw new Error(`Telegram API status ${response.status}`);
					if (message.dedupeId) await this.storage.put(`outboxDone:${message.dedupeId}`, { at: now });
					await this.storage.delete(key);
					sent += 1;
				} catch (error) {
					message.attempts += 1;
					const backoffIndex = Math.min(message.attempts, MAX_OUTBOX_ATTEMPTS_BEFORE_BACKOFF);
					message.nextAttemptAt = now + Math.min(60_000, 1000 * 2 ** backoffIndex);
					await this.storage.put(key, message);
					console.error(`Telegram outbox delivery failed for message ${message.id} (${error instanceof Error ? error.name : 'unknown error'})`);
				}
			}
		} finally {
			this.flushing = false;
		}
	}

	async recoverPendingOutcomes(): Promise<void> {
		const jobs = await this.listJobs();
		for (const job of jobs) {
			if ((job.status === 'completed' || job.status === 'failed') && job.outcomeApplied !== true) {
				try {
					await this.applyJobOutcome(job);
					job.outcomeApplied = true;
					await this.putJob(job);
				} catch (error) {
					console.error(`Assistant outcome recovery failed for job ${job.id}: ${error instanceof Error ? error.name : 'unknown error'}`);
				}
			}
		}
	}

	async markExecutionUncertain(execution: ExecutionBarrier, reason: string, notification: string): Promise<ExecutionBarrier> {
		const updated: ExecutionBarrier = {
			...execution,
			state: 'uncertain',
			reason,
			updatedAt: this.now(),
		};
		await this.putExecution(updated);
		await this.notifyExecutionUncertain(updated, notification);
		return updated;
	}

	async clearExecution(sessionId: string, previous?: ExecutionBarrier): Promise<void> {
		await this.deleteExecution(sessionId);
		if (previous?.notifiedUncertain) {
			const job = await this.getJob(previous.jobId);
			if (job) {
				await this.queueOutbox({
					chatId: job.chatId,
					text: 'OpenCode execution is confirmed idle. New tasks can proceed.',
					dedupeId: `execution:${previous.jobId}:reconciled`,
				});
			}
		}
	}

	async sweepExpiredLeases(): Promise<void> {
		const now = this.now();
		const jobs = await this.listJobs();
		for (const job of jobs) {
			if (job.status === 'leased' && job.lease && job.lease.expiresAt <= now) {
				job.status = 'ambiguous';
				job.lastLeaseId = job.lease.leaseId;
				job.error = 'Lease expired before acknowledgement; job was not replayed automatically.';
				job.lease = undefined;
				job.updatedAt = now;
				await this.putJob(job);
				const sessionId = typeof job.payload.sessionId === 'string' ? job.payload.sessionId : null;
				if (job.type === 'prompt' && sessionId) {
					const existing = await this.getExecution(sessionId);
					const execution: ExecutionBarrier = {
						sessionId,
						jobId: job.id,
						state: 'uncertain',
						reason: 'Lease expired before idle confirmation',
						updatedAt: now,
						notifiedUncertain: existing?.jobId === job.id ? existing.notifiedUncertain : false,
					};
					await this.putExecution(execution);
					await this.notifyExecutionUncertain(
						execution,
						'A previous assistant task was interrupted before completion and will not be replayed automatically. New tasks are blocked until the OpenCode session is confirmed idle.',
					);
				} else {
					await this.queueOutbox({
						chatId: job.chatId,
						text: 'A previous assistant task was interrupted before completion and will not be replayed automatically. Send a new request if you want to try again.',
						dedupeId: `execution:${job.id}:interrupted`,
					});
				}
			}
		}
		await this.recoverPendingOutcomes();
		const executions = await this.listExecutions();
		for (const execution of executions) {
			if (execution.state === 'running') {
				const job = await this.getJob(execution.jobId);
				if (!job || job.status !== 'leased') {
					await this.markExecutionUncertain(
						execution,
						'Execution ownership lost before idle confirmation',
						'A previous assistant task was interrupted before completion and will not be replayed automatically. New tasks are blocked until the OpenCode session is confirmed idle.',
					);
				}
			}
		}
		const permissions = await this.storage.list<PermissionBinding>({ prefix: 'permission:' });
		for (const [key, permission] of permissions) {
			if (permission.status === 'pending' && permission.expiresAt <= now) {
				permission.status = 'expired';
				await this.storage.put(key, permission);
			}
		}
	}

	async handleTelegramText(body: Record<string, unknown>): Promise<Response> {
		const userId = body.userId;
		const chatId = body.chatId;
		const chatType = body.chatType;
		const text = body.text;
		const updateId = body.updateId;
		if (!this.isAuthorizedUpdate(userId, chatType)) {
			return jsonResponse({ ok: false, handled: false, error: 'Not authorized' }, 403);
		}
		if (typeof chatId !== 'number' || chatId !== userId || typeof text !== 'string') {
			return jsonResponse({ ok: false, handled: false, error: 'Invalid private message' }, 400);
		}
		const dedupeKey = updateId !== undefined && updateId !== null ? `dedupe:telegram:${String(updateId)}` : null;
		if (dedupeKey) {
			const existing = await this.storage.get<DedupeRecord>(dedupeKey);
			if (existing) return jsonResponse({ ...existing.response, duplicate: true });
		}
		await this.sweepExpiredLeases();
		const command = COMMAND_PATTERN.exec(text.trim());
		if (command) {
			const response = await this.handleAssistantCommand(command[1].toLowerCase(), (command[2] ?? '').trim(), userId as number, chatId);
			if (dedupeKey) await this.storage.put(dedupeKey, { at: this.now(), response });
			return jsonResponse(response);
		}
		const user = await this.getUser(userId as number);
		if (!user.assistantMode) {
			return jsonResponse({ ok: true, handled: false, routeToNewsletter: true });
		}
		let response: Record<string, unknown>;
		if (!user.selectedSessionId || !user.sessions[user.selectedSessionId]) {
			await this.queueOutbox({
				chatId,
				text: 'No OpenCode session is selected. Use /new <name> or /use <session>.',
			});
			response = { ok: true, handled: true, routedToAssistant: true };
		} else {
			await this.createJob({
				lane: 'task',
				type: 'prompt',
				userId: userId as number,
				chatId,
				payload: { sessionId: user.selectedSessionId, text, userId, chatId, updateId },
			});
			response = { ok: true, handled: true, routedToAssistant: true };
		}
		if (dedupeKey) await this.storage.put(dedupeKey, { at: this.now(), response });
		return jsonResponse(response);
	}

	async handleAssistantCommand(command: string, args: string, userId: number, chatId: number): Promise<Record<string, unknown>> {
		if (command === 'new') {
			if (!args || args.length > 100) {
				await this.queueOutbox({ chatId, text: 'Usage: /new <name> (name must be 1–100 characters).' });
				return { ok: true, handled: true };
			}
			const user = await this.getUser(userId);
			user.assistantMode = true;
			await this.saveUser(user);
			await this.createJob({
				lane: 'task',
				type: 'create_session',
				userId,
				chatId,
				payload: { name: args },
			});
			await this.queueOutbox({ chatId, text: `Creating OpenCode session “${args}”…` });
			return { ok: true, handled: true };
		}
		if (command === 'sessions') {
			const user = await this.getUser(userId);
			const sessions = Object.values(user.sessions).sort((a, b) => a.createdAt - b.createdAt);
			if (sessions.length === 0) {
				await this.queueOutbox({ chatId, text: 'No assistant sessions yet. Use /new <name> to create one.' });
			} else {
				const lines = sessions.map((session) => {
					const selected = session.id === user.selectedSessionId ? ' (selected)' : '';
					return `• ${session.name} — ${session.id}${selected}`;
				});
				await this.queueOutbox({ chatId, text: `OpenCode sessions:\n${lines.join('\n')}` });
			}
			return { ok: true, handled: true };
		}
		if (command === 'use') {
			if (!args) {
				await this.queueOutbox({ chatId, text: 'Usage: /use <session>' });
				return { ok: true, handled: true };
			}
			const user = await this.getUser(userId);
			const sessions = Object.values(user.sessions);
			const needle = args.toLowerCase();
			const matches = sessions.filter((session) =>
				session.id === args || session.name.toLowerCase() === needle || session.title.toLowerCase() === needle,
			);
			if (matches.length === 0) {
				await this.queueOutbox({ chatId, text: `Session “${args}” was not found. Use /sessions to list tracked sessions.` });
				return { ok: true, handled: true };
			}
			if (matches.length > 1) {
				await this.queueOutbox({ chatId, text: `Session name “${args}” is ambiguous. Use the session ID from /sessions.` });
				return { ok: true, handled: true };
			}
			user.selectedSessionId = matches[0].id;
			user.assistantMode = true;
			await this.saveUser(user);
			await this.queueOutbox({ chatId, text: `Selected OpenCode session “${matches[0].name}” (${matches[0].id}). Assistant mode is on.` });
			return { ok: true, handled: true };
		}
		if (command === 'status') {
			const response = await this.handleStatus(userId, chatId);
			return response;
		}
		if (command === 'cancel') {
			const user = await this.getUser(userId);
			const jobs = (await this.listJobs()).filter((job) => job.userId === userId && job.lane === 'task');
			const active = jobs.find((job) => job.status === 'leased');
			const activeSessionId = typeof active?.payload.sessionId === 'string' ? active.payload.sessionId : null;
			const sessionId = activeSessionId ?? user.selectedSessionId;
			if (!sessionId) {
				await this.queueOutbox({ chatId, text: 'No selected session or active task to cancel.' });
				return { ok: true, handled: true };
			}
			await this.createJob({
				lane: 'control',
				type: 'cancel',
				userId,
				chatId,
				payload: { sessionId },
			});
			return { ok: true, handled: true };
		}
		if (command === 'assistant_off') {
			const user = await this.getUser(userId);
			user.assistantMode = false;
			await this.saveUser(user);
			await this.queueOutbox({
				chatId,
				text: 'Assistant mode is off. Ordinary messages use newsletter behavior again. Use /new <name> or /use <session> to turn it back on.',
			});
			return { ok: true, handled: true };
		}
		return { ok: true, handled: false };
	}

	async handleStatus(userId: number, chatId: number): Promise<Record<string, unknown>> {
		const now = this.now();
		await this.sweepExpiredLeases();
		const user = await this.getUser(userId);
		const jobs = (await this.listJobs()).filter((job) => job.userId === userId);
		const selected = user.selectedSessionId ? user.sessions[user.selectedSessionId] : undefined;
		const activeTask = jobs.find((job) => job.lane === 'task' && job.status === 'leased');
		const pendingTasks = jobs.filter((job) => job.lane === 'task' && job.status === 'pending').length;
		const lastJob = [...jobs].sort((a, b) => b.updatedAt - a.updatedAt)[0];
		const lines = [
			`Assistant mode: ${user.assistantMode ? 'ON' : 'OFF'}`,
			`Selected session: ${selected ? `${selected.name} (${sessionIdForDisplay(selected.id)})` : 'none'}`,
			`Message cursor: ${selected?.lastMessageCursor ? sessionIdForDisplay(selected.lastMessageCursor) : 'none'}`,
		];
		if (activeTask) {
			lines.push(`Active task: ${activeTask.type} (${activeTask.status})`);
			if (activeTask.lease) {
				lines.push(`Lease heartbeat: ${new Date(activeTask.lease.heartbeatAt).toISOString()}`);
				lines.push(`Lease expires: ${new Date(activeTask.lease.expiresAt).toISOString()}`);
				lines.push(`Lease remaining: ${Math.max(0, Math.ceil((activeTask.lease.expiresAt - now) / 1000))}s`);
			}
		} else {
			lines.push('Active task: none');
		}
		lines.push(`Queued tasks: ${pendingTasks}`);
		const executions = await this.listExecutions();
		if (executions.length > 0) {
			lines.push(`Blocked OpenCode executions: ${executions.map((execution) => `${sessionIdForDisplay(execution.sessionId)} (${execution.state})`).join(', ')}`);
			lines.push('New tasks are blocked until execution reconciliation confirms the session idle.');
		}
		if (lastJob) {
			lines.push(`Last job: ${lastJob.type} (${lastJob.status}) at ${new Date(lastJob.updatedAt).toISOString()}`);
			if (lastJob.status === 'ambiguous') lines.push('Note: interrupted job was not replayed automatically.');
		}
		await this.queueOutbox({ chatId, text: lines.join('\n') });
		return { ok: true, handled: true };
	}

	async leaseJob(next: AssistantJob, workerId: string): Promise<Response> {
		const now = this.now();
		const ttl = parsePositiveNumber(this.env.ASSISTANT_LEASE_TTL_MS, 30_000);
		next.status = 'leased';
		next.attempts += 1;
		next.updatedAt = now;
		next.lease = {
			leaseId: `lease_${randomToken()}`,
			workerId,
			heartbeatAt: now,
			expiresAt: now + ttl,
		};
		if (next.type === 'prompt' && typeof next.payload.sessionId === 'string') {
			const sessionId = next.payload.sessionId;
			const user = await this.getUser(next.userId);
			const session = user.sessions[sessionId];
			next.payload = { ...next.payload, cursor: session?.lastMessageCursor ?? null };
			await this.putExecution({ sessionId, jobId: next.id, state: 'running', updatedAt: now });
		}
		await this.putJob(next);
		await this.scheduleAlarm();
		return jsonResponse({
			ok: true,
			job: {
				id: next.id,
				lane: next.lane,
				type: next.type,
				userId: next.userId,
				chatId: next.chatId,
				payload: next.payload,
				createdAt: next.createdAt,
			},
			leaseId: next.lease.leaseId,
			expiresAt: next.lease.expiresAt,
		});
	}

	async handlePoll(body: Record<string, unknown>): Promise<Response> {
		const workerId = body.workerId;
		const lane = body.lane;
		if (typeof workerId !== 'string' || !workerId || (lane !== 'task' && lane !== 'control' && lane !== 'any')) {
			return jsonResponse({ ok: false, error: 'workerId and lane (task, control or any) are required' }, 400);
		}
		await this.sweepExpiredLeases();
		const jobs = await this.listJobs();
		if (lane === 'control' || lane === 'any') {
			const control = jobs.find((job) => job.lane === 'control' && job.status === 'pending');
			if (control) return this.leaseJob(control, workerId);
			if (lane === 'control') return jsonResponse({ ok: true, job: null });
		}
		const taskLeased = jobs.some((job) => job.lane === 'task' && job.status === 'leased');
		const executions = await this.listExecutions();
		const reconciliations = executions
			.filter((execution) => execution.state === 'uncertain')
			.map((execution) => ({
				sessionId: execution.sessionId,
				jobId: execution.jobId,
				reason: execution.reason ?? 'Execution state is uncertain',
			}));
		if (taskLeased || reconciliations.length > 0 || executions.length > 0) {
			return jsonResponse({
				ok: true,
				job: null,
				...(taskLeased ? {} : { reconciliations }),
			});
		}
		const next = jobs.find((job) => job.lane === 'task' && job.status === 'pending');
		if (!next) return jsonResponse({ ok: true, job: null, reconciliations: [] });
		return this.leaseJob(next, workerId);
	}

	async handleHeartbeat(body: Record<string, unknown>): Promise<Response> {
		const jobId = body.jobId;
		const leaseId = body.leaseId;
		if (typeof jobId !== 'string' || typeof leaseId !== 'string') {
			return jsonResponse({ ok: false, error: 'jobId and leaseId are required' }, 400);
		}
		await this.sweepExpiredLeases();
		const job = await this.getJob(jobId);
		const now = this.now();
		if (!job || job.status !== 'leased' || !job.lease || job.lease.leaseId !== leaseId) {
			return jsonResponse({ ok: false, error: 'Lease lost or job is no longer active', status: job?.status ?? 'missing' }, 409);
		}
		const ttl = parsePositiveNumber(this.env.ASSISTANT_LEASE_TTL_MS, 30_000);
		job.lease.heartbeatAt = now;
		job.lease.expiresAt = now + ttl;
		job.updatedAt = now;
		await this.putJob(job);
		await this.scheduleAlarm();
		return jsonResponse({ ok: true, expiresAt: job.lease.expiresAt });
	}

	async handleAck(body: Record<string, unknown>): Promise<Response> {
		const jobId = body.jobId;
		const leaseId = body.leaseId;
		const ok = body.ok === true;
		const executionIdle = body.executionIdle === true ? true : body.executionIdle === false ? false : undefined;
		if (typeof jobId !== 'string' || typeof leaseId !== 'string') {
			return jsonResponse({ ok: false, error: 'jobId and leaseId are required' }, 400);
		}
		await this.sweepExpiredLeases();
		const job = await this.getJob(jobId);
		const now = this.now();
		if (!job) return jsonResponse({ ok: false, error: 'Job not found' }, 404);
		if ((job.status === 'completed' || job.status === 'failed') && job.lastLeaseId === leaseId) {
			if (job.outcomeApplied !== true) {
				await this.applyJobOutcome(job);
				job.outcomeApplied = true;
				await this.putJob(job);
			}
			return jsonResponse({ ok: true, duplicate: true });
		}
		if (job.status !== 'leased' || !job.lease || job.lease.leaseId !== leaseId) {
			return jsonResponse({ ok: false, error: 'Lease lost or job is no longer active', status: job.status }, 409);
		}
		job.lastLeaseId = leaseId;
		job.lease = undefined;
		job.updatedAt = now;
		job.result = ok && body.result && typeof body.result === 'object' ? (body.result as Record<string, unknown>) : undefined;
		job.error = !ok ? truncate(body.error, 1000) || 'OpenCode request failed' : undefined;
		job.executionIdle = executionIdle;
		job.outcomeApplied = false;
		job.status = ok ? 'completed' : 'failed';
		await this.putJob(job);
		await this.applyJobOutcome(job);
		job.outcomeApplied = true;
		await this.putJob(job);
		await this.scheduleAlarm();
		return jsonResponse({ ok: true });
	}

	async applyJobOutcome(job: AssistantJob): Promise<void> {
		const now = this.now();
		const result = job.result ?? {};
		const payloadSessionId = typeof job.payload.sessionId === 'string' ? job.payload.sessionId : '';
		const resultSessionId = typeof result.sessionId === 'string' ? result.sessionId : '';
		const sessionId = job.type === 'prompt' ? (resultSessionId || payloadSessionId) : '';
		if (job.type === 'prompt' && sessionId) {
			const existing = await this.getExecution(sessionId);
			if (job.executionIdle === true) {
				if (existing && existing.jobId === job.id) await this.clearExecution(sessionId, existing);
			} else {
				const execution: ExecutionBarrier = {
					sessionId,
					jobId: job.id,
					state: 'uncertain',
					reason: job.error || 'Execution state was not confirmed idle',
					updatedAt: now,
					notifiedUncertain: existing?.jobId === job.id ? existing.notifiedUncertain : false,
				};
				await this.putExecution(execution);
				await this.notifyExecutionUncertain(
					execution,
					'OpenCode execution state could not be confirmed idle. New tasks are blocked until the session is reconciled.',
				);
			}
		}
		if (job.status === 'failed') {
			await this.queueOutbox({
				chatId: job.chatId,
				text: `Task failed: ${job.error || 'OpenCode request failed'}`,
				dedupeId: `job:${job.id}:failed`,
			});
			return;
		}
		if (job.type === 'create_session') {
			const createdSessionId = result.sessionId;
			if (typeof createdSessionId !== 'string' || !createdSessionId) {
				await this.queueOutbox({
					chatId: job.chatId,
					text: 'Task failed: OpenCode did not return a session ID.',
					dedupeId: `job:${job.id}:invalid-session`,
				});
				return;
			}
			const name = typeof job.payload.name === 'string' ? job.payload.name : 'Assistant session';
			const user = await this.getUser(job.userId);
			const existing = user.sessions[createdSessionId];
			const mapping: SessionMapping = {
				id: createdSessionId,
				name,
				title: typeof result.title === 'string' && result.title ? result.title : name,
				createdAt: existing?.createdAt ?? now,
				updatedAt: now,
				lastMessageCursor: typeof result.cursor === 'string' ? result.cursor : existing?.lastMessageCursor ?? null,
			};
			user.sessions[createdSessionId] = mapping;
			user.selectedSessionId = createdSessionId;
			user.assistantMode = true;
			await this.saveUser(user);
			await this.queueOutbox({
				chatId: job.chatId,
				text: `Created and selected OpenCode session “${name}”.\nID: ${createdSessionId}`,
				dedupeId: `job:${job.id}:created`,
			});
			return;
		}
		if (job.type === 'prompt') {
			const user = await this.getUser(job.userId);
			const session = sessionId ? user.sessions[sessionId] : undefined;
			if (session && typeof result.cursor === 'string' && result.cursor) {
				session.lastMessageCursor = result.cursor;
				session.updatedAt = now;
				await this.saveUser(user);
			}
			const text = typeof result.text === 'string' && result.text.trim()
				? result.text
				: 'OpenCode completed the task without a text response.';
			await this.queueOutbox({
				chatId: job.chatId,
				text,
				dedupeId: `job:${job.id}:prompt`,
			});
			return;
		}
		if (job.type === 'permission_reply') {
			const decision = result.decision === 'reject' ? 'rejected' : 'approved once';
			await this.queueOutbox({
				chatId: job.chatId,
				text: `Permission request ${decision}.`,
				dedupeId: `job:${job.id}:permission`,
			});
			return;
		}
		if (job.type === 'cancel') {
			await this.queueOutbox({
				chatId: job.chatId,
				text: result.interrupted === true
					? 'Cancellation sent to the active OpenCode task.'
					: 'Nothing is currently running in that OpenCode session.',
				dedupeId: `job:${job.id}:cancel`,
			});
		}
	}

	async handleBridgeEvent(body: Record<string, unknown>): Promise<Response> {
		const workerId = body.workerId;
		const jobId = body.jobId;
		const leaseId = body.leaseId;
		const type = body.type;
		if (typeof workerId !== 'string' || typeof jobId !== 'string' || typeof leaseId !== 'string') {
			return jsonResponse({ ok: false, error: 'workerId, jobId and leaseId are required' }, 400);
		}
		await this.sweepExpiredLeases();
		const job = await this.getJob(jobId);
		if (!job || job.status !== 'leased' || !job.lease || job.lease.leaseId !== leaseId || job.lease.workerId !== workerId) {
			return jsonResponse({ ok: false, error: 'Lease lost or job is not active', status: job?.status ?? 'missing' }, 409);
		}
		if (type !== 'permission_requested') {
			return jsonResponse({ ok: false, error: 'Unknown bridge event' }, 400);
		}
		const request = body.request;
		if (!request || typeof request !== 'object') {
			return jsonResponse({ ok: false, error: 'request payload is required' }, 400);
		}
		const requestRecord = request as Record<string, unknown>;
		const requestId = requestRecord.id;
		const sessionId = body.sessionId;
		if (typeof requestId !== 'string' || !requestId || typeof sessionId !== 'string' || !sessionId) {
			return jsonResponse({ ok: false, error: 'sessionId and request.id are required' }, 400);
		}
		const dedupeKey = `perm:${job.id}:${requestId}`;
		const existingToken = await this.storage.get<string>(dedupeKey);
		if (existingToken) {
			return jsonResponse({ ok: true, deduplicated: true, permissionToken: existingToken });
		}
		const now = this.now();
		const ttl = parsePositiveNumber(this.env.PERMISSION_TTL_MS, DEFAULT_PERMISSION_TTL_MS);
		const token = randomToken();
		const resources = Array.isArray(requestRecord.resources)
			? requestRecord.resources.filter((item): item is string => typeof item === 'string')
			: [];
		const binding: PermissionBinding = {
			token,
			jobId: job.id,
			sessionId,
			requestId,
			userId: job.userId,
			chatId: job.chatId,
			action: typeof requestRecord.action === 'string' ? requestRecord.action : 'permission',
			resources,
			message: typeof requestRecord.message === 'string' ? requestRecord.message : '',
			createdAt: now,
			expiresAt: now + ttl,
			status: 'pending',
		};
		await this.storage.put(`permission:${token}`, binding);
		await this.storage.put(dedupeKey, token);
		const resourceText = resources.length > 0 ? `\nResources: ${truncate(resources.join(', '), 500)}` : '';
		const messageText = binding.message ? `\n${truncate(binding.message, 500)}` : '';
		await this.queueOutbox({
			chatId: job.chatId,
			text: `OpenCode requests permission (${binding.action})${resourceText}${messageText}\n\nChoose an action before ${new Date(binding.expiresAt).toISOString()}.`,
			replyMarkup: {
				inline_keyboard: [[
					{ text: 'Approve once', callback_data: `pa:${token}:once` },
					{ text: 'Reject', callback_data: `pa:${token}:reject` },
				]],
			},
		});
		return jsonResponse({ ok: true, permissionToken: token });
	}

	async handleReconcile(body: Record<string, unknown>): Promise<Response> {
		const workerId = body.workerId;
		const sessionId = body.sessionId;
		const jobId = typeof body.jobId === 'string' ? body.jobId : '';
		const status = body.status;
		const detail = typeof body.detail === 'string' ? truncate(body.detail, 500) : '';
		if (typeof workerId !== 'string' || !workerId || typeof sessionId !== 'string' || !sessionId || (status !== 'reconciled' && status !== 'uncertain')) {
			return jsonResponse({ ok: false, error: 'workerId, sessionId and status (reconciled or uncertain) are required' }, 400);
		}
		await this.sweepExpiredLeases();
		const existing = await this.getExecution(sessionId);
		if (existing && jobId && existing.jobId !== jobId) {
			return jsonResponse({ ok: false, error: 'Stale reconciliation for a different job', status: 'stale' }, 409);
		}
		if (status === 'reconciled') {
			if (existing) await this.clearExecution(sessionId, existing);
			return jsonResponse({ ok: true, reconciled: true });
		}
		const now = this.now();
		if (existing) {
			const execution: ExecutionBarrier = {
				...existing,
				jobId: jobId || existing.jobId,
				state: 'uncertain',
				reason: detail || existing.reason || 'Execution state could not be confirmed idle',
				updatedAt: now,
			};
			await this.putExecution(execution);
			await this.notifyExecutionUncertain(
				execution,
				'OpenCode execution state could not be confirmed idle. New tasks are blocked until the session is reconciled.',
			);
		} else if (jobId) {
			const job = await this.getJob(jobId);
			if (job) {
				const execution: ExecutionBarrier = {
					sessionId,
					jobId,
					state: 'uncertain',
					reason: detail || 'Execution state could not be confirmed idle',
					updatedAt: now,
				};
				await this.putExecution(execution);
				await this.notifyExecutionUncertain(
					execution,
					'OpenCode execution state could not be confirmed idle. New tasks are blocked until the session is reconciled.',
				);
			}
		}
		await this.scheduleAlarm();
		return jsonResponse({ ok: true, reconciled: false });
	}

	async handleTelegramCallback(body: Record<string, unknown>): Promise<Response> {
		const userId = body.userId;
		const chatId = body.chatId;
		const chatType = body.chatType;
		const data = body.data;
		const callbackId = typeof body.callbackQueryId === 'string' ? body.callbackQueryId : '';
		const updateId = body.updateId;
		if (!this.isAuthorizedUpdate(userId, chatType)) {
			return jsonResponse({ ok: false, error: 'Not authorized' }, 403);
		}
		if (typeof chatId !== 'number' || chatId !== userId || typeof data !== 'string') {
			return jsonResponse({ ok: false, error: 'Invalid private callback' }, 400);
		}
		const dedupeKey = callbackId
			? `dedupe:callback:${callbackId}`
			: updateId !== undefined && updateId !== null
				? `dedupe:callback:update:${String(updateId)}`
				: null;
		if (dedupeKey) {
			const existing = await this.storage.get<DedupeRecord>(dedupeKey);
			if (existing) return jsonResponse({ ...existing.response, duplicate: true });
		}
		await this.sweepExpiredLeases();
		const match = PERMISSION_CALLBACK_PATTERN.exec(data);
		if (!match) {
			return jsonResponse({ ok: false, answer: 'Unknown assistant action.' }, 400);
		}
		const token = match[1];
		const decision = match[2] as 'once' | 'reject';
		const recordKey = `permission:${token}`;
		const binding = await this.storage.get<PermissionBinding>(recordKey);
		const now = this.now();
		let answer = '';
		let response: Record<string, unknown>;
		if (!binding || binding.userId !== userId || binding.chatId !== chatId) {
			answer = 'This permission request is not valid for you.';
			response = { ok: false, handled: false, answer };
		} else if (binding.expiresAt <= now || binding.status === 'expired') {
			binding.status = 'expired';
			await this.storage.put(recordKey, binding);
			answer = 'This permission request has expired.';
			response = { ok: false, handled: false, answer };
		} else if (binding.status !== 'pending') {
			answer = 'This permission request has already been answered.';
			response = { ok: false, handled: false, answer };
		} else {
			binding.status = 'answered';
			binding.decision = decision;
			binding.answeredAt = now;
			await this.storage.put(recordKey, binding);
			await this.createJob({
				lane: 'control',
				type: 'permission_reply',
				userId: binding.userId,
				chatId: binding.chatId,
				payload: {
					sessionId: binding.sessionId,
					requestId: binding.requestId,
					decision,
					permissionToken: token,
				},
			});
			answer = decision === 'once' ? 'Permission approved once.' : 'Permission rejected.';
			response = { ok: true, handled: true, answer };
		}
		if (dedupeKey) await this.storage.put(dedupeKey, { at: now, response });
		return jsonResponse(response);
	}
}

function sessionIdForDisplay(id: string): string {
	return id.length > 12 ? `${id.slice(0, 8)}…${id.slice(-4)}` : id;
}
