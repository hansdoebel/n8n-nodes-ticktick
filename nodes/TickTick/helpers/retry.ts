import { sleep } from "n8n-workflow";

const RETRYABLE_NETWORK_CODES = new Set([
	"ECONNRESET",
	"ECONNABORTED",
	"ETIMEDOUT",
	"EAI_AGAIN",
	"ECONNREFUSED",
	"EPIPE",
]);

interface ErrorLike {
	httpCode?: string | number | null;
	statusCode?: number;
	code?: string;
	response?: { status?: number };
	cause?: ErrorLike;
}

function getStatus(error: ErrorLike | undefined): number | undefined {
	if (!error) return undefined;
	const raw = error.httpCode ?? error.statusCode ?? error.response?.status;
	const status = Number(raw);
	if (Number.isFinite(status) && status > 0) return status;
	return getStatus(error.cause);
}

function getCode(error: ErrorLike | undefined): string | undefined {
	if (!error) return undefined;
	return error.code ?? getCode(error.cause);
}

/**
 * TickTick sometimes answers 429 or 5xx (often "unknown_exception") when its
 * servers are busy, mostly at the start of each hour. These errors pass after
 * a short wait.
 */
export function isTransientError(error: unknown): boolean {
	const status = getStatus(error as ErrorLike);
	if (status !== undefined) return status === 429 || status >= 500;
	const code = getCode(error as ErrorLike);
	return code !== undefined && RETRYABLE_NETWORK_CODES.has(code);
}

/** Default delays. Tests set baseDelayMs to 0. */
export const retryDefaults = { retries: 2, baseDelayMs: 2000 };

export interface RetryOptions {
	retries?: number;
	baseDelayMs?: number;
}

export async function withRetry<T>(
	fn: () => Promise<T>,
	{
		retries = retryDefaults.retries,
		baseDelayMs = retryDefaults.baseDelayMs,
	}: RetryOptions = {},
): Promise<T> {
	for (let attempt = 0; ; attempt++) {
		try {
			return await fn();
		} catch (error) {
			// The callers wrap errors in NodeApiError already; keep them unchanged.
			// eslint-disable-next-line @n8n/community-nodes/require-node-api-error
			if (attempt >= retries || !isTransientError(error)) throw error;
			const delay = baseDelayMs * 2 ** attempt;
			if (delay > 0) {
				await sleep(delay + Math.floor(Math.random() * (delay / 2)));
			}
		}
	}
}
