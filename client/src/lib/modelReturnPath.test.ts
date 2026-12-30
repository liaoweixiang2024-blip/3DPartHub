import { strict as assert } from 'node:assert';
import { describe, it } from 'node:test';
import { isSameSitePath, normalizeModelReturnPath } from './modelReturnPath';

const json = (value: string) => JSON.stringify(value);

describe('isSameSitePath', () => {
  it('accepts ordinary in-site paths', () => {
    const paths = ['/', '/model/abc', '/model/abc/', '/search?q=hello world', '/模型/零件', '/selection?c=kit#step-2'];
    for (const path of paths) {
      assert.equal(isSameSitePath(path), true, json(path));
    }
  });

  it('rejects values that are not rooted in-site paths', () => {
    const values = ['', 'model/abc', 'https://evil.com', '//evil.com', '/\\evil.com', 'javascript:alert(1)', ' /model'];
    for (const value of values) {
      assert.equal(isSameSitePath(value), false, json(value));
    }
  });

  it('rejects separators, whitespace and controls right after the leading slash', () => {
    const bypasses = [
      '/\t/evil.com',
      '/\n/evil.com',
      '/\r/evil.com',
      '/\u000b/evil.com',
      '/ /evil.com',
      '/\u00a0/evil.com',
      '/\u3000/evil.com',
      '/\u0000/evil.com',
    ];
    for (const value of bypasses) {
      assert.equal(isSameSitePath(value), false, json(value));
    }
  });

  it('rejects control characters and backslashes anywhere in the value', () => {
    const values = [
      '/model/a\\b',
      '/model/\u0000',
      '/model/\u001f',
      '/model/\u007f',
      '/model/\u009f',
      '/model/x?a=1&b=\\',
    ];
    for (const value of values) {
      assert.equal(isSameSitePath(value), false, json(value));
    }
  });
});

describe('normalizeModelReturnPath', () => {
  it('drops encoded bypasses after decoding', () => {
    const values = ['/%09/evil.com', '/%2F%2Fevil.com', '/%5Cevil.com', '/model/a%5Cb', '/model/%0A'];
    for (const value of values) {
      assert.equal(normalizeModelReturnPath(value), null, value);
    }
  });

  it('keeps valid encoded paths', () => {
    assert.equal(normalizeModelReturnPath('/model/abc%20def'), '/model/abc def');
    assert.equal(normalizeModelReturnPath('/search?q=%E6%A8%A1%E5%9E%8B'), '/search?q=模型');
    assert.equal(normalizeModelReturnPath('/model/abc?from=%2Fhome'), '/model/abc?from=/home');
  });

  it('falls back to the raw value only when it is a safe in-site path', () => {
    assert.equal(normalizeModelReturnPath('//$%'), null);
    assert.equal(normalizeModelReturnPath('/model/%'), '/model/%');
  });

  it('returns null for empty input and for the current path', () => {
    assert.equal(normalizeModelReturnPath(''), null);
    assert.equal(normalizeModelReturnPath(undefined), null);
    assert.equal(normalizeModelReturnPath('/model/abc', '/model/abc'), null);
  });
});
