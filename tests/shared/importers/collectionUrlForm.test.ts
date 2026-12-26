import { describe, expect, it } from 'vitest';
import { encodeFormComponentValue } from '../../../src/shared/formEncoding';
import {
  encodeFormComponentPreservingTokens,
  encodePathValuePreservingTokens,
  substitutePathVariables,
} from '../../../src/shared/importers/collectionUrlForm';

describe('encodeFormComponentValue', () => {
  it('percent-encodes form-reserved characters and spaces', () => {
    expect(encodeFormComponentValue('a+b&c=d e%')).toBe('a%2Bb%26c%3Dd%20e%25');
  });

  it('replaces lone UTF-16 surrogates with U+FFFD instead of throwing URIError', () => {
    expect(encodeFormComponentValue('hi\uD800there\uDFFF!')).toBe('hi%EF%BF%BDthere%EF%BF%BD!');
  });

  it('encodes valid astral emoji surrogate pairs intact', () => {
    expect(encodeFormComponentValue('😀')).toBe('%F0%9F%98%80');
  });
});

describe('encodeFormComponentPreservingTokens', () => {
  it('preserves {{variable}} tokens while encoding surrounding literals', () => {
    expect(encodeFormComponentPreservingTokens('pre/{{cid}}/{{missing}}/a&b')).toBe(
      'pre%2F{{cid}}%2F{{missing}}%2Fa%26b'
    );
    expect(encodeFormComponentPreservingTokens('{{ cid }}')).toBe('{{ cid }}');
    expect(encodeFormComponentPreservingTokens('{{$guid}}')).toBe('{{$guid}}');
    expect(encodeFormComponentPreservingTokens('{{a}}{{b}}')).toBe('{{a}}{{b}}');
  });

  it('still encodes single braces and lone surrogates outside tokens', () => {
    expect(encodeFormComponentPreservingTokens('{a}')).toBe('%7Ba%7D');
    expect(encodeFormComponentPreservingTokens('x\uD800{{v}}')).toBe('x%EF%BF%BD{{v}}');
    expect(encodeFormComponentPreservingTokens('')).toBe('');
  });

  it('percent-encodes crafted brace strings that are not valid variable tokens', () => {
    expect(encodeFormComponentPreservingTokens('{{ var_1.a-b }}')).toBe('{{ var_1.a-b }}');
    expect(encodeFormComponentPreservingTokens('{{a&admin=true}}')).toBe(
      '%7B%7Ba%26admin%3Dtrue%7D%7D'
    );
    expect(encodeFormComponentPreservingTokens('{{foo?admin=1}}')).toBe(
      '%7B%7Bfoo%3Fadmin%3D1%7D%7D'
    );
    expect(encodeFormComponentPreservingTokens('{{foo#frag}}')).toBe('%7B%7Bfoo%23frag%7D%7D');
    expect(encodeFormComponentPreservingTokens('{{foo/bar}}')).toBe('%7B%7Bfoo%2Fbar%7D%7D');
    expect(encodeFormComponentPreservingTokens('{{foo bar}}')).toBe('%7B%7Bfoo%20bar%7D%7D');
    expect(encodeFormComponentPreservingTokens('{{$}}')).toBe('%7B%7B%24%7D%7D');
  });
});

describe('encodePathValuePreservingTokens', () => {
  it('keeps pre-encoded segments, slashes, and sub-delims intact', () => {
    expect(encodePathValuePreservingTokens('group%2Fproject')).toBe('group%2Fproject');
    expect(encodePathValuePreservingTokens('a/b')).toBe('a/b');
    expect(encodePathValuePreservingTokens("user@host:1!$&'()*+,;=")).toBe(
      "user@host:1!$&'()*+,;="
    );
  });

  it('encodes path-disallowed ASCII, non-ASCII, emoji, and lone surrogates', () => {
    expect(encodePathValuePreservingTokens('a b')).toBe('a%20b');
    expect(encodePathValuePreservingTokens('x?y#z')).toBe('x%3Fy%23z');
    expect(encodePathValuePreservingTokens('"<>`{a}')).toBe('%22%3C%3E%60%7Ba%7D');
    expect(encodePathValuePreservingTokens('é')).toBe('%C3%A9');
    expect(encodePathValuePreservingTokens('😀')).toBe('%F0%9F%98%80');
    expect(encodePathValuePreservingTokens('a\uD800b')).toBe('a%EF%BF%BDb');
    expect(encodePathValuePreservingTokens('\u0000\u001F\u007F')).toBe('%00%1F%7F');
  });

  it('preserves {{tokens}} and optionally preserves <redacted>', () => {
    expect(encodePathValuePreservingTokens('v1/{{tok}}/{a}')).toBe('v1/{{tok}}/%7Ba%7D');
    expect(encodePathValuePreservingTokens('<redacted>')).toBe('%3Credacted%3E');
    expect(encodePathValuePreservingTokens('<redacted>', { preserveRedacted: true })).toBe(
      '<redacted>'
    );
    expect(
      encodePathValuePreservingTokens('pre/<redacted>/<x>', {
        preserveRedacted: true,
      })
    ).toBe('pre/<redacted>/%3Cx%3E');
  });

  it('percent-encodes crafted brace strings in path values to prevent query or fragment injection', () => {
    expect(encodePathValuePreservingTokens('{{ var_1.a-b }}/{{$guid}}')).toBe(
      '{{ var_1.a-b }}/{{$guid}}'
    );
    expect(encodePathValuePreservingTokens('{{foo?admin=1}}')).toBe('%7B%7Bfoo%3Fadmin=1%7D%7D');
    expect(encodePathValuePreservingTokens('{{foo#frag}}')).toBe('%7B%7Bfoo%23frag%7D%7D');
    expect(encodePathValuePreservingTokens('{{foo bar}}')).toBe('%7B%7Bfoo%20bar%7D%7D');
    expect(encodePathValuePreservingTokens('{{foo/bar}}')).toBe('%7B%7Bfoo/bar%7D%7D');
  });

  it('percent-encodes backslashes so WHATWG URL parsing cannot traverse path segments', () => {
    const encoded = encodePathValuePreservingTokens('..\\admin');
    expect(encoded).toBe('..%5Cadmin');
    expect(new URL(`https://api.example.com/users/${encoded}/profile`).href).toBe(
      'https://api.example.com/users/..%5Cadmin/profile'
    );
  });
});

describe('substitutePathVariables', () => {
  it('replaces whole :name pathname segments and leaves ports, queries, hashes, and suffixes alone', () => {
    const vars = new Map([
      ['id', '42'],
      ['postId', '99'],
      ['8443', 'bad'],
      ['batchGet', 'bad'],
    ]);
    expect(
      substitutePathVariables('https://a.b:8443/users/:id/posts/:postId?next=:id#:postId', vars)
    ).toBe('https://a.b:8443/users/42/posts/99?next=:id#:postId');
    expect(substitutePathVariables('https://a.b/v1/items:batchGet/:id', vars)).toBe(
      'https://a.b/v1/items:batchGet/42'
    );
    expect(substitutePathVariables('{{baseUrl}}/users/:id', vars)).toBe('{{baseUrl}}/users/42');
  });

  it('leaves authority-only URLs without a path slash untouched', () => {
    const vars = new Map([
      ['8443', 'bad'],
      ['8080', 'bad'],
      ['id', '42'],
    ]);
    expect(substitutePathVariables('https://a.b:8443?q=:id', vars)).toBe('https://a.b:8443?q=:id');
    expect(substitutePathVariables('localhost:8080', vars)).toBe('localhost:8080');
    expect(substitutePathVariables('{{baseUrl}}', vars)).toBe('{{baseUrl}}');
  });

  it('keeps :name literal when missing or transformed to empty, and applies transformValue', () => {
    const vars = new Map([
      ['id', 'a b'],
      ['empty', ''],
    ]);
    expect(
      substitutePathVariables('https://a.b/users/:id/:empty/:missing', vars, (raw) =>
        encodePathValuePreservingTokens(raw)
      )
    ).toBe('https://a.b/users/a%20b/:empty/:missing');
  });

  it('does not treat embedded :// in scheme-less URLs as a leading URL scheme', () => {
    const vars = new Map([
      ['tenant', 'acme'],
      ['id', '42'],
    ]);
    expect(
      substitutePathVariables('{{baseUrl}}/:tenant/proxy/https://target.example/v1/:id', vars)
    ).toBe('{{baseUrl}}/acme/proxy/https://target.example/v1/42');
  });
});
