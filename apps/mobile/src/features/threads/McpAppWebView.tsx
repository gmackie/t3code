import { Button } from "../../components/ui/Button";
import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import * as Dialog from "../../components/ui/Dialog";
import {
  type EnvironmentId,
  type ThreadId,
  type TurnItemId,
  CommandId,
  MessageId,
} from "@t3tools/contracts/baseSchemas";
import { type McpAppPanelContext, McpAppRequestError } from "@t3tools/contracts/mcpApps";

import {
  makeMcpAppHost,
  McpAppHostRefusal,
  mcpAppStyleVariables,
  mcpResourceBytes,
  type McpAppCallToolResult,
  type McpAppHost,
  type McpAppHostContext,
} from "@t3tools/client-runtime/mcp-apps";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";

import {
  mcpAppAllowAttribute,
  mcpAppFileName,
  mcpAppReferencesEqual,
  type McpAppReference,
} from "@t3tools/shared/mcpApp";
import { parseThreadLinkHref } from "@t3tools/shared/threadLinks";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";

import * as AsyncResult from "effect/reactivity/AsyncResult";
import Constants from "expo-constants";
import { type M, msg, T, useGT, Var, useMessages } from "gt-react-native";
import { useNavigation } from "@react-navigation/native";
import { useEffect, useEffectEvent, useRef, useState } from "react";
import { Platform, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { WebView, type WebViewMessageEvent } from "react-native-webview";

import { AppText as Text } from "../../components/ui/AppText";
import { shareGeneratedAttachment } from "../../lib/attachmentDownload";
import { mobileHtmlRenderTheme } from "../../lib/htmlRenderTheme";
import { tryOpenExternalUrl } from "../../lib/openExternalUrl";
import { useStableCallback } from "../../lib/useStableCallback";
import { uuidv4 } from "../../lib/uuid";
import { webViewDecelerationRate } from "../../lib/webViewDecelerationRate";
import { useAssetUrlState } from "../../state/assets";
import { appAtomRegistry } from "../../state/atom-registry";
import {
  resolveThreadLink,
  useEnvironmentPreviewTunnelOff,
  useThreadShell,
} from "../../state/entities";
import { mcpAppEnvironment } from "../../state/mcpApps";
import { orchestrationEnvironment } from "../../state/orchestration";
import { useEnvironmentQuery } from "../../state/query";
import { enqueueThreadOutboxMessage } from "../../state/thread-outbox";
import { useAtomCommand } from "../../state/use-atom-command";
import { loopbackUrlForDevice } from "../browser/browserTabs";
import { useOpenLocalPreview } from "../browser/useOpenLocalPreview";
import { useAppearancePreferences } from "../settings/appearance/AppearancePreferencesProvider";
import { mcpAppRelayDocument } from "./mcpAppRelayDocument";
import { useOpenLinkedThread } from "./useOpenLinkedThread";
import { MCP_APP_INLINE_MAX_HEIGHT, mcpAppInlineHeight } from "./mcpAppSizing";
import { mcpAppSourceInput, mcpAppT3Context, type McpAppViewSource } from "./mcpAppSource";

const ROW_BOTTOM_MARGIN = 8;
const isMcpAppRequestError = Schema.is(McpAppRequestError);
const PRODUCT_NAME = "T3 Code";

const commandFailure = (
  result: {
    readonly cause: Parameters<typeof squashAtomCommandFailure>[0]["cause"];
  },
  onNeedsAuth?: () => void,
) => {
  const error = squashAtomCommandFailure(result);
  if (isMcpAppRequestError(error) && error.reason === "needs-auth") onNeedsAuth?.();
  return new McpAppHostRefusal({
    message:
      error instanceof Error && error.message.trim() !== "" ? error.message : "Request failed.",
  });
};

const confirm = (title: string, message: string, action: string, m: M) =>
  new Promise<boolean>((resolve) => {
    Dialog.alert(
      title,
      message,
      [
        { text: m(msg("Cancel")), style: "cancel", onPress: () => resolve(false) },
        { text: action, onPress: () => resolve(true) },
      ],
      // Android dismisses earlier alerts when showing another; decline dismissed requests to release their slots.
      { cancelable: true, onDismiss: () => resolve(false) },
    );
  });

const MAX_DOWNLOAD_BYTES = 25 * 1024 * 1024;

// The feed omits tool input and output; the app needs both.
function storedToolCall(
  item: { readonly type: string; readonly input?: unknown; readonly output?: unknown } | null,
) {
  if (item?.type !== "dynamic_tool") return undefined;
  const output = item.output as { readonly result?: unknown } | undefined;
  return {
    arguments: item.input,
    result: output?.result as McpAppCallToolResult | undefined,
  };
}

/** WebViews reload when moved; tear down inline before opening fullscreen and recreate it on return. */
export function ThreadMcpApp(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly conversationThreadId: ThreadId;
  readonly itemId: TurnItemId;
  readonly revision: string;
  readonly app: McpAppReference;
  readonly width: number;
  readonly displayMode?: "inline" | "fullscreen";
  readonly onExitFullscreen?: () => void;
  readonly height?: number;
}) {
  const { threadId, conversationThreadId, itemId, revision, ...rest } = props;
  return (
    <McpAppView
      {...rest}
      source={{ kind: "thread-item", threadId, conversationThreadId, itemId, revision }}
    />
  );
}

/**
 * A plugin panel fills its screen at `height`, refuses to message or add
 * context to a conversation, and calls `onClose` when the app asks to close.
 */
export function McpAppView(props: {
  readonly environmentId: EnvironmentId;
  readonly source: McpAppViewSource;
  readonly app: McpAppReference;
  readonly width: number;
  readonly displayMode?: "inline" | "fullscreen";
  readonly onExitFullscreen?: () => void;
  /** Lets a plugin panel take the whole window. Its document stays where it is. */
  readonly onPanelFullscreenChange?: (fullscreen: boolean) => void;
  readonly onClose?: () => void;
  /** Replace an open plugin panel with sign-in when its server loses authorization. */
  readonly onNeedsAuth?: () => void;
  readonly height?: number;
  /** A plugin panel's directory and git state, refreshed as the active thread changes. */
  readonly panelContext?: McpAppPanelContext;
}) {
  const { source } = props;
  const panel = source.kind === "plugin-panel";
  const m = useMessages();
  const gt = useGT();
  const [height, setHeight] = useState(MCP_APP_INLINE_MAX_HEIGHT);
  const [documentIdentity, setDocumentIdentity] = useState(() => ({
    id: uuidv4(),
    relaySecret: uuidv4(),
  }));
  // The view keeps its first URL: a re-minted one would reload the app.
  const [appDocument, setAppDocument] = useState<{ uri: string; proof: string } | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [navigatedAway, setNavigatedAway] = useState(false);
  const [bridgeMissing, setBridgeMissing] = useState(false);
  // Equal app content must retain its reference to preserve the live document host.
  // A different app needs a new document even when its asset URL is unchanged,
  // so the WebView key moves on with the document key, not only the URL.
  const [app, setApp] = useState(props.app);
  if (!mcpAppReferencesEqual(app, props.app)) {
    setApp(props.app);
    setHeight(MCP_APP_INLINE_MAX_HEIGHT);
    setAppDocument(null);
    setLoaded(false);
    setNavigatedAway(false);
    setBridgeMissing(false);
    setDocumentIdentity({ id: uuidv4(), relaySecret: uuidv4() });
  }
  const fullscreen = props.displayMode === "fullscreen";
  const fills = fullscreen || panel;
  const navigation = useNavigation();
  const openThread = useOpenLinkedThread();
  const openLocalPreview = useOpenLocalPreview();
  const previewTunnelOff = useEnvironmentPreviewTunnelOff(props.environmentId);
  const insets = useSafeAreaInsets();
  const [closed, setClosed] = useState(false);
  const [presentedFullscreen, setPresentedFullscreen] = useState(false);

  const { themeId, customThemes, themeAppearance, themeVariables, systemColorsActive } =
    useAppearancePreferences();
  const theme = mobileHtmlRenderTheme({
    themeId,
    customThemes,
    appearance: themeAppearance,
    variables: themeVariables,
    systemColors: systemColorsActive,
    platform: Platform.OS,
  });
  const resource = {
    _tag: "attachment" as const,
    attachmentId: app.attachmentId,
    fileName: mcpAppFileName(app),
    mimeType: "text/html",
    disposition: "inline" as const,
    renderIntent: "mcp-app" as const,
    mcpAppDocumentId: documentIdentity.id,
  };
  const asset = useAssetUrlState(props.environmentId, resource);
  if (appDocument === null && asset._tag === "Success" && asset.mcpAppDocumentProof !== undefined) {
    setAppDocument({ uri: asset.url, proof: asset.mcpAppDocumentProof });
  }
  const unsupported =
    bridgeMissing ||
    (appDocument === null && asset._tag === "Success" && asset.mcpAppDocumentProof === undefined);
  const [generation, setGeneration] = useState(0);
  const [crashed, setCrashed] = useState(false);
  const reopenDocument = () => {
    setLoaded(false);
    setHeight(MCP_APP_INLINE_MAX_HEIGHT);
    setNavigatedAway(false);
    setAppDocument(null);
    setBridgeMissing(false);
    setDocumentIdentity({ id: uuidv4(), relaySecret: uuidv4() });
  };
  const restart = () => {
    if (generation > 0) {
      setCrashed(true);
      return;
    }
    reopenDocument();
    setGeneration(1);
  };
  const returnedFromFullscreen = useEffectEvent(() => {
    reopenDocument();
    setPresentedFullscreen(false);
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Navigation focus is outside React; listen only while the app is presented full screen, and stop on unmount.
  useEffect(() => {
    if (!presentedFullscreen) return;
    return navigation.addListener("focus", () => returnedFromFullscreen());
  }, [navigation, presentedFullscreen]);

  const detailAtom =
    source.kind === "thread-item"
      ? orchestrationEnvironment.turnItem({
          environmentId: props.environmentId,
          input: { threadId: source.threadId, itemId: source.itemId, revision: source.revision },
        })
      : null;
  const panelToolCall = source.kind === "plugin-panel" ? source.toolCall : undefined;
  // A panel without an opening tool has no tool definition to show.
  const toolName = source.kind === "plugin-panel" ? source.toolCall?.name : app.tool;
  const toolInfo = useEnvironmentQuery(
    toolName === undefined
      ? null
      : mcpAppEnvironment.toolInfoQuery({
          environmentId: props.environmentId,
          input: { ...mcpAppSourceInput(source), name: toolName },
        }),
  );
  const toolDefinition = toolInfo.data?.tool;

  const callTool = useAtomCommand(mcpAppEnvironment.callTool, { reportFailure: false });
  const toolInfoCommand = useAtomCommand(mcpAppEnvironment.toolInfo, { reportFailure: false });
  const readResource = useAtomCommand(mcpAppEnvironment.readResource, { reportFailure: false });
  const updateModelContext = useAtomCommand(mcpAppEnvironment.updateModelContext, {
    reportFailure: false,
  });
  // Read current context per message without rebuilding the host and losing its session.
  const conversation = useThreadShell(
    source.kind === "thread-item"
      ? scopeThreadRef(props.environmentId, source.conversationThreadId)
      : null,
  );
  const awaitingUser =
    conversation?.hasPendingApprovals === true || conversation?.hasPendingUserInput === true;
  const live = {
    awaitingUser,
    theme,
    props,
    callTool,
    toolInfo: toolInfoCommand,
    readResource,
    updateModelContext,
    insets,
    toolDefinition,
    navigation,
    openThread,
    openLocalPreview,
    previewTunnelOff,
  };
  const latest = useRef(live);
  // The attached WebView owns its host; state lets the tool-call effect pair
  // a host only with an atom from a render after that host existed.
  const [host, setHost] = useState<McpAppHost | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- resends host context to the MCP app host after commits that change theme, insets, tool or size
  useEffect(() => {
    const previous = latest.current;
    latest.current = live;
    // Building the context is not free, so resend only when one of its inputs changed.
    if (
      previous.theme !== live.theme ||
      previous.insets !== live.insets ||
      previous.toolDefinition !== live.toolDefinition ||
      previous.props.width !== live.props.width ||
      previous.props.height !== live.props.height ||
      previous.props.displayMode !== live.props.displayMode ||
      previous.props.source.threadId !== live.props.source.threadId ||
      previous.props.panelContext !== live.props.panelContext
    ) {
      host?.updateHostContext();
    }
  });
  // The host sends the call once the app initializes, so a stored item that
  // lands late still reaches it. A completed call can arrive under a new
  // revision, which is a new atom, so the host follows the current one.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes the MCP host to the current tool call
  useEffect(() => {
    if (host === null) return;
    if (panelToolCall !== undefined) {
      host.setToolCall(panelToolCall);
      return;
    }
    if (detailAtom === null) return;
    return appAtomRegistry.subscribe(
      detailAtom,
      (result) => {
        const call = AsyncResult.isSuccess(result) ? storedToolCall(result.value.item) : undefined;
        if (call !== undefined) host.setToolCall(call);
      },
      { immediate: true },
    );
  }, [host, detailAtom, panelToolCall]);
  const userActive = useRef(false);
  // Teardown completions check this so a replaced document's late callback is ignored.
  const currentHost = useRef<{ id: string; host: McpAppHost } | null>(null);

  // Each keyed WebView owns its document host and reads changing context through `latest`.
  const attachWebView = useStableCallback((view: WebView<object> | null) => {
    if (view === null) return;
    const requireCurrentDocument = () => {
      if (currentHost.current?.host !== documentHost) {
        throw new McpAppHostRefusal({ message: "The app document was closed." });
      }
    };
    const scope = () => {
      const { environmentId, source: current } = latest.current.props;
      return { environmentId, input: mcpAppSourceInput(current) };
    };
    const hostContext = (): McpAppHostContext => {
      const current = latest.current;
      const isPanel = current.props.source.kind === "plugin-panel";
      const isFullscreen = current.props.displayMode === "fullscreen";
      const t3 = mcpAppT3Context(current.props.source, current.props.panelContext);
      return {
        theme: current.theme.appearance,
        styles: { variables: mcpAppStyleVariables(current.theme.variables) },
        displayMode: isFullscreen ? "fullscreen" : "inline",
        availableDisplayModes: ["inline", "fullscreen"],
        containerDimensions:
          isFullscreen || isPanel
            ? {
                width: current.props.width,
                height: current.props.height ?? MCP_APP_INLINE_MAX_HEIGHT,
              }
            : {
                width: Math.max(
                  0,
                  current.props.width - (current.props.app.prefersBorder === true ? 2 : 0),
                ),
                maxHeight: MCP_APP_INLINE_MAX_HEIGHT,
              },
        platform: "mobile",
        locale: Intl.DateTimeFormat().resolvedOptions().locale,
        timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
        userAgent: `t3-code/${Constants.expoConfig?.version ?? "0.0.0"}`,
        deviceCapabilities: { touch: true, hover: false },
        safeAreaInsets:
          isFullscreen || isPanel
            ? {
                top: 0,
                right: current.insets.right,
                // A full-screen panel reaches the bottom edge; every other app stops above it.
                bottom: isPanel && isFullscreen ? current.insets.bottom : 0,
                left: current.insets.left,
              }
            : { top: 0, right: 0, bottom: 0, left: 0 },
        ...(current.toolDefinition === undefined
          ? {}
          : { toolInfo: { tool: current.toolDefinition } }),
        ...(t3 === undefined ? {} : { t3 }),
      };
    };
    const documentHost: McpAppHost = makeMcpAppHost({
      app,
      hostVersion: Constants.expoConfig?.version ?? "0.0.0",
      post: (message) =>
        view.injectJavaScript(
          `window.__t3McpAppReceive&&window.__t3McpAppReceive(${JSON.stringify(message)});true;`,
        ),
      hostContext,
      callTool: async ({ name, arguments: args }) => {
        const { environmentId, input } = scope();
        const info = await latest.current.toolInfo({ environmentId, input: { ...input, name } });
        requireCurrentDocument();
        if (info._tag !== "Success") throw commandFailure(info, latest.current.props.onNeedsAuth);
        if (!info.value.callable)
          throw new McpAppHostRefusal({ message: "This app cannot call that tool." });
        if (
          !info.value.readOnly &&
          latest.current.props.source.kind === "thread-item" &&
          !(await confirm(
            m(msg`Allow ${{ server: app.server }} to run ${{ tool: info.value.title ?? name }}?`),
            JSON.stringify(args, null, 2),
            m(msg({ context: "verb, confirm button" })`Allow`),
            m,
          ))
        ) {
          throw new McpAppHostRefusal({ message: "Declined by the user." });
        }
        requireCurrentDocument();
        const result = await latest.current.callTool({
          environmentId,
          input: { ...input, name, arguments: args },
        });
        if (result._tag !== "Success")
          throw commandFailure(result, latest.current.props.onNeedsAuth);
        return result.value;
      },
      readResource: async ({ uri: resourceUri }) => {
        const { environmentId, input } = scope();
        const result = await latest.current.readResource({
          environmentId,
          input: { ...input, uri: resourceUri },
        });
        if (result._tag !== "Success")
          throw commandFailure(result, latest.current.props.onNeedsAuth);
        return result.value;
      },
      openLink: async (url) => {
        // WebViews cannot prove user activation; confirm links to prevent timer-driven navigation out of T3.
        if (
          !(await confirm(
            m(msg`Open a link from ${{ server: app.server }}?`),
            url,
            m(msg({ context: "verb, opens a link" })`Open`),
            m,
          ))
        ) {
          throw new McpAppHostRefusal({ message: "Declined by the user." });
        }
        requireCurrentDocument();
        const { environmentId, source: linkSource } = latest.current.props;
        const linkThreadId =
          linkSource.kind === "thread-item" ? linkSource.conversationThreadId : linkSource.threadId;
        const link = parseThreadLinkHref(url);
        if (link !== null && (link.environmentId ?? environmentId) === environmentId) {
          const ref =
            resolveThreadLink((atom) => appAtomRegistry.get(atom), link, environmentId) ??
            scopeThreadRef(environmentId, link.threadId);
          latest.current.openThread({
            environmentId: String(ref.environmentId),
            threadId: String(ref.threadId),
          });
          return;
        }
        const loopback = latest.current.previewTunnelOff ? null : loopbackUrlForDevice(url);
        if (loopback !== null && linkThreadId !== undefined) {
          latest.current.openLocalPreview(
            { environmentId: String(environmentId), threadId: String(linkThreadId) },
            loopback,
          );
          return;
        }
        if (!(await tryOpenExternalUrl(url, "mcp-app"))) {
          throw new McpAppHostRefusal({ message: "The link could not be opened." });
        }
      },
      sendMessage: async (text) => {
        const current = latest.current.props.source;
        if (current.kind !== "thread-item") {
          throw new McpAppHostRefusal({
            message: "Plugin panels can't send messages to a conversation.",
          });
        }
        if (
          !(await confirm(
            m(msg`Send this message from ${{ server: app.server }}?`),
            text,
            m(msg({ context: "verb, sends the message" })`Send`),
            m,
          ))
        ) {
          throw new McpAppHostRefusal({ message: "Declined by the user." });
        }
        requireCurrentDocument();
        await enqueueThreadOutboxMessage({
          environmentId: latest.current.props.environmentId,
          threadId: current.conversationThreadId,
          messageId: MessageId.make(uuidv4()),
          commandId: CommandId.make(uuidv4()),
          text,
          attachments: [],
          dispatchMode: "queue",
          createdAt: new Date().toISOString(),
        });
      },
      updateModelContext: async (context) => {
        const current = latest.current.props.source;
        if (current.kind !== "thread-item") {
          throw new McpAppHostRefusal({
            message: "Plugin panels can't add context to a conversation.",
          });
        }
        const { threadId, itemId, conversationThreadId } = current;
        const result = await latest.current.updateModelContext({
          environmentId: latest.current.props.environmentId,
          input: { threadId, itemId, ...context, conversationThreadId },
        });
        if (result._tag !== "Success") throw commandFailure(result);
      },
      requestDisplayMode: async (mode) => {
        const current = latest.current.props;
        const currentSource = current.source;
        // receive dispatches synchronously; read activation before awaiting teardown.
        if (
          mode === "fullscreen" &&
          (!userActive.current ||
            latest.current.awaitingUser ||
            !latest.current.navigation.isFocused())
        ) {
          return current.displayMode ?? "inline";
        }
        if (currentSource.kind === "plugin-panel") {
          current.onPanelFullscreenChange?.(mode === "fullscreen");
          return mode;
        }
        if (mode === "fullscreen" && current.displayMode !== "fullscreen") {
          await documentHost.teardown();
          // A crash restart or reload during the wait already replaced this document.
          if (currentHost.current?.host !== documentHost) return "inline";
          // Approval arrival or navigation during the wait requires reloading inline.
          const navigation = latest.current.navigation;
          if (latest.current.awaitingUser || !navigation.isFocused()) {
            reopenDocument();
            return "inline";
          }
          setPresentedFullscreen(true);
          navigation.navigate("ThreadMcpApp", {
            environmentId: String(current.environmentId),
            threadId: String(currentSource.threadId),
            conversationThreadId: String(currentSource.conversationThreadId),
            itemId: String(currentSource.itemId),
            revision: currentSource.revision,
          });
          return "fullscreen";
        }
        if (mode === "inline" && current.displayMode === "fullscreen") {
          await documentHost.teardown();
          if (currentHost.current?.host === documentHost) current.onExitFullscreen?.();
          return "inline";
        }
        return current.displayMode ?? "inline";
      },
      downloadFile: async (files) => {
        const names = files.map((file) => file.name).join(", ");
        if (
          !(await confirm(
            m(msg`Save a file from ${{ server: app.server }}?`),
            names,
            m(msg({ context: "verb, confirm button" })`Save`),
            m,
          ))
        ) {
          throw new McpAppHostRefusal({ message: "Declined by the user." });
        }
        for (const file of files) {
          requireCurrentDocument();
          let bytes: Uint8Array | undefined;
          let mimeType = file.mimeType ?? "application/octet-stream";
          if (file._tag === "embedded") {
            bytes = file.bytes;
          } else {
            const { environmentId, input } = scope();
            const read = await latest.current.readResource({
              environmentId,
              input: { ...input, uri: file.uri },
            });
            if (read._tag !== "Success")
              throw commandFailure(read, latest.current.props.onNeedsAuth);
            const content = read.value.contents[0];
            bytes = mcpResourceBytes(content);
            const declared = (content as { readonly mimeType?: unknown } | undefined)?.mimeType;
            if (typeof declared === "string") mimeType = declared;
          }
          if (bytes === undefined)
            throw new McpAppHostRefusal({ message: `${file.name} has no contents.` });
          if (bytes.byteLength > MAX_DOWNLOAD_BYTES) {
            throw new McpAppHostRefusal({ message: `${file.name} is too large to save.` });
          }
          requireCurrentDocument();
          const shared = await shareGeneratedAttachment({
            bytes,
            attachment: { name: file.name, mimeType },
            signal: new AbortController().signal,
          });
          if (!shared)
            throw new McpAppHostRefusal({ message: "Sharing is not available on this device." });
        }
      },
      onRequestTeardown: () => {
        const current = latest.current.props;
        void documentHost.teardown().then(() => {
          if (currentHost.current?.host !== documentHost) return;
          if (current.source.kind === "plugin-panel") current.onClose?.();
          else if (current.displayMode === "fullscreen") current.onExitFullscreen?.();
          else setClosed(true);
        });
      },
      onSizeChanged: (size) => {
        if (
          latest.current.props.displayMode === "fullscreen" ||
          latest.current.props.source.kind === "plugin-panel"
        ) {
          return;
        }
        const nextHeight = mcpAppInlineHeight(size.height);
        if (nextHeight !== undefined) setHeight(nextHeight);
      },
    });
    setHost(documentHost);
    currentHost.current = { id: documentIdentity.id, host: documentHost };
    return () => {
      if (currentHost.current?.host === documentHost) currentHost.current = null;
      // An unmount cannot wait: the request goes out before the view does.
      void documentHost.teardown();
      documentHost.dispose();
      setHost((current) => (current === documentHost ? null : current));
    };
  });

  const webViewSource =
    appDocument === null
      ? null
      : {
          html: mcpAppRelayDocument(
            appDocument.uri,
            mcpAppAllowAttribute(app.permissions),
            documentIdentity.relaySecret,
            appDocument.proof,
          ),
        };

  // React Native draws the border inside the height, so a framed row adds it back.
  const framedHeight = app.prefersBorder === true ? height + 2 : height;

  if (presentedFullscreen) {
    return (
      <View
        style={{ height: framedHeight, marginBottom: ROW_BOTTOM_MARGIN }}
        className="items-center justify-center rounded-lg border border-border"
      >
        <Text className="text-sm text-foreground-muted">
          <T>
            The <Var>{app.server}</Var> app is open full screen
          </T>
        </Text>
      </View>
    );
  }

  if (closed) {
    return (
      <View
        style={{ height: framedHeight, marginBottom: ROW_BOTTOM_MARGIN }}
        className="items-center justify-center gap-2 rounded-lg border border-border"
      >
        <Text className="text-sm text-foreground-muted">
          <T>
            The <Var>{app.server}</Var> app was closed
          </T>
        </Text>
        <View className="items-center">
          <Button
            label={gt`Show app`}
            tone="secondary"
            onPress={() => {
              reopenDocument();
              setClosed(false);
            }}
          />
        </View>
      </View>
    );
  }

  const framed = app.prefersBorder === true && !fullscreen && !unsupported;
  return (
    <View
      style={fills ? { flex: 1 } : { height: framedHeight, marginBottom: ROW_BOTTOM_MARGIN }}
      className={framed ? "overflow-hidden rounded-lg border border-border" : undefined}
    >
      {unsupported ? (
        // Only a server that binds the app to its document gets a bridge; without one the app cannot run.
        <View className="flex-1 items-center justify-center rounded-lg border border-border px-4">
          <Text className="text-center text-sm text-foreground-muted">
            <T>
              The <Var>{app.server}</Var> app needs a newer <Var>{PRODUCT_NAME}</Var> server on this
              environment. Update the server to use it.
            </T>
          </Text>
        </View>
      ) : navigatedAway ? (
        <View className="flex-1 items-center justify-center">
          <Text className="text-sm text-foreground-muted">
            <T>
              The <Var>{app.server}</Var> app left its page and was stopped
            </T>
          </Text>
        </View>
      ) : webViewSource !== null && !crashed ? (
        <WebView<object>
          key={documentIdentity.id}
          ref={attachWebView}
          onContentProcessDidTerminate={restart}
          onRenderProcessGone={restart}
          source={webViewSource}
          accessibilityLabel={gt`${{ server: app.server }} app`}
          style={{ flex: 1, backgroundColor: "transparent" }}
          nestedScrollEnabled
          decelerationRate={webViewDecelerationRate}
          originWhitelist={["*"]}
          // Android misreports nested frames as top-level; rely on iframe sandboxing there and gate navigation elsewhere.
          onShouldStartLoadWithRequest={(request) =>
            Platform.OS === "android" ||
            request.isTopFrame === false ||
            request.url === "about:blank"
          }
          setSupportMultipleWindows={false}
          onLoadEnd={() => setLoaded(true)}
          onError={() => setCrashed(true)}
          onHttpError={() => setCrashed(true)}
          onMessage={(event: WebViewMessageEvent) => {
            let envelope: unknown;
            try {
              envelope = JSON.parse(event.nativeEvent.data);
            } catch {
              return;
            }
            if (!Predicate.isObject(envelope) || envelope.secret !== documentIdentity.relaySecret) {
              return;
            }
            const current = currentHost.current;
            if (current?.id !== documentIdentity.id) return;
            const documentHost = current.host;
            const message = envelope.message;
            if (
              Predicate.isObject(message) &&
              (message.t3 === "navigated" || message.t3 === "unlinked")
            ) {
              currentHost.current = null;
              documentHost.dispose();
              if (message.t3 === "navigated") setNavigatedAway(true);
              else setBridgeMissing(true);
              return;
            }
            userActive.current = envelope.active === true;
            documentHost.receive(message);
            userActive.current = false;
          }}
        />
      ) : asset._tag === "Failure" || crashed ? (
        <View className="flex-1 items-center justify-center">
          <Text className="text-sm text-foreground-muted">
            <T>
              Unable to load the <Var>{app.server}</Var> app
            </T>
          </Text>
        </View>
      ) : null}
      {webViewSource !== null && !loaded && !crashed && !navigatedAway && !unsupported ? (
        <View pointerEvents="none" className="absolute inset-0 items-center justify-center">
          <AppActivityIndicator />
        </View>
      ) : null}
    </View>
  );
}
