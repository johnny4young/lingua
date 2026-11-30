import type { Monaco, OnMount } from '@monaco-editor/react';
import { useCallback, useEffect, useRef } from 'react';

type EditorInstance = Parameters<OnMount>[0];
type ViewState = ReturnType<EditorInstance['saveViewState']>;

const MAX_PENDING_ECHOES = 64;

export interface UseMonacoDocumentSyncOptions {
  readonly value: string;
  readonly onChange: (next: string) => void;
  readonly editorRef: { readonly current: EditorInstance | null };
  readonly monacoRef: { readonly current: Monaco | null };
  readonly editSource: string;
  readonly language?: string;
  readonly documentScheme?: string;
  readonly documentExtension?: string;
  readonly documentKey?: string;
  readonly documentKeys?: ReadonlyArray<string>;
  readonly onDocumentSwitched?: () => void;
}

export interface UseMonacoDocumentSyncResult {
  readonly syncOnMount: (editor: EditorInstance, monaco: Monaco) => void;
  readonly handleEditorChange: (next: string | undefined) => void;
}

function replaceModelText(
  editor: EditorInstance,
  text: string,
  applying: { current: boolean },
  undoable: boolean,
  editSource: string
): void {
  const model = editor.getModel();
  if (!model || typeof model.getValue !== 'function' || typeof model.setValue !== 'function') return;
  const sameText = model.getValue() === text;
  if (sameText && undoable) return;
  const viewState = sameText ? editor.saveViewState() : null;
  applying.current = true;
  try {
    if (undoable) {
      editor.executeEdits(editSource, [{ range: model.getFullModelRange(), text, forceMoveMarkers: true }]);
      editor.pushUndoStop();
    } else {
      model.setValue(text);
    }
  } finally {
    applying.current = false;
  }
  if (viewState) editor.restoreViewState(viewState);
  else editor.setScrollLeft(0);
}

function makeDocumentUri(monaco: Monaco, scheme: string, extension: string, key: string) {
  return monaco.Uri.from({ scheme, path: `/${encodeURIComponent(key)}${extension}` });
}

function showKeyedDocument(
  editor: EditorInstance,
  monaco: Monaco,
  scheme: string,
  extension: string,
  language: string,
  editSource: string,
  key: string,
  text: string,
  previousKey: string | undefined,
  viewStates: Map<string, ViewState>,
  applying: { current: boolean }
): void {
  const previous = editor.getModel();
  const previousView = editor.saveViewState();
  if (previousKey !== undefined) viewStates.set(previousKey, previousView);
  const uri = makeDocumentUri(monaco, scheme, extension, key);
  const existing = monaco.editor.getModel(uri);
  const model = existing ?? monaco.editor.createModel(text, language, uri);
  if (model !== previous) editor.setModel(model);
  if (existing && existing.getValue() !== text) replaceModelText(editor, text, applying, true, editSource);
  const saved = viewStates.get(key);
  if (saved) editor.restoreViewState(saved);
  else if (!existing && previous?.getValue() === text) editor.restoreViewState(previousView);
  else editor.setScrollLeft(0);
  if (previous && previous !== model && previous.uri.scheme !== scheme) previous.dispose();
}

/**
 * Echo-guarded Monaco document sync so stale React renders never overwrite
 * newer keystrokes, while external updates and document switches apply cleanly.
 */
export function useMonacoDocumentSync({
  value,
  onChange,
  editorRef,
  monacoRef,
  editSource,
  language = 'plaintext',
  documentScheme = 'lingua-doc',
  documentExtension = '.txt',
  documentKey,
  documentKeys,
  onDocumentSwitched,
}: UseMonacoDocumentSyncOptions): UseMonacoDocumentSyncResult {
  const typedValueRef = useRef(value);
  const pendingEchoesRef = useRef<string[]>([]);
  const applyingExternalRef = useRef(false);
  const documentKeyRef = useRef(documentKey);
  const viewStatesRef = useRef(new Map<string, ViewState>());
  const onChangeRef = useRef(onChange);
  const onSwitchedRef = useRef(onDocumentSwitched);

  useEffect(() => {
    onChangeRef.current = onChange;
  }, [onChange]);

  useEffect(() => {
    onSwitchedRef.current = onDocumentSwitched;
  }, [onDocumentSwitched]);

  useEffect(() => {
    const echoes = pendingEchoesRef.current;
    const editor = editorRef.current;
    if (documentKey !== documentKeyRef.current) {
      const previousKey = documentKeyRef.current;
      documentKeyRef.current = documentKey;
      echoes.length = 0;
      typedValueRef.current = value;
      if (!editor) return;
      const monaco = monacoRef.current;
      if (monaco && documentKey !== undefined) {
        showKeyedDocument(
          editor,
          monaco,
          documentScheme,
          documentExtension,
          language,
          editSource,
          documentKey,
          value,
          previousKey,
          viewStatesRef.current,
          applyingExternalRef
        );
      } else {
        replaceModelText(editor, value, applyingExternalRef, false, editSource);
      }
      onSwitchedRef.current?.();
      return;
    }
    const echo = echoes.indexOf(value);
    if (echo >= 0) {
      echoes.splice(0, echo + 1);
      return;
    }
    if (value === typedValueRef.current) return;
    echoes.length = 0;
    typedValueRef.current = value;
    if (editor) replaceModelText(editor, value, applyingExternalRef, true, editSource);
  }, [value, documentKey, documentScheme, documentExtension, language, editSource, editorRef, monacoRef]);

  const documentKeysKey = documentKeys?.join('\n');
  useEffect(() => {
    const monaco = monacoRef.current;
    if (!monaco || documentKeysKey === undefined) return;
    const live = new Set(
      documentKeysKey.split('\n').map(key => makeDocumentUri(monaco, documentScheme, documentExtension, key).toString())
    );
    for (const model of monaco.editor.getModels()) {
      if (model.uri.scheme !== documentScheme || live.has(model.uri.toString())) continue;
      if (editorRef.current?.getModel() !== model) model.dispose();
    }
  }, [documentKeysKey, documentScheme, documentExtension, editorRef, monacoRef]);

  const syncOnMount = useCallback(
    (editor: EditorInstance, monaco: Monaco) => {
      const key = documentKeyRef.current;
      if (key !== undefined) {
        showKeyedDocument(
          editor,
          monaco,
          documentScheme,
          documentExtension,
          language,
          editSource,
          key,
          typedValueRef.current,
          undefined,
          viewStatesRef.current,
          applyingExternalRef
        );
      } else {
        const model = editor.getModel();
        if (model && typeof model.getValue === 'function' && model.getValue() !== typedValueRef.current) {
          replaceModelText(editor, typedValueRef.current, applyingExternalRef, false, editSource);
        }
      }
    },
    [documentScheme, documentExtension, language, editSource]
  );

  const handleEditorChange = useCallback((next: string | undefined) => {
    if (applyingExternalRef.current) return;
    const text = next ?? '';
    typedValueRef.current = text;
    const echoes = pendingEchoesRef.current;
    echoes.push(text);
    if (echoes.length > MAX_PENDING_ECHOES) echoes.splice(0, echoes.length - MAX_PENDING_ECHOES);
    onChangeRef.current(text);
  }, []);

  return { syncOnMount, handleEditorChange };
}
