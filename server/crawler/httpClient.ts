import axios, { AxiosInstance, AxiosRequestConfig, AxiosResponse } from 'axios';
import http from 'http';
import https from 'https';

// Reusable connection agents
export const globalHttpAgent = new http.Agent({
  keepAlive: true,
  maxSockets: 250,
  maxFreeSockets: 120,
  timeout: 30000,
  keepAliveMsecs: 1000,
});

export const globalHttpsAgent = new https.Agent({
  keepAlive: true,
  maxSockets: 250,
  maxFreeSockets: 120,
  timeout: 30000,
  keepAliveMsecs: 1000,
});

export interface FetchResult {
  url: string;
  finalUrl: string;
  status: number;
  ok: boolean;
  contentType: string;
  isHtml: boolean;
  body: string;
  responseTimeMs: number;
  attempts: number;
  error?: string;
  headers: Record<string, string>;
}

export interface FetchOptions {
  userAgent?: string;
  timeoutSeconds?: number;
  followRedirects?: boolean;
  maxRedirects?: number;
  abortSignal?: AbortSignal;
  maxRetries?: number;
  maxContentLengthBytes?: number;
}

const DEFAULT_USER_AGENT =
  'Mozilla/5.0 (compatible; DomainCrawlerBot/1.0; +https://ai.studio)';

/**
 * High-performance HTTP client with connection reuse, intelligent retry,
 * and Content-Type inspection.
 */
export async function fastFetchHtml(
  url: string,
  options: FetchOptions = {}
): Promise<FetchResult> {
  const timeoutMs = (options.timeoutSeconds ?? 15) * 1000;
  const maxRetries = options.maxRetries ?? 2;
  const userAgent = options.userAgent || DEFAULT_USER_AGENT;
  const followRedirects = options.followRedirects ?? true;
  const maxRedirects = options.maxRedirects ?? 5;
  const maxContentLength = options.maxContentLengthBytes ?? 15 * 1024 * 1024; // 15MB cap

  let attempts = 0;
  let lastError: any = null;

  while (attempts <= maxRetries) {
    attempts++;
    const startTime = Date.now();

    try {
      const config: AxiosRequestConfig = {
        httpAgent: globalHttpAgent,
        httpsAgent: globalHttpsAgent,
        timeout: timeoutMs,
        signal: options.abortSignal,
        headers: {
          'User-Agent': userAgent,
          Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
          'Accept-Language': 'en-US,en;q=0.9',
          'Accept-Encoding': 'gzip, deflate, br',
          Connection: 'keep-alive',
        },
        maxRedirects: followRedirects ? maxRedirects : 0,
        validateStatus: () => true, // Don't throw on 4xx/5xx so we can examine status code
        responseType: 'text',
        maxContentLength,
      };

      const response: AxiosResponse = await axios.get(url, config);
      const duration = Date.now() - startTime;
      const status = response.status;
      const finalUrl = (response.request?.res?.responseUrl as string) || url;

      // Extract Content-Type
      const rawContentType = response.headers['content-type'] || '';
      const contentType = typeof rawContentType === 'string' ? rawContentType.toLowerCase() : '';
      const isHtml = contentType.includes('text/html') || contentType.includes('application/xhtml+xml');

      // Check if temporary server error warrants a backoff retry
      if (
        (status === 429 || status === 502 || status === 503 || status === 504) &&
        attempts <= maxRetries &&
        !options.abortSignal?.aborted
      ) {
        const backoffMs = Math.min(1500, Math.pow(2, attempts) * 200 + Math.random() * 100);
        await new Promise((resolve) => setTimeout(resolve, backoffMs));
        continue;
      }

      const headersRecord: Record<string, string> = {};
      for (const [k, v] of Object.entries(response.headers)) {
        if (typeof v === 'string') {
          headersRecord[k.toLowerCase()] = v;
        }
      }

      return {
        url,
        finalUrl,
        status,
        ok: status >= 200 && status < 300,
        contentType,
        isHtml,
        body: typeof response.data === 'string' ? response.data : '',
        responseTimeMs: duration,
        attempts,
        headers: headersRecord,
      };
    } catch (err: any) {
      lastError = err;
      const duration = Date.now() - startTime;

      if (options.abortSignal?.aborted) {
        return {
          url,
          finalUrl: url,
          status: 0,
          ok: false,
          contentType: '',
          isHtml: false,
          body: '',
          responseTimeMs: duration,
          attempts,
          error: 'Crawl aborted by user',
          headers: {},
        };
      }

      // Check if error is transient and can be retried
      const code = err.code || '';
      const isTransient =
        code === 'ECONNRESET' ||
        code === 'ETIMEDOUT' ||
        code === 'EAI_AGAIN' ||
        code === 'ECONNABORTED';

      if (isTransient && attempts <= maxRetries) {
        const backoffMs = Math.min(600, Math.pow(2, attempts) * 100);
        await new Promise((resolve) => setTimeout(resolve, backoffMs));
        continue;
      }

      const status = err.response?.status || 0;
      return {
        url,
        finalUrl: url,
        status,
        ok: false,
        contentType: '',
        isHtml: false,
        body: '',
        responseTimeMs: duration,
        attempts,
        error: err.message || 'Request failed',
        headers: {},
      };
    }
  }

  return {
    url,
    finalUrl: url,
    status: 0,
    ok: false,
    contentType: '',
    isHtml: false,
    body: '',
    responseTimeMs: 0,
    attempts,
    error: lastError?.message || 'Max retries exceeded',
    headers: {},
  };
}

/**
 * Ultra-fast HEAD verification helper for assets and links.
 * Uses HEAD first and falls back to a streaming GET that destroys the socket immediately
 * after receiving HTTP headers (preventing false maxContentLength failures on HTML pages).
 */
export async function fastHeadOrGetCheck(
  url: string,
  options: {
    timeoutMs?: number;
    userAgent?: string;
    abortSignal?: AbortSignal;
  } = {}
): Promise<{
  statusCode: number;
  contentType: string;
  finalUrl: string;
  responseTimeMs: number;
  headers: Record<string, string>;
  aborted?: boolean;
  error?: string;
  errorCode?: string;
}> {
  if (options.abortSignal?.aborted) {
    return {
      statusCode: 0,
      contentType: '',
      finalUrl: url,
      responseTimeMs: 0,
      headers: {},
      aborted: true,
      error: 'Request aborted',
    };
  }

  const timeout = options.timeoutMs ?? 12000;
  const userAgent =
    options.userAgent ||
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
  const startTime = Date.now();

  let shouldFallbackToGet = false;
  let headErr: any = null;

  // 1. Try HEAD request first for instantaneous status + redirect inspection
  try {
    const res = await axios.head(url, {
      httpAgent: globalHttpAgent,
      httpsAgent: globalHttpsAgent,
      timeout,
      signal: options.abortSignal,
      headers: {
        'User-Agent': userAgent,
        Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'Accept-Language': 'en-US,en;q=0.9',
        Connection: 'keep-alive',
      },
      maxRedirects: 0,
      validateStatus: () => true,
    });

    const headersRecord: Record<string, string> = {};
    for (const [k, v] of Object.entries(res.headers)) {
      if (typeof v === 'string') headersRecord[k.toLowerCase()] = v;
    }

    const duration = Date.now() - startTime;
    const contentType = (res.headers['content-type'] as string) || '';

    // Some servers/WAFs reject HEAD with 400, 403, 405, 406, or 501 even when GET returns 200
    if (
      res.status !== 400 &&
      res.status !== 403 &&
      res.status !== 405 &&
      res.status !== 406 &&
      res.status !== 501
    ) {
      return {
        statusCode: res.status,
        contentType,
        finalUrl: (res.request?.res?.responseUrl as string) || url,
        responseTimeMs: duration,
        headers: headersRecord,
      };
    }

    shouldFallbackToGet = true;
  } catch (err: any) {
    headErr = err;
    if (options.abortSignal?.aborted || axios.isCancel(err)) {
      return {
        statusCode: 0,
        contentType: '',
        finalUrl: url,
        responseTimeMs: Date.now() - startTime,
        headers: {},
        aborted: true,
        error: 'Request aborted',
      };
    }

    const respStatus = err.response?.status;
    if (
      respStatus &&
      respStatus !== 400 &&
      respStatus !== 403 &&
      respStatus !== 405 &&
      respStatus !== 406 &&
      respStatus !== 501
    ) {
      return {
        statusCode: respStatus,
        contentType: (err.response.headers?.['content-type'] as string) || '',
        finalUrl: url,
        responseTimeMs: Date.now() - startTime,
        headers: {},
        error: err.message,
        errorCode: err.code,
      };
    }

    // Do not hammer an already timed-out or DNS-dead host with a second request
    const code = String(err.code || '');
    const isTimeoutOrDns =
      code === 'ECONNABORTED' ||
      code === 'ETIMEDOUT' ||
      code === 'ENOTFOUND' ||
      code === 'EAI_AGAIN' ||
      code === 'ECONNREFUSED';

    if (!isTimeoutOrDns) {
      shouldFallbackToGet = true;
    }
  }

  if (!shouldFallbackToGet) {
    return {
      statusCode: 0,
      contentType: '',
      finalUrl: url,
      responseTimeMs: Date.now() - startTime,
      headers: {},
      error: headErr?.message || 'Request failed',
      errorCode: headErr?.code,
    };
  }

  // 2. Fallback to streaming GET and immediately destroy body stream after headers arrive
  try {
    const res = await axios.get(url, {
      httpAgent: globalHttpAgent,
      httpsAgent: globalHttpsAgent,
      timeout,
      signal: options.abortSignal,
      headers: {
        'User-Agent': userAgent,
        Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'Accept-Language': 'en-US,en;q=0.9',
        Connection: 'keep-alive',
      },
      maxRedirects: 0,
      validateStatus: () => true,
      responseType: 'stream',
    });

    if (res.data && typeof res.data.destroy === 'function') {
      res.data.destroy();
    }

    const headersRecord: Record<string, string> = {};
    for (const [k, v] of Object.entries(res.headers)) {
      if (typeof v === 'string') headersRecord[k.toLowerCase()] = v;
    }

    return {
      statusCode: res.status,
      contentType: (res.headers['content-type'] as string) || '',
      finalUrl: (res.request?.res?.responseUrl as string) || url,
      responseTimeMs: Date.now() - startTime,
      headers: headersRecord,
    };
  } catch (err: any) {
    const aborted = Boolean(options.abortSignal?.aborted || axios.isCancel(err));
    return {
      statusCode: err.response?.status || 0,
      contentType: '',
      finalUrl: url,
      responseTimeMs: Date.now() - startTime,
      headers: {},
      aborted,
      error: err.message || 'Request failed',
      errorCode: err.code,
    };
  }
}
