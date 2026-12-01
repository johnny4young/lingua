import { render } from '@testing-library/react';
import { useEffect } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { registerLanguageOnce } = vi.hoisted(() => ({
  registerLanguageOnce: vi.fn(() => Promise.resolve()),
}));

vi.mock('@/monaco', () => ({ configureMonaco: vi.fn(), registerLanguageOnce }));
vi.mock('@/components/Editor/editorThemes', () => ({ defineCustomThemes: vi.fn() }));
// beforeMount fires once, as in @monaco-editor/react; later language props never re-run it.
vi.mock('@monaco-editor/react', () => ({
  default: ({ beforeMount }: { beforeMount?: (monaco: unknown) => void }) => {
    useEffect(() => {
      beforeMount?.({ editor: {} });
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
  beforeEach(() => registerLanguageOnce.mockClear());

  it('loads a language picked after mount', () => {
    const { rerender } = render(<StartPromptEditor {...props('javascript')} />);
    expect(registerLanguageOnce).toHaveBeenCalledWith(expect.anything(), 'javascript');
    rerender(<StartPromptEditor {...props('python')} />);
    expect(registerLanguageOnce).toHaveBeenLastCalledWith(expect.anything(), 'python');
  });
});
