// Apart from DesktopSentry, whose Electron SDK import cannot load outside Electron, so modules
// that tests import can read and set this state.

let sendingAllowed: () => boolean = () => false;
let started: { readonly tracing: boolean } | undefined;

/** Installs the telemetry decision, which changes once the login shell's environment arrives. */
export const allowSendingWhen = (check: () => boolean): void => {
  sendingAllowed = check;
};

export const isSendingAllowed = (): boolean => sendingAllowed();

export const markStarted = (tracing: boolean): void => {
  started = { tracing };
};

export const isStarted = (): boolean => started !== undefined;

/** Main-process Effect spans go to Sentry only when a trace sample rate is set. */
export const isTracing = (): boolean => started?.tracing === true;
