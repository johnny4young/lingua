import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import '@/i18n';
import { SqlConnectionSheet } from '@/components/SqlWorkspace/SqlConnectionSheet';
import { useSqlConnectionsStore } from '@/stores/sqlConnectionsStore';
import { takeUrlPassword, withoutUrlPassword } from '@/../shared/sqlConnections';

describe('SqlConnectionSheet URL token scrubbing', () => {
  const initialCatalog = useSqlConnectionsStore.getState().catalog;

  beforeEach(() => {
    useSqlConnectionsStore.setState({
      catalog: {
        connections: [],
        adhoc: [],
        used: 0,
        limit: null,
        vault: 'session',
        sessionOnly: true,
      },
    });
  });

  afterEach(() => {
    useSqlConnectionsStore.setState({ catalog: initialCatalog });
  });

  it('scrubs multiple secret query parameters and malformed URLs in takeUrlPassword and withoutUrlPassword', () => {
    const multi = takeUrlPassword(
      'libsql://db.turso.io?password=first_secret&mode=ro&authToken=second_secret',
      true
    );
    expect(multi.password).toBe('first_secret');
    expect(multi.url).toBe('libsql://db.turso.io?mode=ro');
    expect(multi.url).not.toContain('second_secret');

    expect(
      withoutUrlPassword('libsql://bad host?authToken=eyJhbGciOiJIUzI1NiJ9&tls=0')
    ).toBe('libsql://bad host?tls=0');
    expect(
      withoutUrlPassword('https://my-db.turso.io?authToken=eyJhbGciOiJIUzI1NiJ9')
    ).toBe('https://my-db.turso.io');

    // Percent-encoded secret parameter names, braced SQL Server passwords, and userinfo on SQL Server URLs.
    const encoded = takeUrlPassword('libsql://db.turso.io?auth%54oken=ENC_SECRET&tls=0', true);
    expect(encoded).toEqual({ url: 'libsql://db.turso.io?tls=0', password: 'ENC_SECRET' });

    const braced = takeUrlPassword(
      'sqlserver://sql.internal:1433;database=erp;password={pa;k=LEAKED}}w;rd};encrypt=true',
      true
    );
    expect(braced).toEqual({
      url: 'sqlserver://sql.internal:1433;database=erp;encrypt=true',
      password: 'pa;k=LEAKED}w;rd',
    });

    const mssqlUserinfo = takeUrlPassword('sqlserver://sa:topsecret@sql:1433;database=erp', true);
    expect(mssqlUserinfo).toEqual({
      url: 'sqlserver://sa@sql:1433;database=erp',
      password: 'topsecret',
    });

    expect(
      takeUrlPassword('postgres://user:secret@bad host/db?email=a@b.example', true)
    ).toEqual({
      url: 'postgres://user@bad host/db?email=a@b.example',
      password: 'secret',
    });
  });

  it.each([
    ['unsupported scheme', 'https://my-db.turso.io?authToken=eyJ_LEAK_1'],
    ['malformed host', 'libsql://bad host?authToken=eyJ_LEAK_2'],
    ['web plain-HTTP rejection', 'libsql://127.0.0.1:8080?tls=0&authToken=eyJ_LEAK_3'],
    ['web desktop-only engine rejection', 'postgres://app@db.example.com/prod?authToken=eyJ_LEAK_4'],
    ['percent-encoded authToken on failed URL', 'https://my-db.turso.io?auth%54oken=eyJ_LEAK_5'],
    ['SQL Server braced password on desktop-only rejection', 'sqlserver://sql:1433;database=erp;password={pa;k=eyJ_LEAK_6};encrypt=true'],
    ['SQL Server unclosed braced password', 'sqlserver://sql:1433;database=erp;password={pa;eyJ_LEAK_7'],
  ])(
    'never leaves ?authToken= in the URL input or password state when URL fails (%s)',
    (_caseLabel, badUrl) => {
      render(
        <SqlConnectionSheet mode={{ kind: 'new' }} onClose={vi.fn()} onDone={vi.fn()} />
      );
      const urlInput = screen.getByTestId('sql-connection-url') as HTMLInputElement;
      const passwordInput = screen.getByTestId('sql-connection-password') as HTMLInputElement;

      // Dispatch plain change without insertFromPaste (matches .fill(), drag-drop, autofill).
      fireEvent.change(urlInput, { target: { value: badUrl } });

      expect(urlInput.value).not.toContain('authToken');
      expect(urlInput.value).not.toContain('auth%54oken');
      expect(urlInput.value).not.toContain('eyJ_LEAK');
      expect(passwordInput.value).toBe('');
    }
  );

  it('moves ?authToken= into the masked token input and scrubs the URL field on valid web libSQL URLs', () => {
    render(
      <SqlConnectionSheet mode={{ kind: 'new' }} onClose={vi.fn()} onDone={vi.fn()} />
    );
    const urlInput = screen.getByTestId('sql-connection-url') as HTMLInputElement;
    const passwordInput = screen.getByTestId('sql-connection-password') as HTMLInputElement;

    fireEvent.change(urlInput, {
      target: { value: 'libsql://analytics-org.turso.io?authToken=eyJ_VALID_TURSO_TOKEN' },
    });

    expect(urlInput.value).toBe('libsql://analytics-org.turso.io');
    expect(passwordInput.value).toBe('eyJ_VALID_TURSO_TOKEN');

    // Select-all replacing with a shorter URL containing a secret still scrubs immediately.
    fireEvent.change(urlInput, {
      target: { value: 'libsql://a.turso.io?authToken=SHORT_SECRET' },
      nativeEvent: { inputType: 'insertText' },
    });
    expect(urlInput.value).toBe('libsql://a.turso.io');
    expect(passwordInput.value).toBe('SHORT_SECRET');
  });

  it('preserves character-by-character typing of ?authToken= until blur without corrupting host', () => {
    render(
      <SqlConnectionSheet mode={{ kind: 'new' }} onClose={vi.fn()} onDone={vi.fn()} />
    );
    const urlInput = screen.getByTestId('sql-connection-url') as HTMLInputElement;
    const passwordInput = screen.getByTestId('sql-connection-password') as HTMLInputElement;
    const hostInput = screen.getByTestId('sql-connection-host') as HTMLInputElement;

    const typed = 'libsql://orders-live.turso.io?authToken=mysecret';
    let current = '';
    for (const ch of typed) {
      current += ch;
      fireEvent.change(urlInput, {
        target: { value: current },
        nativeEvent: { inputType: 'insertText' },
      });
    }
    expect(hostInput.value).toBe('orders-live.turso.io');
    expect(passwordInput.value).toBe('mysecret');

    fireEvent.blur(urlInput);
    expect(urlInput.value).toBe('libsql://orders-live.turso.io');
    expect(hostInput.value).toBe('orders-live.turso.io');
    expect(passwordInput.value).toBe('mysecret');
  });
});
