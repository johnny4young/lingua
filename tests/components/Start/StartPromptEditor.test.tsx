import { render } from '@testing-library/react';
import { useEffect } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { registerLanguageOnce, mockState } = vi.hoisted(() => ({
  registerLanguageOnce: vi.fn(() => Promise.resolve()),
  mockState: {
    deferBeforeMount: false,
    pendingBeforeMount: null as ((monaco: unknown) => void) | null,
  },
}));

vi.mock('@/monaco', () => ({ configureMonaco: vi.fn(), registerLanguageOnce }));
vi.mock('@/components/Editor/editorThemes', () => ({ defineCustomThemes: vi.fn() }));
// beforeMount fires once (with the initial callback, matching @monaco-editor/react).
vi.mock('@monaco-editor/react', () => ({
  default: ({ beforeMount }: { beforeMount?: (monaco: unknown) => void }) => {
    useEffect(() => {
      if (mockState.deferBeforeMount) {
        mockState.pendingBeforeMount = beforeMount ?? null;
      } else {
        beforeMount?.({ editor: {} });
      }
    }, []);
    return null;
  },
}));

import { StartPromptEditor, type StartPromptEditorProps } from '@/components/Start/StartPromptEditor';

const props = (language: StartPromptEditorProps['language']): StartPromptEditorProps => ({
  language,
  value: '',
  ariaLabel: 'Prompt',
  placeholder: '',
  onChange: () => {},
  onSubmit: () => {},
  onTextWidth: () => {},
  onReady: () => {},
});

describe('StartPromptEditor', () => {
  beforeEach(() => {
    registerLanguageOnce.mockClear();
    mockState.deferBeforeMount = false;
    mockState.pendingBeforeMount = null;
  });

  it('loads a language picked after mount', () => {
    const { rerender } = render(<StartPromptEditor {...props('javascript')} />);
    expect(registerLanguageOnce).toHaveBeenCalledWith(expect.anything(), 'javascript');
    rerender(<StartPromptEditor {...props('python')} />);
    expect(registerLanguageOnce).toHaveBeenLastCalledWith(expect.anything(), 'python');
  });

  it('loads a language picked before Monaco finishes initializing', () => {
    mockState.deferBeforeMount = true;
    const { rerender } = render(<StartPromptEditor {...props('javascript')} />);
    rerender(<StartPromptEditor {...props('python')} />);
    expect(registerLanguageOnce).not.toHaveBeenCalled();

    mockState.pendingBeforeMount?.({ editor: {} });
    expect(registerLanguageOnce).toHaveBeenCalledWith(expect.anything(), 'python');
  });
});
