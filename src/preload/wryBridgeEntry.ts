/**
 * Standalone initialization-script entry bundled into `rust/desktop/src/wry-bridge.js`
 * and injected via `wry::WebViewBuilder::with_initialization_script`.
 */

import { installWryDesktopBridge, type WryWindowLike } from '../shared/wryDesktopTransport';

if (typeof window !== 'undefined') {
  installWryDesktopBridge(window as unknown as WryWindowLike);
}
