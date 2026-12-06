/**
 * workspace-history-for-pi —— pi 扩展入口。
 * 只做接线；业务逻辑在 src/。只用 pi 公开 API（ExtensionAPI / CONFIG_DIR_NAME）。
 */
import { CONFIG_DIR_NAME, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createExtension, type PiLike } from "../src/controller.ts";

export default function workspaceHistoryForPi(pi: ExtensionAPI): void {
  createExtension(pi as unknown as PiLike, CONFIG_DIR_NAME);
}
