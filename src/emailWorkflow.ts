import { listActiveSubscriberEmails } from './subscribers';
import { sendNewsletterEmail } from './sender';
import { EmailMode, ApprovalRequestState, WorkerEnv } from './types';

const STATE_TTL_MS = 15 * 60 * 1000;
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export interface EmailRequestPlan { recipients: string[]; isSpreadsheetAudience: boolean; }
function approvalStub(env: WorkerEnv) { if (!env.EMAIL_APPROVAL_DO) throw new Error('Email approval storage is not configured.'); return env.EMAIL_APPROVAL_DO.get(env.EMAIL_APPROVAL_DO.idFromName('email-approvals')); }
function normalizeEmails(emails: string[]): string[] { const seen = new Set<string>(); const result: string[] = []; for (const email of emails.map((value) => value.trim().toLowerCase())) if (EMAIL_PATTERN.test(email) && !seen.has(email)) { seen.add(email); result.push(email); } return result; }

export function extractEmailRequestPlan(message: string): { kind: 'all' | 'top' | 'explicit' | 'invalid'; limit?: number; emails?: string[] } {
	const lowerMessage = message.toLowerCase();
	if (/\b(all|every|everyone)\b/.test(lowerMessage) && /\b(subscriber|email|list)\b/.test(lowerMessage)) return { kind: 'all' };
	const topMatch = message.match(/\btop\s+(-?\d+)\b/i);
	if (topMatch) { const limit = Number(topMatch[1]); return Number.isSafeInteger(limit) && limit > 0 ? { kind: 'top', limit: Math.min(limit, 1000) } : { kind: 'invalid' }; }
	const emails = normalizeEmails(message.match(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi) ?? []);
	return emails.length > 0 ? { kind: 'explicit', emails } : { kind: 'invalid' };
}

export async function resolveEmailRequest(message: string, env: WorkerEnv): Promise<EmailRequestPlan> {
	const request = extractEmailRequestPlan(message);
	if (request.kind === 'invalid') throw new Error('Include a recipient email address, “top N”, or all subscribers.');
	if (request.kind === 'explicit') return { recipients: request.emails ?? [], isSpreadsheetAudience: false };
	const recipients = await listActiveSubscriberEmails(env, request.kind === 'top' ? request.limit : undefined);
	if (recipients.length === 0) throw new Error('No active subscriber email addresses were found.');
	return { recipients, isSpreadsheetAudience: true };
}

async function readState(response: Response): Promise<ApprovalRequestState> { if (!response.ok) throw new Error(await response.text()); return (await response.json()) as ApprovalRequestState; }
export async function createEmailApproval(env: WorkerEnv, telegramUserId: number, chatId: number, plan: EmailRequestPlan): Promise<ApprovalRequestState> {
	const now = Date.now(); const state: ApprovalRequestState = { id: crypto.randomUUID(), telegramUserId, chatId, recipients: normalizeEmails(plan.recipients), mode: EmailMode.TEST, createdAt: now, expiresAt: now + STATE_TTL_MS, consumed: false, declined: false };
	return readState(await approvalStub(env).fetch('https://approval/create', { method: 'POST', body: JSON.stringify({ operation: 'create', state }) }));
}
export async function getEmailApproval(env: WorkerEnv, id: string): Promise<ApprovalRequestState> { return readState(await approvalStub(env).fetch('https://approval/get', { method: 'POST', body: JSON.stringify({ operation: 'get', id }) })); }
export async function setEmailMode(env: WorkerEnv, state: ApprovalRequestState, mode: EmailMode): Promise<ApprovalRequestState> { if (state.consumed || state.declined || state.expiresAt <= Date.now()) throw new Error('Approval expired or already used.'); return readState(await approvalStub(env).fetch('https://approval/mode', { method: 'POST', body: JSON.stringify({ operation: 'mode', id: state.id, mode }) })); }
export async function consumeEmailApproval(env: WorkerEnv, state: ApprovalRequestState): Promise<ApprovalRequestState> { return readState(await approvalStub(env).fetch('https://approval/consume', { method: 'POST', body: JSON.stringify({ operation: 'consume', id: state.id }) })); }
export async function declineEmailApproval(env: WorkerEnv, state: ApprovalRequestState): Promise<ApprovalRequestState> { return readState(await approvalStub(env).fetch('https://approval/decline', { method: 'POST', body: JSON.stringify({ operation: 'decline', id: state.id }) })); }

export interface NewsletterDeliveryResult { recipient: string; index: number; total: number; ok: boolean; }
export class NewsletterDeliveryError extends Error {
	constructor(public readonly sentCount: number, public readonly failedRecipient: string) { super(`Newsletter delivery failed for ${failedRecipient} after ${sentCount} successful send(s)`); }
}

export async function sendApprovedNewsletter(env: WorkerEnv, state: ApprovalRequestState, onProgress?: (result: NewsletterDeliveryResult) => Promise<void>): Promise<number> {
	const recipients = state.mode === EmailMode.TEST ? normalizeEmails([env.GOOGLE_SENDER_EMAIL, ...state.recipients]) : state.recipients;
	for (let index = 0; index < recipients.length; index += 1) {
		const recipient = recipients[index];
		try {
			await sendNewsletterEmail(env, recipient);
		} catch (error) {
			try { if (onProgress) await onProgress({ recipient, index: index + 1, total: recipients.length, ok: false }); } catch (notificationError) { console.error('Delivery failure notification failed:', notificationError); }
			throw new NewsletterDeliveryError(index, recipient);
		}
		try { if (onProgress) await onProgress({ recipient, index: index + 1, total: recipients.length, ok: true }); } catch (notificationError) { console.error('Delivery success notification failed:', notificationError); }
	}
	return recipients.length;
}
