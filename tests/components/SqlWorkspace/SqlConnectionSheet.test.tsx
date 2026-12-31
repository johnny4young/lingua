import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SqlConnectionSheet, type SqlConnectionSheetMode } from '../../../src/renderer/components/SqlWorkspace/SqlConnectionSheet';
import { useSqlConnectionsStore } from '../../../src/renderer/stores/sqlConnectionsStore';
import type { SqlDbCatalogView, SqlDbConnectionView, SqlDbTestResult } from '../../../src/shared/sqlDb';

const saved = (overrides: Partial<SqlDbConnectionView> = {}): SqlDbConnectionView => ({
  version: 1,
  id: 'c_1',
  name: 'orders-dev',
  engine: 'postgres',
  host: 'db.internal',
  port: 5432,
  database: 'orders',
  user: 'app',
  ssl: { mode: 'verify-full' },
  env: 'dev',
  readOnly: false,
  passwordMode: 'keychain',
  createdAt: '2026-10-21T00:00:00.000Z',
  updatedAt: '2026-10-21T00:00:00.000Z',
  hasPassword: true,
  ...overrides,
});

const passed: SqlDbTestResult = {
  ok: true,
  totalMs: 21,
  serverVersion: 'PostgreSQL 16.4',
  steps: [
    { id: 'resolve', status: 'ok', ms: 1, detail: 'db.internal → 10.0.4.12' },
    { id: 'tcp', status: 'ok', ms: 2, detail: '10.0.4.12:5432' },
    { id: 'auth', status: 'ok', ms: 8, detail: 'app' },
    { id: 'server', status: 'ok', ms: 1, detail: 'PostgreSQL 16.4' },
  ],
};

let db: Record<string, ReturnType<typeof vi.fn>>;

function setCatalog(overrides: Partial<SqlDbCatalogView> = {}) {
  const catalog: SqlDbCatalogView = { connections: [], adhoc: [], used: 0, limit: 3, vault: 'encrypted', ...overrides };
  db.catalog!.mockResolvedValue(catalog);
  useSqlConnectionsStore.setState({ catalog });
}

function renderSheet(mode: SqlConnectionSheetMode = { kind: 'new' }) {
  const onDone = vi.fn();
  const onClose = vi.fn();
  render(<SqlConnectionSheet mode={mode} onDone={onDone} onClose={onClose} />);
  return { onDone, onClose };
}

beforeEach(() => {
  db = {
    catalog: vi.fn(),
    save: vi.fn(async () => ({ ok: true, connection: saved() })),
    openAdhoc: vi.fn(async () => ({ ok: true, connection: saved({ id: 'adhoc_1', passwordMode: 'session' }) })),
    delete: vi.fn(async () => ({ ok: true })),
    test: vi.fn(async () => passed),
    pickFile: vi.fn(),
    sshInfo: vi.fn(async () => ({ config: null, agent: { available: false } })),
    trustHostKey: vi.fn(async () => ({ ok: true })),
  };
  (window as { lingua?: unknown }).lingua = { platform: 'darwin', db };
  setCatalog();
});

afterEach(() => {
  delete (window as { lingua?: unknown }).lingua;
  useSqlConnectionsStore.setState({ catalog: null });
});

describe('SqlConnectionSheet', () => {
  it('fills the form from a pasted URL and keeps its password out of the URL field', async () => {
    const user = userEvent.setup();
    renderSheet();
    await user.click(screen.getByTestId('sql-connection-url'));
    await user.paste('postgres://app:s3cret@db.internal:5433/orders?sslmode=require');
    expect((screen.getByTestId('sql-connection-url') as HTMLInputElement).value).toBe('postgres://app@db.internal:5433/orders?sslmode=require');
    expect((screen.getByTestId('sql-connection-host') as HTMLInputElement).value).toBe('db.internal');
    expect((screen.getByTestId('sql-connection-port') as HTMLInputElement).value).toBe('5433');
    expect((screen.getByTestId('sql-connection-password') as HTMLInputElement).value).toBe('s3cret');
    expect(screen.getByTestId('sql-connection-ssl-require').getAttribute('aria-checked')).toBe('true');
  });

  it('takes the password out of a URL that does not parse, or names it in a parameter', async () => {
    const user = userEvent.setup();
    renderSheet();
    const field = screen.getByTestId('sql-connection-url') as HTMLInputElement;
    const password = screen.getByTestId('sql-connection-password') as HTMLInputElement;
    await user.click(field);
    await user.paste('postgres://u:pa/ss@db.internal/orders');
    expect(field.value).toBe('postgres://u@db.internal/orders');
    expect(password.value).toBe('pa/ss');
    await user.clear(field);
    await user.paste('clickhouse://db.internal/orders?password=s3cret');
    expect(field.value).toBe('clickhouse://db.internal/orders');
    expect(password.value).toBe('s3cret');
  });

  it('saves the password taken from a parameter', async () => {
    const user = userEvent.setup();
    renderSheet();
    await user.click(screen.getByTestId('sql-connection-url'));
    await user.paste('clickhouse://db.internal/orders?password=s3cret');
    await user.click(screen.getByTestId('sql-connection-save'));
    await vi.waitFor(() => expect(db.save).toHaveBeenCalledWith(expect.objectContaining({ passwordMode: 'keychain' }), undefined, 's3cret', undefined));
  });

  it('leaves a parameter alone while it is typed, and takes it when the field loses focus', async () => {
    const user = userEvent.setup();
    renderSheet();
    const field = screen.getByTestId('sql-connection-url') as HTMLInputElement;
    await user.type(field, 'clickhouse://db.internal/orders?password=ab');
    expect(field.value).toBe('clickhouse://db.internal/orders?password=ab');
    await user.tab();
    expect(field.value).toBe('clickhouse://db.internal/orders');
    expect((screen.getByTestId('sql-connection-password') as HTMLInputElement).value).toBe('ab');
  });

  it('keeps edits to the form when the URL field loses focus with nothing to take', async () => {
    const user = userEvent.setup();
    renderSheet();
    await user.click(screen.getByTestId('sql-connection-url'));
    await user.paste('postgres://app@db.internal/orders');
    const host = screen.getByTestId('sql-connection-host') as HTMLInputElement;
    await user.clear(host);
    await user.type(host, 'db.other');
    await user.click(screen.getByTestId('sql-connection-url'));
    await user.tab();
    expect(host.value).toBe('db.other');
  });

  it('hides the password of a URL the browser cannot use', async () => {
    const user = userEvent.setup();
    setCatalog({ limit: null, vault: 'session', sessionOnly: true });
    renderSheet();
    const field = screen.getByTestId('sql-connection-url') as HTMLInputElement;
    await user.click(field);
    await user.paste('mysql://u:s3cret@db.internal/orders');
    expect(field.value).toBe('mysql://u@db.internal/orders');
  });

  it('offers only Turso and Neon in the browser, and says a plain HTTP Turso URL needs Desktop there', async () => {
    const user = userEvent.setup();
    setCatalog({ limit: null, vault: 'session', sessionOnly: true });
    renderSheet();
    expect(screen.queryByTestId('sql-connection-engine-postgres')).toBeNull();
    expect(screen.getByTestId('sql-connection-engine-libsql').getAttribute('aria-pressed')).toBe('true');
    await user.click(screen.getByTestId('sql-connection-url'));
    await user.paste('libsql://127.0.0.1:8080?tls=0');
    expect(screen.getByText(/Turso connects over HTTPS only/)).toBeTruthy();
    expect(screen.getByTestId('sql-connection-save').textContent).toBe('Open for this tab');
    expect(screen.getByTestId('sql-connection-tab-only')).toBeTruthy();
  });

  it('says why a URL cannot be read', async () => {
    const user = userEvent.setup();
    renderSheet();
    await user.click(screen.getByTestId('sql-connection-url'));
    await user.paste('mongodb://db/orders');
    expect(screen.getByText(/postgres:\/\/, mysql:\/\/, sqlserver:\/\/, clickhouse:\/\/, libsql:\/\/, sqlite: or duckdb:/)).toBeTruthy();
  });

  it('moves a default ClickHouse port with its TLS switch, and says SQL Server checks the name under verify-ca', async () => {
    const user = userEvent.setup();
    renderSheet();
    await user.click(screen.getByTestId('sql-connection-engine-clickhouse'));
    const port = () => (screen.getByTestId('sql-connection-port') as HTMLInputElement).value;
    expect(port()).toBe('8443');
    await user.click(screen.getByTestId('sql-connection-ssl-disable'));
    expect(port()).toBe('8123');
    await user.clear(screen.getByTestId('sql-connection-port'));
    await user.type(screen.getByTestId('sql-connection-port'), '9000');
    await user.click(screen.getByTestId('sql-connection-ssl-verify-full'));
    expect(port()).toBe('9000');
    await user.click(screen.getByTestId('sql-connection-engine-sqlserver'));
    expect(port()).toBe('1433');
    await user.click(screen.getByTestId('sql-connection-ssl-verify-ca'));
    expect(screen.getByTestId('sql-connection-ssl-hint').textContent).toMatch(/SQL Server also checks the host name/);
  });

  it('holds a pasted verify-ca URL until it has a CA file, except on SQL Server', async () => {
    const user = userEvent.setup();
    renderSheet();
    const save = screen.getByTestId('sql-connection-save') as HTMLButtonElement;
    const hint = () => screen.getByTestId('sql-connection-ssl-hint').textContent;
    await user.click(screen.getByTestId('sql-connection-url'));
    await user.paste('postgres://app@db.example.com/orders?sslmode=verify-ca');
    expect(hint()).toBe('verify-ca needs a CA file. Choose one, or use verify-full.');
    expect(save.disabled).toBe(true);
    expect((screen.getByTestId('sql-connection-test') as HTMLButtonElement).disabled).toBe(true);
    const ca = screen.getByTestId('sql-connection-file-ca');
    expect(ca.getAttribute('aria-describedby')).toBe(screen.getByTestId('sql-connection-ssl-hint').id);

    db.pickFile!.mockResolvedValue({ canceled: false, path: '/certs/ca.pem' });
    await user.click(ca);
    await waitFor(() => expect(save.disabled).toBe(false));
    expect(hint()).toMatch(/against your CA file, not the host name/);
    expect(ca.getAttribute('aria-describedby')).toBeNull();
    await user.click(save);
    await waitFor(() => expect(db.save).toHaveBeenCalledWith(expect.objectContaining({ ssl: { mode: 'verify-ca', caPath: '/certs/ca.pem' } }), undefined, undefined, undefined));

    await user.click(screen.getByTestId('sql-connection-engine-sqlserver'));
    await user.type(screen.getByTestId('sql-connection-host'), 'db.example.com');
    await user.click(screen.getByTestId('sql-connection-ssl-verify-ca'));
    expect(save.disabled).toBe(false);
  });

  it('opens a connection saved with half a client certificate, and lets either file be chosen or removed', async () => {
    const user = userEvent.setup();
    renderSheet({ kind: 'edit', connection: saved({ ssl: { certPath: '/certs/client.pem', mode: 'require' } }) });
    const save = screen.getByTestId('sql-connection-save') as HTMLButtonElement;
    const hint = screen.getByTestId('sql-connection-ssl-hint');
    expect(screen.getByTestId('sql-connection-file-cert').textContent).toBe('client.pem');
    expect(hint.textContent).toBe('Choose both the client certificate and its key, or neither.');
    expect(screen.getByTestId('sql-connection-file-key').getAttribute('aria-describedby')).toBe(hint.id);
    expect((screen.getByTestId('sql-connection-test') as HTMLButtonElement).disabled).toBe(true);
    expect(save.disabled).toBe(false);

    db.pickFile!.mockResolvedValue({ canceled: false, path: '/certs/client.key' });
    await user.click(screen.getByTestId('sql-connection-file-key'));
    await waitFor(() => expect((screen.getByTestId('sql-connection-test') as HTMLButtonElement).disabled).toBe(false));
    await user.click(screen.getByRole('button', { name: 'Remove client.pem' }));
    expect(save.disabled).toBe(true);
    await user.click(screen.getByRole('button', { name: 'Remove client.key' }));
    expect(save.disabled).toBe(false);
  });

  it('says a password is kept only while the connection still points at the same target', async () => {
    const user = userEvent.setup();
    renderSheet({ kind: 'edit', connection: saved({ ssl: { mode: 'verify-ca' } }) });
    const placeholder = () => (screen.getByTestId('sql-connection-password') as HTMLInputElement).placeholder;
    const kept = placeholder();
    expect(kept).not.toBe('');
    await user.type(screen.getByTestId('sql-connection-name'), '-eu');
    expect(placeholder()).toBe(kept);

    // Both fixes for the missing CA file change who the password goes to.
    await user.click(screen.getByTestId('sql-connection-ssl-verify-full'));
    expect(placeholder()).toBe('');
    await user.click(screen.getByTestId('sql-connection-ssl-verify-ca'));
    expect(placeholder()).toBe(kept);
    db.pickFile!.mockResolvedValue({ canceled: false, path: '/certs/ca.pem' });
    await user.click(screen.getByTestId('sql-connection-file-ca'));
    await waitFor(() => expect(placeholder()).toBe(''));
    await user.click(screen.getByRole('button', { name: 'Remove ca.pem' }));
    expect(placeholder()).toBe(kept);
  });

  it('renames a connection saved with a TLS problem and marks it prod, but does not test it or save another problem', async () => {
    const user = userEvent.setup();
    renderSheet({ kind: 'edit', connection: saved({ ssl: { mode: 'verify-ca' } }) });
    const save = screen.getByTestId('sql-connection-save') as HTMLButtonElement;
    const hint = () => screen.getByTestId('sql-connection-ssl-hint').textContent;
    expect(save.disabled).toBe(false);
    expect((screen.getByTestId('sql-connection-test') as HTMLButtonElement).disabled).toBe(true);
    expect(hint()).toMatch(/verify-ca needs a CA file/);

    // Half a client certificate on top is a new problem, not the saved one.
    db.pickFile!.mockResolvedValue({ canceled: false, path: '/certs/client.pem' });
    await user.click(screen.getByTestId('sql-connection-file-cert'));
    await waitFor(() => expect(save.disabled).toBe(true));
    await user.click(screen.getByRole('button', { name: 'Remove client.pem' }));
    await user.click(screen.getByTestId('sql-connection-engine-mysql'));
    await user.type(screen.getByTestId('sql-connection-host'), 'db.internal');
    await user.click(screen.getByTestId('sql-connection-ssl-verify-ca'));
    expect(save.disabled).toBe(true);
    await user.click(screen.getByTestId('sql-connection-engine-postgres'));
    await user.type(screen.getByTestId('sql-connection-host'), 'db.internal');
    await user.click(screen.getByTestId('sql-connection-ssl-verify-ca'));

    const name = screen.getByTestId('sql-connection-name');
    await user.clear(name);
    await user.type(name, 'orders-eu');
    await user.click(screen.getByTestId('sql-connection-env-prod'));
    await user.click(save);
    await waitFor(() =>
      expect(db.save).toHaveBeenCalledWith(expect.objectContaining({ name: 'orders-eu', env: 'prod', readOnly: true, ssl: { mode: 'verify-ca' } }), 'c_1', undefined, undefined)
    );
  });

  it('keeps the keyboard in the sheet after a file is removed', async () => {
    const user = userEvent.setup();
    const { onClose } = renderSheet({ kind: 'edit', connection: saved({ ssl: { mode: 'verify-full', caPath: '/certs/ca.pem' } }) });
    screen.getByRole('button', { name: 'Remove ca.pem' }).focus();
    await user.keyboard('{Enter}');
    expect(document.activeElement).toBe(screen.getByTestId('sql-connection-file-ca'));
    await user.keyboard('{Escape}');
    expect(onClose).toHaveBeenCalledOnce();
  });

  it('opens production read-only unless the switch was changed by hand', async () => {
    const user = userEvent.setup();
    renderSheet();
    await user.click(screen.getByTestId('sql-connection-env-prod'));
    expect(screen.getByTestId('sql-connection-safety-readOnly').getAttribute('aria-checked')).toBe('true');
    await user.click(screen.getByTestId('sql-connection-safety-readOnly'));
    await user.click(screen.getByTestId('sql-connection-env-dev'));
    await user.click(screen.getByTestId('sql-connection-env-prod'));
    expect(screen.getByTestId('sql-connection-safety-readOnly').getAttribute('aria-checked')).toBe('false');
  });

  it('turns read-only on when a saved connection moves to production', async () => {
    const user = userEvent.setup();
    renderSheet({ kind: 'edit', connection: saved() });
    expect(screen.getByTestId('sql-connection-safety-readOnly').getAttribute('aria-checked')).toBe('false');
    await user.click(screen.getByTestId('sql-connection-env-prod'));
    expect(screen.getByTestId('sql-connection-safety-readOnly').getAttribute('aria-checked')).toBe('true');
  });

  it('tests the connection step by step and copies a report without host, address or user', async () => {
    const user = userEvent.setup();
    const writeText = vi.fn(async () => undefined);
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
    renderSheet({ kind: 'edit', connection: saved() });
    await user.click(screen.getByTestId('sql-connection-test'));
    // An edit with an empty password field tests with the stored one.
    expect(db.test).toHaveBeenCalledWith({ connectionId: 'c_1' });
    expect(screen.getAllByTestId('sql-connection-step').map((step) => `${step.dataset.step}:${step.dataset.status}`)).toEqual([
      'resolve:ok',
      'tcp:ok',
      'auth:ok',
      'server:ok',
    ]);
    await user.click(screen.getByTestId('sql-connection-copy-report'));
    const report = writeText.mock.calls[0]?.[0] as string;
    expect(report).toContain('<host> → <address>');
    expect(report).toContain('<user>');
    expect(report).not.toMatch(/db\.internal|10\.0\.4\.12|\bapp\b/);
  });

  it('saves the draft with the typed password and hands the connection back', async () => {
    const user = userEvent.setup();
    const { onDone } = renderSheet();
    await user.type(screen.getByTestId('sql-connection-name'), 'orders-dev');
    await user.type(screen.getByTestId('sql-connection-host'), 'db.internal');
    await user.type(screen.getByTestId('sql-connection-password'), 'pw');
    await user.click(screen.getByTestId('sql-connection-save'));
    await waitFor(() => expect(onDone).toHaveBeenCalledTimes(1));
    expect(db.save).toHaveBeenCalledWith(expect.objectContaining({ name: 'orders-dev', host: 'db.internal', passwordMode: 'keychain' }), undefined, 'pw', undefined);
  });

  it('offers only Ask each session when the system has no keyring', () => {
    setCatalog({ vault: 'session' });
    renderSheet();
    expect(screen.getByTestId('sql-connection-no-keyring')).toBeTruthy();
    expect(screen.queryByTestId('sql-connection-password-mode-keychain')).toBeNull();
    expect(screen.getByTestId('sql-connection-password-mode-session').getAttribute('aria-checked')).toBe('true');
  });

  it('at the Free limit opens the connection for the session instead of saving it', async () => {
    const user = userEvent.setup();
    setCatalog({ connections: [saved(), saved({ id: 'c_2' }), saved({ id: 'c_3' })], used: 3 });
    const { onDone } = renderSheet();
    expect(screen.getByTestId('sql-connection-limit')).toBeTruthy();
    expect(screen.getByTestId('sql-connection-save').textContent).toBe('Open without saving');
    await user.click(screen.getByTestId('sql-connection-url'));
    await user.paste('postgres://app@db.internal/orders');
    await user.click(screen.getByTestId('sql-connection-save'));
    await waitFor(() => expect(onDone).toHaveBeenCalledTimes(1));
    expect(db.openAdhoc).toHaveBeenCalledTimes(1);
    expect(db.save).not.toHaveBeenCalled();
  });

  it('asks for a second click before a saved connection is deleted', async () => {
    const user = userEvent.setup();
    setCatalog({ connections: [saved(), saved({ id: 'c_2' }), saved({ id: 'c_3' })], used: 3 });
    renderSheet();
    await user.click(screen.getByTestId('sql-connection-replace'));
    const [first] = screen.getAllByTestId('sql-connection-replace-delete');
    await user.click(first!);
    expect(db.delete).not.toHaveBeenCalled();
    expect(first!.textContent).toBe('Delete for good');
    await user.click(first!);
    await waitFor(() => expect(db.delete).toHaveBeenCalledWith('c_1'));
  });

  it('deletes the connection being edited only after the confirm click', async () => {
    const user = userEvent.setup();
    const { onClose } = renderSheet({ kind: 'edit', connection: saved() });
    await user.click(screen.getByTestId('sql-connection-delete'));
    expect(db.delete).not.toHaveBeenCalled();
    await user.click(screen.getByTestId('sql-connection-delete'));
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
    expect(db.delete).toHaveBeenCalledWith('c_1');
  });

  describe('SSH tunnel and safety', () => {
    it('detects the bastion in ~/.ssh/config, uses its settings and tests through the agent', async () => {
      db.sshInfo!.mockResolvedValue({
        config: { alias: 'bastion', hostName: 'bastion.example.net', user: 'deploy', port: 2222, proxyJump: [{ host: 'jump.example.net' }] },
        agent: { available: true, keys: 2 },
      });
      const user = userEvent.setup();
      renderSheet();
      await user.type(screen.getByTestId('sql-connection-host'), 'db.internal');
      await user.click(screen.getByTestId('sql-connection-ssh-toggle'));
      await user.type(screen.getByTestId('sql-connection-ssh-host'), 'bastion');
      await waitFor(() => expect(screen.getByTestId('sql-connection-ssh-info').textContent).toContain('agent: 2 keys loaded · ~/.ssh/config host “bastion” detected'));
      await user.click(screen.getByTestId('sql-connection-ssh-use-config'));
      expect((screen.getByTestId('sql-connection-ssh-host') as HTMLInputElement).value).toBe('bastion.example.net');
      expect(screen.getAllByTestId('sql-connection-ssh-jump')).toHaveLength(1);
      expect(screen.getByTestId('sql-connection-ssh-chain').textContent).toBe('you→jump.example.net→bastion.example.net→db.internal:5432');
      await user.click(screen.getByTestId('sql-connection-test'));
      await waitFor(() => expect(db.test).toHaveBeenCalledTimes(1));
      expect(db.test).toHaveBeenCalledWith({
        draft: expect.objectContaining({
          ssh: { host: 'bastion.example.net', port: 2222, user: 'deploy', auth: 'agent', secretMode: 'none', jumps: [{ host: 'jump.example.net', port: 22, user: 'deploy' }] },
        }),
      });
    });

    it('keeps the SSH password apart from the database password and signs jumps in only with a key or the agent', async () => {
      const user = userEvent.setup();
      renderSheet();
      await user.type(screen.getByTestId('sql-connection-host'), 'db.internal');
      await user.type(screen.getByTestId('sql-connection-password'), 'db-pw');
      await user.click(screen.getByTestId('sql-connection-ssh-toggle'));
      await user.type(screen.getByTestId('sql-connection-ssh-host'), 'bastion');
      await user.type(screen.getByTestId('sql-connection-ssh-user'), 'deploy');
      await user.click(screen.getByTestId('sql-connection-ssh-auth-password'));
      expect(screen.getByTestId('sql-connection-ssh-add-jump')).toHaveProperty('disabled', true);
      await user.type(screen.getByTestId('sql-connection-ssh-secret'), 'ssh-pw');
      await user.click(screen.getByTestId('sql-connection-save'));
      await waitFor(() => expect(db.save).toHaveBeenCalledTimes(1));
      expect(db.save).toHaveBeenCalledWith(
        expect.objectContaining({ ssh: { host: 'bastion', port: 22, user: 'deploy', auth: 'password', secretMode: 'keychain' } }),
        undefined,
        'db-pw',
        'ssh-pw'
      );
    });

    it('picks a key and offers to trust an unknown host key, then tests again', async () => {
      const fingerprint = `SHA256:${'Q'.repeat(43)}`;
      db.pickFile!.mockResolvedValue({ canceled: false, path: '/Users/me/.ssh/id_ed25519' });
      db.test!.mockResolvedValueOnce({
        ok: false,
        totalMs: 9,
        steps: [{ id: 'ssh', status: 'failed', detail: 'unknown key', fix: 'ssh-host-unknown', hostKey: { host: 'bastion', port: 22, fingerprint } }],
      });
      const user = userEvent.setup();
      renderSheet();
      await user.type(screen.getByTestId('sql-connection-host'), 'db.internal');
      await user.click(screen.getByTestId('sql-connection-ssh-toggle'));
      await user.type(screen.getByTestId('sql-connection-ssh-host'), 'bastion');
      await user.type(screen.getByTestId('sql-connection-ssh-user'), 'deploy');
      await user.click(screen.getByTestId('sql-connection-ssh-auth-key'));
      await user.click(screen.getByTestId('sql-connection-ssh-key'));
      expect(db.pickFile).toHaveBeenCalledWith('ssh-key');
      expect(screen.getByTestId('sql-connection-ssh-key').textContent).toBe('id_ed25519');
      await user.click(screen.getByTestId('sql-connection-test'));
      expect((await screen.findByTestId('sql-connection-host-key-fingerprint')).textContent).toBe(fingerprint);
      await user.click(screen.getByTestId('sql-connection-trust-key'));
      expect(db.trustHostKey).toHaveBeenCalledWith('bastion', 22, fingerprint);
      await waitFor(() => expect(db.test).toHaveBeenCalledTimes(2));
      expect(await screen.findByTestId('sql-connection-test-badge')).toBeTruthy();
    });

    it('tests an unchanged connection with the SSH secret main keeps, even with no database password', async () => {
      const user = userEvent.setup();
      const ssh = { host: 'bastion', port: 22, user: 'deploy', auth: 'password' as const, secretMode: 'keychain' as const };
      renderSheet({ kind: 'edit', connection: saved({ passwordMode: 'none', hasPassword: false, hasSshSecret: true, ssh }) });
      await user.click(screen.getByTestId('sql-connection-test'));
      expect(db.test).toHaveBeenCalledWith({ connectionId: 'c_1' });
    });

    it('says a tunnel secret is kept only while the tunnel signs in the same way', async () => {
      const user = userEvent.setup();
      renderSheet({ kind: 'edit', connection: saved({ hasSshSecret: true, ssh: { host: 'bastion', port: 22, user: 'deploy', auth: 'password', secretMode: 'keychain' } }) });
      expect(screen.getByTestId('sql-connection-ssh-secret').getAttribute('placeholder')).toBe('kept · type to replace');
      await user.click(screen.getByTestId('sql-connection-ssh-auth-key'));
      await user.click(screen.getByTestId('sql-connection-ssh-passphrase-mode-keychain'));
      expect(screen.getByTestId('sql-connection-ssh-secret').getAttribute('placeholder')).toBe('');
    });

    it('saves Confirm every write and Allow private host off', async () => {
      const user = userEvent.setup();
      renderSheet();
      await user.type(screen.getByTestId('sql-connection-host'), 'db.internal');
      await user.click(screen.getByTestId('sql-connection-safety-confirmWrites'));
      await user.click(screen.getByTestId('sql-connection-safety-allowPrivateHost'));
      await user.click(screen.getByTestId('sql-connection-save'));
      await waitFor(() => expect(db.save).toHaveBeenCalledTimes(1));
      expect(db.save).toHaveBeenCalledWith(expect.objectContaining({ confirmWrites: true, allowPrivateHost: false }), undefined, undefined, undefined);
    });
  });
});

