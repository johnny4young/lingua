/**
 * HTTP Workspace inline cURL paste helpers and re-export shim for
 * `tryParseCurl`.
 */

import {
  buildHttpRequestFromCurl,
  tryParseCurl,
  type ParsedCurl,
} from '../../../shared/importers/curlImporter';
import type { StatusNotice } from '../../stores/uiStore';

export { tryParseCurl };

interface CurlPasteNoticeOptions {
  readonly bodyExceedsCap: (content: string) => boolean;
  readonly onAccept: (parsed: ParsedCurl) => void;
}

/** Build the StatusNotice for a cURL command pasted into the HTTP URL bar, or null when not cURL. */
export function buildCurlPasteNotice(
  pasted: string,
  options: CurlPasteNoticeOptions
): Omit<StatusNotice, 'id'> | null {
  if (!pasted || !/^\s*curl(?:\s|\\)/i.test(pasted)) return null;
  const result = buildHttpRequestFromCurl(pasted);
  if (!result.ok) return null;
  if (result.fileBodyRejected) {
    return {
      tone: 'warning',
      messageKey: 'httpWorkspace.curlImport.fileBodyUnsupported',
    };
  }
  const parsed = result.request;
  const parsedBody = parsed.body?.content ?? '';
  if (parsedBody.length > 0 && options.bodyExceedsCap(parsedBody)) {
    return {
      tone: 'warning',
      messageKey: 'httpWorkspace.editor.body.tooLarge',
    };
  }
  const hasWarnings = result.droppedFlags.length > 0;
  return {
    tone: hasWarnings ? 'warning' : 'info',
    messageKey: hasWarnings
      ? 'httpWorkspace.curlImport.offerWithWarnings'
      : 'httpWorkspace.curlImport.offer',
    ...(hasWarnings ? { values: { flags: result.droppedFlags.join(', ') } } : {}),
    actions: [
      {
        labelKey: 'httpWorkspace.curlImport.accept',
        onClick: () => options.onAccept(parsed),
      },
    ],
  };
}
