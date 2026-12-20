import { WorkerHttpError } from './worker-client.mjs';

function sleep(ms, signal) {
	if (!ms || ms <= 0) return Promise.resolve();
	return new Promise((resolve) => {
		const timer = setTimeout(resolve, ms);
		if (signal) {
			if (signal.aborted) {
				clearTimeout(timer);
				resolve();
				return;
			}
			signal.addEventListener('abort', () => { clearTimeout(timer); resolve(); }, { once: true });
		}
	});
}

function errorMessage(error) {
	return String(error?.message ?? error ?? 'unknown error').replace(/[\r\n]+/g, ' ').slice(0, 500);
}

function combineSignals(signals) {
	const active = signals.filter(Boolean);
	if (active.length === 0) return undefined;
	if (active.length === 1) return active[0];
	if (typeof AbortSignal.any === 'function') return AbortSignal.any(active);
	const controller = new AbortController();
	for (const signal of active) {
		if (signal.aborted) {
			controller.abort(signal.reason);
			break;
		}
		signal.addEventListener('abort', () => controller.abort(signal.reason), { once: true });
	}
	return controller.signal;
}

export class Bridge {
	constructor({ config, opencode, worker, logger = console, fetchSleep = sleep }) {
		this.config = config;
		this.opencode = opencode;
		this.worker = worker;
		this.logger = logger;
		this.fetchSleep = fetchSleep;
		this.stopped = false;
		this.stopController = new AbortController();
		this.controlLoopPromise = null;
		this.taskLoopPromise = null;
		this.taskActive = false;
	}

	log(message) {
		this.logger.log?.(`[assistant-bridge] ${message}`);
	}

	logError(message, error) {
		this.logger.error?.(`[assistant-bridge] ${message}: ${errorMessage(error)}`);
	}

	stop() {
		this.stopped = true;
		this.stopController.abort();
	}

	async safeAck(claim, { ok, result, error }) {
		const deadline = Date.now() + Math.max(1000, this.config.heartbeatIntervalMs * 2);
		for (let attempt = 0; attempt < 3; attempt += 1) {
			try {
				await this.worker.ack(claim.job.id, claim.leaseId, { ok, result, error });
				return true;
			} catch (ackError) {
				if (ackError instanceof WorkerHttpError && (ackError.status === 409 || ackError.status === 404)) {
					this.log('Acknowledgement rejected because the lease is no longer valid; job will not be replayed.');
					return false;
				}
				if (attempt === 2 || Date.now() >= deadline) {
					this.logError('Acknowledgement failed; job lease will expire as ambiguous', ackError);
					return false;
				}
				await this.fetchSleep(Math.min(500, 100 * (attempt + 1)), this.stopController.signal);
			}
		}
		return false;
	}

	async executeClaim(claim, handler) {
		const { job, leaseId } = claim;
		let leaseLost = false;
		const leaseController = new AbortController();
		const heartbeat = setInterval(async () => {
			if (leaseLost) return;
			try {
				await this.worker.heartbeat(job.id, leaseId);
			} catch (error) {
				if (error instanceof WorkerHttpError && error.status === 409) {
					leaseLost = true;
					leaseController.abort(new Error('Lease lost'));
				} else {
					this.logError(`Heartbeat failed for ${job.type} job`, error);
				}
			}
		}, this.config.heartbeatIntervalMs);
		heartbeat.unref?.();
		try {
			const result = await handler({
				job,
				leaseId,
				heartbeatIntervalMs: this.config.heartbeatIntervalMs,
				signal: combineSignals([leaseController.signal, this.stopController.signal]),
			});
			if (leaseLost || this.stopped) {
				this.log(`Lease was lost before ${job.type} completed; result was not acknowledged`);
				return;
			}
			await this.safeAck(claim, { ok: true, result });
		} catch (error) {
			if (leaseLost || this.stopped) {
				this.logError(`${job.type} did not complete and was not acknowledged`, error);
				return;
			}
			await this.safeAck(claim, { ok: false, error: errorMessage(error) });
		} finally {
			clearInterval(heartbeat);
		}
	}

	startPermissionWatcher({ job, leaseId, sessionId, signal, onPermission }) {
		const seen = new Set();
		let polling = false;
		let stopped = false;
		const pollOnce = async () => {
			if (polling || stopped || signal?.aborted) return;
			polling = true;
			try {
				const permissions = await this.opencode.listPermissions(sessionId, { signal });
				for (const permission of permissions) {
					const requestId = permission?.id;
					if (typeof requestId !== 'string' || !requestId || seen.has(requestId)) continue;
					const payload = {
						id: requestId,
						action: typeof permission.action === 'string' ? permission.action : 'permission',
						resources: Array.isArray(permission.resources)
							? permission.resources.filter((item) => typeof item === 'string')
							: [],
						message: typeof permission.message === 'string' ? permission.message : '',
					};
					try {
						await this.worker.event({
							type: 'permission_requested',
							jobId: job.id,
							leaseId,
							sessionId,
							request: payload,
						});
						seen.add(requestId);
						await onPermission?.(payload);
					} catch (eventError) {
						if (eventError instanceof WorkerHttpError && eventError.status === 409) {
							stopped = true;
							return;
						}
						this.logError('Failed to forward permission request', eventError);
					}
				}
			} catch (error) {
				if (signal?.aborted) return;
				this.logError('Permission poll failed', error);
			} finally {
				polling = false;
			}
		};
		const interval = setInterval(() => { void pollOnce(); }, this.config.permissionPollIntervalMs);
		interval.unref?.();
		void pollOnce();
		const abortListener = () => {
			stopped = true;
			clearInterval(interval);
		};
		signal?.addEventListener('abort', abortListener, { once: true });
		return () => {
			stopped = true;
			clearInterval(interval);
			signal?.removeEventListener('abort', abortListener);
		};
	}

	async runTaskJob(job, { signal }) {
		if (job.type === 'create_session') {
			const name = typeof job.payload?.name === 'string' ? job.payload.name : '';
			if (!name) throw new Error('Session name is missing');
			const session = await this.opencode.createSession({
				title: name,
				directory: this.config.opencodeWorkingDirectory,
			});
			return {
				sessionId: session.id,
				title: typeof session.title === 'string' && session.title ? session.title : name,
				cursor: null,
			};
		}
		if (job.type === 'prompt') {
			const sessionId = job.payload?.sessionId;
			const text = job.payload?.text;
			if (typeof sessionId !== 'string' || !sessionId || typeof text !== 'string' || !text.trim()) {
				throw new Error('Prompt job is missing sessionId or text');
			}
			const lastCursor = typeof job.payload?.cursor === 'string' && job.payload.cursor ? job.payload.cursor : null;
			const timeoutSignal = AbortSignal.timeout(this.config.taskTimeoutMs);
			const combinedSignal = combineSignals([signal, timeoutSignal]);
			const stopWatcher = this.startPermissionWatcher({
				job,
				leaseId: job.leaseId,
				sessionId,
				signal: combinedSignal,
				onPermission: () => this.log(`Forwarded permission request for session ${sessionId}`),
			});
			try {
				await this.opencode.prompt({
					sessionId,
					text,
					metadata: {
						source: 'telegram',
						jobId: job.id,
						userId: job.userId,
						chatId: job.chatId,
					},
					signal: combinedSignal,
				});
				await this.opencode.waitIdle(sessionId, {
					signal: combinedSignal,
					timeoutMs: 0,
				});
				const outcome = await this.opencode.getNewMessages(sessionId, lastCursor, { signal });
				if (outcome.error) throw new Error(`OpenCode execution failed: ${outcome.error}`);
				return {
					sessionId,
					text: outcome.text,
					cursor: outcome.cursor,
				};
			} catch (error) {
				if (timeoutSignal.aborted) throw new Error(`OpenCode task timed out after ${this.config.taskTimeoutMs}ms`);
				throw error;
			} finally {
				stopWatcher();
			}
		}
		throw new Error(`Unsupported task job type: ${job.type}`);
	}

	async runControlJob(job, { signal }) {
		if (job.type === 'permission_reply') {
			const sessionId = job.payload?.sessionId;
			const requestId = job.payload?.requestId;
			const decision = job.payload?.decision;
			if (typeof sessionId !== 'string' || typeof requestId !== 'string' || (decision !== 'once' && decision !== 'reject')) {
				throw new Error('Permission reply job is missing sessionId, requestId or decision');
			}
			await this.opencode.replyPermission(sessionId, requestId, decision, { signal });
			return { sessionId, requestId, decision };
		}
		if (job.type === 'cancel') {
			const sessionId = job.payload?.sessionId;
			if (typeof sessionId !== 'string' || !sessionId) throw new Error('Cancel job is missing sessionId');
			const result = await this.opencode.interrupt(sessionId, { signal });
			return { sessionId, interrupted: result.interrupted === true };
		}
		throw new Error(`Unsupported control job type: ${job.type}`);
	}

	async processTaskClaim(claim) {
		const job = { ...claim.job, leaseId: claim.leaseId };
		await this.executeClaim(claim, ({ job: leasedJob, signal }) => this.runTaskJob(
			{ ...leasedJob, leaseId: claim.leaseId },
			{ signal },
		));
	}

	async processControlClaim(claim) {
		await this.executeClaim(claim, ({ job, signal }) => this.runControlJob(job, { signal }));
	}

	async tickTask() {
		if (this.stopped || this.taskActive) return false;
		let claim;
		try {
			claim = await this.worker.poll('task');
		} catch (error) {
			this.logError('Task poll failed', error);
			return false;
		}
		if (!claim?.job) return false;
		this.taskActive = true;
		try {
			await this.processTaskClaim(claim);
		} finally {
			this.taskActive = false;
		}
		return true;
	}

	async tickControl() {
		if (this.stopped) return false;
		let claim;
		try {
			claim = await this.worker.poll('control');
		} catch (error) {
			this.logError('Control poll failed', error);
			return false;
		}
		if (!claim?.job) return false;
		await this.processControlClaim(claim);
		return true;
	}

	async taskLoop() {
		while (!this.stopped) {
			const handled = await this.tickTask();
			if (!handled) await this.fetchSleep(this.config.pollIntervalMs, this.stopController.signal);
		}
	}

	async controlLoop() {
		while (!this.stopped) {
			const handled = await this.tickControl();
			if (!handled) await this.fetchSleep(this.config.controlPollIntervalMs, this.stopController.signal);
		}
	}

	async run() {
		this.stopped = false;
		this.stopController = new AbortController();
		await this.opencode.health();
		this.log('Connected to existing OpenCode service; starting outbound polling');
		this.controlLoopPromise = this.controlLoop();
		this.taskLoopPromise = this.taskLoop();
		await Promise.all([this.controlLoopPromise, this.taskLoopPromise]);
	}
}
