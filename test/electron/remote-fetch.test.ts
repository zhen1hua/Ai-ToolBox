/**
 * remote-fetch 的条件请求与错误文案
 *
 * 单测环境拿不到 Electron 的 net.fetch，resolveFetch 会回落到全局 fetch——
 * 这里用 vi.stubGlobal 替身验证：ETag 透传、304 不读正文、限流错误翻成可读文案。
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  describeRemoteFetchError,
  fetchRemoteContent,
  fetchRemoteContentWithMeta,
} from '../../src/main/electron/remote-fetch';

const URL_OK = 'https://api.github.com/repos/x/y/commits?per_page=1';

function textResponse(body: string, headers: Record<string, string> = {}) {
  return new Response(body, { status: 200, headers });
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('fetchRemoteContentWithMeta - 条件请求', () => {
  it('200 时透出状态码、ETag 与正文', async () => {
    const seen: { headers: Record<string, string> } = { headers: {} };
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init?: { headers?: Record<string, string> }) => {
        seen.headers = init?.headers ?? {};
        return textResponse('[{"sha":"abc123"}]', { ETag: '"W/"deadbeef""' });
      })
    );
    const result = await fetchRemoteContentWithMeta(URL_OK);
    expect(result.status).toBe(200);
    expect(result.etag).toBe('"W/"deadbeef""');
    expect(result.text).toBe('[{"sha":"abc123"}]');
    // UA 必须带上，GitHub 缺 UA 会直接拒绝
    expect(seen.headers['User-Agent']).toContain('xiaoma-guohe');
  });

  it('传入 ifNoneMatch 会带 If-None-Match 头；304 返回空正文并沿用旧 ETag', async () => {
    const seen: { headers: Record<string, string> } = { headers: {} };
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init?: { headers?: Record<string, string> }) => {
        seen.headers = init?.headers ?? {};
        return new Response(null, { status: 304 });
      })
    );
    const result = await fetchRemoteContentWithMeta(URL_OK, { ifNoneMatch: '"etag-1"' });
    expect(seen.headers['If-None-Match']).toBe('"etag-1"');
    expect(result.status).toBe(304);
    expect(result.text).toBeNull();
    expect(result.etag).toBe('"etag-1"');
  });

  it('不传 ifNoneMatch 就不发条件头（既有调用不受影响）', async () => {
    const seen: { headers: Record<string, string> } = { headers: {} };
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init?: { headers?: Record<string, string> }) => {
        seen.headers = init?.headers ?? {};
        return textResponse('ok');
      })
    );
    await fetchRemoteContentWithMeta(URL_OK);
    expect(seen.headers['If-None-Match']).toBeUndefined();
  });
});

describe('fetchRemoteContent - 既有行为回归', () => {
  it('仍然只返回正文文本', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => textResponse('hello')));
    await expect(fetchRemoteContent(URL_OK)).resolves.toBe('hello');
  });

  it('非 2xx 抛出带状态码与路径的错误', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('', { status: 403 })));
    await expect(fetchRemoteContent(URL_OK)).rejects.toThrow('HTTP 403：/repos/x/y/commits');
  });
});

describe('fetchRemoteContentWithMeta - 密钥透传', () => {
  it('带 token 且域名是 GitHub 系时附加 Authorization: Bearer', async () => {
    const seen: { url: string; headers: Record<string, string> } = { url: '', headers: {} };
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: { headers?: Record<string, string> }) => {
        seen.url = url;
        seen.headers = init?.headers ?? {};
        return textResponse('ok');
      })
    );
    await fetchRemoteContentWithMeta(URL_OK, { token: ' ghp_test123 ' });
    expect(seen.headers.Authorization).toBe('Bearer ghp_test123');
  });

  it('token 只发给 GitHub 域名，gitee 等其它白名单域名绝不携带', async () => {
    const seen: { url: string; headers: Record<string, string> } = { url: '', headers: {} };
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: { headers?: Record<string, string> }) => {
        seen.url = url;
        seen.headers = init?.headers ?? {};
        return textResponse('ok');
      })
    );
    await fetchRemoteContentWithMeta('https://gitee.com/api/v5/x', { token: 'ghp_test123' });
    expect(seen.headers.Authorization).toBeUndefined();
  });

  it('不传 token 或空串时保持匿名（不带 Authorization 头）', async () => {
    const seen: { headers: Record<string, string> } = { headers: {} };
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init?: { headers?: Record<string, string> }) => {
        seen.headers = init?.headers ?? {};
        return textResponse('ok');
      })
    );
    await fetchRemoteContentWithMeta(URL_OK);
    await fetchRemoteContentWithMeta(URL_OK, { token: '   ' });
    expect(seen.headers.Authorization).toBeUndefined();
  });
});

describe('describeRemoteFetchError', () => {
  it('403/429 翻成限流提示', () => {
    expect(describeRemoteFetchError(new Error('HTTP 403：/repos/x/y/commits'))).toContain('限流');
    expect(describeRemoteFetchError(new Error('HTTP 429：/repos/x/y/commits'))).toContain('限流');
  });

  it('403 提示里给出匿名额度事实与配密钥出口', () => {
    const msg = describeRemoteFetchError(new Error('HTTP 403：/x'));
    expect(msg).toContain('60');
    expect(msg).toContain('5000');
    expect(msg).toContain('GitHub Token');
  });

  it('其他错误原样透传（超时、格式异常等已有自己的文案）', () => {
    expect(describeRemoteFetchError(new Error('请求超时（20 秒）'))).toBe('请求超时（20 秒）');
    expect(describeRemoteFetchError(new Error('上游返回的最新提交格式异常'))).toBe(
      '上游返回的最新提交格式异常'
    );
  });
});
