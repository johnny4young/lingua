/**
 * One-shot handoff of an email to the license recovery form, for a trial CTA
 * outside Settings (the plans dialog) whose address can recover a license.
 * Mirrors `pendingLicenseToken`.
 */

type Listener = (email: string) => void;

let pendingEmail: string | null = null;
const listeners = new Set<Listener>();

/** Hand the email to a mounted License section, or stash it for the next mount. */
export function offerRecoveryPrefill(email: string): void {
  if (listeners.size === 0) {
    pendingEmail = email;
    return;
  }
  pendingEmail = null;
  for (const listener of listeners) listener(email);
}

/** Non-consuming read for a `useState` initializer, which may render more than once. */
export function peekRecoveryPrefill(): string | null {
  return pendingEmail;
}

/** Subscribe a mounted License section; an email stashed after its initializer ran is replayed to the listener. */
export function subscribeRecoveryPrefill(listener: Listener): () => void {
  const late = pendingEmail;
  pendingEmail = null;
  listeners.add(listener);
  // Replayed off the effect's call stack so the subscriber never sets state synchronously inside its effect.
  if (late !== null) queueMicrotask(() => {
    if (listeners.has(listener)) listener(late);
  });
  return () => {
    listeners.delete(listener);
  };
}
