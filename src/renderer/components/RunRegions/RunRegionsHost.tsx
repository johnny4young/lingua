import { useEffect, useState, type ComponentType } from 'react';
import { getActiveTab, useEditorStore } from '../../stores/editorStore';
import { supportsRunRegions } from '../../utils/runRegions';
import type { RunRegionsProps } from './RunRegions';

type RunRegionsComponent = ComponentType<RunRegionsProps>;

let regionsPromise: Promise<{ RunRegions: RunRegionsComponent }> | null = null;

function MountedRunRegions({
  Regions,
  editor,
  monaco,
}: Pick<RunRegionsProps, 'editor' | 'monaco'> & { Regions: RunRegionsComponent }) {
  const tab = useEditorStore(state => getActiveTab(state));
  const language = tab && supportsRunRegions(tab.language) ? tab.language : null;
  if (!tab || !language || !tab.content.includes('%%')) return null;
  return (
    <Regions
      key={tab.id}
      editor={editor}
      monaco={monaco}
      tabId={tab.id}
      language={language}
      content={tab.content}
    />
  );
}

/** Loads run regions the first time a supported tab with a `%%` marker is open. */
export function RunRegionsHost({ editor, monaco }: Pick<RunRegionsProps, 'editor' | 'monaco'>) {
  const wanted = useEditorStore(state => {
    const tab = getActiveTab(state);
    return tab != null && supportsRunRegions(tab.language) && tab.content.includes('%%');
  });
  const [Regions, setRegions] = useState<RunRegionsComponent | null>(null);

  useEffect(() => {
    if (!wanted || Regions) return;
    let active = true;
    regionsPromise ??= import('./RunRegions');
    void regionsPromise
      .then(module => {
        if (active) setRegions(() => module.RunRegions);
      })
      .catch((error: unknown) => {
        regionsPromise = null;
        console.error('[run-regions] failed to load', error);
      });
    return () => {
      active = false;
    };
  }, [wanted, Regions]);

  if (!Regions || !wanted) return null;
  return <MountedRunRegions Regions={Regions} editor={editor} monaco={monaco} />;
}
