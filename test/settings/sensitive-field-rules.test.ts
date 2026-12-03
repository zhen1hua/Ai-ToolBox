import { describe, it, expect } from 'vitest';
import {
  isSensitiveFieldName,
  normalizeFieldName,
  findUnrecognizedSecretLikeNames
} from '@shared/sensitive-field-rules';

describe('敏感字段名规则', () => {
  it('归一化去掉连字符与下划线且转小写', () => {
    expect(normalizeFieldName('API_KEY')).toBe('apikey');
    expect(normalizeFieldName('api-key')).toBe('apikey');
    expect(normalizeFieldName('ApiKey')).toBe('apikey');
  });

  it('精确名单内的字段名被识别', () => {
    expect(isSensitiveFieldName('password')).toBe(true);
    expect(isSensitiveFieldName('apiKey')).toBe(true);
    expect(isSensitiveFieldName('access_token')).toBe(true);
    expect(isSensitiveFieldName('secretKey')).toBe(true);
  });

  it('带前缀后缀的常见命名同样被识别', () => {
    expect(isSensitiveFieldName('webdavPassword')).toBe(true);
    expect(isSensitiveFieldName('apiToken')).toBe(true);
    expect(isSensitiveFieldName('clientSecret')).toBe(true);
    expect(isSensitiveFieldName('dbPwd')).toBe(true);
    expect(isSensitiveFieldName('passwd')).toBe(true);
    expect(isSensitiveFieldName('privateKey')).toBe(true);
    expect(isSensitiveFieldName('credential')).toBe(true);
  });

  it('普通配置字段不被误判', () => {
    expect(isSensitiveFieldName('username')).toBe(false);
    expect(isSensitiveFieldName('host')).toBe(false);
    expect(isSensitiveFieldName('port')).toBe(false);
    expect(isSensitiveFieldName('author')).toBe(false);
    expect(isSensitiveFieldName('url')).toBe(false);
  });

  it('扫描出未识别但疑似密钥的字段名', () => {
    // 后缀规则已覆盖的命名不应再出现（它们会被正常加密）
    const covered = {
      username: 'u',
      webdavPassword: 'p',
      nested: { apiToken: 't', author: 'a' }
    };
    const foundCovered = findUnrecognizedSecretLikeNames(covered);
    expect(foundCovered).not.toContain('webdavPassword');
    expect(foundCovered).not.toContain('apiToken');
    expect(foundCovered).not.toContain('username');
    expect(foundCovered).not.toContain('author');

    // 规则覆盖不到、但长得像密钥的命名要被报出来
    const suspicious = {
      username: 'u',
      secretValue: 's',
      credentialBlob: 'c'
    };
    const found = findUnrecognizedSecretLikeNames(suspicious);
    expect(found).toContain('secretValue');
    expect(found).toContain('credentialBlob');
    expect(found).not.toContain('username');
  });
});
