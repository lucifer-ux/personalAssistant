import { ApprovalRequestState, EmailMode } from './types';
interface DurableObjectStorageLike { get<T>(key: string): Promise<T | undefined>; put<T>(key: string, value: T): Promise<void>; }
interface DurableObjectStateLike { storage: DurableObjectStorageLike; }

export class EmailApprovalDurableObject {
	constructor(private readonly state: DurableObjectStateLike) {}

	async fetch(request: Request): Promise<Response> {
		const body = (await request.json()) as { operation: string; state?: ApprovalRequestState; id?: string; mode?: EmailMode };
		if (body.operation === 'create' && body.state) {
			await this.state.storage.put(body.state.id, body.state);
			return Response.json(body.state);
		}
		if (!body.id) return new Response('Missing approval ID', { status: 400 });
		const current = await this.state.storage.get<ApprovalRequestState>(body.id);
		if (!current) return new Response('Approval not found', { status: 404 });
		if (body.operation === 'get') return Response.json(current);
		if (current.consumed || current.declined || current.expiresAt <= Date.now()) return new Response('Approval expired or already used', { status: 409 });
		if (body.operation === 'mode' && body.mode) {
			const updated = { ...current, mode: body.mode };
			await this.state.storage.put(body.id, updated);
			return Response.json(updated);
		}
		if (body.operation === 'consume' || body.operation === 'decline') {
			const terminal = { ...current, consumed: body.operation === 'consume', declined: body.operation === 'decline' };
			await this.state.storage.put(body.id, terminal);
			return Response.json(terminal);
		}
		return new Response('Unknown operation', { status: 400 });
	}
}
