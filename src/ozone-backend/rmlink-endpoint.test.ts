import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RMLinkClient } from '../../clients/rmlink/rmlink-client.mjs';

describe('RMLink Connector endpoint discovery', () => {
  let stateDirectory: string;
  const status = () => Response.json({ devices: [] });
  const endpoint = (port: number) => JSON.stringify({ version: 1, port });

  beforeEach(async () => {
    stateDirectory = await mkdtemp(join(tmpdir(), 'orbit-rmlink-endpoint-'));
    await writeFile(join(stateDirectory, 'connector.json'), JSON.stringify({ token: 'test-token' }));
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await rm(stateDirectory, { recursive: true, force: true });
  });

  it('uses the published port and rereads it at the next handshake', async () => {
    const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => status());
    const client = new RMLinkClient({ stateDirectory });
    const file = join(stateDirectory, 'service-endpoint.json');
    await writeFile(file, endpoint(13243));
    await client.init();
    await client.request('GET', '/devices');
    await writeFile(file, endpoint(23243));
    await client.init();
    expect(fetch.mock.calls.map(([url]) => url)).toEqual([
      'http://127.0.0.1:13243/v1/status',
      'http://127.0.0.1:13243/v1/devices',
      'http://127.0.0.1:23243/v1/status',
    ]);
    expect(fetch.mock.calls[0]?.[1]?.headers).toMatchObject({ Authorization: 'Bearer test-token' });
  });

  it('keeps the explicit override, with no discovery retry', async () => {
    const fetch = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('refused'));
    await writeFile(join(stateDirectory, 'service-endpoint.json'), endpoint(13243));
    await expect(new RMLinkClient({ stateDirectory, port: 23243 }).init()).rejects.toThrow('refused');
    expect(fetch.mock.calls.map(([url]) => url)).toEqual(['http://127.0.0.1:23243/v1/status']);
  });

  it('supports an older Connector after a missing, invalid or stale endpoint', async () => {
    const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => {
      if (url === 'http://127.0.0.1:3243/v1/status') return status();
      throw new Error('refused');
    });
    const file = join(stateDirectory, 'service-endpoint.json');
    const client = new RMLinkClient({ stateDirectory });
    await client.init();
    await writeFile(file, endpoint(65536));
    await client.init();
    await writeFile(file, endpoint(13243));
    await client.init();
    expect(fetch.mock.calls.map(([url]) => url)).toEqual([
      'http://127.0.0.1:3243/v1/status',
      'http://127.0.0.1:3243/v1/status',
      'http://127.0.0.1:13243/v1/status',
      'http://127.0.0.1:3243/v1/status',
    ]);
  });
});
