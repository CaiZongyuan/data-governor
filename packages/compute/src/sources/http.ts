import { lookup } from 'node:dns/promises';
import type { LookupAddress } from 'node:dns';
import type { IncomingMessage } from 'node:http';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import type { RequestOptions } from 'node:https';
import { isIP } from 'node:net';
import { AppError } from '@data-governor/protocol';
import type { RemoteSource, SourceEvidence } from '@data-governor/protocol/sources';
import ipaddr from 'ipaddr.js';
import { sourceByteLimit, sourceTooLarge, stageStream } from './transfer.ts';

type HttpSource = Extract<RemoteSource, { kind: 'http' }>;
const redirectCodes = new Set([301, 302, 303, 307, 308]);
const maxRedirects = 3;

function unsafeUrlText(value: string): boolean {
  if (/[?#\\]/.test(value)) return true;
  for (const char of value) {
    if (char <= ' ' || char === '\x7f') return true;
  }
  return false;
}

function forbiddenAddress() {
  return new AppError('SOURCE_ADDRESS_FORBIDDEN', 'The HTTP source address is outside the allowed network scope.', 403);
}

function invalidUrl() {
  return new AppError('INVALID_SOURCE_URL', 'Enter an HTTP(S) URL without credentials, a query string, or a fragment.', 422);
}

export function httpSourceUrl(input: string, localApproved: boolean): URL {
  if (input.length > 2048 || unsafeUrlText(input) || !/^https?:\/\//i.test(input)) throw invalidUrl();
  const url = URL.parse(input);
  if (!url || (url.protocol !== 'https:' && url.protocol !== 'http:') || url.username || url.password) throw invalidUrl();
  if (url.href.length > 2048) throw invalidUrl();
  const hostname = url.hostname.replace(/^\[|\]$/g, '');
  if (localApproved) {
    if (hostname !== 'localhost' && !isIP(hostname)) throw forbiddenAddress();
    if (isIP(hostname)) {
      const range = ipaddr.process(hostname).range();
      if (range !== 'loopback' && range !== 'private' && range !== 'uniqueLocal') throw forbiddenAddress();
    }
  } else if (url.protocol !== 'https:') {
    throw new AppError('SOURCE_TLS_REQUIRED', 'Public HTTP file sources require HTTPS. Approve local HTTP from the operator CLI.', 422);
  }
  return url;
}

async function resolveAddress(url: URL, localApproved: boolean, signal: AbortSignal) {
  const hostname = url.hostname.replace(/^\[|\]$/g, '');
  const addresses = await new Promise<LookupAddress[]>((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.throwIfAborted();
    signal.addEventListener('abort', abort, { once: true });
    lookup(hostname, { all: true }).then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
  });
  if (!addresses.length) throw forbiddenAddress();
  for (const { address } of addresses) {
    const ip = ipaddr.process(address);
    const range = ip.range();
    if (localApproved) {
      if (hostname === 'localhost' ? range !== 'loopback' : !['loopback', 'private', 'uniqueLocal'].includes(range)) {
        throw forbiddenAddress();
      }
    } else if (range !== 'unicast' || (ip instanceof ipaddr.IPv6 && !ip.match(ipaddr.IPv6.parse('2000::'), 3))) {
      throw forbiddenAddress();
    }
  }
  return (hostname === 'localhost' && addresses.find(address => address.family === 4)) || addresses[0];
}

export async function validateHttpSource(source: HttpSource, signal: AbortSignal): Promise<void> {
  await resolveAddress(httpSourceUrl(source.url, source.localApproved), source.localApproved, signal);
}

async function requestFile(url: URL, source: HttpSource, signal: AbortSignal): Promise<IncomingMessage> {
  const { address, family } = await resolveAddress(url, source.localApproved, signal);
  const request = url.protocol === 'https:' ? httpsRequest : httpRequest;
  const options: RequestOptions = {
    agent: false, signal, family, maxHeaderSize: 8192, rejectUnauthorized: true,
    // Retain the URL's Host and TLS identity while connecting to the checked DNS result.
    lookup: (_hostname, _options, callback) => callback(null, address, family),
    headers: { 'Accept-Encoding': 'identity', Accept: 'application/octet-stream, application/vnd.apache.parquet' },
  };
  return new Promise((resolve, reject) => {
    const outgoing = request(url, options, resolve);
    outgoing.once('error', reject);
    outgoing.end();
  });
}

export async function downloadHttpSource(source: HttpSource, path: string, signal: AbortSignal): Promise<SourceEvidence> {
  const initial = httpSourceUrl(source.url, source.localApproved);
  let target = initial;
  for (let hops = 0; hops <= maxRedirects; hops++) {
    const response = await requestFile(target, source, signal);
    try {
      const { statusCode, headers } = response;
      if (statusCode !== undefined && redirectCodes.has(statusCode)) {
        const location = headers.location;
        if (hops === maxRedirects || !location || unsafeUrlText(location)) {
          throw new AppError('SOURCE_REDIRECT_REJECTED', 'The HTTP source redirect is invalid or exceeds three hops.', 422);
        }
        const next = URL.parse(location, target);
        if (!next || (source.localApproved && next.origin !== initial.origin)) {
          throw new AppError('SOURCE_REDIRECT_REJECTED', 'An approved local HTTP source must stay on its original origin.', 422);
        }
        target = httpSourceUrl(next.href, source.localApproved);
        continue;
      }
      if (statusCode !== 200 || headers['content-range'] || (headers['content-encoding'] ?? 'identity') !== 'identity') {
        throw new AppError('SOURCE_HTTP_RESPONSE', 'The source must return a complete unencoded HTTP 200 response.', 502);
      }
      if (headers['content-length'] && Number(headers['content-length']) > sourceByteLimit) throw sourceTooLarge();
      await stageStream(response, path, signal);
      const etag = headers.etag;
      const modified = Date.parse(headers['last-modified'] ?? '');
      return {
        kind: 'http', sourceId: source.id, url: initial.href, finalUrl: target.href, readAt: new Date().toISOString(),
        ...(etag && /^(?:W\/)?"[\x21\x23-\x7e\x80-\xff]*"$/.test(etag) && etag.length <= 1024 ? { etag } : {}),
        ...(Number.isFinite(modified) ? { lastModified: new Date(modified).toISOString() } : {}),
      };
    } finally {
      response.destroy();
    }
  }
  throw new AppError('SOURCE_REDIRECT_REJECTED', 'The HTTP source exceeded three redirects.', 422);
}
