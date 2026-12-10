// ARIA-hidden icon text can still paint when its font or ligature is missing.
export function inspectVisibleIconNames() {
  const materialIconFont = /\bmaterial[ -](?:icons|symbols)\b/i;
  const iconName = /^[a-z][a-z0-9]*(?:_[a-z0-9]+)*$/;
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  const range = document.createRange();
  const issues = [];

  for (let text = walker.nextNode(); text; text = walker.nextNode()) {
    const label = text.data.trim();
    const element = text.parentElement;
    if (!(element instanceof HTMLElement) || !iconName.test(label) || element.closest("script, style, textarea, select")) continue;
    const style = getComputedStyle(element);
    if (!element.hasAttribute("data-ui-icon") && !materialIconFont.test(style.fontFamily)
      && !materialIconFont.test(element.className)) continue;
    if (!element.checkVisibility({ opacityProperty: true, visibilityProperty: true })) continue;

    range.selectNodeContents(text);
    const rect = range.getBoundingClientRect();
    if (!rect.width || !rect.height || rect.right <= 0 || rect.left >= document.documentElement.clientWidth) continue;
    let painted = true;
    for (let ancestor = element; ancestor && painted; ancestor = ancestor.parentElement) {
      const computed = getComputedStyle(ancestor);
      const box = ancestor.getBoundingClientRect();
      painted = !computed.clipPath.startsWith("inset(50%")
        && (computed.overflowX === "visible" || (rect.left < box.right && rect.right > box.left))
        && (computed.overflowY === "visible" || (rect.top < box.bottom && rect.bottom > box.top));
    }
    if (!painted) continue;

    // A rendered icon ligature changes the text advance. An unshaped name
    // keeps its width when ligatures are disabled on the same text node.
    const originalStyle = element.getAttribute("style");
    element.style.setProperty("font-feature-settings", '"liga" 0', "important");
    element.style.setProperty("font-variant-ligatures", "none", "important");
    const unshapedWidth = range.getBoundingClientRect().width;
    if (originalStyle === null) element.removeAttribute("style");
    else element.setAttribute("style", originalStyle);
    if (Math.abs(rect.width - unshapedWidth) < 0.5) issues.push({ rule: "visible-icon-name", label });
  }
  return issues;
}
