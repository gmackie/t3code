import * as NodeModule from "node:module";

import { RelayEnrollmentError } from "@t3tools/contracts/relayEnrollment";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";

import * as ProcessRunner from "../processRunner.ts";

const SERVICE = "T3 Code relay machine key";
// Unlocking a store can wait on a person at the machine's own screen.
const TIMEOUT = "1 minute";

/** The operating system's credential store. It has no file fallback: without one there is no key. */
export class MachineKeyStore extends Context.Service<
  MachineKeyStore,
  {
    readonly get: (
      kid: string,
    ) => Effect.Effect<Option.Option<Redacted.Redacted<string>>, RelayEnrollmentError>;
    readonly set: (
      kid: string,
      key: Redacted.Redacted<string>,
    ) => Effect.Effect<void, RelayEnrollmentError>;
    readonly remove: (kid: string) => Effect.Effect<void, RelayEnrollmentError>;
  }
>()("t3/relayEnrollment/MachineKeyStore") {}

const unavailable = () => new RelayEnrollmentError({ reason: "storage" });

// The binding stays external; single-executables resolve packages on disk only through require.
const requireForKeyring = NodeModule.createRequire(import.meta.url);

const makeNative = Effect.sync(() => {
  const entry = <A>(
    kid: string,
    use: (entry: InstanceType<typeof import("@napi-rs/keyring").AsyncEntry>) => Promise<A>,
  ) =>
    Effect.tryPromise({
      // Loaded on first use: the binding is native and most servers never enroll.
      try: async () => {
        const { AsyncEntry } = requireForKeyring(
          "@napi-rs/keyring",
        ) as typeof import("@napi-rs/keyring");
        return use(new AsyncEntry(SERVICE, kid));
      },
      catch: unavailable,
    }).pipe(Effect.timeoutOrElse({ duration: TIMEOUT, orElse: () => Effect.fail(unavailable()) }));
  return MachineKeyStore.of({
    get: Effect.fn("MachineKeyStore.get")((kid) =>
      entry(kid, (item) => item.getPassword()).pipe(
        Effect.map((value) => (value ? Option.some(Redacted.make(value)) : Option.none())),
      ),
    ),
    set: Effect.fn("MachineKeyStore.set")((kid, key) =>
      entry(kid, (item) => item.setPassword(Redacted.value(key))),
    ),
    remove: Effect.fn("MachineKeyStore.remove")((kid) =>
      entry(kid, (item) => item.deleteCredential()).pipe(Effect.asVoid),
    ),
  });
});

// `@napi-rs/keyring` falls back to the kernel keyring on Linux, which a reboot empties. The machine
// could then never revoke itself, so Linux talks to Secret Service alone.
const makeSecretService = Effect.gen(function* () {
  const runner = yield* ProcessRunner.ProcessRunner;
  const run = (args: ReadonlyArray<string>, kid: string, stdin?: string) =>
    runner
      .run({
        command: "secret-tool",
        args: [...args, "service", SERVICE, "kid", kid],
        timeout: TIMEOUT,
        ...(stdin === undefined ? {} : { stdin }),
      })
      .pipe(Effect.mapError(unavailable));
  return MachineKeyStore.of({
    get: Effect.fn("MachineKeyStore.get")(function* (kid) {
      const { code, stdout, stderr } = yield* run(["lookup"], kid);
      if (code === 0 && stdout !== "") return Option.some(Redacted.make(stdout));
      // It exits 1 for a missing item too, but explains itself only when the store failed.
      if (stderr.trim() !== "") return yield* unavailable();
      return Option.none();
    }),
    set: Effect.fn("MachineKeyStore.set")(function* (kid, key) {
      const { code } = yield* run(["store", "--label", SERVICE], kid, Redacted.value(key));
      if (code !== 0) return yield* unavailable();
    }),
    remove: Effect.fn("MachineKeyStore.remove")(function* (kid) {
      const { stderr } = yield* run(["clear"], kid);
      if (stderr.trim() !== "") return yield* unavailable();
    }),
  });
});

export const layer = Layer.effect(
  MachineKeyStore,
  Effect.gen(function* () {
    const platform = yield* HostProcess.Platform;
    if (platform === "linux") return yield* makeSecretService;
    if (platform === "darwin" || platform === "win32") return yield* makeNative;
    const fail = () => Effect.fail(unavailable());
    return MachineKeyStore.of({ get: fail, set: fail, remove: fail });
  }),
);
