/**
 * Bruno `.bru` importer adapter coverage.
 *
 * Pins detection, the block parser (method / headers / auth / body /
 * scripts / meta), the lossy-warning surface, and the reject paths.
 */

import { describe, expect, it } from 'vitest';
import {
  createBlankHttpEnvironment,
  interpolateRequest,
} from '../../../src/shared/httpEnvironment';
import { createBlankHttpRequest } from '../../../src/shared/httpWorkspace';
import {
  brunoImporterAdapter,
  previewBrunoDirectory,
} from '../../../src/shared/importers/brunoImporter';
import type {
  CollectionImporterPreview,
  CollectionImporterResult,
} from '../../../src/shared/importers/collectionTypes';

function preview(source: string): CollectionImporterPreview {
  const outcome = brunoImporterAdapter.preview(source);
  expect(outcome.ok).toBe(true);
  if (!outcome.ok) throw new Error('expected ok preview');
  return outcome.preview as CollectionImporterPreview;
}

const GET_BRU = `meta {
  name: Get users
  type: http
}

get {
  url: https://api.example.com/users
  auth: bearer
}

headers {
  Accept: application/json
  ~X-Debug: 1
}

auth:bearer {
  token: {{token}}
}
`;

describe('brunoImporterAdapter — surface', () => {
  it('declares the canonical id + i18n keys', () => {
    expect(brunoImporterAdapter.id).toBe('bruno-collection');
    expect(brunoImporterAdapter.titleKey).toBe('importPreview.importer.brunoCollection.title');
    expect(brunoImporterAdapter.descriptionKey).toBe(
      'importPreview.importer.brunoCollection.description'
    );
  });
});

describe('brunoImporterAdapter.detect', () => {
  it('claims a .bru request file', () => {
    expect(brunoImporterAdapter.detect(GET_BRU)).toBe(true);
  });

  it('claims an OpenCollection YAML request', () => {
    expect(
      brunoImporterAdapter.detect(
        `info:\n  name: Create user\n  type: http\nhttp:\n  method: post\n  url: https://api.example.com/users\n`
      )
    ).toBe(true);
  });

  it('does not claim JSON / cURL / prose', () => {
    expect(brunoImporterAdapter.detect('{"info":{},"item":[]}')).toBe(false);
    expect(brunoImporterAdapter.detect('curl https://x.dev')).toBe(false);
    expect(brunoImporterAdapter.detect('just some words here')).toBe(false);
  });
});

describe('brunoImporterAdapter.preview', () => {
  it('parses method, url, headers, meta name + bearer auth', () => {
    const p = preview(GET_BRU);
    expect(p.kind).toBe('http-collection');
    expect(p.source).toBe('bruno');
    expect(p.title).toBe('Get users');
    expect(p.counts.total).toBe(1);
    const req = p.requests[0];
    expect(req?.method).toBe('GET');
    expect(req?.url).toBe('https://api.example.com/users');
    expect(req?.name).toBe('Get users');
    // Accept header + disabled X-Debug + bearer Authorization.
    expect(req?.headers).toEqual([
      { name: 'Accept', value: 'application/json', enabled: true },
      { name: 'X-Debug', value: '1', enabled: false },
      { name: 'Authorization', value: 'Bearer {{token}}', enabled: true },
    ]);
  });

  it('parses a POST with a json body', () => {
    const p = preview(`post {
  url: https://x.dev/items
}

body:json {
  {
    "name": "foo"
  }
}
`);
    const req = p.requests[0];
    expect(req?.method).toBe('POST');
    expect(req?.body?.kind).toBe('json');
    expect(req?.body?.content).toContain('"name": "foo"');
  });

  it('keeps braces inside quoted JSON strings while tokenizing blocks', () => {
    const p = preview(`post {
  url: https://x.dev/items
}

body:json {
  {
    "template": "hello {name}"
  }
}
`);
    expect(p.requests[0]?.body?.content).toContain('hello {name}');
  });

  it('warns when a script / tests block is present', () => {
    const p = preview(`get {
  url: https://x.dev
}

script:pre-request {
  bru.setVar('x', 1)
}
`);
    expect(p.warnings).toContain('bruno-script-dropped');
  });

  it('parses OpenCollection YAML headers, bearer auth, and JSON body', () => {
    const p = preview(`info:
  name: Create user
  type: http
http:
  method: post
  url: https://api.example.com/users
  headers:
    - name: Accept
      value: application/json
      enabled: true
  auth:
    type: bearer
    token: "{{token}}"
  body:
    type: json
    data:
      name: Ada
`);
    expect(p.requests[0]).toMatchObject({
      name: 'Create user',
      method: 'POST',
      url: 'https://api.example.com/users',
      body: { kind: 'json' },
    });
    expect(p.requests[0]?.headers).toEqual([
      { name: 'Accept', value: 'application/json', enabled: true },
      { name: 'Authorization', value: 'Bearer {{token}}', enabled: true },
    ]);
    expect(p.requests[0]?.body?.content).toContain('"name": "Ada"');
  });

  it('warns when OpenCollection runtime scripts or assertions are present', () => {
    const p = preview(`info:
  name: Runtime request
  type: http
http:
  method: get
  url: https://api.example.com/users
runtime:
  scripts:
    preRequest: console.log('not imported')
  assertions:
    - expression: res.status == 200
`);
    expect(p.warnings).toContain('bruno-script-dropped');
  });

  it('does not warn for an empty OpenCollection runtime section', () => {
    const p = preview(`info:
  name: Plain request
  type: http
http:
  method: get
  url: https://api.example.com/users
runtime:
  scripts: {}
  assertions: []
`);
    expect(p.warnings).not.toContain('bruno-script-dropped');
  });

  it('drops unsupported multipart bodies and warns about request settings', () => {
    const p = preview(`info:
  name: Upload asset
  type: http
http:
  method: post
  url: https://api.example.com/assets
  body:
    type: multipart-form
    data:
      - name: file
        value: ./avatar.png
settings:
  timeout: 2500
  followRedirects: false
`);
    expect(p.requests[0]?.body).toBeUndefined();
    expect(p.warnings).toEqual(
      expect.arrayContaining(['postman-formdata-file', 'bruno-settings-dropped'])
    );
  });

  it('combines OpenCollection YAML GraphQL query into a JSON payload without raw-text warning', () => {
    const p = preview(`info:
  name: Query user
  type: http
http:
  method: post
  url: https://api.example.com/graphql
  body:
    type: graphql
    data: query { viewer { id } }
`);
    expect(p.requests[0]?.body?.kind).toBe('json');
    expect(JSON.parse(p.requests[0]?.body?.content ?? '{}')).toEqual({
      query: 'query { viewer { id } }',
    });
    expect(p.warnings).not.toContain('postman-graphql-body');
  });

  it('parses blocks with apostrophes, JS comments, regex quotes, unbalanced header/meta quotes, trailing spaces, and CRLF + BOM', () => {
    const raw =
      '\uFEFFmeta {  \r\n' +
      "  name: User's profile\r\n" +
      '  type: http\r\n' +
      '}  \r\n' +
      '\r\n' +
      'post {  \r\n' +
      '  url: https://api.example.com/users\r\n' +
      '  body: json\r\n' +
      '}  \r\n' +
      '\r\n' +
      'headers {}  \r\n' +
      '\r\n' +
      'headers {\r\n' +
      "  X-Note: don't fail on quotes\r\n" +
      '}\r\n' +
      '\r\n' +
      'body:json {\r\n' +
      '  {\r\n' +
      '    "nested": { "quote": "a\'b", "brace": "}" }\r\n' +
      '  }\r\n' +
      '}\r\n' +
      '\r\n' +
      'docs {\r\n' +
      "  Don't forget the header.\r\n" +
      '}\r\n' +
      '\r\n' +
      'tests {\r\n' +
      "  // doesn't fail when apostrophe appears in a comment\r\n" +
      '  test("ok", function() {\r\n' +
      '    expect(res.status).to.equal(200);\r\n' +
      '  });\r\n' +
      '}\r\n' +
      '\r\n' +
      'script:post-response {\r\n' +
      '  const re = /"|\'/g;\r\n' +
      '  const s = `template ${1}`;\r\n' +
      '}\r\n';
    const p = preview(raw);
    expect(p.title).toBe("User's profile");
    expect(p.requests[0]?.method).toBe('POST');
    expect(p.requests[0]?.headers).toEqual([
      { name: 'X-Note', value: "don't fail on quotes", enabled: true },
    ]);
    expect(JSON.parse(p.requests[0]?.body?.content ?? '{}')).toEqual({
      nested: { quote: "a'b", brace: '}' },
    });
    expect(p.warnings).toContain('bruno-script-dropped');
  });

  it('supports Bruno v2 multiline triple-quote values, quoted keys, and @contentType annotations', () => {
    const p = preview(`post {
  url: '''
    https://api.example.com/submit?a=1
    &b=2
  '''
  body: formUrlEncoded
}

headers {
  "x:custom": value:with:colons
  X-Multi: '''
    line1: keep
    line2: also
  '''
}

body:form-urlencoded {
  payload: '''
    key: one
    other: two
  ''' @contentType(text/plain)
  "field:name": simple @contentType(text/plain)
}
`);
    const req = p.requests[0];
    expect(req?.url).toBe('https://api.example.com/submit?a=1\n&b=2');
    expect(req?.headers).toEqual([
      { name: 'x:custom', value: 'value:with:colons', enabled: true },
      { name: 'X-Multi', value: 'line1: keep\nline2: also', enabled: true },
    ]);
    expect(req?.body).toEqual({
      kind: 'form',
      content: `${encodeURIComponent('payload')}=${encodeURIComponent('key: one\nother: two')}&${encodeURIComponent('field:name')}=simple`,
    });
  });

  it('preserves opening-line and closing-line text in multiline triple-quote values and strips valid @contentType suffixes', () => {
    const p = preview(`get {
  url: https://api.example.com/items
}

headers {
  X-Open: '''first line
    second line
      third line
  '''
  X-Close: '''
    line one
    line two''' @contentType(text/plain)
  X-Both: '''alpha
    beta'''
  X-NoSpace: keep@contentType(text/plain)
  X-Trailing: keep @contentType(text/plain) extra
  X-Padded: value   @contentType(application/json)  
}
`);
    expect(p.requests[0]?.headers).toEqual([
      { name: 'X-Open', value: 'first line\nsecond line\n  third line', enabled: true },
      { name: 'X-Close', value: 'line one\nline two', enabled: true },
      { name: 'X-Both', value: 'alpha\nbeta', enabled: true },
      { name: 'X-NoSpace', value: 'keep@contentType(text/plain)', enabled: true },
      { name: 'X-Trailing', value: 'keep @contentType(text/plain) extra', enabled: true },
      { name: 'X-Padded', value: 'value', enabled: true },
    ]);
  });

  it('handles single-line quoted braces, unindented JSON/GraphQL bodies, and column-0 braces inside triple-quote values', () => {
    const singleCloseBrace = preview(`post {
  url: https://api.example.com/a
  body: json
}

body:json { {"msg": "}"} }
docs { Don't forget the header. }
`);
    expect(JSON.parse(singleCloseBrace.requests[0]?.body?.content ?? '{}')).toEqual({
      msg: '}',
    });

    const singleOpenBrace = preview(`post {
  url: https://api.example.com/b
  body: json
}

body:json { {"msg": "{"} }
`);
    expect(JSON.parse(singleOpenBrace.requests[0]?.body?.content ?? '{}')).toEqual({
      msg: '{',
    });

    const unindentedJson = preview(`post {
  url: https://api.example.com/c
  body: json
}

body:json {
{
  "ok": true
}
}
`);
    expect(JSON.parse(unindentedJson.requests[0]?.body?.content ?? '{}')).toEqual({
      ok: true,
    });

    const unindentedGraphql = preview(`post {
  url: https://api.example.com/graphql
  body: graphql
}

body:graphql {
query {
  viewer {
    id
  }
}
}
`);
    expect(JSON.parse(unindentedGraphql.requests[0]?.body?.content ?? '{}')).toEqual({
      query: 'query {\n  viewer {\n    id\n  }\n}',
    });

    const braceInTripleQuote = preview(`get {
  url: https://api.example.com/d
}

headers {
  X-Payload: '''
{
  "a": 1
}
  '''
}
`);
    expect(braceInTripleQuote.requests[0]?.headers).toEqual([
      { name: 'X-Payload', value: '{\n  "a": 1\n}', enabled: true },
    ]);

    const braceInBodyFormTripleQuote = preview(`post {
  url: https://api.example.com/form
  body: form
}

body:form {
  payload: '''
{
  "a": 1
}
  '''
}
`);
    expect(braceInBodyFormTripleQuote.requests[0]?.body).toEqual({
      kind: 'form',
      content: `payload=${encodeURIComponent('{\n  "a": 1\n}')}`,
    });
  });

  it('parses multi-definition unindented body:graphql without rolling back on query {', () => {
    const fragmentThenQuery = preview(`post {
  url: https://api.example.com/graphql
  body: graphql
}

body:graphql {
fragment UserFields on User {
  id
}

query {
  viewer {
    ...UserFields
  }
}
}
`);
    expect(JSON.parse(fragmentThenQuery.requests[0]?.body?.content ?? '{}')).toEqual({
      query:
        'fragment UserFields on User {\n  id\n}\n\nquery {\n  viewer {\n    ...UserFields\n  }\n}',
    });

    const namedThenAnonymousQuery = preview(`post {
  url: https://api.example.com/graphql
  body: graphql
}

body:graphql {
query A {
  ping
}

query {
  pong
}
}
`);
    expect(JSON.parse(namedThenAnonymousQuery.requests[0]?.body?.content ?? '{}')).toEqual({
      query: 'query A {\n  ping\n}\n\nquery {\n  pong\n}',
    });
  });

  it('closes body:json at its own brace when multiple braces are unclosed before docs', () => {
    const brokenJsonBeforeDocs = preview(`post {
  url: https://api.example.com/items
  body: json
}

body:json {
  {"a": {"b": 1
}

docs {
  example } and }
}
`);
    expect(brokenJsonBeforeDocs.requests[0]?.body).toEqual({
      kind: 'json',
      content: '{"a": {"b": 1',
    });
  });

  it('strips @contentType suffixes in linear time on space-heavy lines', () => {
    const padding = ' '.repeat(50_000);
    const p = preview(`get {
  url: https://api.example.com/space
}

headers {
  X-NoSuffix: a${padding}b
  X-WithSuffix: a${padding}@contentType(text/plain)  
}
`);
    expect(p.requests[0]?.headers).toEqual([
      { name: 'X-NoSuffix', value: `a${padding}b`, enabled: true },
      { name: 'X-WithSuffix', value: 'a', enabled: true },
    ]);
  });

  it('keeps classic .bru files in the .bru parser when docs contain info: and http: lines', () => {
    const scalarDocs = preview(`meta { name: Guide }
get { url: https://api.example.com/guide }
docs {
info: Overview
http: https://api.example.com
}
`);
    expect(scalarDocs.title).toBe('Guide');
    expect(scalarDocs.requests[0]?.url).toBe('https://api.example.com/guide');

    const bareMappingDocs = preview(`meta {
  name: Guide Two
}
get {
  url: https://api.example.com/guide-2
}
docs {
info:
http:
}
`);
    expect(bareMappingDocs.title).toBe('Guide Two');
    expect(bareMappingDocs.requests[0]?.url).toBe('https://api.example.com/guide-2');

    const commentedYaml = preview(`info: # metadata
  name: Commented YAML
  type: http
http: # request
  method: GET
  url: https://api.example.com/yaml-comment
`);
    expect(commentedYaml.title).toBe('Commented YAML');
    expect(commentedYaml.requests[0]?.url).toBe('https://api.example.com/yaml-comment');

    const flowMappingFirst = `settings: {}
info:
  name: Flow first
  type: http
http:
  method: GET
  url: https://api.example.com/users
`;
    expect(brunoImporterAdapter.detect(flowMappingFirst)).toBe(true);
    const flowPreview = preview(flowMappingFirst);
    expect(flowPreview.title).toBe('Flow first');
    expect(flowPreview.requests[0]?.method).toBe('GET');
    expect(flowPreview.requests[0]?.url).toBe('https://api.example.com/users');
  });

  it('warns bruno-settings-dropped when a .bru settings block uses a prototype key', () => {
    const p = preview(`get {
  url: https://api.example.com/items
}

settings {
  __proto__: custom
}
`);
    expect(p.warnings).toContain('bruno-settings-dropped');
  });

  it('handles non-serializable cyclic YAML GraphQL variables and JSON data without throwing', () => {
    const p = preview(`info:
  name: Cyclic vars
  type: graphql
graphql:
  url: https://api.example.com/graphql
  body:
    query: query { ping }
    variables: &self
      loop: *self
`);
    expect(JSON.parse(p.requests[0]?.body?.content ?? '{}')).toEqual({
      query: 'query { ping }',
    });
    expect(p.warnings).toContain('bruno-graphql-vars-unparsed');

    const cyclicJson = preview(`info:
  name: Cyclic JSON
  type: http
http:
  method: POST
  url: https://api.example.com/json
  body:
    type: json
    data: &root
      self: *root
`);
    expect(cyclicJson.requests[0]?.body).toBeUndefined();

    const dirOutcome = previewBrunoDirectory('Mixed Cyclic', [
      { relativePath: 'good.bru', content: GET_BRU },
      {
        relativePath: 'cyclic.yml',
        content:
          'info:\n  name: Cyclic\n  type: graphql\ngraphql:\n  url: https://api.example.com/gql\n  body:\n    query: query { ping }\n    variables: &a\n      self: *a\n',
      },
    ]);
    expect(dirOutcome.ok).toBe(true);
    if (!dirOutcome.ok) return;
    expect(dirOutcome.preview.requests).toHaveLength(2);

    const cyclicRuntimeScripts = preview(`info:
  name: Cyclic scripts
  type: http
http:
  method: GET
  url: https://api.example.com/scripts
runtime:
  scripts: &loop
    self: *loop
`);
    expect(cyclicRuntimeScripts.warnings).toContain('bruno-script-dropped');

    const cyclicRuntimeAssertions = preview(`info:
  name: Cyclic assertions
  type: http
http:
  method: GET
  url: https://api.example.com/assertions
runtime:
  assertions: &loop
    - *loop
`);
    expect(cyclicRuntimeAssertions.warnings).toContain('bruno-script-dropped');

    const sharedEmptyAlias = preview(`info:
  name: Shared empty alias
  type: http
http:
  method: GET
  url: https://api.example.com/empty-alias
runtime:
  scripts:
    pre: &empty {}
    post: *empty
`);
    expect(sharedEmptyAlias.warnings).not.toContain('bruno-script-dropped');
  });

  it('rejects an unterminated triple-quote value as malformed', () => {
    const outcome = brunoImporterAdapter.preview(`post {
  url: https://api.example.com/items
  body: formUrlEncoded
}

body:form-urlencoded {
  note: '''
    don't close this delimiter
  other: swallowed
}
`);
    expect(outcome).toEqual({
      ok: false,
      reason: 'malformed',
      detail: 'malformed',
    });
  });

  it('combines body:graphql and body:graphql:vars in either order and without vars', () => {
    const queryFirst = preview(`post {
  url: https://api.example.com/graphql
  body: graphql
}

body:graphql {
  query GetUser($id: ID!) {
    user(id: $id) { id }
  }
}

body:graphql:vars {
  {
    "id": "42"
  }
}
`);
    expect(queryFirst.requests[0]?.body?.kind).toBe('json');
    expect(JSON.parse(queryFirst.requests[0]?.body?.content ?? '{}')).toEqual({
      query: 'query GetUser($id: ID!) {\n  user(id: $id) { id }\n}',
      variables: { id: '42' },
    });
    expect(queryFirst.warnings).toEqual([]);

    const varsFirst = preview(`post {
  url: https://api.example.com/graphql
  body: graphql
}

body:graphql:vars {
  {"id": 7}
}

body:graphql {
  query { ping }
}
`);
    expect(JSON.parse(varsFirst.requests[0]?.body?.content ?? '{}')).toEqual({
      query: 'query { ping }',
      variables: { id: 7 },
    });

    const noVars = preview(`post {
  url: https://api.example.com/graphql
  body: graphql
}

body:graphql {
  query { ping }
}
`);
    expect(JSON.parse(noVars.requests[0]?.body?.content ?? '{}')).toEqual({
      query: 'query { ping }',
    });
  });

  it('preserves unquoted Lingua env variables in GraphQL vars without warning and falls back on dynamic/malformed vars', () => {
    const envVarPreview = preview(`post {
  url: https://api.example.com/graphql
  body: graphql
}

body:graphql {
  query GetUser($id: Int!) { user(id: $id) { id } }
}

body:graphql:vars {
  {
    "id": {{id}}
  }
}
`);
    expect(envVarPreview.warnings).toEqual([]);
    const req = {
      ...createBlankHttpRequest({ id: 'gql-req' }),
      method: 'POST' as const,
      url: envVarPreview.requests[0]!.url,
      ...(envVarPreview.requests[0]?.body ? { body: envVarPreview.requests[0].body } : {}),
    };
    const env = {
      ...createBlankHttpEnvironment({ id: 'dev-env', name: 'Dev' }),
      variables: [{ id: 'v1', key: 'id', value: '42', enabled: true, secret: false }],
    };
    const interpolated = interpolateRequest(req, env);
    expect(JSON.parse(interpolated.body?.content ?? '{}').variables).toEqual({ id: 42 });

    const dynamicVarPreview = preview(`post {
  url: https://api.example.com/graphql
  body: graphql
}

body:graphql {
  query { ping }
}

body:graphql:vars {
  {
    "id": {{$randomInt}}
  }
}
`);
    expect(dynamicVarPreview.warnings).toContain('bruno-graphql-vars-unparsed');
    expect(JSON.parse(dynamicVarPreview.requests[0]?.body?.content ?? '{}')).toEqual({
      query: 'query { ping }',
      variables: '{\n  "id": {{$randomInt}}\n}',
    });

    const brokenVarsPreview = preview(`post {
  url: https://api.example.com/graphql
  body: graphql
}

body:graphql {
  query { ping }
}

body:graphql:vars {
  { not valid json
}
`);
    expect(brokenVarsPreview.warnings).toContain('bruno-graphql-vars-unparsed');
    expect(JSON.parse(brokenVarsPreview.requests[0]?.body?.content ?? '{}')).toEqual({
      query: 'query { ping }',
      variables: '{ not valid json',
    });
  });

  it('honors classic .bru body mode, plain body block, multipart/file drops, auth:inherit, and default vs non-default settings', () => {
    const jsonWins = preview(`post {
  url: https://api.example.com/items
  body: json
  auth: inherit
}

body:json {
  {"ok": true}
}

body:xml {
  <ok/>
}

settings {
  encodeUrl: true
  followRedirects: true
  maxRedirects: 5
  timeout: 0
  forwardAuthorizationHeader: true
}
`);
    expect(jsonWins.requests[0]?.body).toEqual({ kind: 'json', content: '{"ok": true}' });
    expect(jsonWins.warnings).toEqual(['bruno-auth-inherit']);

    const bodyNone = preview(`post {
  url: https://api.example.com/items
  body: none
}

body:json {
  {"stale": true}
}
`);
    expect(bodyNone.requests[0]?.body).toBeUndefined();
    expect(bodyNone.warnings).toEqual([]);

    const omittedMode = preview(`post {
  url: https://api.example.com/items
}

body {
  {"plain": 1}
}
`);
    expect(omittedMode.requests[0]?.body).toEqual({ kind: 'json', content: '{"plain": 1}' });

    const multipart = preview(`post {
  url: https://api.example.com/upload
  body: multipartForm
}

body:multipart-form {
  photo: @file(a.png)
}

settings {
  timeout: 5000
}
`);
    expect(multipart.requests[0]?.body).toBeUndefined();
    expect(multipart.warnings).toEqual(
      expect.arrayContaining(['postman-formdata-file', 'bruno-settings-dropped'])
    );

    const fileBody = preview(`post {
  url: https://api.example.com/upload
  body: file
}

body:file {
  file: @file(doc.pdf)
}
`);
    expect(fileBody.requests[0]?.body).toBeUndefined();
    expect(fileBody.warnings).toContain('postman-formdata-file');
  });

  it('parses OpenCollection top-level graphql:, direct graphql body fields, type:none, disabled form rows, auth:inherit, and default settings', () => {
    const topLevelGraphql = `info:
  name: Viewer query
  type: graphql
graphql:
  url: https://api.example.com/graphql
  auth: inherit
  body:
    query: |
      query Viewer($id: ID!) {
        viewer(id: $id) { id }
      }
    variables: '{"id":"1"}'
settings:
  encodeUrl: true
  followRedirects: true
  maxRedirects: 5
  timeout: 0
  forwardAuthorizationHeader: true
`;
    expect(brunoImporterAdapter.detect(topLevelGraphql)).toBe(true);
    const gqlPreview = preview(topLevelGraphql);
    expect(gqlPreview.requests[0]?.method).toBe('POST');
    expect(gqlPreview.requests[0]?.url).toBe('https://api.example.com/graphql');
    expect(gqlPreview.requests[0]?.body?.kind).toBe('json');
    expect(JSON.parse(gqlPreview.requests[0]?.body?.content ?? '{}')).toEqual({
      query: 'query Viewer($id: ID!) {\n  viewer(id: $id) { id }\n}',
      variables: { id: '1' },
    });
    expect(gqlPreview.warnings).toEqual(['bruno-auth-inherit']);

    const directHttpGraphql = preview(`info:
  name: Direct GQL
  type: http
http:
  method: post
  url: https://api.example.com/graphql
  auth:
    type: inherit
  body:
    type: graphql
    query: "query { ok }"
    variables: '{"a":1}'
`);
    expect(JSON.parse(directHttpGraphql.requests[0]?.body?.content ?? '{}')).toEqual({
      query: 'query { ok }',
      variables: { a: 1 },
    });
    expect(directHttpGraphql.warnings).toEqual(['bruno-auth-inherit']);

    const noneBody = preview(`info:
  name: No body
  type: http
http:
  method: post
  url: https://api.example.com/ping
  body:
    type: none
    data: '{"stale": true}'
`);
    expect(noneBody.requests[0]?.body).toBeUndefined();

    const formWithDisabled = preview(`info:
  name: Form disabled
  type: http
http:
  method: post
  url: https://api.example.com/form
  body:
    type: form-urlencoded
    data:
      - name: active
        value: yes
      - name: muted
        value: no
        disabled: true
      - name: off
        value: no
        enabled: false
`);
    expect(formWithDisabled.requests[0]?.body).toEqual({
      kind: 'form',
      content: 'active=yes',
    });
  });
});

describe('previewBrunoDirectory', () => {
  it('flattens mixed classic and OpenCollection requests with folder names', () => {
    const outcome = previewBrunoDirectory('Team API', [
      { relativePath: 'users/list.bru', content: GET_BRU },
      {
        relativePath: 'admin/create.yml',
        content: `info:\n  name: Create admin\n  type: http\nhttp:\n  method: post\n  url: https://api.example.com/admins\n`,
      },
    ]);
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.preview.title).toBe('Team API');
    expect(outcome.preview.counts).toEqual({ total: 2, folders: 2, truncated: 0 });
    expect(outcome.preview.requests.map((request) => request.name)).toEqual([
      'users / Get users',
      'admin / Create admin',
    ]);
  });

  it('ignores unrelated YAML and rejects a folder with no requests', () => {
    const outcome = previewBrunoDirectory('Empty', [
      { relativePath: 'docs.yml', content: 'title: not a request\n' },
    ]);
    expect(outcome).toEqual({
      ok: false,
      reason: 'malformed',
      detail: 'directory-empty',
    });
  });

  it('rejects a recognized request that cannot map to the HTTP workspace', () => {
    const outcome = previewBrunoDirectory('Invalid', [
      {
        relativePath: 'trace.yml',
        content:
          'info:\n  name: Trace\n  type: http\nhttp:\n  method: trace\n  url: https://api.example.com\n',
      },
    ]);
    expect(outcome).toEqual({
      ok: false,
      reason: 'malformed',
      detail: 'directory-invalid-request',
    });
  });

  it('caps a collection at the shared request limit', () => {
    const files = Array.from({ length: 105 }, (_, index) => ({
      relativePath: `requests/request-${index}.bru`,
      content: `meta {\n  name: Request ${index}\n}\nget {\n  url: https://api.example.com/${index}\n}\n`,
    }));
    const outcome = previewBrunoDirectory('Large', files);
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.preview.counts).toEqual({ total: 100, folders: 1, truncated: 5 });
  });

  it('skips invalid or unsupported files during partial directory import and lists every normalized skipped path', () => {
    const extraBroken = Array.from({ length: 32 }, (_, idx) => ({
      relativePath: `broken\\bad-${String(idx).padStart(2, '0')}.bru`,
      content: 'get {\n  url: https://api.example.com/unclosed\n',
    }));
    const outcome = previewBrunoDirectory('Mixed API', [
      { relativePath: 'users\\list.bru', content: GET_BRU },
      {
        relativePath: 'missing-url.bru',
        content: 'meta {\n  name: No URL\n}\nget {\n  auth: none\n}\n',
      },
      {
        relativePath: 'admin\\trace.yml',
        content:
          'info:\n  name: Trace\n  type: http\nhttp:\n  method: trace\n  url: https://api.example.com\n',
      },
      {
        relativePath: 'realtime/stream.yml',
        content: 'info:\n  name: Stream\n  type: grpc\ngrpc:\n  url: grpc://api.example.com\n',
      },
      {
        relativePath: 'realtime/socket.yml',
        content:
          'info:\n  name: Socket\n  type: websocket\nwebsocket:\n  url: wss://api.example.com\n',
      },
      {
        relativePath: 'openapi.yml',
        content:
          'openapi: 3.0.0\ninfo:\n  title: Spec\n  version: 1.0.0\ncomponents:\n  securitySchemes:\n    bearerAuth:\n      type: http\n      scheme: bearer\n',
      },
      ...extraBroken,
    ]);
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.preview.requests.map((r) => r.name)).toEqual(['users / Get users']);
    expect(outcome.preview.counts).toEqual({
      total: 1,
      folders: 1,
      truncated: 0,
      skipped: 36,
    });
    expect(outcome.preview.skippedFiles).toHaveLength(36);
    expect(outcome.preview.skippedFiles).toContain('admin/trace.yml');
    expect(outcome.preview.skippedFiles).toContain('missing-url.bru');
    expect(outcome.preview.skippedFiles).toContain('realtime/stream.yml');
    expect(outcome.preview.skippedFiles).toContain('realtime/socket.yml');
    expect(outcome.preview.skippedFiles).toContain('broken/bad-00.bru');
    expect(outcome.preview.skippedFiles).toContain('broken/bad-31.bru');
    expect(outcome.preview.skippedFiles).not.toContain('openapi.yml');
    expect(outcome.warnings).toContain('bruno-request-skipped');
  });

  it('computes counts.truncated strictly from valid requests when files are also skipped', () => {
    const validFiles = Array.from({ length: 105 }, (_, index) => ({
      relativePath: `requests/request-${index}.bru`,
      content: `meta {\n  name: Request ${index}\n}\nget {\n  url: https://api.example.com/${index}\n}\n`,
    }));
    const skippedFiles = [
      { relativePath: 'broken/a.bru', content: 'get {\n  url: https://api.example.com/a\n' },
      { relativePath: 'broken/b.bru', content: 'get {\n  auth: none\n}\n' },
    ];
    const outcome = previewBrunoDirectory('Large Mixed', [...validFiles, ...skippedFiles]);
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.preview.counts).toEqual({
      total: 100,
      folders: 1,
      truncated: 5,
      skipped: 2,
    });
    expect(outcome.preview.skippedFiles).toEqual(['broken/a.bru', 'broken/b.bru']);
  });

  it('ignores collection.bru and folder.bru metadata files even when vars contain url:', () => {
    const outcome = previewBrunoDirectory('With Metadata', [
      {
        relativePath: 'collection.bru',
        content: 'meta {\n  name: API\n}\nvars:pre-request {\n  url: https://api.example.com\n}\n',
      },
      {
        relativePath: 'users/folder.bru',
        content:
          'meta {\n  name: Users\n}\nvars:pre-request {\n  url: https://api.example.com/u\n}\n',
      },
      { relativePath: 'users/list.bru', content: GET_BRU },
    ]);
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.preview.requests.map((r) => r.name)).toEqual(['users / Get users']);
    expect(outcome.preview.counts.skipped).toBeUndefined();
    expect(outcome.preview.skippedFiles).toBeUndefined();
    expect(outcome.warnings).not.toContain('bruno-request-skipped');
  });

  it('counts every distinct ancestor folder in a nested collection', () => {
    const outcome = previewBrunoDirectory('Nested', [
      { relativePath: 'users/admin/list.bru', content: GET_BRU },
    ]);
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.preview.counts.folders).toBe(2);
  });
});

describe('brunoImporterAdapter.preview — rejects', () => {
  it('empty-input on blank source', () => {
    const outcome = brunoImporterAdapter.preview('   ');
    expect(outcome).toEqual({ ok: false, reason: 'empty-input' });
  });

  it('malformed when there are no blocks', () => {
    const outcome = brunoImporterAdapter.preview('this is not bru');
    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.reason).toBe('malformed');
  });

  it('malformed when a block is missing its closing brace', () => {
    const outcome = brunoImporterAdapter.preview(`get {
  url: https://x.dev
`);
    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.reason).toBe('malformed');
    expect(outcome.detail).toBe('malformed');
  });

  it('invalid-shape when a method block has no url', () => {
    const outcome = brunoImporterAdapter.preview(`get {
  auth: none
}
`);
    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.detail).toBe('invalid-shape');
  });
});

describe('brunoImporterAdapter.import', () => {
  it('round-trips the single parsed request', () => {
    const p = preview(GET_BRU);
    const result = brunoImporterAdapter.import(p) as CollectionImporterResult;
    expect(result.source).toBe('bruno');
    expect(result.requests).toHaveLength(1);
    expect(result.requests[0]?.url).toBe('https://api.example.com/users');
  });

  it('preserves unindented body:graphql fields matching Bruno block headers and block-string braces', () => {
    const cases = [
      `post {
  url: https://api.example.com/graphql
  body: graphql
}

body:graphql {
query {
viewer {
  id
}
meta {
  total
}
}
}
`,
      `post {
  url: https://api.example.com/graphql
  body: graphql
}

body:graphql {
fragment UserFields on User {
  id
}

query GetUser {
user {
  ...UserFields
}
meta {
  requestId
}
}
}
`,
      `post {
  url: https://api.example.com/graphql
  body: graphql
}

body:graphql {
query {
  note(text: """
}
""") {
    id
  }
meta {
  ok
}
}
}
`,
    ];

    for (const bru of cases) {
      const outcome = brunoImporterAdapter.preview(bru);
      expect(outcome.ok).toBe(true);
      if (!outcome.ok) continue;
      const body = JSON.parse(outcome.preview.requests[0]?.body?.content ?? '{}') as {
        query?: string;
      };
      expect(body.query).toContain('meta {');
    }
  });
});
