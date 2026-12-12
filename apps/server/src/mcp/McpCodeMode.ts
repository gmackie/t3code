import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type { QuickJSContext, QuickJSHandle } from "quickjs-emscripten-core";

const MAX_CALLS = 16;
const MAX_BYTES = 256 * 1024;
const MAX_SOURCE_BYTES = 32 * 1024;

export class CodeModeError extends Schema.TaggedError<CodeModeError>()("CodeModeError", {
  message: Schema.String,
}) {}

const failure = (message: string) => new CodeModeError({ message });

// All promises live inside QuickJS. Only JSON strings cross the WASM boundary, never host
// objects or callbacks. The caller supplies the one capability the program has.
const driverSource = (code: string) => `((program) => {
  const queue = [];
  let deliver, result;
  const call = (name, args = {}) => new Promise((resolve) => {
    queue.push({ name, args, resolve });
  });
  program(call).then(
    value => { result = { done: true, value: value ?? null }; },
    error => { result = { error: String(error).slice(0, 500) }; },
  );
  return (answer) => {
    if (deliver) {
      deliver(JSON.parse(answer));
      deliver = undefined;
      return "";
    }
    if (result) return JSON.stringify(result);
    const next = queue.shift();
    if (!next) return "";
    deliver = next.resolve;
    return JSON.stringify({ name: next.name, args: next.args });
  };
})(async (call) => {
${code}
})`;

const request = Schema.Struct({
  name: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(256)),
  args: Schema.Record(Schema.String, Schema.Unknown),
});
const decode = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Union([
      request,
      Schema.Struct({ done: Schema.Literal(true), value: Schema.Unknown }),
      Schema.Struct({ error: Schema.String }),
    ]),
  ),
);

const isCodeModeError = Schema.is(CodeModeError);
const withVm = <A>(operation: () => A) =>
  Effect.try({
    try: operation,
    catch: (cause) =>
      isCodeModeError(cause)
        ? cause
        : failure(
            "Code Mode could not run the program. Check the JavaScript syntax and execution limits.",
          ),
  });

const step = (vm: QuickJSContext, driver: QuickJSHandle, answer?: string) => {
  using input = vm.newString(answer ?? "");
  using output = vm.unwrapResult(vm.callFunction(driver, vm.undefined, input));
  if (vm.typeof(output) !== "string") throw failure("Invalid Code Mode response.");
  const text = vm.getString(output);
  if (Buffer.byteLength(text) > MAX_BYTES) throw failure("Code Mode output exceeds 256 KiB.");
  return text;
};

const createContext = async () => {
  const { newQuickJSWASMModuleFromVariant } = await import("quickjs-emscripten-core");
  const module = await newQuickJSWASMModuleFromVariant(
    import("@jitl/quickjs-singlefile-cjs-release-sync"),
  );
  const vm = module.newContext();
  vm.runtime.setMemoryLimit(16 * 1024 * 1024);
  vm.runtime.setMaxStackSize(512 * 1024);
  // The interpreter checks every few thousand instructions, independently of host tool latency.
  let budget = 2_000;
  vm.runtime.setInterruptHandler(() => --budget <= 0);
  return vm;
};

export const executeCode = Effect.fn("McpCodeMode.execute")(function* <E, R>(
  code: string,
  invoke: (name: string, args: Record<string, unknown>) => Effect.Effect<unknown, E, R>,
) {
  if (Buffer.byteLength(code) > MAX_SOURCE_BYTES)
    return yield* failure("Code Mode source exceeds 32 KiB.");
  const vm = yield* Effect.tryPromise({
    try: createContext,
    catch: () => failure("Code Mode runtime unavailable."),
  });
  try {
    const driver = yield* withVm(() =>
      vm.unwrapResult(vm.evalCode(driverSource(code), "portal.js", { type: "global" })),
    );
    try {
      for (let calls = 0; ; calls++) {
        const next = yield* withVm(() => {
          vm.unwrapResult(vm.runtime.executePendingJobs(1024));
          const text = step(vm, driver);
          if (!text)
            throw failure(
              "Unresolved promise or too many microtasks. Await a call() or return a JSON value.",
            );
          return decode(text);
        });
        if ("error" in next) return yield* failure(next.error);
        if ("done" in next) return next.value;
        if (calls >= MAX_CALLS) return yield* failure("Code Mode allows up to 16 calls.");
        const result = yield* invoke(next.name, next.args);
        yield* withVm(() => {
          const answer = JSON.stringify(result ?? null);
          if (Buffer.byteLength(answer) > MAX_BYTES)
            throw failure("Tool result exceeds 256 KiB. Use tool_call for large results.");
          step(vm, driver, answer);
        });
      }
    } finally {
      driver.dispose();
    }
  } finally {
    vm.dispose();
  }
});
