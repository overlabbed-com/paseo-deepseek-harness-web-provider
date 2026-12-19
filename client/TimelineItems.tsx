import { useState } from "react";
import { Image, Platform, Pressable, Text, View } from "react-native";
import { useQuery } from "@tanstack/react-query";
import {
  openExternalUrl,
  useRpc,
  type PluginTimelineItemProps,
} from "@getpaseo/plugin/client";
import {
  ACT_CARD_RPC,
  ATTACHMENT_REF,
  ATTACHMENT_RPC,
  type ActionCardItemData,
  type AttachmentRef,
  type ForgeRecordItemData,
  type TimelineJson,
  type ToolImageItemData,
} from "../shared/timeline.js";
import {
  attachmentDataUri,
  decisionIsOpen,
  decisionLabel,
  displaySize,
  forgeRow,
  formatDetailValue,
  primaryActionFor,
} from "./timeline-model.js";

type ItemTheme = PluginTimelineItemProps["theme"];
type ItemLayout = PluginTimelineItemProps["layout"];

const MONO = Platform.select({ ios: "Menlo", default: "monospace" });

function cardStyle(theme: ItemTheme, layout: ItemLayout) {
  const pad = layout.compact ? 8 : 12;
  return {
    pad,
    container: {
      borderWidth: 1,
      borderColor: theme.colors.border,
      borderRadius: 8,
      backgroundColor: theme.colors.surface1,
      padding: pad,
      gap: pad / 2,
    },
    title: { color: theme.colors.foreground, fontSize: 13, fontWeight: "600" as const },
    body: { color: theme.colors.foreground, fontSize: 12 },
    muted: { color: theme.colors.foregroundMuted, fontSize: 11, fontFamily: MONO },
    status: { color: theme.colors.foregroundMuted, fontSize: 12 },
    error: { color: theme.colors.statusDanger, fontSize: 12 },
    row: { flexDirection: "row" as const, gap: pad / 2, alignItems: "center" as const, flexWrap: "wrap" as const },
    button: {
      borderWidth: 1,
      borderColor: theme.colors.border,
      borderRadius: 6,
      backgroundColor: theme.colors.surface2,
      paddingHorizontal: pad,
      paddingVertical: pad / 2,
    },
    buttonPrimary: {
      borderWidth: 1,
      borderColor: theme.colors.accent,
      borderRadius: 6,
      backgroundColor: theme.colors.accent,
      paddingHorizontal: pad,
      paddingVertical: pad / 2,
    },
    buttonText: { color: theme.colors.foreground, fontSize: 12 },
    buttonTextPrimary: { color: theme.colors.accentForeground, fontSize: 12 },
  };
}

/**
 * `dsh-action-card`: one DSH action card projected as a plugin timeline item.
 * Title, brief, details and recorded decision; Not now (dismiss) while the card
 * is open and the kind's primary verb. A press calls the provider's act-card
 * RPC; the provider's next projection frame re-emits the item with its decision.
 */
export function ActionCardTimelineItem({
  item,
  theme,
  layout,
}: PluginTimelineItemProps<ActionCardItemData>) {
  const data = item.data;
  const act = useRpc(ACT_CARD_RPC);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const styles = cardStyle(theme, layout);
  const sessionId = data.dshSessionId ?? data.paseoSessionId;
  // Items persisted before the renderers existed carry no session routing key;
  // they stay readable, and the buttons return once the session replays.
  const open = decisionIsOpen(data.decision) && sessionId !== undefined;
  const primary = primaryActionFor(data);
  const details = Object.entries(data.details ?? {});
  const status = decisionLabel(data.decision);

  async function run(verb: string): Promise<void> {
    if (sessionId === undefined) return;
    setBusy(verb);
    setError(null);
    setNotice(null);
    try {
      const result = await act({
        sessionId,
        cardId: data.cardId,
        verb,
        payload: data.details,
      });
      if (result.status === "refused" || result.status === "unconfirmed") {
        setError(result.reason ?? result.status);
      } else if (result.status === "accepted") {
        setNotice("Working…");
      }
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(null);
    }
  }

  return (
    <View style={styles.container}>
      <Text style={styles.title}>{data.title}</Text>
      {data.brief.length > 0 ? <Text style={styles.body}>{data.brief}</Text> : null}
      {details.length > 0 ? (
        <View style={{ gap: 2 }}>
          {details.map(([key, value]) => (
            <Text key={key} style={styles.muted} numberOfLines={2}>
              {key}: {formatDetailValue(value)}
            </Text>
          ))}
        </View>
      ) : null}
      {status !== undefined ? <Text style={styles.status}>Status: {status}</Text> : null}
      {notice !== null ? <Text style={styles.status}>{notice}</Text> : null}
      {error !== null ? <Text style={styles.error}>{error}</Text> : null}
      {decisionIsOpen(data.decision) && sessionId === undefined ? (
        <Text style={styles.status}>Reopen this session to act on this card.</Text>
      ) : null}
      {open ? (
        <View style={styles.row}>
          <Pressable
            style={styles.button}
            disabled={busy !== null}
            onPress={() => void run("dismiss")}
            accessibilityRole="button"
            accessibilityLabel={`Dismiss: ${data.title}`}
          >
            <Text style={styles.buttonText}>{busy === "dismiss" ? "Working…" : "Not now"}</Text>
          </Pressable>
          <Pressable
            style={styles.buttonPrimary}
            disabled={busy !== null}
            onPress={() => void run(primary.verb)}
            accessibilityRole="button"
            accessibilityLabel={primary.label}
          >
            <Text style={styles.buttonTextPrimary}>
              {busy === primary.verb ? "Working…" : primary.label}
            </Text>
          </Pressable>
        </View>
      ) : null}
    </View>
  );
}

/** One attachment ref drawn as an image after the provider's attachment RPC returns its base64 bytes. */
function AttachmentImage({
  sessionId,
  attachment,
  tool,
  theme,
  layout,
}: {
  sessionId: string;
  attachment: AttachmentRef;
  tool: string;
  theme: ItemTheme;
  layout: ItemLayout;
}) {
  const fetchAttachment = useRpc(ATTACHMENT_RPC);
  const query = useQuery({
    queryKey: ["dsh-attachment", sessionId, attachment.attachmentId],
    queryFn: () =>
      fetchAttachment({
        sessionId,
        attachment: attachment as unknown as Record<string, TimelineJson>,
      }),
    staleTime: Infinity,
  });
  const colors = theme.colors;

  if (query.isPending) {
    return <Text style={{ color: colors.foregroundMuted, fontSize: 12 }}>Loading image…</Text>;
  }
  if (query.error !== null && query.error !== undefined) {
    const message = query.error instanceof Error ? query.error.message : String(query.error);
    if (/No open DSH session|Unknown DSH session/i.test(message)) {
      const name = attachment.name ?? attachment.mediaType ?? "image";
      return (
        <Text style={{ color: colors.foregroundMuted, fontSize: 12 }}>
          Image ({name}) — reopen this session to load it.
        </Text>
      );
    }
    return (
      <Text style={{ color: colors.foregroundMuted, fontSize: 12 }}>
        Image unavailable: {message}
      </Text>
    );
  }
  const size = displaySize(attachment, layout.compact ? 280 : 520);
  return (
    <Image
      source={{ uri: attachmentDataUri(query.data.data, attachment.mediaType) }}
      style={{
        width: size.width,
        height: size.height,
        borderRadius: 6,
        backgroundColor: colors.surface2,
      }}
      resizeMode="contain"
      accessibilityLabel={attachment.name ?? `${tool} image`}
    />
  );
}

/** `tool-image`: image blocks of a tool result (screenshots, read_image, rendered office pages). */
export function ToolImageTimelineItem({
  item,
  theme,
  layout,
}: PluginTimelineItemProps<ToolImageItemData>) {
  const refs = item.data.images.flatMap((raw) => {
    const parsed = ATTACHMENT_REF.safeParse(raw);
    return parsed.success ? [parsed.data] : [];
  });
  if (refs.length === 0) return null;
  const sessionId = item.data.dshSessionId ?? item.data.paseoSessionId;
  if (sessionId === undefined) {
    const names = refs
      .map((ref) => ref.name ?? ref.mediaType ?? "image")
      .join(", ");
    return (
      <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
        Image ({names}) — reopen this session to load it.
      </Text>
    );
  }
  return (
    <View style={{ gap: 6 }}>
      {refs.map((ref, index) => (
        <AttachmentImage
          key={`${ref.attachmentId}-${index}`}
          sessionId={sessionId}
          attachment={ref}
          tool={item.data.tool}
          theme={theme}
          layout={layout}
        />
      ))}
    </View>
  );
}

/** `forge-record`: a change-request binding or a worktree lifecycle record from the DSH forge bundle. */
export function ForgeRecordTimelineItem({
  item,
  theme,
  layout,
}: PluginTimelineItemProps<ForgeRecordItemData>) {
  const row = forgeRow(item.data);
  const styles = cardStyle(theme, layout);
  const url = row.url;
  return (
    <View style={styles.container}>
      <Text style={styles.title}>{row.title}</Text>
      {row.detail !== undefined && row.detail.length > 0 ? (
        <Text style={styles.status}>{row.detail}</Text>
      ) : null}
      {url !== undefined ? (
        <Pressable
          accessibilityRole="link"
          accessibilityLabel={url}
          onPress={() => {
            void openExternalUrl(url).catch(() => undefined);
          }}
        >
          <Text style={{ color: theme.colors.accent, fontSize: 12 }} numberOfLines={2}>
            {url}
          </Text>
        </Pressable>
      ) : null}
    </View>
  );
}
