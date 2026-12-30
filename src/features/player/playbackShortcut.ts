export function playbackShortcut(event: KeyboardEvent) {
  if (event.defaultPrevented || event.repeat || event.isComposing || event.altKey || event.shiftKey) return null;
  const target = event.target as HTMLElement | null;
  if (target?.isContentEditable || target?.closest?.("input, textarea, select, [role=textbox]")) return null;
  if (event.ctrlKey || event.metaKey) {
    return event.code === "ArrowRight" ? "next" : event.code === "ArrowLeft" ? "prev" : null;
  }
  if (event.code === "Space") {
    if (target?.closest?.("button, a[href], summary, audio[controls], video[controls], [role=button], [role=checkbox], [role=switch], [role=radio], [role=option], [role=slider], [role=tab], [role=menuitem]")) return null;
    return "toggle";
  }
  return event.code === "KeyM" ? "muteToggle" : null;
}
