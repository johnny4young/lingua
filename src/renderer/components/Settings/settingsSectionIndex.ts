export interface SettingsSectionEntry {
  label: string;
  element: HTMLElement;
}

/** A section counts as current once its top reaches this far below the panel top. */
const ACTIVE_OFFSET_PX = 24;

/** The current section: the last one whose top has scrolled past the offset. */
export function activeSectionIndex(panel: HTMLElement, sections: readonly SettingsSectionEntry[]): number {
  if (sections.length === 0 || panel.scrollTop <= 0) return 0;
  if (panel.scrollTop + panel.clientHeight >= panel.scrollHeight - 2) return sections.length - 1;
  const panelTop = panel.getBoundingClientRect().top;
  let index = 0;
  sections.forEach((section, at) => {
    if (section.element.getBoundingClientRect().top - panelTop <= ACTIVE_OFFSET_PX) index = at;
  });
  return index;
}
