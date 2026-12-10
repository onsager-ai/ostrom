export async function openAnalyticsInfo(page) {
  const trigger = page.getByRole("button", { name: "About this tab", exact: true });
  // The preview's button names its own panel, including when comparing two revisions.
  const panelId = await trigger.getAttribute("aria-controls");
  if (!panelId) throw new Error("Analytics About button does not identify its panel");
  const panel = page.locator(`[id=${JSON.stringify(panelId)}]`);
  await trigger.click();
  await panel.waitFor();
  return { trigger, panel };
}
