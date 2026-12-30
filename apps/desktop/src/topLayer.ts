/**
 * Draws `element`, a fixed child of an open dialog, over that dialog in the top layer, where it
 * is placed against the window. In the dialog itself it is placed against the dialog, and cut off
 * at its edge, once the dialog blurs what is behind it. It must stay the dialog's child: nothing
 * outside an open dialog can be clicked. Call it as `element` mounts.
 */
export function raise(element: HTMLElement | null) {
  // A dialog closed as it opened has left the page, and nothing can be shown in it.
  if (!element?.isConnected || !element.closest('dialog[open]')) return;
  if (!element.showPopover) return;
  element.popover = 'manual';
  element.showPopover();
}
