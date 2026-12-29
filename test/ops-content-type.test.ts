import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { openReviewServer } from './fixtures/time-billing-review.ts';
import { sendRaw, type Reply } from './fixtures/transcript-http.ts';

const LIST_CLIENTS_BODY = JSON.stringify({ operation: 'list_clients', arguments: {} });
const CREATE_CLIENT_BODY = JSON.stringify({ operation: 'create_client', arguments: { name: 'North' } });
const REFUSAL = 'Unsupported content type.\n';

/**
 * Build one complete CRLF-delimited HTTP/1.1 POST written straight to a raw
 * socket, so duplicate Content-Type lines survive instead of being folded by a
 * client library. The Host is the bound loopback authority, the Origin matches
 * it, the byte length is exact and the connection closes after the reply.
 */
function rawPost(origin: string, path: string, headerLines: readonly string[], body: string): Uint8Array {
  const url = new URL(origin);
  const length = Buffer.byteLength(body, 'utf8');
  const lines = [
    `POST ${path} HTTP/1.1`,
    `Host: ${url.host}`,
    `Origin: ${url.origin}`,
    ...headerLines,
    `Content-Length: ${length}`,
    'Connection: close',
    '',
    body,
  ];
  return Buffer.from(lines.join('\r\n'), 'utf8');
}

/** One raw POST on its own connection; the exchange settles on peer closure. */
async function post(origin: string, path: string, headerLines: readonly string[], body: string): Promise<Reply> {
  const exchange = await sendRaw(origin, { steps: [{ bytes: rawPost(origin, path, headerLines, body) }] });
  assert.equal(exchange.replies.length, 1, 'the connection carries exactly one complete reply');
  return exchange.replies[0]!;
}

describe('D3: operations POST accepts one well-formed JSON media type', () => {
  it('answers 200 for Application/JSON ; Charset = "UTF-8" and then application/json;charset=utf-8', async () => {
    const running = await openReviewServer('ops-content-type-d3-');
    try {
      const first = await post(running.origin, '/api/ops', ['Content-Type: Application/JSON ; Charset = "UTF-8"'], LIST_CLIENTS_BODY);
      assert.equal(first.status, 200);
      assert.equal(first.body, '{"result":{"clients":[]}}');

      const second = await post(running.origin, '/api/ops', ['Content-Type: application/json;charset=utf-8'], LIST_CLIENTS_BODY);
      assert.equal(second.status, 200);
      assert.equal(second.body, '{"result":{"clients":[]}}');
    } finally {
      await running.close();
    }
  });
});

describe('D4: the form media type keeps its own charset grammar', () => {
  it('redirects a url-encoded client creation under a quoted UTF-8 charset to /clients/client-1', async () => {
    const running = await openReviewServer('ops-content-type-d4-');
    try {
      const reply = await post(
        running.origin,
        '/clients/new',
        ['Content-Type: application/x-www-form-urlencoded; charset="UTF-8"'],
        'name=North',
      );
      assert.equal(reply.status, 303);
      assert.equal(reply.headers.location, '/clients/client-1');
      assert.deepEqual(
        running.store.snapshot().clients.map((client) => client.name),
        ['North'],
      );
    } finally {
      await running.close();
    }
  });
});

describe('existing refusals of the operations media type', () => {
  const refused: ReadonlyArray<{ readonly label: string; readonly headers: readonly string[] }> = [
    { label: 'no Content-Type', headers: [] },
    { label: 'a comma-separated list', headers: ['Content-Type: application/json, application/json'] },
    { label: 'an extra parameter', headers: ['Content-Type: application/json; charset=utf-8; profile=x'] },
    { label: 'a repeated charset', headers: ['Content-Type: application/json; charset=utf-8; charset=utf-8'] },
    { label: 'a different charset', headers: ['Content-Type: application/json; charset=utf-16'] },
    { label: 'a trailing semicolon', headers: ['Content-Type: application/json;'] },
  ];
  for (const { label, headers } of refused) {
    it(`refuses ${label} with a plain-text 415`, async () => {
      const running = await openReviewServer('ops-content-type-refuse-');
      try {
        const reply = await post(running.origin, '/api/ops', headers, LIST_CLIENTS_BODY);
        assert.equal(reply.status, 415, label);
        assert.equal(reply.headers['content-type'], 'text/plain; charset=utf-8', label);
        assert.equal(reply.body, REFUSAL, label);
      } finally {
        await running.close();
      }
    });
  }
});

describe('D1: unmatched charset quotes are refused', () => {
  for (const value of ['application/json; charset="UTF-8', 'application/json; charset=UTF-8"']) {
    it(`refuses ${value} with a plain-text 415`, async () => {
      const running = await openReviewServer('ops-content-type-d1-');
      try {
        const reply = await post(running.origin, '/api/ops', [`Content-Type: ${value}`], LIST_CLIENTS_BODY);
        assert.equal(reply.status, 415, value);
        assert.equal(reply.headers['content-type'], 'text/plain; charset=utf-8', value);
        assert.equal(reply.body, REFUSAL, value);
      } finally {
        await running.close();
      }
    });
  }
});

describe('D2: duplicate Content-Type occurrences are refused', () => {
  const cases: ReadonlyArray<{ readonly label: string; readonly headers: readonly string[] }> = [
    { label: 'JSON then text/plain', headers: ['Content-Type: application/json', 'content-type: text/plain'] },
    { label: 'text/plain then JSON', headers: ['content-type: text/plain', 'Content-Type: application/json'] },
    { label: 'two identical JSON declarations', headers: ['Content-Type: application/json', 'content-type: application/json'] },
  ];
  for (const { label, headers } of cases) {
    it(`refuses ${label} and leaves the client list empty`, async () => {
      const running = await openReviewServer('ops-content-type-d2-');
      try {
        const reply = await post(running.origin, '/api/ops', headers, CREATE_CLIENT_BODY);
        assert.equal(reply.status, 415, label);
        assert.equal(reply.headers['content-type'], 'text/plain; charset=utf-8', label);
        assert.equal(reply.body, REFUSAL, label);
        assert.deepEqual(running.store.snapshot().clients, [], label);
      } finally {
        await running.close();
      }
    });
  }
});
