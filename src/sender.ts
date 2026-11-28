import type { WorkerEnv } from './types';
import { NEWSLETTER_TEMPLATE_HTML } from './newsletterTemplate';

const GOOGLE_TOKEN_ENDPOINT = 'https://oauth2.googleapis.com/token';
const GMAIL_SEND_ENDPOINT = 'https://gmail.googleapis.com/gmail/v1/users/me/messages/send';
interface GoogleTokenResponse { access_token?: string; }
interface GmailSendResponse { id?: string; }

function base64Encode(value: string): string {
	const bytes = new TextEncoder().encode(value);
	let binary = '';
	for (const byte of bytes) binary += String.fromCharCode(byte);
	return btoa(binary);
}

function base64UrlEncode(value: string): string {
	return base64Encode(value).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function validateNewsletterTemplate(html: string): void {
	const normalized = html.trim();
	const hasDocumentStructure = /<html\b[\s\S]*<body\b[\s\S]*<\/body>\s*<\/html>/i.test(normalized);
	if (normalized.length < 256 || normalized.length > 200_000 || !hasDocumentStructure) throw new Error('Newsletter template is empty, too large, or missing a complete html/body document');
}

export async function sendNewsletterEmail(env: WorkerEnv, recipient: string): Promise<string> {
	validateNewsletterTemplate(NEWSLETTER_TEMPLATE_HTML);
	return sendEmail(env, recipient, 'Greetings from lucifer-ux, here are this week’s curation', 'This is the current newsletter from the Personal Assistant.', NEWSLETTER_TEMPLATE_HTML);
}

async function createGmailAccessToken(env: WorkerEnv): Promise<string> {
	if (!env.GOOGLE_CLIENT_ID || !env.GOOGLE_CLIENT_SECRET || !env.GOOGLE_REFRESH_TOKEN) throw new Error('Gmail OAuth configuration is missing');
	const response = await fetch(GOOGLE_TOKEN_ENDPOINT, {
		method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
		body: new URLSearchParams({ client_id: env.GOOGLE_CLIENT_ID, client_secret: env.GOOGLE_CLIENT_SECRET, refresh_token: env.GOOGLE_REFRESH_TOKEN, grant_type: 'refresh_token' }),
	});
	if (!response.ok) throw new Error(`Gmail token request failed with status ${response.status}`);
	const token = (await response.json()) as GoogleTokenResponse;
	if (!token.access_token) throw new Error('Gmail token response did not contain an access token');
	return token.access_token;
}

export async function sendEmail(env: WorkerEnv, recipient: string, subject: string, textBody: string, htmlBody?: string): Promise<string> {
	const normalizedRecipient = recipient.trim();
	if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalizedRecipient)) throw new Error('Invalid recipient email address');
	if (!env.GOOGLE_SENDER_EMAIL) throw new Error('Gmail sender email is missing');
	const accessToken = await createGmailAccessToken(env);
	const encodedSubject = `=?UTF-8?B?${base64Encode(subject)}?=`;
	const message = [
		`From: ${env.GOOGLE_SENDER_EMAIL}`, `To: ${normalizedRecipient}`, `Subject: ${encodedSubject}`, 'MIME-Version: 1.0',
		htmlBody ? 'Content-Type: multipart/alternative; boundary="newsletter-boundary"' : 'Content-Type: text/plain; charset="UTF-8"', '',
		htmlBody ? `--newsletter-boundary\r\nContent-Type: text/plain; charset="UTF-8"\r\n\r\n${textBody}\r\n--newsletter-boundary\r\nContent-Type: text/html; charset="UTF-8"\r\n\r\n${htmlBody}\r\n--newsletter-boundary--` : textBody,
	].join('\r\n');
	const response = await fetch(GMAIL_SEND_ENDPOINT, { method: 'POST', headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ raw: base64UrlEncode(message) }) });
	if (!response.ok) throw new Error(`Gmail send request failed with status ${response.status}`);
	const result = (await response.json()) as GmailSendResponse;
	if (!result.id) throw new Error('Gmail send response did not contain a message ID');
	return result.id;
}

async function authorizeEmailRequest(request: Request, env: WorkerEnv): Promise<string | Response> {
	const providedSecret = request.headers.get('X-User-Fetch-Secret');
	if (!providedSecret || providedSecret !== env.USER_FETCH_SECRET) return new Response('Unauthorized', { status: 401 });
	const recipient = new URL(request.url).searchParams.get('to');
	if (!recipient?.trim()) return new Response('Missing to query parameter', { status: 400 });
	return recipient;
}

export async function sendTestEmail(env: WorkerEnv, recipient: string): Promise<string> {
	return sendEmail(env, recipient, 'Personal Assistant test email', 'This is a test email sent by the Personal Assistant.');
}

export async function handleSendEmailRequest(request: Request, env: WorkerEnv): Promise<Response | null> {
	const url = new URL(request.url);
	if (url.pathname !== '/internal/send-email') return null;
	if (request.method !== 'GET') return new Response('Method Not Allowed', { status: 405 });
	const authorizedRecipient = await authorizeEmailRequest(request, env);
	if (authorizedRecipient instanceof Response) return authorizedRecipient;
	try { return Response.json({ sent: true, messageId: await sendTestEmail(env, authorizedRecipient) }); }
	catch (error) { console.error('Test email send failed:', error); return new Response('Test email send failed', { status: 502 }); }
}

export async function handleSendTemplateEmailRequest(request: Request, env: WorkerEnv): Promise<Response | null> {
	const url = new URL(request.url);
	if (url.pathname !== '/internal/send-template-email') return null;
	if (request.method !== 'GET') return new Response('Method Not Allowed', { status: 405 });
	const authorizedRecipient = await authorizeEmailRequest(request, env);
	if (authorizedRecipient instanceof Response) return authorizedRecipient;
	try { return Response.json({ sent: true, messageId: await sendNewsletterEmail(env, authorizedRecipient) }); }
	catch (error) { console.error('Newsletter template email failed:', error); return new Response('Newsletter template email failed', { status: 502 }); }
}
