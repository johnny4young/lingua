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

/** Subscribe a mounted License section. Returns any email stashed after the initializer ran, and the unsubscribe callback. */
export function subscribeRecoveryPrefill(listener: Listener): { late: string | null; unsubscribe: () => void } {
  const late = pendingEmail;
  pendingEmail = null;
  listeners.add(listener);
  return { late, unsubscribe: () => listeners.delete(listener) };
}
