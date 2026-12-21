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

	async safeAck(claim, { ok, result, error, executionIdle }) {
		const deadline = Date.now() + Math.max(1000, this.config.heartbeatIntervalMs * 2);
		for (let attempt = 0; attempt < 3; attempt += 1) {
			try {
				await this.worker.ack(claim.job.id, claim.leaseId, { ok, result, error, executionIdle });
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

	async reconcileSession(sessionId) {
		const timeoutMs = this.config.reconcileTimeoutMs ?? 15000;
		let interrupted = false;
		try {
			const interruptTimeout = Math.min(timeoutMs, this.config.requestTimeoutMs ?? timeoutMs);
			const result = await this.opencode.interrupt(sessionId, { signal: AbortSignal.timeout(interruptTimeout) });
			interrupted = result?.interrupted === true;
		} catch (error) {
			return { idle: false, interrupted: false, reason: `interrupt failed: ${errorMessage(error)}` };
		}
		const controller = new AbortController();
		const timer = setTimeout(() => controller.abort(new Error('idle confirmation timed out')), timeoutMs);
		try {
			await this.opencode.waitIdle(sessionId, { signal: controller.signal, timeoutMs: 0 });
			return { idle: true, interrupted };
		} catch (error) {
			return {
				idle: false,
				interrupted,
				reason: controller.signal.aborted ? `idle confirmation timed out after ${timeoutMs}ms` : errorMessage(error),
			};
		} finally {
			clearTimeout(timer);
		}
	}

	async reportReconciliation({ sessionId, jobId, idle, reason }) {
		if (typeof this.worker.reconcile !== 'function') return;
		try {
			await this.worker.reconcile({
				sessionId,
				jobId,
				status: idle ? 'reconciled' : 'uncertain',
				...(idle ? {} : { detail: reason || 'execution state could not be confirmed idle' }),
			});
		} catch (error) {
			this.logError('Failed to report execution reconciliation', error);
		}
	}

	async processReconciliations(reconciliations) {
		let allIdle = true;
		for (const reconciliation of reconciliations) {
			if (!reconciliation || typeof reconciliation.sessionId !== 'string') continue;
			const result = await this.reconcileSession(reconciliation.sessionId);
			if (!result.idle) allIdle = false;
			await this.reportReconciliation({
				sessionId: reconciliation.sessionId,
				jobId: reconciliation.jobId,
				idle: result.idle,
				reason: result.reason,
			});
			this.log(`Reconciled session ${reconciliation.sessionId}: ${result.idle ? 'idle confirmed' : `uncertain (${result.reason ?? 'unknown'})`}`);
		}
		return allIdle;
	}

	async executeClaim(claim, handler) {
		const { job, leaseId } = claim;
		let leaseLost = false;
		let executionIdle;
		const markExecutionIdle = (value) => { executionIdle = value === true; };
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
		const sessionId = typeof job.payload?.sessionId === 'string' ? job.payload.sessionId : '';
		try {
			const result = await handler({
				job,
				leaseId,
				heartbeatIntervalMs: this.config.heartbeatIntervalMs,
				signal: combineSignals([leaseController.signal, this.stopController.signal]),
				markExecutionIdle,
			});
			if (leaseLost || this.stopped) {
				if (job.type === 'prompt' && sessionId && executionIdle !== undefined) {
					await this.reportReconciliation({ sessionId, jobId: job.id, idle: executionIdle, reason: 'bridge stopped or lost lease' });
				}
				this.log(`Lease was lost or bridge stopped before ${job.type} completed; result was not acknowledged`);
				return;
			}
			await this.safeAck(claim, {
				ok: true,
				result,
				executionIdle: job.type === 'prompt' ? executionIdle === true : undefined,
			});
		} catch (error) {
			if (job.type === 'prompt' && sessionId && executionIdle !== undefined && (leaseLost || this.stopped)) {
				await this.reportReconciliation({ sessionId, jobId: job.id, idle: executionIdle, reason: errorMessage(error) });
			}
			if (leaseLost || this.stopped) {
				this.logError(`${job.type} did not complete and was not acknowledged`, error);
				return;
			}
			await this.safeAck(claim, {
				ok: false,
				error: errorMessage(error),
				executionIdle: job.type === 'prompt' ? executionIdle === true : undefined,
			});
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

	async runTaskJob(job, { signal, markExecutionIdle }) {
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
				const outcome = await this.opencode.getNewMessages(sessionId, lastCursor, { signal: combinedSignal });
				if (outcome.error) {
					markExecutionIdle?.(true);
					throw new Error(`OpenCode execution failed: ${outcome.error}`);
				}
				markExecutionIdle?.(true);
				return {
					sessionId,
					text: outcome.text,
					cursor: outcome.cursor,
				};
			} catch (error) {
				stopWatcher();
				const timedOut = timeoutSignal.aborted;
				const reconciliation = await this.reconcileSession(sessionId);
				markExecutionIdle?.(reconciliation.idle);
				if (timedOut) {
					throw new Error(
						`OpenCode task timed out after ${this.config.taskTimeoutMs}ms` +
						(reconciliation.idle ? ' (interrupted and confirmed idle)' : `; execution state remains uncertain: ${reconciliation.reason ?? 'idle not confirmed'}`),
					);
				}
				if (!reconciliation.idle) {
					throw new Error(`${errorMessage(error)}; execution state remains uncertain: ${reconciliation.reason ?? 'idle not confirmed'}`);
				}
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
		await this.executeClaim(claim, ({ signal, markExecutionIdle }) => this.runTaskJob(
			{ ...claim.job, leaseId: claim.leaseId },
			{ signal, markExecutionIdle },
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
		if (Array.isArray(claim?.reconciliations) && claim.reconciliations.length > 0) {
			return this.processReconciliations(claim.reconciliations);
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

	async runActiveTaskClaim(claim) {
		this.taskActive = true;
		const controlController = new AbortController();
		const controlLoop = (async () => {
			while (!this.stopped && !controlController.signal.aborted) {
				const handled = await this.tickControl();
				if (!handled && !controlController.signal.aborted) {
					await this.fetchSleep(
						this.config.activeControlPollIntervalMs,
						combineSignals([this.stopController.signal, controlController.signal]),
					);
				}
			}
		})();
		try {
			await this.processTaskClaim(claim);
		} finally {
			controlController.abort();
			this.taskActive = false;
			await controlLoop.catch((error) => this.logError('Active control loop failed', error));
		}
	}

	async run() {
		this.stopped = false;
		this.stopController = new AbortController();
		await this.opencode.health();
		this.log('Connected to existing OpenCode service; starting outbound polling');
		while (!this.stopped) {
			let handled = false;
			let poll;
			try {
				poll = await this.worker.poll('any');
			} catch (error) {
				this.logError('Poll failed', error);
			}
			if (poll) {
				try {
					if (Array.isArray(poll.reconciliations) && poll.reconciliations.length > 0) {
						handled = await this.processReconciliations(poll.reconciliations);
					} else if (poll.job) {
						if (poll.job.lane === 'control') {
							await this.processControlClaim(poll);
						} else {
							await this.runActiveTaskClaim(poll);
						}
						handled = true;
					}
				} catch (error) {
					this.logError('Bridge work handling failed', error);
					handled = false;
				}
			}
			if (!handled && !this.stopped) {
				await this.fetchSleep(this.config.idlePollIntervalMs, this.stopController.signal);
			}
		}
	}
}
