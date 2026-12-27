import { DurableObject } from "cloudflare:workers";
import * as SqliteClient from "@effect/sql-sqlite-do/SqliteClient";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  HistoryMirrorBatch,
  HistoryMirrorRead,
  HistoryMirrorRecord,
} from "@t3tools/contracts/historyMirror";
import {
  importHistoryMirrorKey,
  sealHistoryMirrorContent,
} from "@t3tools/shared/historyMirrorCrypto";
import {
  historyBlobId,
  historyDevice,
  historyKey,
  historyPolicy,
} from "@t3tools/shared/historyMirrorDevice";
import * as Clock from "effect/Clock";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import { createHistoryReader } from "../../../packages/client-runtime/src/relay/historyReader.ts";
import * as Store from "../src/historyMirror/HistoryMirrorStore.ts";

const environmentId = EnvironmentId.make("history-fixture");
const threadId = ThreadId.make("thread-1");
const audience = { environmentId, owner: "owner", hostKey: "synthetic-public-key" };
const random = () => crypto.getRandomValues(new Uint8Array(32));

export class MirrorFixture extends DurableObject {
  private readonly layer = SqliteClient.layer({ storage: this.ctx.storage });
  // KV is the local object-store equivalent. Run separately against an approved R2 fixture.
  private gets = 0;
  private puts = 0;
  stats() {
    return { gets: this.gets, puts: this.puts };
  }
  private readonly archive = {
    get: (id: string) =>
      Effect.promise(async () => {
        this.gets++;
        return (await this.ctx.storage.get<string>(id)) ?? null;
      }),
    put: (id: string, data: string) =>
      Effect.promise(() => {
        this.puts++;
        return this.ctx.storage.put(id, data);
      }),
    remove: (ids: string[]) =>
      Effect.promise(() => this.ctx.storage.delete(ids)).pipe(Effect.asVoid),
  };
  migrate() {
    return Effect.runPromise(
      Store.migrate.pipe(Effect.andThen(Store.state), Effect.provide(this.layer)),
    );
  }
  compact() {
    return Effect.runPromise(Store.compact(this.archive).pipe(Effect.provide(this.layer)));
  }
  cleanup() {
    return Effect.runPromise(Store.cleanup(this.archive).pipe(Effect.provide(this.layer)));
  }
  publish(batch: HistoryMirrorBatch) {
    return Effect.runPromise(Store.publish(batch, this.archive).pipe(Effect.provide(this.layer)));
  }
  read(request: HistoryMirrorRead) {
    return Effect.runPromise(
      Store.read(environmentId, audience.owner, request, this.archive).pipe(
        Effect.provide(this.layer),
      ),
    );
  }
  clear() {
    return Effect.runPromise(
      Store.clear.pipe(Effect.andThen(Store.cleanup(this.archive)), Effect.provide(this.layer)),
    );
  }
}

export default {
  async test(
    _controller: unknown,
    env: { PHASE: string; MIRROR: DurableObjectNamespace<MirrorFixture> },
  ) {
    const mirror = env.MIRROR.getByName("synthetic");
    const initial = await mirror.migrate();
    const first = new Uint8Array(32).fill(1);
    const second = new Uint8Array(32).fill(2);
    const root = new Uint8Array(32).fill(3);
    const devices = [first, second].map((seed) => historyDevice(seed, audience).device);
    const configure = historyPolicy(root, audience, devices, []);
    const epoch = initial.access?.epoch ?? configure.epoch;
    const base = {
      version: 1 as const,
      environmentId,
      throughSequence: 0,
      backfill: null,
      records: [],
    };
    if (env.PHASE === "publish") await mirror.publish({ ...base, configure });
    const key = historyKey(root, audience, epoch);
    const aes = await importHistoryMirrorKey(key);
    const metadata = {
      kind: "turn-item" as const,
      id: "item-1",
      threadId,
      revision: 1,
      ordinal: 1,
      epoch,
    };
    const output = JSON.stringify({ output: "synthetic-test-output" });
    const id = historyBlobId(key, metadata, output);
    const item: HistoryMirrorRecord = {
      ...metadata,
      blob: { id, status: "pending" },
      sealed: await sealHistoryMirrorContent(
        aes,
        environmentId,
        metadata,
        JSON.stringify({ command: "build" }),
      ),
    };
    const msg = { ...metadata, id: "message-1", kind: "message" as const };
    const page = {
      ...base,
      epoch,
      throughSequence: 1,
      records: [
        item,
        {
          ...msg,
          sealed: await sealHistoryMirrorContent(
            aes,
            environmentId,
            msg,
            JSON.stringify({ text: "synthetic-message" }),
          ),
        },
      ],
    };
    const reader = (seed: Uint8Array) =>
      createHistoryReader({
        audience,
        loadSeed: async () => seed,
        random,
        now: () => Effect.runSync(Clock.currentTimeMillis),
        send: (request) => mirror.read(request),
      });
    if (env.PHASE === "verify") {
      if (!initial.cleanup || initial.bytes !== 0)
        throw new Error("No pending cleanup after process restart.");
      const retained = reader(second);
      await retained.load(threadId);
      if (retained.snapshot().status === "denied" || retained.snapshot().rows.length !== 0)
        throw new Error("Deleted history returned after restart.");
      await mirror.cleanup();
      if ((await mirror.migrate()).cleanup) throw new Error("Cleanup did not finish.");
      await mirror.clear();
      await retained.load(threadId);
      if (retained.snapshot().status !== "denied")
        throw new Error("Unlinked reader still has access.");
      return;
    }
    const interrupted = env.PHASE === "publish" ? await mirror.publish(page) : initial;
    if (interrupted.pending?.length !== 1) throw new Error("Expected one pending object.");
    if (env.PHASE === "publish") {
      const partial = reader(second);
      await partial.load(threadId);
      if (!partial.snapshot().rows.some((r) => r.record.blob?.status === "pending"))
        throw new Error("Incomplete publication hidden.");
      return;
    }
    const batch = {
      ...base,
      epoch,
      output: {
        id,
        sealed: await sealHistoryMirrorContent(aes, environmentId, item, output, true),
      },
    };
    const stored = await mirror.publish(batch);
    if (!stored.bytes || (await mirror.publish(batch)).bytes !== stored.bytes)
      throw new Error("Duplicate storage charge.");
    for (const count of [1, 8, 32]) {
      const clients = Array.from({ length: count }, () => reader(second));
      for (const phase of ["cold", "warm"]) {
        const elapsed = await Promise.all(
          clients.map(async (client) => {
            const start = performance.now();
            await client.load(threadId);
            const rows = client.snapshot().rows;
            const row = rows.find((entry) => entry.record.id === item.id);
            if (!row || !rows.some((entry) => entry.text === "synthetic-message"))
              throw new Error("Missing saved rows.");
            await client.load(threadId, row);
            if (!client.snapshot().rows.some((entry) => entry.expanded === "synthetic-test-output"))
              throw new Error("Missing saved output.");
            return performance.now() - start;
          }),
        );
        elapsed.sort((a, b) => a - b);
        await Effect.runPromise(
          Console.log(
            JSON.stringify({
              count,
              phase,
              p50: elapsed[Math.ceil(count * 0.5) - 1],
              p95: elapsed[Math.ceil(count * 0.95) - 1],
              bytes: stored.bytes,
              objects: await mirror.stats(),
            }),
          ),
        );
      }
    }
    const other = reader(random());
    await other.load(threadId);
    if (other.snapshot().status !== "denied") throw new Error("Unauthorized reader accepted.");
    const linkReader = reader(second);
    await linkReader.openLink(async () => "t3-thread://v2/history-fixture/thread-1");
    if (linkReader.snapshot().rows.length !== 2)
      throw new Error("Failed to open the saved thread link.");
    await linkReader.openLink(async () => "t3-thread://v2/another-server/thread-1");
    if (linkReader.snapshot().status !== "link-error") throw new Error("Incorrect link audience.");
    const revoked = reader(first);
    await revoked.load(threadId);
    const rotated = historyPolicy(root, audience, [devices[1]!], [epoch]);
    await mirror.publish({ ...base, epoch, configure: rotated });
    await revoked.load(threadId);
    if (revoked.snapshot().status !== "denied" || revoked.snapshot().rows.length)
      throw new Error("Revoked reader retained cache.");
    const retained = reader(second);
    await retained.load(threadId);
    if (retained.snapshot().rows.length !== 2) throw new Error("Retained reader lost history.");
    const extra = await Promise.all(
      Array.from({ length: 205 }, async (_, i) => {
        const identity = { ...msg, id: "other-" + i, epoch: rotated.epoch, ordinal: i + 2 };
        return {
          ...identity,
          sealed: await sealHistoryMirrorContent(
            await importHistoryMirrorKey(historyKey(root, audience, rotated.epoch)),
            environmentId,
            identity,
            JSON.stringify({ text: "older-" + i }),
          ),
        };
      }),
    );
    await mirror.publish({ ...base, epoch: rotated.epoch, throughSequence: 1, records: extra });
    await mirror.compact();
    const archived = reader(second);
    await archived.load(threadId);
    if (!archived.snapshot().hasMore) throw new Error("History pages missing.");
    await archived.load(threadId);
    if (!archived.snapshot().rows.some((row) => row.text === "synthetic-message"))
      throw new Error("Archived message unavailable.");
    const saved = archived.snapshot().rows.find((row) => row.record.id === item.id);
    if (!saved) throw new Error("Archived tool missing.");
    await archived.load(threadId, saved);
    if (!archived.snapshot().rows.some((row) => row.expanded === "synthetic-test-output"))
      throw new Error("Archived output unavailable.");
    // A paged message may reach the reader before its timeline item.
    const before = archived.snapshot().rows.length;
    const nextKey = historyKey(root, audience, rotated.epoch);
    const nextAes = await importHistoryMirrorKey(nextKey);
    const turn = async (ordinal: number, body: unknown) => {
      const record = {
        ...metadata,
        epoch: rotated.epoch,
        revision: 2,
        ordinal,
        id: "turn-" + ordinal,
      };
      return {
        ...record,
        sealed: await sealHistoryMirrorContent(
          nextAes,
          environmentId,
          record,
          JSON.stringify(body),
        ),
      };
    };
    const reply = { ...msg, id: "reply", epoch: rotated.epoch, revision: 2, ordinal: null };
    const attachment = JSON.stringify({ attachments: [{ id: "image", data: "AQ==" }] });
    const attachmentId = historyBlobId(nextKey, reply, attachment);
    const update = { ...base, epoch: rotated.epoch, throughSequence: 2 };
    await mirror.publish({
      ...update,
      records: [
        await turn(210, { type: "user_message", messageId: msg.id, text: "synthetic-message" }),
        await turn(211, { type: "proposed_plan", title: "Plan", markdown: "Step one" }),
        await turn(212, { type: "dynamic_tool", toolName: "verify", output: { ok: true } }),
        await turn(213, { type: "assistant_message", messageId: reply.id, text: "done" }),
        {
          ...reply,
          blob: { id: attachmentId, status: "pending" },
          sealed: await sealHistoryMirrorContent(
            nextAes,
            environmentId,
            reply,
            JSON.stringify({ text: "done" }),
          ),
        },
      ],
    });
    await mirror.publish({
      ...update,
      output: {
        id: attachmentId,
        sealed: await sealHistoryMirrorContent(nextAes, environmentId, reply, attachment, true),
      },
    });
    await archived.load(threadId);
    const visible = archived.snapshot().rows;
    if (
      visible.length !== before + 3 ||
      visible.at(-4)?.text !== "synthetic-message" ||
      !visible.at(-3)?.text.includes("Step one") ||
      !visible.at(-2)?.text.includes('"ok": true') ||
      visible.at(-1)?.text !== "done"
    )
      throw new Error("Saved timeline duplicated messages or dropped inline content.");
    const response = visible.at(-1)!;
    await archived.load(threadId, response);
    if (!archived.snapshot().rows.at(-1)?.expanded?.includes("AQ=="))
      throw new Error("Message attachment unavailable after merging its timeline item.");
    await mirror.publish({
      ...base,
      epoch: rotated.epoch,
      throughSequence: 3,
      records: [
        {
          kind: "thread",
          threadId,
          id: threadId,
          ordinal: null,
          epoch: rotated.epoch,
          revision: 3,
          sealed: null,
        },
      ],
    });
    await mirror.publish({
      ...page,
      epoch: rotated.epoch,
      records: page.records.map((record) => ({ ...record, epoch: rotated.epoch })),
    });
    await mirror.migrate();
    await retained.load(threadId);
    if (retained.snapshot().rows.length !== 0)
      throw new Error("Delayed publish restored deleted content.");
  },
};
