import { useEffect, useRef, useState } from 'react';
import { getDeviceName, getOrMintDeviceId, getOs } from '../services/deviceFingerprint';
import { startTrial } from '../services/trialServer';
import { useLicenseStore } from '../stores/licenseStore';
import { useUIStore } from '../stores/uiStore';
import { isLikelyEmail } from '../utils/email';

/**
 * Email field state and the start action shared by every trial CTA. A started
 * trial's signed token is applied in place, so the user lands on Active
 * without a paste step. Failures map to translated notices, never server text.
 */
export function useStartTrial(options: {
  onActivated?: () => void;
  /** Called with the typed email when the server says the address can recover an existing license. */
  onRequestRecovery?: (email: string) => void;
} = {}) {
  const [email, setEmail] = useState('');
  const [busy, setBusy] = useState(false);
  const [emailError, setEmailError] = useState(false);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  const setLicenseToken = useLicenseStore((s) => s.setLicenseToken);
  const pushStatusNotice = useUIStore((s) => s.pushStatusNotice);

  const changeEmail = (value: string) => {
    setEmail(value);
    setEmailError(false);
  };

  const start = async () => {
    if (busy) return;
    const trimmed = email.trim();
    if (trimmed.length === 0) return;
    if (!isLikelyEmail(trimmed)) {
      setEmailError(true);
      return;
    }
    setBusy(true);
    try {
      const result = await startTrial({
        email: trimmed,
        deviceId: getOrMintDeviceId(),
        deviceName: getDeviceName(),
        os: getOs(),
      });
      if (result.ok) {
        const next = await setLicenseToken(result.token);
        if (next.kind === 'active' || next.kind === 'grace') {
          pushStatusNotice({ tone: 'success', messageKey: 'license.trial.notice.activated' });
          if (mountedRef.current) {
            setEmail('');
            options.onActivated?.();
          }
          return;
        }
        pushStatusNotice({ tone: 'error', messageKey: 'license.notice.invalid' });
        return;
      }
      switch (result.reason) {
        case 'trial-unavailable':
          pushStatusNotice({ tone: 'info', messageKey: 'license.trial.notice.unavailable' });
          if (result.canRecover && mountedRef.current) options.onRequestRecovery?.(trimmed);
          return;
        case 'rate-limited':
          pushStatusNotice({ tone: 'error', messageKey: 'license.trial.notice.rateLimited' });
          return;
        case 'not-implemented':
        case 'disabled':
          pushStatusNotice({ tone: 'error', messageKey: 'license.trial.notice.disabled' });
          return;
        case 'invalid-input':
          if (mountedRef.current) setEmailError(true);
          pushStatusNotice({ tone: 'error', messageKey: 'license.trial.notice.invalidEmail' });
          return;
        case 'unsupported-protocol':
          pushStatusNotice({ tone: 'error', messageKey: 'license.notice.invalid.unsupportedProtocol' });
          return;
        case 'unreachable':
        case 'server-error':
        default:
          pushStatusNotice({ tone: 'error', messageKey: 'license.trial.notice.unreachable' });
          return;
      }
    } finally {
      if (mountedRef.current) setBusy(false);
    }
  };

  return { email, changeEmail, emailError, busy, start };
}
