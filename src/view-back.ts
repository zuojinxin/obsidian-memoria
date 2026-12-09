import { App, setIcon, WorkspaceLeaf } from "obsidian";
import { openMemoriaViewInLeaf } from "./workspace";

/** 统一的「← Memoria」返回按钮：看板、年度全景、数据报告共用。 */
export function createBackButton(
  app: App,
  leaf: WorkspaceLeaf,
  parent: HTMLElement,
  label = "返回 Memoria"
): HTMLButtonElement {
  const button = parent.createEl("button", {
    cls: "memoria-back-btn",
    attr: { type: "button", "aria-label": label },
  });
  setIcon(button, "arrow-left");
  button.addEventListener("click", () => {
    void openMemoriaViewInLeaf(app, leaf).catch((error: unknown) => {
      console.error("[Memoria] Failed to return to Memoria:", error);
    });
  });
  return button;
}
