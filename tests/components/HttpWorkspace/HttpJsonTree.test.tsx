import { render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { HttpJsonTree } from '../../../src/renderer/components/HttpWorkspace/HttpJsonTree';
import { parseJsonBody, searchJson } from '../../../src/renderer/components/HttpWorkspace/httpJsonTreeModel';

describe('HttpJsonTree', () => {
  it('overlays the capture control, so its label takes no width from the value', () => {
    render(
      <HttpJsonTree value={{ id: 1 }} query="" search={{ hits: new Set(), count: 0 } as never} wrap={false} captured={new Map()} onCapture={vi.fn()} />
    );
    const capture = screen.getAllByTestId('http-json-capture')[0]!;
    expect(capture.className).toContain('absolute');
    expect(capture.closest('[data-testid="http-json-row"]')!.className).toContain('relative');
  });

  it('renders integers past 2^53 as number leaves with exact digits', () => {
    const parsed = parseJsonBody('{"order":{"id":1234567890123456789}}')!;
    render(
      <HttpJsonTree value={parsed.value} query="" search={searchJson(parsed.value, '')} wrap={false} captured={new Map()} onCapture={vi.fn()} />
    );
    const idRow = document.querySelector<HTMLElement>('[data-testid="http-json-row"][data-pointer="/order/id"]')!;
    const valueEl = idRow.querySelector<HTMLElement>('.answer-object-value')!;
    expect(valueEl.dataset.tone).toBe('number');
    expect(valueEl.textContent).toBe('1234567890123456789');
  });
});
