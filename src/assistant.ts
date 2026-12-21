import type { WorkerEnv } from './types';

const ASSISTANT_COMMAND_PATTERN = /^\/(new|sessions|use|status|cancel|assistant_off)(?:@\w+)?(?:\s|$)/i;
const BRIDGE_PATH_PREFIX = '/internal/bridge/';
const ALLOWED_BRIDGE_ACTIONS = new Set(['poll', 'heartbeat', 'ack', 'event', 'reconcile']);

export function isAssistantCommand(text: string): boolean {
	return ASSISTANT_COMMAND_PATTERN.test(text.trim());
}

export function isAllowedAssistantUser(userId: number | undefined, env: WorkerEnv): boolean {
	return userId !== undefined && (env.ALLOWED_TELEGRAM_USER_ID ?? '')
		.split(',')
		.map((id) => id.trim())
		.includes(String(userId));
}

function timingSafeEqualText(left: string, right: string): boolean {
	const leftBytes = new TextEncoder().encode(left);
	const rightBytes = new TextEncoder().encode(right);
	let diff = leftBytes.length ^ rightBytes.length;
	const length = Math.max(leftBytes.length, rightBytes.length);
	for (let index = 0; index < length; index += 1) {
		diff |= (leftBytes[index] ?? 0) ^ (rightBytes[index] ?? 0);
	}
	return diff === 0;
}

function assistantStub(env: WorkerEnv) {
	if (!env.ASSISTANT_DO) throw new Error('Assistant storage is not configured.');
	return env.ASSISTANT_DO.get(env.ASSISTANT_DO.idFromName('assistant-v1'));
}

export async function callAssistant(
	env: WorkerEnv,
	path: string,
	body: Record<string, unknown>,
): Promise<{ status: number; payload: Record<string, unknown> }> {
	const response = await assistantStub(env).fetch(`https://assistant${path}`, {
		method: 'POST',
		headers: { 'Content-Type': 'application/json' },
		body: JSON.stringify(body),
	});
	let payload: Record<string, unknown> = {};
	try {
		payload = (await response.json()) as Record<string, unknown>;
	} catch {
		payload = {};
	}
	return { status: response.status, payload };
}

export async function handleBridgeRequest(request: Request, env: WorkerEnv): Promise<Response | null> {
	const url = new URL(request.url);
	if (!url.pathname.startsWith(BRIDGE_PATH_PREFIX)) return null;
	if (request.method !== 'POST') return new Response('Method Not Allowed', { status: 405 });
	if (!env.BRIDGE_TOKEN) return new Response('Bridge is not configured', { status: 503 });
	const provided = request.headers.get('X-Bridge-Token') ?? '';
	if (!provided || !timingSafeEqualText(provided, env.BRIDGE_TOKEN)) {
		return new Response('Unauthorized', { status: 401 });
	}
	const action = url.pathname.slice(BRIDGE_PATH_PREFIX.length);
	if (!ALLOWED_BRIDGE_ACTIONS.has(action)) return new Response('Not Found', { status: 404 });
	let body: Record<string, unknown>;
	try {
		body = (await request.json()) as Record<string, unknown>;
	} catch {
		return new Response('Invalid JSON body', { status: 400 });
	}
	const result = await callAssistant(env, `/bridge/${action}`, body);
	return new Response(JSON.stringify(result.payload), {
		status: result.status,
		headers: { 'Content-Type': 'application/json' },
	});
}
