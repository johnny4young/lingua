import { useEffect, useState, type ComponentType } from 'react';
import type { LocalMcpApprovalRequest } from '../../../shared/localMcp';
import type { LocalMcpApprovalDialogProps } from './LocalMcpApprovalDialog';

type VerifyModule = typeof import('../../runtime/localMcpCapsuleVerify');

/**
 * Desktop-only host for Local MCP per-call approval prompts and isolated
 * capsule verification runs. No-ops on web without loading dialog or runner code.
 */
export function LocalMcpRuntimeHost() {
  const bridge = window.lingua?.localMcp;
  const [activeRequest, setActiveRequest] = useState<LocalMcpApprovalRequest | null>(null);
  const [DialogComponent, setDialogComponent] =
    useState<ComponentType<LocalMcpApprovalDialogProps> | null>(null);

  useEffect(() => {
    if (!bridge) return;
    let alive = true;
    let verifyModulePromise: Promise<VerifyModule> | null = null;
    const loadVerifyModule = () =>
      (verifyModulePromise ??= import('../../runtime/localMcpCapsuleVerify'));

    const unsubApproval = bridge.onApprovalRequest((request) => {
      void Promise.all([
        import('../../i18n/localMcpCatalog'),
        import('./LocalMcpApprovalDialog'),
      ]).then(([, mod]) => {
        if (!alive) return;
        setDialogComponent(() => mod.LocalMcpApprovalDialog);
        setActiveRequest(request);
      });
    });

    const unsubCancelled = bridge.onApprovalCancelled((event) => {
      setActiveRequest((current) => (current?.requestId === event.requestId ? null : current));
    });

    const unsubVerifyRequest = bridge.onCapsuleVerifyRequest((request) => {
      void loadVerifyModule()
        .then((mod) => mod.verifyCapsuleInSandbox(request))
        .then((response) => bridge.respondCapsuleVerify(response))
        .catch(() => {
          void bridge
            .respondCapsuleVerify({
              runId: request.runId,
              status: 'error',
              stdout: '',
              stderr: '',
              lineResults: [],
              richOutputs: [],
              durationMs: 0,
              runtime: request.language === 'python' ? 'pyodide' : 'web-worker',
              errorMessage: 'Failed to load isolated capsule verification runner.',
            })
            .catch(() => undefined);
        });
    });

    const unsubVerifyCancel = bridge.onCapsuleVerifyCancel((event) => {
      if (!verifyModulePromise) return;
      void verifyModulePromise.then((mod) => mod.cancelCapsuleVerifyInSandbox(event.runId));
    });

    return () => {
      alive = false;
      unsubApproval();
      unsubCancelled();
      unsubVerifyRequest();
      unsubVerifyCancel();
    };
  }, [bridge]);

  if (!bridge || !activeRequest || !DialogComponent) return null;

  return (
    <DialogComponent
      request={activeRequest}
      onRespond={(requestId, approved) => {
        setActiveRequest((current) => (current?.requestId === requestId ? null : current));
        void bridge.respondApproval(requestId, approved).catch(() => undefined);
      }}
    />
  );
}
