import { useState } from "react";
import { Platform, Pressable, ScrollView, Text, TextInput, View } from "react-native";
import { useQuery } from "@tanstack/react-query";
import { useRpc, type PluginAgentPanelProps } from "@getpaseo/plugin/client";
import {
  terminalPanelClose,
  terminalPanelHandBack,
  terminalPanelList,
  terminalPanelOpen,
  terminalPanelSend,
  terminalPanelSnapshot,
  terminalSendPayload,
} from "../shared/terminal-panel.js";

/**
 * The DSH terminals workspace panel (agent-scoped): the client half of the
 * terminal-panel RPC slice. A first slice, not an xterm — one live terminal's
 * output tail, a send line, a picker and open/close buttons, fed by the five
 * plugin RPCs whose server handlers ride the provider's `terminal/attach`
 * duplex stream. React Native primitives only; every color comes from the
 * host theme, padding from the host layout.
 */

const MONO = Platform.select({ ios: "Menlo", default: "monospace" });

export function TerminalPanel({ theme, layout, params }: PluginAgentPanelProps) {
  const agentId = params.agentId;
  const pad = layout.compact ? 8 : 12;
  const colors = theme.colors;

  const [active, setActive] = useState<string | null>(null);
  const [draft, setDraft] = useState("");
  const [busy, setBusy] = useState(false);
  const [confirmHandBack, setConfirmHandBack] = useState(false);

  const listCall = useRpc(terminalPanelList);
  const openCall = useRpc(terminalPanelOpen);
  const sendCall = useRpc(terminalPanelSend);
  const closeCall = useRpc(terminalPanelClose);
  const snapshotCall = useRpc(terminalPanelSnapshot);
  const handBackCall = useRpc(terminalPanelHandBack);

  const terminals = useQuery({
    queryKey: ["dsh-terminal-list", agentId],
    queryFn: () => listCall({ agentId }),
    refetchInterval: 3_000,
  });

  // The panel polls the buffered tail while mounted; the server holds the
  // attach stream, so a 750ms poll costs one cheap RPC per tick.
  const snapshot = useQuery({
    queryKey: ["dsh-terminal-snapshot", agentId, active],
    queryFn: () => snapshotCall({ agentId, terminalId: active ?? "" }),
    refetchInterval: 750,
    enabled: active !== null,
  });

  async function attach(terminalId?: string): Promise<void> {
    setBusy(true);
    try {
      const result =
        terminalId === undefined
          ? await openCall({ agentId })
          : await openCall({ agentId, terminalId });
      setActive(result.terminalId);
      await snapshot.refetch();
    } finally {
      setBusy(false);
    }
  }

  async function handBack(): Promise<void> {
    if (active === null) return;
    setBusy(true);
    try {
      // First press asks the host; when it answers with the prompt, the button
      // becomes a confirm so the second press is the person explicit yes.
      const result = await handBackCall({
        agentId,
        terminalId: active,
        confirmed: confirmHandBack,
      });
      setConfirmHandBack(result.outcome === "needs-confirmation");
    } finally {
      setBusy(false);
    }
  }
  async function detach(): Promise<void> {
    if (active === null) return;
    setBusy(true);
    try {
      await closeCall({ agentId, terminalId: active });
      setActive(null);
      setConfirmHandBack(false);
    } finally {
      setBusy(false);
    }
  }

  async function sendDraft(): Promise<void> {
    if (active === null || draft === "") return;
    setBusy(true);
    try {
      await sendCall({ agentId, terminalId: active, data: terminalSendPayload(draft) });
      setDraft("");
    } finally {
      setBusy(false);
    }
  }

  const failure =
    terminals.error instanceof Error
      ? terminals.error
      : snapshot.error instanceof Error
        ? snapshot.error
        : null;

  const styles = {
    root: { flex: 1, padding: pad, gap: pad, backgroundColor: colors.surface0 },
    row: { flexDirection: "row" as const, gap: pad, alignItems: "center" as const, flexWrap: "wrap" as const },
    button: {
      borderWidth: 1,
      borderColor: colors.border,
      borderRadius: 6,
      paddingHorizontal: pad,
      paddingVertical: pad / 2,
      backgroundColor: colors.surface1,
    },
    buttonPrimary: {
      borderWidth: 1,
      borderColor: colors.accent,
      borderRadius: 6,
      paddingHorizontal: pad,
      paddingVertical: pad / 2,
      backgroundColor: colors.accent,
    },
    buttonText: { color: colors.foreground, fontSize: 12 },
    buttonTextPrimary: { color: colors.accentForeground, fontSize: 12 },
    pickerRow: {
      borderWidth: 1,
      borderColor: colors.border,
      borderRadius: 6,
      backgroundColor: colors.surface1,
      maxHeight: 120,
    },
    pickerItem: {
      paddingHorizontal: pad,
      paddingVertical: pad / 2,
      borderBottomWidth: 1,
      borderBottomColor: colors.border,
    },
    pickerItemText: { color: colors.foreground, fontSize: 12 },
    pickerItemActiveText: { color: colors.accent, fontSize: 12, fontWeight: "600" as const },
    output: {
      flex: 1,
      borderWidth: 1,
      borderColor: colors.border,
      borderRadius: 6,
      backgroundColor: colors.surface1,
      padding: pad,
    },
    outputText: { color: colors.foreground, fontSize: 12, fontFamily: MONO },
    input: {
      flex: 1,
      borderWidth: 1,
      borderColor: colors.border,
      borderRadius: 6,
      backgroundColor: colors.surface1,
      color: colors.foreground,
      paddingHorizontal: pad,
      paddingVertical: pad / 2,
      fontSize: 12,
      fontFamily: MONO,
    },
    muted: { color: colors.foregroundMuted, fontSize: 12 },
    error: { color: colors.statusDanger, fontSize: 12 },
  };

  const activeTerminals = terminals.data?.terminals ?? [];

  return (
    <View style={styles.root}>
      <View style={styles.row}>
        <Pressable
          style={styles.buttonPrimary}
          accessibilityRole="button"
          accessibilityLabel="Open a new DSH terminal"
          onPress={() => void attach()}
          disabled={busy}
        >
          <Text style={styles.buttonTextPrimary}>Open</Text>
        </Pressable>
        <Pressable
          style={styles.button}
          accessibilityRole="button"
          accessibilityLabel="Detach from the DSH terminal"
          onPress={() => void detach()}
          disabled={busy || active === null}
        >
          <Text style={styles.buttonText}>Close</Text>
        </Pressable>
        <Pressable
          style={styles.button}
          accessibilityRole="button"
          accessibilityLabel="Return terminal input control to the agent"
          onPress={() => void handBack()}
          disabled={busy || active === null}
        >
          <Text style={styles.buttonText}>
            {confirmHandBack ? "Confirm hand back" : "Hand back"}
          </Text>
        </Pressable>
        <Text style={styles.muted} numberOfLines={1}>
          {active === null ? "no terminal attached" : `attached: ${active}`}
        </Text>
      </View>

      {activeTerminals.length > 0 ? (
        <ScrollView style={styles.pickerRow}>
          {activeTerminals.map((terminal) => (
            <Pressable
              key={terminal.id}
              style={styles.pickerItem}
              accessibilityRole="button"
              accessibilityLabel={`Attach to terminal ${terminal.title}`}
              onPress={() => void attach(terminal.id)}
              disabled={busy}
            >
              <Text style={terminal.id === active ? styles.pickerItemActiveText : styles.pickerItemText}>
                {terminal.title}
              </Text>
            </Pressable>
          ))}
        </ScrollView>
      ) : null}

      <View style={styles.output}>
        {active === null ? (
          <Text style={styles.muted}>Open a terminal to see its live output.</Text>
        ) : (
          <ScrollView>
            <Text style={styles.outputText}>{snapshot.data?.text ?? ""}</Text>
          </ScrollView>
        )}
      </View>
      {snapshot.data?.truncated === true ? (
        <Text style={styles.muted}>Older output was dropped (64 KiB tail).</Text>
      ) : null}

      {failure !== null ? <Text style={styles.error}>{failure.message}</Text> : null}

      <View style={styles.row}>
        <TextInput
          style={styles.input}
          value={draft}
          onChangeText={setDraft}
          editable={active !== null}
          placeholder={active === null ? "attach a terminal first" : "type a command"}
          placeholderTextColor={colors.foregroundMuted}
          accessibilityLabel="Terminal input"
          autoCapitalize="none"
          autoCorrect={false}
        />
        <Pressable
          style={styles.buttonPrimary}
          accessibilityRole="button"
          accessibilityLabel="Send to the DSH terminal"
          onPress={() => void sendDraft()}
          disabled={busy || active === null || draft === ""}
        >
          <Text style={styles.buttonTextPrimary}>Send</Text>
        </Pressable>
      </View>
    </View>
  );
}
