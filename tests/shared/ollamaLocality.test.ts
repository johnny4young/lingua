import { describe, expect, it } from 'vitest';
import {
  OLLAMA_DEFAULT_PORT,
  canonicalOllamaModelName,
  classifyModelInOllamaTags,
  isOllamaCloudModelName,
  isOllamaDefaultPort,
  ollamaTagsUrlFor,
  parseOllamaTags,
} from '../../src/shared/ai/ollamaLocality';

describe('isOllamaCloudModelName', () => {
  it('flags :cloud and *-cloud tags across casing, whitespace, registries, and digests', () => {
    expect(isOllamaCloudModelName('gemma4:cloud')).toBe(true);
    expect(isOllamaCloudModelName('gpt-oss:120b-cloud')).toBe(true);
    expect(isOllamaCloudModelName('  Qwen3-Coder:480B-Cloud  ')).toBe(true);
    expect(isOllamaCloudModelName('ollama.com/library/kimi-k2:cloud')).toBe(true);
    expect(isOllamaCloudModelName('gemma4:cloud@sha256:abcdef012345')).toBe(true);
    expect(isOllamaCloudModelName('gpt-oss:120b-cloud@sha256:abcdef012345')).toBe(true);
    expect(isOllamaCloudModelName('gemma4:cloud:local')).toBe(true);
    expect(isOllamaCloudModelName('gpt-oss:120b-cloud:local')).toBe(true);
    expect(isOllamaCloudModelName('gemma4:cloud:local:local')).toBe(true);
    expect(isOllamaCloudModelName('gemma4:local:cloud')).toBe(true);
    expect(isOllamaCloudModelName('gemma4:cloud:local@sha256:abcdef012345')).toBe(true);
  });

  it('ignores local tags, bare names, and registry host ports', () => {
    expect(isOllamaCloudModelName('llama3.2')).toBe(false);
    expect(isOllamaCloudModelName('llama3.2:latest')).toBe(false);
    expect(isOllamaCloudModelName('qwen3:8b')).toBe(false);
    expect(isOllamaCloudModelName('qwen3:8b:local')).toBe(false);
    expect(isOllamaCloudModelName('cloud')).toBe(false);
    expect(isOllamaCloudModelName('cloud:local')).toBe(false);
    expect(isOllamaCloudModelName('my-cloud')).toBe(false);
    expect(isOllamaCloudModelName('my-cloud:local')).toBe(false);
    expect(isOllamaCloudModelName('nimbus-cloud:7b')).toBe(false);
    expect(isOllamaCloudModelName('cloud:5000/llama3.2')).toBe(false);
    expect(isOllamaCloudModelName('localhost:5000/my-cloud')).toBe(false);
    expect(isOllamaCloudModelName('')).toBe(false);
  });
});

describe('canonicalOllamaModelName', () => {
  it('normalizes scheme, registry, library prefix, digest, :local suffix, and default :latest tag', () => {
    expect(canonicalOllamaModelName('Meeting-Notes')).toBe('meeting-notes:latest');
    expect(canonicalOllamaModelName('library/meeting-notes')).toBe('meeting-notes:latest');
    expect(canonicalOllamaModelName('ollama.com/library/meeting-notes')).toBe(
      'meeting-notes:latest'
    );
    expect(canonicalOllamaModelName('registry.ollama.ai/library/meeting-notes')).toBe(
      'meeting-notes:latest'
    );
    expect(canonicalOllamaModelName('https://registry.ollama.ai/library/meeting-notes')).toBe(
      'meeting-notes:latest'
    );
    expect(canonicalOllamaModelName('http://ollama.com/library/meeting-notes:latest')).toBe(
      'meeting-notes:latest'
    );
    expect(canonicalOllamaModelName('meeting-notes@sha256:abcdef')).toBe('meeting-notes:latest');
    expect(canonicalOllamaModelName('meeting-notes:latest@sha256:abcdef')).toBe(
      'meeting-notes:latest'
    );
    expect(canonicalOllamaModelName('qwen3:8b:local')).toBe('qwen3:8b');
    expect(canonicalOllamaModelName('qwen:local')).toBe('qwen:latest');
    expect(canonicalOllamaModelName('my-alias:local')).toBe('my-alias:latest');
    expect(canonicalOllamaModelName('my-alias:local:local')).toBe('my-alias:latest');
    expect(canonicalOllamaModelName('gemma4:cloud:local')).toBe('gemma4:cloud');
  });
});

describe('parseOllamaTags', () => {
  it('separates local entries from :cloud tags and remote_host / remote_model aliases', () => {
    const parsed = parseOllamaTags({
      models: [
        {
          name: 'qwen3-coder:latest',
          model: 'qwen3-coder:latest',
          remote_host: '',
          remote_model: '',
        },
        { name: 'gemma4:cloud', model: 'gemma4:cloud' },
        { name: 'meeting-notes:latest', remote_host: 'https://ollama.com:443' },
        { model: 'code-helper:latest', remote_model: 'qwen3-coder:480b' },
        { name: '   ', model: '' },
      ],
    });
    expect(parsed).toEqual([
      {
        id: 'qwen3-coder:latest',
        name: 'qwen3-coder:latest',
        model: 'qwen3-coder:latest',
        isRemote: false,
      },
      { id: 'gemma4:cloud', name: 'gemma4:cloud', model: 'gemma4:cloud', isRemote: true },
      {
        id: 'meeting-notes:latest',
        name: 'meeting-notes:latest',
        isRemote: true,
        remoteHost: 'https://ollama.com:443',
      },
      {
        id: 'code-helper:latest',
        model: 'code-helper:latest',
        isRemote: true,
        remoteModel: 'qwen3-coder:480b',
      },
    ]);
  });

  it('treats non-string truthy remote_host and remote_model values as remote while keeping null/undefined/false/blank local', () => {
    const payload = {
      models: [
        { name: 'obj-host:latest', remote_host: { host: 'ollama.com' } },
        { name: 'arr-host:latest', remote_host: ['https://ollama.com'] },
        { name: 'bool-host:latest', remote_host: true },
        { name: 'num-host:latest', remote_host: 443 },
        { name: 'obj-model:latest', remote_model: { name: 'gpt-oss:120b' } },
        { name: 'bool-model:latest', remote_model: true },
        { name: 'null-fields:latest', remote_host: null, remote_model: undefined },
        { name: 'false-fields:latest', remote_host: false, remote_model: false },
        { name: 'blank-fields:latest', remote_host: '   ', remote_model: '' },
      ],
    };
    expect(classifyModelInOllamaTags('obj-host', payload)).toBe('remote');
    expect(classifyModelInOllamaTags('arr-host', payload)).toBe('remote');
    expect(classifyModelInOllamaTags('bool-host', payload)).toBe('remote');
    expect(classifyModelInOllamaTags('num-host', payload)).toBe('remote');
    expect(classifyModelInOllamaTags('obj-model', payload)).toBe('remote');
    expect(classifyModelInOllamaTags('bool-model', payload)).toBe('remote');
    expect(classifyModelInOllamaTags('null-fields', payload)).toBe('local');
    expect(classifyModelInOllamaTags('false-fields', payload)).toBe('local');
    expect(classifyModelInOllamaTags('blank-fields', payload)).toBe('local');
  });

  it('returns null for non-Ollama payloads', () => {
    expect(parseOllamaTags(null)).toBeNull();
    expect(parseOllamaTags({ error: 'no' })).toBeNull();
    expect(parseOllamaTags({ data: [{ id: 'llama3' }] })).toBeNull();
  });
});

describe('classifyModelInOllamaTags', () => {
  const payload = {
    models: [
      { name: 'qwen3:8b', model: 'qwen3:8b', remote_host: '', remote_model: '' },
      { name: 'qwen:latest', model: 'qwen:latest' },
      { name: 'meeting-notes:latest', remote_host: 'https://ollama.com:443' },
      { name: 'alias-by-remote-model:latest', remote_model: 'gpt-oss:120b' },
    ],
  };

  it('classifies aliased cloud models as remote across all equivalent name spellings', () => {
    const spellings = [
      'meeting-notes',
      'meeting-notes:latest',
      'meeting-notes:local',
      'library/meeting-notes',
      'ollama.com/library/meeting-notes',
      'registry.ollama.ai/library/meeting-notes',
      'https://registry.ollama.ai/library/meeting-notes',
      'meeting-notes@sha256:abc123',
      'meeting-notes:latest@sha256:abc123',
      'Meeting-Notes',
      'alias-by-remote-model',
    ];
    for (const name of spellings) {
      expect(classifyModelInOllamaTags(name, payload), name).toBe('remote');
    }
  });

  it('classifies listed local models including explicit :local suffixes as local', () => {
    expect(classifyModelInOllamaTags('qwen3:8b', payload)).toBe('local');
    expect(classifyModelInOllamaTags('qwen3:8b:local', payload)).toBe('local');
    expect(classifyModelInOllamaTags('qwen', payload)).toBe('local');
    expect(classifyModelInOllamaTags('qwen:local', payload)).toBe('local');
  });

  it('classifies absent models and bare hex digests as unlisted', () => {
    expect(classifyModelInOllamaTags('unknown-model', payload)).toBe('unlisted');
    expect(classifyModelInOllamaTags('a1b2c3d4e5f6', payload)).toBe('unlisted');
    expect(
      classifyModelInOllamaTags(
        '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
        payload
      )
    ).toBe('unlisted');
  });

  it('returns null when payload is not an Ollama tags response', () => {
    expect(classifyModelInOllamaTags('qwen3:8b', { data: [] })).toBeNull();
  });
});

describe('ollamaTagsUrlFor and isOllamaDefaultPort', () => {
  it('builds /api/tags from the endpoint origin and strips userinfo, query, and hash', () => {
    expect(OLLAMA_DEFAULT_PORT).toBe('11434');
    expect(ollamaTagsUrlFor('http://localhost:11434/v1/chat/completions')).toBe(
      'http://localhost:11434/api/tags'
    );
    expect(ollamaTagsUrlFor('http://user:pass@localhost:11434/v1/chat/completions?foo=1#bar')).toBe(
      'http://localhost:11434/api/tags'
    );
    expect(ollamaTagsUrlFor('file:///etc/passwd')).toBeNull();
    expect(ollamaTagsUrlFor('not a url')).toBeNull();
  });

  it('detects the default Ollama port', () => {
    expect(isOllamaDefaultPort('http://localhost:11434/v1/chat/completions')).toBe(true);
    expect(isOllamaDefaultPort('http://127.0.0.1:11434/v1/chat/completions')).toBe(true);
    expect(isOllamaDefaultPort('http://localhost:1234/v1/chat/completions')).toBe(false);
    expect(isOllamaDefaultPort('invalid')).toBe(false);
  });
});
