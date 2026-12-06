import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import {
  ConnectAuthCallbackError,
  receiveConnectAuthCallback as receiveCallback,
} from "../../app/ConnectAuthCallback.ts";
import * as ElectronShell from "../../electron/ElectronShell.ts";
import * as ElectronWindow from "../../electron/ElectronWindow.ts";
import * as DesktopIpc from "../DesktopIpc.ts";
import * as IpcChannels from "../channels.ts";

const Request = Schema.String.check(Schema.isMaxLength(16_384));

export const receiveConnectAuthCallback = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.RECEIVE_CONNECT_AUTH_CALLBACK_CHANNEL,
  payload: Request,
  result: Schema.String,
  handler: Effect.fn("desktop.ipc.connectAuth.receive")(function* (authorizationUrl) {
    const shell = yield* ElectronShell.ElectronShell;
    const windows = yield* ElectronWindow.ElectronWindow;
    const context = yield* Effect.context<ElectronShell.ElectronShell>();
    const runPromise = Effect.runPromiseWith(context);
    const callbackUrl = yield* Effect.tryPromise({
      try: (signal) =>
        receiveCallback(authorizationUrl, (url) => runPromise(shell.openExternal(url)), signal),
      catch: (cause) =>
        new ConnectAuthCallbackError({
          detail:
            cause instanceof Error
              ? cause.message
              : "Could not receive gmackonnect sign-in on this computer. Try again.",
        }),
    });
    const window = yield* windows.currentMainOrFirst;
    if (Option.isSome(window)) yield* windows.reveal(window.value);
    return callbackUrl;
  }),
});
