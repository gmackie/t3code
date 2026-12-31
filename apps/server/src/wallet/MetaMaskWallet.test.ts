// oxlint-disable effecttsgo/node-builtin-import -- Native fixtures exercise the Node/Playwright adapter boundary.
import * as NodeFSP from "node:fs/promises";
import * as NodeVM from "node:vm";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import type { BrowserContext, Page } from "playwright-core";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import {
  type MetaMaskConfiguration,
  type MetaMaskRequestInput,
  MetaMaskApproval,
} from "@t3tools/contracts/metamask";
import { MetaMaskWallet } from "./MetaMaskWallet.ts";

const fixtures = vi.hoisted(() => ({
  configuration: undefined as MetaMaskConfiguration | undefined,
  approvals: [] as Array<MetaMaskApproval>,
  confirmation: vi.fn(async () => true),
  editFees: vi.fn(async (_page: Page, _input: unknown, beforeSave: () => Promise<void>) => {
    await beforeSave();
  }),
}));
vi.mock("./configuration.ts", () => ({
  readWalletConfiguration: async () => fixtures.configuration,
}));
vi.mock("./MetaMaskBridge.ts", async (original) => ({
  ...(await original<typeof import("./MetaMaskBridge.ts")>()),
  readMetaMaskState: async () => ({ isUnlocked: true, pendingApprovals: {} }),
  decodeMetaMaskApprovals: () => ({ unlocked: true, approvals: fixtures.approvals }),
  confirmMetaMaskApproval: () => fixtures.confirmation(),
  editMetaMaskFees: (...args: Parameters<typeof fixtures.editFees>) => fixtures.editFees(...args),
}));
const directories: string[] = [];
afterEach(async () => {
  for (const directory of directories.splice(0))
    await NodeFSP.rm(directory, { recursive: true, force: true });
  fixtures.approvals = [];
  fixtures.editFees.mockClear();
});

async function setup() {
  const directory = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-wallet-test-"));
  directories.push(directory);
  const account = "0x1111111111111111111111111111111111111111";
  const to = "0x2222222222222222222222222222222222222222";
  fixtures.configuration = {
    chromiumExecutable: "/chrome",
    extensionDirectory: "/metamask",
    extensionId: "a".repeat(32),
    extensionVersion: "13.5.0",
    grants: [
      {
        threadId: "thread-a",
        origin: "https://attest.gmac.io",
        account,
        chainId: "0x1",
        methods: ["eth_sendTransaction"],
        expiresAt: "2099-01-01T00:00:00Z",
        maxValueWei: "0xa",
        maxGasFeeWei: "0x5208",
        recipients: [to],
        allowContractCalls: false,
      },
    ],
  };
  const completion = Promise.withResolvers<unknown>();
  const confirmation = fixtures.confirmation;
  confirmation.mockClear();
  let extensionUrl = "";
  const extension = {
    goto: vi.fn(async (url: string) => {
      extensionUrl = url;
    }),
    on: vi.fn(),
    url: () => extensionUrl,
    isClosed: () => false,
    getByTestId: () => ({ waitFor: vi.fn(async () => undefined) }),
    evaluate: confirmation,
  };
  const rpc = vi.fn((expression: string) =>
    expression.includes("eth_chainId") ? Promise.resolve("0x1") : completion.promise,
  );
  const website = {
    url: vi.fn(() => "https://attest.gmac.io/"),
    goto: vi.fn(async () => undefined),
    isClosed: () => false,
    waitForFunction: vi.fn(async () => undefined),
    evaluate: rpc,
  };
  const context = {
    on: vi.fn((_event: string, _listener: (page: Page) => void) => undefined),
    pages: vi.fn((): Page[] => []),
    serviceWorkers: () => [{ url: () => `chrome-extension://${"a".repeat(32)}/background.js` }],
    newPage: vi.fn().mockResolvedValueOnce(extension).mockResolvedValue(website),
    once: vi.fn(),
    close: vi.fn(async () => undefined),
  };
  const options = {
    configurationPath: "/test/config.json",
    journalDirectory: directory,
    context: async () => context as unknown as BrowserContext,
    showPage: vi.fn(async (_thread: string, _page: Page) => "tab-a"),
  };
  const wallet = new MetaMaskWallet(options);
  const input: MetaMaskRequestInput = {
    clientRequestId: "request-a",
    origin: "https://attest.gmac.io",
    method: "eth_sendTransaction",
    account,
    chainId: "0x1",
    transaction: {
      to,
      value: "0xa",
      gas: "0x5208",
      maxFeePerGas: "0x1",
      maxPriorityFeePerGas: "0x1",
    },
  };
  return { wallet, options, input, rpc, completion, confirmation, website, extension, context };
}

describe("MetaMask request lifecycle", () => {
  it("refuses dispatch after the website navigates to another origin", async () => {
    const { wallet, input, rpc, website } = await setup();
    await wallet.open("thread-a");
    website.url.mockReturnValue("https://other.example/");
    await expect(wallet.request("thread-a", input)).rejects.toThrow("navigated away");
    expect(rpc).not.toHaveBeenCalled();
    await wallet.close("thread-a");
  });
  it("dispatches concurrent retries once and refuses reuse with different intent", async () => {
    const { wallet, input, rpc, completion } = await setup();
    const outcomes = await Promise.all([
      wallet.request("thread-a", input),
      wallet.request("thread-a", input),
    ]);
    expect(outcomes.map((result) => result.status)).toEqual(["pending", "pending"]);
    expect(rpc).toHaveBeenCalledTimes(2); // chain read plus one submission
    await expect(
      wallet.request("thread-a", {
        ...input,
        transaction: { ...input.transaction!, value: "0x1" },
      }),
    ).rejects.toThrow("different wallet request");
    completion.resolve("0xtransaction");
    await wallet.close("thread-a");
  });
  it("preserves RPC failure code and message without serializing error data", async () => {
    const { wallet, input, rpc } = await setup();
    rpc.mockImplementation((expression: string) =>
      expression.includes("eth_chainId")
        ? Promise.resolve("0x1")
        : NodeVM.runInNewContext(expression, {
            location: { origin: input.origin },
            window: {
              ethereum: {
                isMetaMask: true,
                request: async () => {
                  throw {
                    code: -32002,
                    message: "Request already pending",
                    data: "private-error-data",
                  };
                },
              },
            },
          }).catch((cause: unknown) => {
            throw new Error(
              typeof cause === "object" && cause !== null && "message" in cause
                ? String(cause.message)
                : "Object",
            );
          }),
    );
    await wallet.request("thread-a", input);
    await wallet.close("thread-a");
    const result = await wallet.result("thread-a", input.clientRequestId);
    expect(result).toMatchObject({ status: "failed" });
    expect(result.error).toContain("-32002");
    expect(result.error).toContain("Request already pending");
    expect(result.error).not.toContain("private-error-data");
  });
  it("never resends an unfinished request after a server restart", async () => {
    const { wallet, options, input, rpc, completion } = await setup();
    await wallet.request("thread-a", input);
    const restarted = new MetaMaskWallet(options);
    expect((await restarted.result("thread-a", input.clientRequestId)).status).toBe("unknown");
    await expect(restarted.request("thread-a", input)).resolves.toMatchObject({
      status: "unknown",
    });
    expect(rpc).toHaveBeenCalledTimes(2);
    completion.resolve("0xtransaction");
    await wallet.close("thread-a");
  });
  it("cannot read another thread's request journal", async () => {
    const { wallet, input, completion } = await setup();
    await wallet.request("thread-a", input);
    await expect(wallet.result("thread-b", input.clientRequestId)).rejects.toThrow(
      "No wallet request",
    );
    completion.resolve("0xtransaction");
    await wallet.close("thread-a");
  });
  it("submits an unchanged confirmation covered by a current grant", async () => {
    const { wallet, input, confirmation } = await setup();
    fixtures.approvals = [
      {
        id: "approval-a",
        origin: input.origin,
        method: "eth_sendTransaction",
        account: input.account,
        chainId: input.chainId,
        transaction: input.transaction!,
      },
    ];
    const [pending] = (await wallet.pending("thread-a")).approvals;
    if (!pending) throw new Error("Missing fixture");
    await expect(
      wallet.approve("thread-a", pending.id, pending.fingerprint),
    ).resolves.toMatchObject({ status: "submitted" });
    expect(confirmation).toHaveBeenCalledTimes(1);
  });
  it("refuses a confirmation whose intent changes while its UI opens", async () => {
    const { wallet, input, confirmation, extension } = await setup();
    fixtures.approvals = [
      {
        id: "approval-a",
        origin: input.origin,
        method: "eth_sendTransaction",
        account: input.account,
        chainId: input.chainId,
        transaction: input.transaction!,
      },
    ];
    const [pending] = (await wallet.pending("thread-a")).approvals;
    if (!pending) throw new Error("Missing fixture");
    extension.goto.mockImplementation(async () => {
      fixtures.approvals = fixtures.approvals.map((approval) => ({
        ...approval,
        transaction: { ...approval.transaction!, value: "0x1" },
      }));
    });
    await expect(wallet.approve("thread-a", pending.id, pending.fingerprint)).rejects.toThrow(
      "confirmation changed",
    );
    expect(confirmation).not.toHaveBeenCalled();
  });
  it("binds first-time chain approvals to the full permission snapshot and latest grant", async () => {
    for (const mutation of ["none", "permission", "grant"] as const) {
      const { wallet, input, confirmation, extension } = await setup();
      if (!fixtures.configuration) throw new Error("Missing configuration");
      fixtures.configuration = {
        ...fixtures.configuration,
        grants: [
          {
            ...fixtures.configuration.grants[0]!,
            chainId: "0xaa36a7",
            methods: ["wallet_switchEthereumChain"],
          },
        ],
      };
      fixtures.approvals = [
        {
          id: "approval-chain",
          origin: input.origin,
          method: "wallet_switchEthereumChain",
          account: input.account,
          chainId: "0xaa36a7",
          chainPermission: { fingerprint: "a".repeat(64), chainIds: ["0x1", "0xaa36a7"] },
        },
      ];
      const [pending] = (await wallet.pending("thread-a")).approvals;
      if (!pending) throw new Error("Missing approval");
      extension.goto.mockImplementation(async () => {
        if (mutation === "permission")
          fixtures.approvals[0] = {
            ...fixtures.approvals[0]!,
            chainPermission: { fingerprint: "b".repeat(64), chainIds: ["0x1", "0xaa36a7"] },
          };
        if (mutation === "grant")
          fixtures.configuration = { ...fixtures.configuration!, grants: [] };
      });
      const result = wallet.approve("thread-a", pending.id, pending.fingerprint);
      if (mutation === "none") await expect(result).resolves.toMatchObject({ status: "submitted" });
      else
        await expect(result).rejects.toThrow(
          mutation === "permission" ? "confirmation changed" : "No current wallet grant",
        );
      expect(confirmation).toHaveBeenCalledTimes(mutation === "none" ? 1 : 0);
      await wallet.close("thread-a");
    }
  });
  it("rereads revoked grants before clicking a pending confirmation", async () => {
    const { wallet, input, confirmation } = await setup();
    fixtures.approvals = [
      {
        id: "approval-a",
        origin: input.origin,
        method: "eth_sendTransaction",
        account: input.account,
        chainId: input.chainId,
        transaction: input.transaction!,
      },
    ];
    const [pending] = (await wallet.pending("thread-a")).approvals;
    if (!pending || !fixtures.configuration) throw new Error("Missing fixture");
    fixtures.configuration = { ...fixtures.configuration, grants: [] };
    await expect(wallet.approve("thread-a", pending.id, pending.fingerprint)).rejects.toThrow(
      "No current wallet grant",
    );
    expect(confirmation).not.toHaveBeenCalled();
  });
});

describe("MetaMask extension home lifecycle", () => {
  it("reuses the existing home and closes startup duplicates", async () => {
    const { wallet, context, extension } = await setup();
    const homeUrl = `chrome-extension://${"a".repeat(32)}/home.html`;
    await extension.goto(homeUrl);
    const duplicate = { url: () => homeUrl, on: vi.fn(), close: vi.fn(async () => undefined) };
    context.pages.mockReturnValue([extension, duplicate] as unknown as Page[]);
    await wallet.pending("thread-a");
    expect(context.newPage).not.toHaveBeenCalled();
    expect(duplicate.close).toHaveBeenCalled();
  });

  it("closes late duplicate home pages while preserving notification windows", async () => {
    const { wallet, context } = await setup();
    await wallet.pending("thread-a");
    const watch = context.on.mock.calls.find(([event]) => event === "page")?.[1] as unknown as (
      page: Page,
    ) => void;
    let url = "about:blank";
    const duplicate = {
      url: () => url,
      on: vi.fn((_event: string, _listener: () => void) => undefined),
      close: vi.fn(async () => undefined),
    };
    watch(duplicate as unknown as Page);
    expect(duplicate.close).not.toHaveBeenCalled();
    url = `chrome-extension://${"a".repeat(32)}/notification.html`;
    const navigate = duplicate.on.mock.calls[0]?.[1] as unknown as () => void;
    navigate();
    expect(duplicate.close).not.toHaveBeenCalled();
    url = `chrome-extension://${"a".repeat(32)}/home.html`;
    navigate();
    expect(duplicate.close).toHaveBeenCalledTimes(1);
  });
});

describe("MetaMask connected wallet status", () => {
  it("reads connected public accounts and balances with no signing grants or access prompts", async () => {
    const { wallet, rpc, input } = await setup();
    fixtures.configuration = { ...fixtures.configuration!, grants: [] };
    await wallet.open("thread-a");
    const request = vi.fn(async ({ method }: { method: string }) => {
      if (method === "eth_chainId") return "0xaa36a7";
      if (method === "eth_accounts") return [input.account];
      if (method === "eth_getBalance") return "0x123";
      throw new Error("Unexpected RPC method");
    });
    rpc.mockImplementation((expression) =>
      new Function("window", "location", `return ${expression}`)(
        { ethereum: { isMetaMask: true, request } },
        { origin: input.origin },
      ),
    );
    await expect(wallet.status("thread-a")).resolves.toEqual({
      origin: input.origin,
      unlocked: true,
      chainId: "0xaa36a7",
      accounts: [{ address: input.account, balanceWei: "0x123" }],
    });
    expect(request.mock.calls.map(([call]) => call.method)).toEqual([
      "eth_chainId",
      "eth_accounts",
      "eth_getBalance",
      "eth_chainId",
      "eth_accounts",
    ]);
  });

  it("does not request account access when the site is disconnected", async () => {
    const { wallet, rpc } = await setup();
    await wallet.open("thread-a");
    const request = vi.fn(async ({ method }: { method: string }) => {
      if (method === "eth_chainId") return "0xaa36a7";
      if (method === "eth_accounts") return [];
      throw new Error("Unexpected RPC method");
    });
    rpc.mockImplementation((expression) =>
      new Function("window", "location", `return ${expression}`)(
        { ethereum: { isMetaMask: true, request } },
        { origin: "https://attest.gmac.io" },
      ),
    );
    expect((await wallet.status("thread-a")).accounts).toEqual([]);
    expect(request).toHaveBeenCalledTimes(4);
  });

  it("rejects a changed network instead of mislabeling balances", async () => {
    const { wallet, rpc } = await setup();
    await wallet.open("thread-a");
    let reads = 0;
    const request = async ({ method }: { method: string }) =>
      method === "eth_chainId" ? (++reads === 1 ? "0xaa36a7" : "0x1") : [];
    rpc.mockImplementation((expression) =>
      new Function("window", "location", `return ${expression}`)(
        { ethereum: { isMetaMask: true, request } },
        { origin: "https://attest.gmac.io" },
      ),
    );
    await expect(wallet.status("thread-a")).rejects.toThrow("Wallet changed");
  });

  it("rejects another thread, ungranted origins, and navigated sites before RPC", async () => {
    const { wallet, rpc, website } = await setup();
    await wallet.open("thread-a");
    await expect(wallet.status("thread-b")).rejects.toThrow("another thread");
    await expect(wallet.status("thread-a", "https://other.example")).rejects.toThrow(
      "allowed website",
    );
    website.url.mockReturnValue("https://other.example/");
    await expect(wallet.status("thread-a")).rejects.toThrow("navigated away");
    expect(rpc).not.toHaveBeenCalled();
  });
});

describe("MetaMask network request lifecycle", () => {
  it("dispatches a permitted switch from another chain only for a connected account", async () => {
    const { wallet, input, rpc, completion } = await setup();
    const switchInput = {
      clientRequestId: input.clientRequestId,
      account: input.account,
      origin: input.origin,
      method: "wallet_switchEthereumChain" as const,
      chainId: "0xaa36a7",
    };
    fixtures.configuration = {
      ...fixtures.configuration!,
      grants: [
        {
          ...fixtures.configuration!.grants[0]!,
          chainId: switchInput.chainId,
          methods: [switchInput.method],
        },
      ],
    };
    rpc.mockImplementation((expression) => {
      if (expression.includes("eth_chainId")) return Promise.resolve("0x1");
      if (expression.includes("eth_accounts")) return Promise.resolve([input.account]);
      return completion.promise;
    });
    expect((await wallet.request("thread-a", switchInput)).status).toBe("pending");
    expect(rpc).toHaveBeenCalledTimes(3);
    completion.resolve(null);
    await wallet.close("thread-a");
  });

  it("refuses network changes if the granted account is disconnected", async () => {
    const { wallet, input, rpc } = await setup();
    const switchInput = {
      clientRequestId: input.clientRequestId,
      account: input.account,
      origin: input.origin,
      method: "wallet_switchEthereumChain" as const,
      chainId: "0xaa36a7",
    };
    fixtures.configuration = {
      ...fixtures.configuration!,
      grants: [
        {
          ...fixtures.configuration!.grants[0]!,
          chainId: switchInput.chainId,
          methods: [switchInput.method],
        },
      ],
    };
    rpc.mockImplementation((expression) =>
      Promise.resolve(expression.includes("eth_chainId") ? "0x1" : []),
    );
    await expect(wallet.request("thread-a", switchInput)).rejects.toThrow("not connected");
    expect(rpc).toHaveBeenCalledTimes(2);
  });
});

describe("pending fee editing", () => {
  it("checks the fingerprint and proposed fee cap without confirming", async () => {
    const { wallet, input, confirmation } = await setup();
    fixtures.approvals = [{ ...input, id: "tx", method: "eth_sendTransaction" }];
    const before = (await wallet.pending("thread-a")).approvals[0]!;
    const update = {
      approvalId: "tx",
      fingerprint: before.fingerprint,
      gas: "0x5208",
      maxFeePerGas: "0x1",
      maxPriorityFeePerGas: "0x1",
    };
    await expect(
      wallet.updateFees("thread-a", { ...update, fingerprint: "stale" }),
    ).rejects.toThrow("changed");
    await expect(wallet.updateFees("thread-a", { ...update, maxFeePerGas: "0x2" })).rejects.toThrow(
      "maximum gas fee",
    );
    expect(fixtures.editFees).not.toHaveBeenCalled();
    await wallet.updateFees("thread-a", update);
    expect(fixtures.editFees).toHaveBeenCalledOnce();
    expect(confirmation).not.toHaveBeenCalled();
    await wallet.close("thread-a");
  });
  it("rereads grants before saving edited fees", async () => {
    const { wallet, input } = await setup();
    fixtures.approvals = [{ ...input, id: "tx", method: "eth_sendTransaction" }];
    const before = (await wallet.pending("thread-a")).approvals[0]!;
    fixtures.editFees.mockImplementationOnce(async (_page, _input, beforeSave) => {
      fixtures.configuration = { ...fixtures.configuration!, grants: [] };
      await beforeSave();
    });
    await expect(
      wallet.updateFees("thread-a", {
        approvalId: "tx",
        fingerprint: before.fingerprint,
        gas: "0x5208",
        maxFeePerGas: "0x1",
        maxPriorityFeePerGas: "0x1",
      }),
    ).rejects.toThrow("No current wallet grant");
    await wallet.close("thread-a");
  });
});
