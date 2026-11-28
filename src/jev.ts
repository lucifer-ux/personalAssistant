import { Classification, isClassification } from './types';

const MODEL = 'typesafe/jev-1.13';
const DECISIONS_ENDPOINT = 'https://openrouter.ai/api/alpha/decisions';

const CLASSIFICATION_CRITERIA: Record<Classification, string> = {
	[Classification.EMAIL_WORKFLOW]: 'The message asks to trigger a workflow for emails.',
	[Classification.WAITLIST]: 'The message asks to add someone to a waitlist.',
	[Classification.DEVELOPMENT_TASK]: 'The message is a software development or coding task.',
	[Classification.LIST_SUBSCRIBERS]: 'The message asks to list subscriber email addresses, optionally with a requested count such as top 5.',
	[Classification.SEND_EMAIL]: 'The message explicitly asks to send the newsletter HTML email to one or more recipients, a named email address, top N subscribers, or all subscribers.',
};

interface DecisionsResponse {
	answers?: {
		classification?: {
			choice?: unknown;
		};
	};
}

export async function classifyMessage(message: string, apiKey: string): Promise<Classification> {
	const response = await fetch(DECISIONS_ENDPOINT, {
		method: 'POST',
		headers: {
			Authorization: `Bearer ${apiKey}`,
			'Content-Type': 'application/json',
		},
		body: JSON.stringify({
			model: MODEL,
			state: { message },
			questions: {
				classification: {
					type: 'choice',
					instructions: 'Classify the user message into exactly one category.',
					criteria: CLASSIFICATION_CRITERIA,
				},
			},
		}),
	});

	if (!response.ok) {
		const providerError = (await response.text()).slice(0, 500);
		throw new Error(`OpenRouter request failed with status ${response.status}: ${providerError}`);
	}

	const result = (await response.json()) as DecisionsResponse;
	const classification = result.answers?.classification?.choice;
	if (typeof classification !== 'string' || !isClassification(classification)) {
		throw new Error('OpenRouter returned an invalid Jev classification');
	}

	return classification;
}
