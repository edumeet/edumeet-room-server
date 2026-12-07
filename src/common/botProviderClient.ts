import https from 'https';
import { isIP } from 'net';
import { Readable } from 'stream';
import { Logger } from 'edumeet-common';
import { asProviderBotJobs, BotProvider, BotRecipient, BotType } from './botProfile';
import { getConfig } from '../Config';
import { bareHost, isOwnNetworkAddress, publicOnlyLookup } from './egress';

const logger = new Logger('botProviderClient');

// Part of the provider contract, see BOT-PROVIDER-API.md.
export const PROVIDER_TIMEOUT_MS = 10_000;
// The one answer the room server reads is a short list of jobs.
export const PROVIDER_ANSWER_LIMIT = 64 * 1024;

export interface BotJobRequest {
	jobId: string;
	type: BotType;
	botId: string;
	room: {
		url: string;
		host: string;
		roomId: string;
		sessionId: string;
		mainSessionId: string;
		sessionName?: string;
	};
	recipients?: BotRecipient[];
	locale?: string;
}

// `retryable` marks a failure that may pass: the provider could not be reached, did
// not answer in time, answered with a server error, or asked to come back later.
// `busy` marks a provider that refused a new job with a 429.
export class BotProviderError extends Error {
	public readonly retryable: boolean;
	public readonly busy: boolean;

	constructor(message: string, retryable = false, busy = false) {
		super(message);
		this.name = 'BotProviderError';
		this.retryable = retryable;
		this.busy = busy;
	}
}

const passing = (status: number): boolean => (status >= 500 && status !== 501 && status !== 505) || status === 408 || status === 429;

const readCapped = async (response: ProviderAnswer): Promise<string> => {
	const reader = response.body?.getReader();
	const chunks: Uint8Array[] = [];
	let size = 0;

	if (!reader) return '';

	for (;;) {
		const { done, value } = await reader.read();

		if (done) break;

		size += value.length;

		if (size > PROVIDER_ANSWER_LIMIT) {
			await reader.cancel().catch(() => undefined);

			throw new BotProviderError('provider answer too large');
		}

		chunks.push(value);
	}

	return Buffer.concat(chunks).toString('utf8');
};

// Provider hosts on a private network the operator allows (botProviderPrivateHosts).
const allowedHost = (host: string): boolean =>
	(getConfig().botProviderPrivateHosts ?? []).some((allowed) => bareHost(String(allowed)) === host);

export interface ProviderRequest {
	method: 'POST' | 'DELETE' | 'GET';
	redirect: 'error';
	signal: AbortSignal;
	headers: Headers;
	body?: string;
}

export interface ProviderAnswer {
	status: number;
	body?: { cancel(): Promise<void>; getReader(): ReadableStreamDefaultReader<Uint8Array> } | null;
}

/**
 * The request itself, over https with the lookup that never returns an address of the server's
 * own networks: the address checked is the address connected to. node:https follows no
 * redirect. Replaceable for tests.
 */
export const providerTransport = {
	send: (url: URL, init: ProviderRequest): Promise<ProviderAnswer> => new Promise((resolve, reject) => {
		const host = bareHost(url.hostname);
		const allowed = allowedHost(host);

		if (!allowed && isIP(host) && isOwnNetworkAddress(host))
			return reject(Object.assign(new Error(`${host} is a private or local address`), { ownNetwork: true }));

		const request = https.request(url, {
			method: init.method,
			// A length like fetch sends, rather than a chunked body.
			headers: { ...Object.fromEntries(init.headers), ...(init.body !== undefined ? { 'content-length': String(Buffer.byteLength(init.body)) } : {}) },
			signal: init.signal,
			lookup: allowed ? undefined : publicOnlyLookup,
			// No pooled socket: each call is looked up and checked again.
			agent: false
		}, (response) => resolve({
			status: response.statusCode ?? 0,
			body: Readable.toWeb(response) as unknown as ProviderAnswer['body']
		}));

		request.on('error', reject);
		request.end(init.body);
	})
};

// The url comes from a tenant admin, so the call is kept on a short lead: https
// with normal certificate validation, no address of the server's own networks, no
// redirects to follow, a fixed path built with the URL API, a timeout, and a body
// that is read only where the contract has an answer, and then only up to a limit.
// What went wrong is logged here and never passed on to the room.
const call = async (provider: BotProvider, method: 'POST' | 'DELETE' | 'GET', path: string, body?: unknown, read = false, query?: URLSearchParams): Promise<{ status: number; text?: string }> => {
	let url: URL;

	try {
		// Tested on the text: URL reads a bare ? or # at the end as empty, and string
		// concatenation would then put the path behind it.
		if (/[?#]/.test(provider.apiUrl)) throw new Error('query or fragment');

		url = new URL(provider.apiUrl);
		if (url.username || url.password) throw new Error('login');
		url.pathname = `${url.pathname.replace(/\/+$/, '')}${path}`;
		url.search = query ? query.toString() : '';
	} catch {
		throw new BotProviderError('provider url is not valid');
	}

	if (url.protocol !== 'https:') throw new BotProviderError('provider url is not https');
	if (url.hash || !url.pathname.endsWith(path)) throw new BotProviderError('provider url is not valid');

	let headers: Headers;

	// The error of a key that cannot go in a header quotes the key.
	try {
		headers = new Headers({
			'Authorization': `Bearer ${provider.apiSecret}`,
			...(body ? { 'Content-Type': 'application/json' } : {})
		});
	} catch {
		throw new BotProviderError('provider key cannot be sent');
	}

	try {
		const response = await providerTransport.send(url, {
			method,
			redirect: 'error',
			signal: AbortSignal.timeout(PROVIDER_TIMEOUT_MS),
			headers,
			body: body ? JSON.stringify(body) : undefined
		});

		if (read && response.status >= 200 && response.status <= 299)
			return { status: response.status, text: await readCapped(response) };

		void response.body?.cancel().catch(() => undefined);

		return { status: response.status };
	} catch (err) {
		if (err instanceof BotProviderError) throw err;

		logger.warn({ err, credentialId: provider.credentialId, method, host: url.host }, 'call() provider request failed');

		// An address that is refused stays refused; there is nothing to try again.
		if ((err as { ownNetwork?: boolean })?.ownNetwork) throw new BotProviderError('provider address is not allowed');

		throw new BotProviderError('provider request failed', true);
	}
};

export const startProviderJob = async (provider: BotProvider, job: BotJobRequest): Promise<void> => {
	const { status } = await call(provider, 'POST', '/v1/jobs', job);

	if (status === 429) {
		logger.warn({ credentialId: provider.credentialId, status }, 'startProviderJob() provider is busy');

		throw new BotProviderError('provider is busy', false, true);
	}

	if (status < 200 || status > 299) {
		logger.warn({ credentialId: provider.credentialId, status }, 'startProviderJob() provider refused the job');

		throw new BotProviderError('provider refused the job');
	}
};

export const stopProviderJob = async (provider: BotProvider, jobId: string): Promise<void> => {
	const { status } = await call(provider, 'DELETE', `/v1/jobs/${encodeURIComponent(jobId)}`);

	// A job the provider no longer knows is a job that is stopped.
	if ((status < 200 || status > 299) && status !== 404) {
		logger.warn({ credentialId: provider.credentialId, status }, 'stopProviderJob() provider refused to stop the job');

		throw new BotProviderError('provider refused to stop the job', passing(status));
	}
};

// Asked once when a bot returns that this room server does not know, after a restart:
// which jobs the bot runs. A bot the provider does not know runs none. The room goes
// with the question: a bot sent into this room with another room's id must not bring
// that room's jobs here, where ending them would stop them there.
export const getProviderBotJobs = async (provider: BotProvider, botId: string, room: { host: string; roomId: string }): Promise<{ jobId: string; type: BotType }[]> => {
	const query = new URLSearchParams({ host: room.host, roomId: room.roomId });
	const { status, text } = await call(provider, 'GET', `/v1/bots/${encodeURIComponent(botId)}`, undefined, true, query);

	if (status === 404) return [];

	if (status < 200 || status > 299) {
		logger.warn({ credentialId: provider.credentialId, status }, 'getProviderBotJobs() provider did not say which jobs the bot runs');

		throw new BotProviderError('provider did not list the jobs');
	}

	try {
		return asProviderBotJobs(JSON.parse(text ?? ''));
	} catch {
		logger.warn({ credentialId: provider.credentialId }, 'getProviderBotJobs() provider answer is not JSON');

		throw new BotProviderError('provider answer is not JSON');
	}
};

// Without a speaker, nobody speaks from `at` on.
export interface ProviderSpeakerChange {
	at: string;
	peerId?: string;
	name?: string;
}

// `false`: the provider takes no speakers for this bot.
export const sendProviderSpeakers = async (provider: BotProvider, botId: string, room: { host: string; roomId: string }, changes: ProviderSpeakerChange[]): Promise<boolean> => {
	const query = new URLSearchParams({ host: room.host, roomId: room.roomId });
	const { status } = await call(provider, 'POST', `/v1/bots/${encodeURIComponent(botId)}/speakers`, { changes }, false, query);

	if (status === 404) return false;

	if (status < 200 || status > 299) {
		logger.warn({ credentialId: provider.credentialId, status }, 'sendProviderSpeakers() provider refused the speakers');

		throw new BotProviderError('provider refused the speakers', passing(status));
	}

	return true;
};
