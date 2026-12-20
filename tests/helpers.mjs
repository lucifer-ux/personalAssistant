export class MemoryStorage {
	constructor() {
		this.map = new Map();
		this.alarm = null;
	}

	async get(key) {
		return this.map.get(key);
	}

	async put(key, value) {
		this.map.set(key, structuredClone(value));
	}

	async delete(key) {
		return this.map.delete(key);
	}

	async list({ prefix = '' } = {}) {
		const result = new Map();
		for (const key of [...this.map.keys()].sort()) {
			if (key.startsWith(prefix)) result.set(key, structuredClone(this.map.get(key)));
		}
		return result;
	}

	async setAlarm(time) {
		this.alarm = time;
	}

	async getAlarm() {
		return this.alarm;
	}
}

export function makeDoHarness({ now = () => Date.now(), env = {} } = {}) {
	const storage = new MemoryStorage();
	const state = { storage };
	const effectiveEnv = {
		TELEGRAM_BOT_TOKEN: 'test-bot-token',
		ALLOWED_TELEGRAM_USER_ID: '123',
		ASSISTANT_LEASE_TTL_MS: 30000,
		PERMISSION_TTL_MS: 600000,
		...env,
	};
	return { storage, state, env: effectiveEnv, now };
}

export async function doCall(instance, path, body) {
	const response = await instance.fetch(new Request(`https://assistant${path}`, {
		method: 'POST',
		headers: { 'Content-Type': 'application/json' },
		body: JSON.stringify(body),
	}));
	const payload = await response.json();
	return { status: response.status, payload };
}

export async function listValues(storage, prefix) {
	return [...(await storage.list({ prefix })).values()];
}
