import type { WorkerEnv } from './types';

const GOOGLE_TOKEN_ENDPOINT = 'https://oauth2.googleapis.com/token';
const GOOGLE_SHEETS_SCOPE = 'https://www.googleapis.com/auth/spreadsheets';

interface GoogleTokenResponse {
	access_token?: string;
}

interface GoogleValuesResponse {
	range?: string;
	majorDimension?: string;
	values?: SheetCell[][];
}

export type SheetCell = string | number | boolean | null;
export type SheetValues = SheetCell[][];
export type SheetWriteOperation = 'update' | 'append';

export interface UserFetchResult {
	range?: string;
	majorDimension?: string;
	values: SheetValues;
}

interface SheetWriteRequest {
	operation?: SheetWriteOperation;
	tab?: string;
	range?: string;
	values?: SheetValues;
}

function base64UrlEncode(value: string | ArrayBuffer): string {
	const bytes = typeof value === 'string' ? new TextEncoder().encode(value) : new Uint8Array(value);
	let binary = '';
	for (const byte of bytes) {
		binary += String.fromCharCode(byte);
	}

	return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

async function createGoogleAccessToken(env: WorkerEnv): Promise<string> {
	if (!env.GOOGLE_SERVICE_ACCOUNT_EMAIL || !env.GOOGLE_PRIVATE_KEY) {
		throw new Error('Google service-account configuration is missing');
	}

	const issuedAt = Math.floor(Date.now() / 1000);
	const header = base64UrlEncode(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
	const claims = base64UrlEncode(
		JSON.stringify({
			iss: env.GOOGLE_SERVICE_ACCOUNT_EMAIL,
			scope: GOOGLE_SHEETS_SCOPE,
			aud: GOOGLE_TOKEN_ENDPOINT,
			iat: issuedAt,
			exp: issuedAt + 3600,
		}),
	);
	const unsignedToken = `${header}.${claims}`;

	const privateKeyPem = env.GOOGLE_PRIVATE_KEY.replace(/\\n/g, '\n')
		.replace('-----BEGIN PRIVATE KEY-----', '')
		.replace('-----END PRIVATE KEY-----', '')
		.replace(/\s/g, '');
	if (!privateKeyPem) {
		throw new Error('Google private key is empty');
	}

	const privateKeyBytes = Uint8Array.from(atob(privateKeyPem), (character) => character.charCodeAt(0));
	const privateKey = await crypto.subtle.importKey(
		'pkcs8',
		privateKeyBytes,
		{ name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
		false,
		['sign'],
	);
	const signature = await crypto.subtle.sign(
		'RSASSA-PKCS1-v1_5',
		privateKey,
		new TextEncoder().encode(unsignedToken),
	);
	const assertion = `${unsignedToken}.${base64UrlEncode(signature)}`;

	const tokenResponse = await fetch(GOOGLE_TOKEN_ENDPOINT, {
		method: 'POST',
		headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
		body: new URLSearchParams({
			grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
			assertion,
		}),
	});

	if (!tokenResponse.ok) {
		throw new Error(`Google token request failed with status ${tokenResponse.status}`);
	}

	const token = (await tokenResponse.json()) as GoogleTokenResponse;
	if (!token.access_token) {
		throw new Error('Google token response did not contain an access token');
	}

	return token.access_token;
}

function normalizeTabName(tabName: string): string {
	const normalizedTabName = tabName.trim();
	if (!normalizedTabName || normalizedTabName.length > 200) {
		throw new Error('Invalid Google Sheets tab name');
	}

	return normalizedTabName;
}

function toSheetRange(tabName: string, range?: string): string {
	const escapedTabName = normalizeTabName(tabName).replace(/'/g, "''");
	return range?.trim() ? `'${escapedTabName}'!${range.trim()}` : `'${escapedTabName}'`;
}

function validateValues(values: SheetValues): void {
	if (!Array.isArray(values) || values.length === 0 || values.some((row) => !Array.isArray(row))) {
		throw new Error('Values must be a non-empty two-dimensional array');
	}

	const columnCount = values[0].length;
	if (columnCount === 0 || values.some((row) => row.length !== columnCount)) {
		throw new Error('Values must be a rectangular two-dimensional array');
	}
}

export async function fetchUserSheetTab(
	env: WorkerEnv,
	tabName: string,
): Promise<UserFetchResult> {
	if (!env.GOOGLE_SPREADSHEET_ID) {
		throw new Error('Google spreadsheet ID is missing');
	}

	const accessToken = await createGoogleAccessToken(env);
	const endpoint = `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(env.GOOGLE_SPREADSHEET_ID)}/values/${encodeURIComponent(toSheetRange(tabName))}`;
	const response = await fetch(endpoint, {
		headers: { Authorization: `Bearer ${accessToken}` },
	});

	if (!response.ok) {
		throw new Error(`Google Sheets request failed with status ${response.status}`);
	}

	const result = (await response.json()) as GoogleValuesResponse;
	return {
		range: result.range,
		majorDimension: result.majorDimension,
		values: result.values ?? [],
	};
}

export async function writeUserSheetValues(
	env: WorkerEnv,
	operation: SheetWriteOperation,
	tabName: string,
	values: SheetValues,
	range?: string,
): Promise<GoogleValuesResponse> {
	if (!env.GOOGLE_SPREADSHEET_ID) {
		throw new Error('Google spreadsheet ID is missing');
	}
	validateValues(values);
	if (operation === 'update' && !range?.trim()) {
		throw new Error('Update operation requires a range');
	}

	const accessToken = await createGoogleAccessToken(env);
	const sheetRange = toSheetRange(tabName, range);
	const encodedRange = encodeURIComponent(sheetRange);
	const endpoint =
		operation === 'append'
			? `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(env.GOOGLE_SPREADSHEET_ID)}/values/${encodedRange}:append?valueInputOption=USER_ENTERED&insertDataOption=INSERT_ROWS`
			: `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(env.GOOGLE_SPREADSHEET_ID)}/values/${encodedRange}?valueInputOption=USER_ENTERED`;
	const response = await fetch(endpoint, {
		method: operation === 'append' ? 'POST' : 'PUT',
		headers: {
			Authorization: `Bearer ${accessToken}`,
			'Content-Type': 'application/json',
		},
		body: JSON.stringify({
			majorDimension: 'ROWS',
			values,
		}),
	});

	if (!response.ok) {
		throw new Error(`Google Sheets write request failed with status ${response.status}`);
	}

	return (await response.json()) as GoogleValuesResponse;
}

export async function handleUserFetchRequest(
	request: Request,
	env: WorkerEnv,
): Promise<Response | null> {
	const url = new URL(request.url);
	if (url.pathname !== '/internal/google-sheet') {
		return null;
	}

	const providedSecret = request.headers.get('X-User-Fetch-Secret');
	if (!providedSecret || providedSecret !== env.USER_FETCH_SECRET) {
		return new Response('Unauthorized', { status: 401 });
	}

	if (request.method === 'GET') {
		const tabName = url.searchParams.get('tab');
		if (!tabName?.trim()) {
			return new Response('Missing tab query parameter', { status: 400 });
		}

		try {
			const result = await fetchUserSheetTab(env, tabName);
			return Response.json(result);
		} catch (error) {
			console.error('Google Sheets fetch failed:', error);
			return new Response('Google Sheets fetch failed', { status: 502 });
		}
	}

	if (request.method === 'POST') {
		let body: SheetWriteRequest;
		try {
			body = (await request.json()) as SheetWriteRequest;
		} catch {
			return new Response('Invalid JSON body', { status: 400 });
		}

		if (
			(body.operation !== 'update' && body.operation !== 'append') ||
			!body.tab?.trim() ||
			!body.values
		) {
			return new Response('operation, tab, and values are required', { status: 400 });
		}

		try {
			const result = await writeUserSheetValues(
				env,
				body.operation,
				body.tab,
				body.values,
				body.range,
			);
			return Response.json(result);
		} catch (error) {
			console.error('Google Sheets write failed:', error);
			return new Response('Google Sheets write failed', { status: 502 });
		}
	}

	return new Response('Method Not Allowed', { status: 405 });
}
