import { fireEvent, type RenderResult } from "@testing-library/react";

export function openIconTab(view: RenderResult) {
  fireEvent.click(view.getByRole("tab", { name: "Icon" }));
}

export async function pickBundledIcon(
  view: RenderResult,
  query: string,
  label: string,
) {
  const search = await view.findByRole("searchbox", { name: "Search icons" });
  fireEvent.change(search, { target: { value: query } });
  const tile = await view.findByRole("button", { name: label });
  fireEvent.click(tile);
}

export function getCurrentPickerIconName(view: RenderResult) {
  return view.container.querySelector(".bundled-icon-picker-current-name")
    ?.textContent;
}
