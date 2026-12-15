/**
 * Pi extension entry point. Pass the host's config directory name to the runtime;
 * command registration and event handling live in src/controller.ts.
 */
import { CONFIG_DIR_NAME, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createExtension } from "../src/controller.ts";

export default function workspaceHistoryForPi(pi: ExtensionAPI): void {
  createExtension(pi, CONFIG_DIR_NAME);
}
