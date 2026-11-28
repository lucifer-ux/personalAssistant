import { Bot, InlineKeyboard, webhookCallback } from 'grammy';
import { classifyMessage } from './jev';
import { APPROVED_MESSAGE, CLASSIFICATION_FAILURE_MESSAGE, DECLINED_MESSAGE, classificationApprovalMessage, subscriberListMessage } from './stringMessage';
import { handleUserFetchRequest } from './userFetch';
import { listActiveSubscriberEmails } from './subscribers';
import { createEmailApproval, consumeEmailApproval, declineEmailApproval, getEmailApproval, resolveEmailRequest, sendApprovedNewsletter, setEmailMode } from './emailWorkflow';
import { ApprovalCallbackData, Classification, EmailMode, WorkerEnv } from './types';
export { EmailApprovalDurableObject } from './emailApprovalDurableObject';

const EMAIL_MODE_CALLBACK = /^email:mode:([a-f0-9-]+):(test|actual)$/i;
const EMAIL_CONFIRM_CALLBACK = /^email:confirm:([a-f0-9-]+)$/i;
const EMAIL_DECLINE_CALLBACK = /^email:decline:([a-f0-9-]+)$/i;
function isAllowedTelegramUser(userId: number | undefined, env: WorkerEnv): boolean { return userId !== undefined && (env.ALLOWED_TELEGRAM_USER_ID ?? '').split(',').map((id) => id.trim()).includes(String(userId)); }
function emailSummary(recipients: string[]): string { const shown = recipients.slice(0, 20).join(', '); return recipients.length > 20 ? `${shown}, … (${recipients.length} total)` : `${shown} (${recipients.length} total)`; }

export default {
	async fetch(request: Request, env: WorkerEnv): Promise<Response> {
		const userFetchResponse = await handleUserFetchRequest(request, env); if (userFetchResponse) return userFetchResponse;
		const url = new URL(request.url); if (request.method !== 'POST' || url.pathname !== '/') return new Response('Not Found', { status: 404 });
		if (request.headers.get('X-Telegram-Bot-Api-Secret-Token') !== env.TELEGRAM_WEBHOOK_SECRET) return new Response('Unauthorized', { status: 401 });
		const bot = new Bot(env.TELEGRAM_BOT_TOKEN);
		bot.on('message:text', async (ctx) => {
			try {
				const message = ctx.message.text; const classification = await classifyMessage(message, env.OPENROUTER_API_KEY);
				if (classification === Classification.SEND_EMAIL || classification === Classification.EMAIL_WORKFLOW) {
					if (!isAllowedTelegramUser(ctx.from?.id, env)) { await ctx.reply('You are not authorized to send emails.'); return; }
					const plan = await resolveEmailRequest(message, env); const approval = await createEmailApproval(env, ctx.from.id, ctx.chat.id, plan);
					const keyboard = new InlineKeyboard().text('Test', `email:mode:${approval.id}:test`).text('Actual', `email:mode:${approval.id}:actual`);
					await ctx.reply(`I found ${plan.recipients.length} recipient(s):\n${emailSummary(plan.recipients)}\n\nChoose the send mode. Test also sends a copy to ${env.GOOGLE_SENDER_EMAIL}.`, { reply_markup: keyboard }); return;
				}
				if (classification === Classification.LIST_SUBSCRIBERS) {
					if (!isAllowedTelegramUser(ctx.from?.id, env)) { await ctx.reply('You are not authorized to list subscribers.'); return; }
					const topMatch = message.match(/\btop\s+(-?\d+)\b/i); const requestedLimit = topMatch ? Number(topMatch[1]) : null;
					if (requestedLimit !== null && (!Number.isSafeInteger(requestedLimit) || requestedLimit <= 0)) { await ctx.reply('The requested subscriber count must be a positive integer.'); return; }
					await ctx.reply(subscriberListMessage(await listActiveSubscriberEmails(env, requestedLimit === null ? undefined : Math.min(requestedLimit, 1000)))); return;
				}
				const keyboard = new InlineKeyboard().text('Approved', ApprovalCallbackData.APPROVED).text('Declined', ApprovalCallbackData.DECLINED); await ctx.reply(classificationApprovalMessage(classification, message), { reply_markup: keyboard });
			} catch (error) { console.error('Message workflow failed:', error); await ctx.reply(CLASSIFICATION_FAILURE_MESSAGE); }
		});
		bot.callbackQuery(EMAIL_MODE_CALLBACK, async (ctx) => {
			try {
				const [, id, rawMode] = ctx.match as RegExpMatchArray; const state = await getEmailApproval(env, id);
				if (state.telegramUserId !== ctx.from.id || state.chatId !== ctx.chat?.id || state.expiresAt <= Date.now() || state.consumed || state.declined) { await ctx.answerCallbackQuery('This approval is not valid.'); return; }
				const updated = await setEmailMode(env, state, rawMode.toLowerCase() as EmailMode); await ctx.answerCallbackQuery();
				const keyboard = new InlineKeyboard().text('Approve send', `email:confirm:${updated.id}`).text('Decline', `email:decline:${updated.id}`);
				await ctx.reply(`Confirm ${updated.mode.toUpperCase()} send to:\n${emailSummary(updated.recipients)}${updated.mode === EmailMode.TEST ? `\n\nTest copy will also go to ${env.GOOGLE_SENDER_EMAIL}.` : ''}\n\nThis approval expires in 15 minutes.`, { reply_markup: keyboard });
			} catch { await ctx.answerCallbackQuery('This approval is no longer available.'); }
		});
		bot.callbackQuery(EMAIL_CONFIRM_CALLBACK, async (ctx) => {
			try {
				const [, id] = ctx.match as RegExpMatchArray; const state = await getEmailApproval(env, id);
				if (state.telegramUserId !== ctx.from.id || state.chatId !== ctx.chat?.id) { await ctx.answerCallbackQuery('This approval belongs to another user.'); return; }
				const consumed = await consumeEmailApproval(env, state); await ctx.answerCallbackQuery();
				const count = await sendApprovedNewsletter(env, consumed, async ({ recipient, index, total, ok }) => {
					await ctx.reply(ok ? `Newsletter sent to ${recipient} (${index}/${total}).` : `Newsletter could not be sent to ${recipient} (${index}/${total}). Delivery stopped; earlier confirmations remain valid.`);
				});
				await ctx.reply(`${consumed.mode === EmailMode.TEST ? 'Test' : 'Actual'} newsletter delivery completed for ${count} recipient(s).`);
			} catch (error) { console.error('Newsletter delivery failed:', error); await ctx.answerCallbackQuery('Send was not completed.'); await ctx.reply('Newsletter delivery stopped after a recipient failed. Review the per-recipient confirmations above.'); }
		});
		bot.callbackQuery(EMAIL_DECLINE_CALLBACK, async (ctx) => {
			try {
				const [, id] = ctx.match as RegExpMatchArray; const state = await getEmailApproval(env, id);
				if (state.telegramUserId !== ctx.from.id || state.chatId !== ctx.chat?.id) { await ctx.answerCallbackQuery('This approval belongs to another user.'); return; }
				await declineEmailApproval(env, state); await ctx.answerCallbackQuery(); await ctx.editMessageReplyMarkup({ inline_keyboard: [] }); await ctx.reply('Email send declined. Nothing was sent.');
			} catch { await ctx.answerCallbackQuery('This approval is no longer available.'); }
		});
		bot.callbackQuery(ApprovalCallbackData.APPROVED, async (ctx) => { await ctx.answerCallbackQuery(); await ctx.reply(APPROVED_MESSAGE); });
		bot.callbackQuery(ApprovalCallbackData.DECLINED, async (ctx) => { await ctx.answerCallbackQuery(); await ctx.reply(DECLINED_MESSAGE); });
		return webhookCallback(bot, 'cloudflare-mod')(request);
	},
};
