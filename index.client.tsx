import type { PluginClientContext } from "@getpaseo/plugin/client";
import { TerminalPanel } from "./client/TerminalPanel.js";
import {
  ActionCardTimelineItem,
  ForgeRecordTimelineItem,
  ToolImageTimelineItem,
} from "./client/TimelineItems.js";
import {
  ACTION_CARD_ITEM_DATA,
  FORGE_RECORD_ITEM_DATA,
  TOOL_IMAGE_ITEM_DATA,
} from "./shared/timeline.js";

/**
 * The plugin's client entry: one agent-scoped workspace panel that shows a
 * live DSH terminal for the selected agent, plus the renderers for the three
 * plugin timeline item kinds the provider projects (dsh-action-card,
 * tool-image, forge-record). Paseo matches a renderer on kind + version and
 * validates item.data with the registered schema; without these registrations
 * those rows draw the generic "Plugin timeline item unavailable." placeholder.
 */
export default function contribute(client: PluginClientContext) {
  const stopPanel = client.addAgentPanel({
    id: "dsh-terminals",
    title: "DSH terminals",
    icon: "SquareTerminal",
    Component: TerminalPanel,
  });
  const stopActionCard = client.addTimelineRenderer({
    kind: "dsh-action-card",
    version: 1,
    schema: ACTION_CARD_ITEM_DATA,
    Component: ActionCardTimelineItem,
  });
  const stopToolImage = client.addTimelineRenderer({
    kind: "tool-image",
    version: 1,
    schema: TOOL_IMAGE_ITEM_DATA,
    Component: ToolImageTimelineItem,
  });
  const stopForgeRecord = client.addTimelineRenderer({
    kind: "forge-record",
    version: 1,
    schema: FORGE_RECORD_ITEM_DATA,
    Component: ForgeRecordTimelineItem,
  });
  return () => {
    stopForgeRecord();
    stopToolImage();
    stopActionCard();
    stopPanel();
  };
}
