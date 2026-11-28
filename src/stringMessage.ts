import { CLASSIFICATION_LABELS, Classification } from './types';

export const APPROVED_MESSAGE = 'Approved';
export const DECLINED_MESSAGE = 'Declined';
export const CLASSIFICATION_FAILURE_MESSAGE =
	'I could not classify that message right now. Please try again.';

export function classificationApprovalMessage(
	classification: Classification,
	originalMessage: string,
): string {
	return `I classified this as: ${CLASSIFICATION_LABELS[classification]}.\n\nMessage: ${originalMessage}\n\nIs this what you wanted?`;
}

export function subscriberListMessage(emails: string[]): string {
	if (emails.length === 0) {
		return 'No active subscriber email addresses were found.';
	}

	const prefix = `Active subscribers (${emails.length}):\n\n`;
	const lines: string[] = [];
	for (const [index, email] of emails.entries()) {
		const line = `${index + 1}. ${email}`;
		if ((prefix + [...lines, line].join('\n')).length > 3900) {
			return `${prefix}${lines.join('\n')}\n\n…and ${emails.length - lines.length} more. Narrow the request with a limit such as “top 50”.`;
		}
		lines.push(line);
	}

	return prefix + lines.join('\n');
}
