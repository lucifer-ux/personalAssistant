import os from 'node:os';
import path from 'node:path';

function expandHome(value, homeDirectory) {
	if (value === '~') return homeDirectory;
	if (value.startsWith('~/')) return path.join(homeDirectory, value.slice(2));
	return value;
}

function positiveInteger(value, fallback) {
	const parsed = Number(value);
	return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : fallback;
}

export function loadConfig(env = process.env) {
	const workerUrl = (env.WORKER_URL ?? '').replace(/\/+$/, '');
	const bridgeToken = env.BRIDGE_TOKEN ?? '';
	if (!workerUrl) throw new Error('Missing required bridge configuration: WORKER_URL');
	if (!bridgeToken) throw new Error('Missing required bridge configuration: BRIDGE_TOKEN');
	const homeDirectory = os.homedir();
	const config = {
		workerUrl,
		bridgeToken,
		workerId: env.BRIDGE_WORKER_ID || `${os.hostname()}-${process.pid}`,
		opencodeServerUrl: env.OPENCODE_SERVER_URL || null,
		opencodeServiceFile: expandHome(env.OPENCODE_SERVICE_FILE || '~/.config/opencode/service.json', homeDirectory),
		opencodeWorkingDirectory: env.OPENCODE_WORKING_DIRECTORY || '/home/lucifer/workspace',
		// One combined poll while idle; active work polls only the control lane plus lease heartbeats.
		idlePollIntervalMs: positiveInteger(env.BRIDGE_IDLE_POLL_INTERVAL_MS ?? env.BRIDGE_POLL_INTERVAL_MS, 15000),
		activeControlPollIntervalMs: positiveInteger(env.BRIDGE_ACTIVE_CONTROL_POLL_MS ?? env.BRIDGE_CONTROL_POLL_INTERVAL_MS, 2000),
		heartbeatIntervalMs: positiveInteger(env.BRIDGE_HEARTBEAT_INTERVAL_MS, 10000),
		permissionPollIntervalMs: positiveInteger(env.BRIDGE_PERMISSION_POLL_MS, 2000),
		taskTimeoutMs: positiveInteger(env.BRIDGE_TASK_TIMEOUT_MS, 3600000),
		reconcileTimeoutMs: positiveInteger(env.BRIDGE_RECONCILE_TIMEOUT_MS, 15000),
		requestTimeoutMs: positiveInteger(env.BRIDGE_REQUEST_TIMEOUT_MS, 15000),
	};
	return config;
}
