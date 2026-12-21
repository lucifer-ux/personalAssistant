import { readFile } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';

export class OpenCodeError extends Error {
	constructor(message, status = 0, tag = '') {
		super(message);
		this.name = 'OpenCodeError';
		this.status = status;
		this.tag = tag;
	}
}

function sanitizeErrorText(text, maxLength = 500) {
	return String(text ?? '').replace(/[\r\n]+/g, ' ').slice(0, maxLength);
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

export function discoverOpenCodeServerUrl(env = process.env) {
	if (env.OPENCODE_SERVER_URL) return env.OPENCODE_SERVER_URL.replace(/\/+$/, '');
	const result = spawnSync('opencode', ['service', 'status'], { encoding: 'utf8', timeout: 5000 });
	const match = `${result.stdout ?? ''}\n${result.stderr ?? ''}`.match(/https?:\/\/[^\s]+/);
	if (match) return match[0].replace(/\/+$/, '');
	return 'http://127.0.0.1:49374';
}

export class OpenCodeClient {
	constructor({ baseUrl, serviceFile, fetchImpl = fetch, requestTimeoutMs = 15000, serviceUsername = 'opencode' }) {
		this.baseUrl = baseUrl.replace(/\/+$/, '');
		this.serviceFile = serviceFile;
		this.fetchImpl = fetchImpl;
		this.requestTimeoutMs = requestTimeoutMs;
		this.serviceUsername = serviceUsername;
		this.passwordPromise = null;
	}

	async loadPassword() {
		if (!this.passwordPromise) {
			this.passwordPromise = (async () => {
				let raw;
				try {
					raw = await readFile(this.serviceFile, 'utf8');
				} catch {
					throw new OpenCodeError(`Unable to read OpenCode service file: ${this.serviceFile}`);
				}
				let parsed;
				try {
					parsed = JSON.parse(raw);
				} catch {
					throw new OpenCodeError(`OpenCode service file is not valid JSON: ${this.serviceFile}`);
				}
				if (typeof parsed?.password !== 'string' || !parsed.password) {
					throw new OpenCodeError(`OpenCode service file has no password: ${this.serviceFile}`);
				}
				return parsed.password;
			})();
		}
		return this.passwordPromise;
	}

	async authorizationHeader() {
		const password = await this.loadPassword();
		return `Basic ${Buffer.from(`${this.serviceUsername}:${password}`, 'utf8').toString('base64')}`;
	}

	async request(pathname, { method = 'GET', body, signal, timeoutMs = this.requestTimeoutMs } = {}) {
		const authorization = await this.authorizationHeader();
		const timeoutSignal = timeoutMs > 0 ? AbortSignal.timeout(timeoutMs) : undefined;
		const combinedSignal = combineSignals([signal, timeoutSignal]);
		let response;
		try {
			response = await this.fetchImpl(`${this.baseUrl}${pathname}`, {
				method,
				headers: {
					Authorization: authorization,
					Accept: 'application/json',
					...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
				},
				body: body !== undefined ? JSON.stringify(body) : undefined,
				signal: combinedSignal,
			});
		} catch (error) {
			if (error?.name === 'TimeoutError' || error?.name === 'AbortError') {
				throw new OpenCodeError(`OpenCode request aborted or timed out: ${method} ${pathname}`);
			}
			throw new OpenCodeError(`OpenCode request failed: ${method} ${pathname}: ${sanitizeErrorText(error?.message, 200)}`);
		}
		if (response.status === 204) return null;
		const contentType = response.headers?.get?.('content-type') ?? '';
		const rawBody = await response.text().catch(() => '');
		let payload = null;
		if (rawBody) {
			try {
				payload = JSON.parse(rawBody);
			} catch {
				payload = null;
			}
		}
		if (!response.ok) {
			const tag = typeof payload?._tag === 'string' ? payload._tag : '';
			const message = typeof payload?.message === 'string'
				? payload.message
				: contentType.includes('json')
					? rawBody
					: response.statusText || rawBody;
			const status = response.status;
			if (status === 401 || status === 403) throw new OpenCodeError('OpenCode authentication failed', status, tag);
			throw new OpenCodeError(
				`OpenCode request failed with status ${status}${tag ? ` (${tag})` : ''}: ${sanitizeErrorText(message)}`,
				status,
				tag,
			);
		}
		return payload;
	}

	async health() {
		return this.request('/api/info', { timeoutMs: 5000 });
	}

	async createSession({ title, directory }) {
		const response = await this.request('/api/session', {
			method: 'POST',
			body: { title, location: { directory } },
		});
		const session = response?.data ?? response;
		if (!session || typeof session.id !== 'string' || !session.id) {
			throw new OpenCodeError('OpenCode session creation returned no session ID');
		}
		return session;
	}

	async prompt({ sessionId, text, metadata, signal }) {
		const response = await this.request(`/api/session/${encodeURIComponent(sessionId)}/prompt`, {
			method: 'POST',
			body: { text, metadata },
			signal,
		});
		return response?.data ?? response;
	}

	async waitIdle(sessionId, { signal, timeoutMs } = {}) {
		await this.request(`/api/experimental/session/${encodeURIComponent(sessionId)}/wait`, {
			method: 'POST',
			signal,
			timeoutMs: timeoutMs ?? 0,
		});
	}

	async listMessages({ sessionId, order = 'desc', limit = 100, cursor, signal }) {
		const params = new URLSearchParams();
		params.set('order', order);
		params.set('limit', String(limit));
		if (cursor) params.set('cursor', cursor);
		const response = await this.request(
			`/api/session/${encodeURIComponent(sessionId)}/message?${params.toString()}`,
			{ signal },
		);
		return {
			data: Array.isArray(response?.data) ? response.data : [],
			cursor: response?.cursor ?? {},
		};
	}

	async getNewMessages(sessionId, lastCursor, { signal, maxPages = 20 } = {}) {
		const collected = [];
		let cursor;
		let foundCursor = !lastCursor;
		for (let page = 0; page < maxPages; page += 1) {
			const result = await this.listMessages({ sessionId, order: 'desc', limit: 100, cursor, signal });
			for (const message of result.data) {
				if (lastCursor && message.id === lastCursor) {
					foundCursor = true;
					break;
				}
				collected.push(message);
			}
			if (foundCursor) break;
			const next = result.cursor?.next;
			if (!next || next === cursor) break;
			cursor = next;
		}
		collected.sort((left, right) => (left.time?.created ?? 0) - (right.time?.created ?? 0));
		const newest = collected.at(-1);
		const cursorValue = newest?.id ?? lastCursor ?? null;
		let text = '';
		const errors = [];
		for (const message of collected) {
			if (message.type === 'assistant') {
				if (Array.isArray(message.content)) {
					for (const part of message.content) {
						if (part?.type === 'text' && typeof part.text === 'string' && part.text) {
							text += (text ? '\n' : '') + part.text;
						}
					}
				}
				if (message.error?.message) errors.push(String(message.error.message));
			}
			if (message.type === 'idle' && message.error?.message) errors.push(String(message.error.message));
		}
		return {
			text: text.trim(),
			cursor: typeof cursorValue === 'string' ? cursorValue : null,
			error: errors.length > 0 ? sanitizeErrorText(errors.at(-1)) : null,
		};
	}

	async listPermissions(sessionId, { signal } = {}) {
		const response = await this.request(`/api/session/${encodeURIComponent(sessionId)}/permission`, { signal });
		return Array.isArray(response?.data) ? response.data : [];
	}

	async replyPermission(sessionId, requestId, decision, { signal } = {}) {
		await this.request(
			`/api/session/${encodeURIComponent(sessionId)}/permission/${encodeURIComponent(requestId)}/reply`,
			{ method: 'POST', body: { decision }, signal },
		);
		return { decision };
	}

	async interrupt(sessionId, { signal } = {}) {
		const response = await this.request(`/api/session/${encodeURIComponent(sessionId)}/interrupt`, {
			method: 'POST',
			signal,
		});
		return { interrupted: response?.interrupted === true };
	}
}
