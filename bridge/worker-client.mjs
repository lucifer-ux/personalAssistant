export class WorkerHttpError extends Error {
	constructor(message, status = 0, payload = null) {
		super(message);
		this.name = 'WorkerHttpError';
		this.status = status;
		this.payload = payload;
	}
}

export class BridgeWorkerClient {
	constructor({ baseUrl, token, workerId, fetchImpl = fetch, requestTimeoutMs = 15000 }) {
		this.baseUrl = baseUrl.replace(/\/+$/, '');
		this.token = token;
		this.workerId = workerId;
		this.fetchImpl = fetchImpl;
		this.requestTimeoutMs = requestTimeoutMs;
	}

	async post(action, body, { signal } = {}) {
		let response;
		const timeoutSignal = AbortSignal.timeout(this.requestTimeoutMs);
		const combined = signal && typeof AbortSignal.any === 'function' ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
		try {
			response = await this.fetchImpl(`${this.baseUrl}/internal/bridge/${action}`, {
				method: 'POST',
				headers: {
					'Content-Type': 'application/json',
					'X-Bridge-Token': this.token,
				},
				body: JSON.stringify(body),
				signal: combined,
			});
		} catch (error) {
			throw new WorkerHttpError(`Bridge worker request failed: ${action}: ${String(error?.message ?? 'network error').slice(0, 200)}`);
		}
		const raw = await response.text().catch(() => '');
		let payload = null;
		if (raw) {
			try {
				payload = JSON.parse(raw);
			} catch {
				payload = null;
			}
		}
		if (!response.ok) {
			const reason = typeof payload?.error === 'string' ? payload.error : `HTTP ${response.status}`;
			throw new WorkerHttpError(`${action} failed: ${reason}`, response.status, payload);
		}
		return payload ?? {};
	}

	async poll(lane) {
		return this.post('poll', { workerId: this.workerId, lane });
	}

	async heartbeat(jobId, leaseId) {
		return this.post('heartbeat', { workerId: this.workerId, jobId, leaseId });
	}

	async ack(jobId, leaseId, { ok, result, error, executionIdle }) {
		return this.post('ack', {
			workerId: this.workerId,
			jobId,
			leaseId,
			ok,
			...(result !== undefined ? { result } : {}),
			...(error !== undefined ? { error } : {}),
			...(executionIdle !== undefined ? { executionIdle } : {}),
		});
	}

	async event(event) {
		return this.post('event', { workerId: this.workerId, ...event });
	}

	async reconcile({ sessionId, jobId, status, detail }) {
		return this.post('reconcile', {
			workerId: this.workerId,
			sessionId,
			...(jobId ? { jobId } : {}),
			status,
			...(detail ? { detail } : {}),
		});
	}
}
