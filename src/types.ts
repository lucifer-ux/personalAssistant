export interface EmailApprovalDurableObjectId { toString(): string; }
export interface EmailApprovalDurableObjectStub { fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response>; }
export interface EmailApprovalDurableObjectNamespace { idFromName(name: string): EmailApprovalDurableObjectId; get(id: EmailApprovalDurableObjectId): EmailApprovalDurableObjectStub; }
export enum Classification { EMAIL_WORKFLOW = 'email_workflow', WAITLIST = 'waitlist', DEVELOPMENT_TASK = 'development_task', LIST_SUBSCRIBERS = 'list_subscribers', SEND_EMAIL = 'send_email' }
export const CLASSIFICATION_LABELS: Record<Classification, string> = {
	[Classification.EMAIL_WORKFLOW]: 'email workflow', [Classification.WAITLIST]: 'waitlist', [Classification.DEVELOPMENT_TASK]: 'development task',
	[Classification.LIST_SUBSCRIBERS]: 'subscriber email listing', [Classification.SEND_EMAIL]: 'send newsletter email',
};
export enum ApprovalCallbackData { APPROVED = 'approval:approved', DECLINED = 'approval:declined' }
export enum EmailMode { TEST = 'test', ACTUAL = 'actual' }
export interface WorkerEnv {
	TELEGRAM_BOT_TOKEN: string; TELEGRAM_WEBHOOK_SECRET: string; OPENROUTER_API_KEY: string; GOOGLE_SERVICE_ACCOUNT_EMAIL: string;
	GOOGLE_PRIVATE_KEY: string; GOOGLE_SPREADSHEET_ID: string; USER_FETCH_SECRET: string; ALLOWED_TELEGRAM_USER_ID: string;
	GOOGLE_CLIENT_ID: string; GOOGLE_CLIENT_SECRET: string; GOOGLE_REFRESH_TOKEN: string; GOOGLE_SENDER_EMAIL: string;
	EMAIL_APPROVAL_DO: EmailApprovalDurableObjectNamespace;
	BRIDGE_TOKEN: string; ASSISTANT_DO: EmailApprovalDurableObjectNamespace;
}
export interface ApprovalRequestState {
	id: string; telegramUserId: number; chatId: number; recipients: string[]; mode: EmailMode;
	createdAt: number; expiresAt: number; consumed: boolean; declined: boolean;
}
export function isClassification(value: string): value is Classification {
	return Object.values(Classification).some((classification: Classification) => classification === value);
}
