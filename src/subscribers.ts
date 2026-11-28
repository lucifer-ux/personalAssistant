import { fetchUserSheetTab, SheetCell } from './userFetch';
import type { WorkerEnv } from './types';

const SUBSCRIBERS_TAB = 'Subscribers';
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function cellText(cell: SheetCell | undefined): string {
	return typeof cell === 'string' ? cell.trim() : String(cell ?? '').trim();
}

export async function listActiveSubscriberEmails(env: WorkerEnv, limit?: number): Promise<string[]> {
	const sheet = await fetchUserSheetTab(env, SUBSCRIBERS_TAB);
	const headerIndex = sheet.values.findIndex((row) =>
		row.some((cell) => cellText(cell).toLowerCase() === 'email'),
	);
	if (headerIndex < 0) {
		throw new Error('Subscribers sheet has no Email header');
	}

	const headers = sheet.values[headerIndex].map((cell) => cellText(cell).toLowerCase());
	const emailIndex = headers.indexOf('email');
	const statusIndex = headers.indexOf('status');
	if (emailIndex < 0 || statusIndex < 0) {
		throw new Error('Subscribers sheet must contain Email and Status columns');
	}

	const emails: string[] = [];
	const seen = new Set<string>();
	for (const row of sheet.values.slice(headerIndex + 1)) {
		if (cellText(row[statusIndex]).toLowerCase() !== 'active') {
			continue;
		}
		const email = cellText(row[emailIndex]).toLowerCase();
		if (EMAIL_PATTERN.test(email) && !seen.has(email)) {
			seen.add(email);
			emails.push(email);
		}
	}

	return typeof limit === 'number' ? emails.slice(0, limit) : emails;
}
