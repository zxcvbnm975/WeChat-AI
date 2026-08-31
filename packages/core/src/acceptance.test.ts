import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  approvePeer,
  ackInbound,
  claimBotLease,
  deadLetterInbound,
  enqueueInbound,
  ensureInboundConsumerGroup,
  getPersonaBySlug,
  K,
  inboxDepth,
  inboundPeerCompleted,
  listMemories,
  releaseBotLease,
  migrateLegacyInbound,
  readInbound,
  reclaimInbound,
  recordInboundFailure,
  touchInbound,
  releaseInboundConsumer,
  gcInboundConsumers,
  listInboundDeadLetters,
  replayInboundDeadLetter,
  deleteInboundDeadLetters,
  replaceMemories,
  renewOwnedLeases,
  seedPersonas,
  setAssignment,
  upsertBotAccount,
} from "@wechat-ai/db";
import type { LlmClient } from "@wechat-ai/llm";
import { ChatService } from "./chat-service.js";
import { testId, withTestRedis } from "./test-redis.js";

class FakeLlm {
  lastSystem = "";
  constructor(private reply: string) {}
  async chat() {
    return this.reply;
  }
  async chatWithUsage(messages: { role: string; content: string }[]) {
    this.lastSystem = messages.find((m) => m.role === "system")?.content ?? "";
    return {
      text: this.reply,
      promptTokens: 1,
      completionTokens: 1,
      totalTokens: 2,
      model: "fake",
    };
  }
}

describe("acceptance scenarios (Redis)", () => {
  it("rejects unapproved and blocks /角色", async (t) => {
    await withTestRedis(t, async (db) => {
      await seedPersonas(db);
      const botId = testId("bot_acc");
      await upsertBotAccount(db, {
        id: botId,
        ownerUserId: "u1",
        displayName: "t",
        botToken: "test-token",
      });
      const chat = new ChatService(
        db,
        new FakeLlm("ok") as unknown as LlmClient,
        {
          allowUnapproved: false,
          memoryExtractEveryN: 999,
        },
      );
      const unapproved = await chat.handleInbound({
        botAccountId: botId,
        peerId: "p1@im.wechat",
        text: "你好",
        contextToken: "t1",
      });
      assert.equal(unapproved.kind, "reject");
      await approvePeer(db, botId, "p1@im.wechat");
      const switchCmd = await chat.handleInbound({
        botAccountId: botId,
        peerId: "p1@im.wechat",
        text: "/角色 女友",
        contextToken: "t2",
      });
      assert.match(switchCmd.text ?? "", /后台|主人/);
    });
  });

  it("sticky memories per persona", async (t) => {
    await withTestRedis(t, async (db) => {
      await seedPersonas(db);
      const botId = testId("bot_sticky");
      await upsertBotAccount(db, {
        id: botId,
        ownerUserId: "u1",
        displayName: "t",
        botToken: "test-token",
      });
      const cat = (await getPersonaBySlug(db, "catgirl"))!;
      const gf = (await getPersonaBySlug(db, "girlfriend"))!;
      const peer = "sticky@im.wechat";
      await approvePeer(db, botId, peer);
      await setAssignment(db, botId, peer, cat.id);
      await replaceMemories(db, botId, peer, cat.id, ["用户喜欢猫粮"]);
      await replaceMemories(db, botId, peer, gf.id, ["用户喜欢约会"]);
      await setAssignment(db, botId, peer, gf.id);
      assert.equal(
        (await listMemories(db, botId, peer, cat.id))[0]?.content,
        "用户喜欢猫粮",
      );
    });
  });

  it("fences an expired worker instance with real Redis Lua", async (t) => {
    await withTestRedis(t, async (db) => {
      const workerId = testId("worker_lease");
      const botId = testId("bot_lease");
      const oldOwner = { workerId, token: "old-instance" };
      const newOwner = { workerId, token: "new-instance" };
      try {
        assert.equal(await claimBotLease(db, oldOwner, botId, 30), true);
        await db.redis.del(K.botLease(botId));
        assert.equal(await claimBotLease(db, newOwner, botId, 30), true);

        assert.deepEqual(await renewOwnedLeases(db, oldOwner, [botId], 30), {
          renewed: [],
          lost: [botId],
        });
        assert.equal(await releaseBotLease(db, oldOwner, botId), false);
        assert.deepEqual(await renewOwnedLeases(db, newOwner, [botId], 30), {
          renewed: [botId],
          lost: [],
        });
        assert.equal(await releaseBotLease(db, newOwner, botId), true);
      } finally {
        await db.redis.del(K.botLease(botId), K.workerBots(workerId));
      }
    });
  });

  it("persists, reclaims, ACKs and dead-letters inbound Stream jobs", async (t) => {
    await withTestRedis(t, async (db) => {
      const keys = [
        K.inbox,
        K.inboxStream,
        K.inboxAttempts,
        K.inboxErrors,
        K.inboxPeerIssued,
        K.inboxPeerCompleted,
        K.inboxDeadLetter,
      ];
      const job = {
        id: testId("stream_job"),
        botId: "bot_stream",
        peerId: "peer_stream",
        contextToken: "ctx",
        text: "hello",
        mediaOnly: false,
        enqueuedAt: new Date().toISOString(),
      };
      try {
        await db.redis.del(...keys);
        await ensureInboundConsumerGroup(db);
        assert.equal(await enqueueInbound(db, job, 2), true);
        assert.equal(
          await enqueueInbound(db, { ...job, id: `${job.id}_2` }, 2),
          true,
        );
        assert.equal(
          await enqueueInbound(db, { ...job, id: `${job.id}_full` }, 2),
          false,
        );

        const fresh = await readInbound(db, db.redis, "consumer-a", {
          count: 2,
          blockMs: 0,
        });
        assert.equal(fresh.length, 2);
        assert.equal(fresh[0]?.deliveries, 1);
        assert.equal(fresh[0]?.job?.peerSequence, 1);
        assert.equal(fresh[1]?.job?.peerSequence, 2);
        assert.equal(await ackInbound(db, fresh[0]!, "consumer-a"), true);
        assert.equal(
          await inboundPeerCompleted(db, job.botId, job.peerId),
          1,
        );
        assert.equal(await inboxDepth(db), 1);

        assert.equal(
          await touchInbound(db, "consumer-a", fresh[1]!.streamId),
          true,
        );
        assert.equal(
          await touchInbound(db, "not-the-owner", fresh[1]!.streamId),
          false,
        );
        await new Promise((resolve) => setTimeout(resolve, 5));
        const reclaimed = await reclaimInbound(
          db,
          db.redis,
          "consumer-b",
          1,
          10,
        );
        assert.equal(reclaimed.length, 1);
        assert.equal(reclaimed[0]?.deliveries, 2);
        assert.equal(
          await ackInbound(db, reclaimed[0]!, "consumer-a"),
          false,
        );
        await recordInboundFailure(db, reclaimed[0]!.streamId, "boom");
        assert.equal(
          await deadLetterInbound(db, reclaimed[0]!, "boom", 100),
          true,
        );
        assert.equal(await inboxDepth(db), 0);
        assert.equal(await db.redis.xlen(K.inboxDeadLetter), 1);
        assert.equal(await inboundPeerCompleted(db, job.botId, job.peerId), 0);
        assert.equal(await db.redis.hlen(K.inboxPeerIssued), 0);
        assert.equal(await db.redis.hlen(K.inboxPeerCompleted), 0);

        const dead = await listInboundDeadLetters(db);
        assert.equal(dead.items.length, 1);
        assert.equal(dead.items[0]?.error, "boom");
        const replayed = await replayInboundDeadLetter(
          db,
          dead.items[0]!.id,
          10,
        );
        assert.equal(replayed.ok, true);
        assert.equal(await db.redis.xlen(K.inboxDeadLetter), 0);
        const replayDelivery = await readInbound(db, db.redis, "consumer-c", {
          blockMs: 0,
        });
        assert.equal(replayDelivery[0]?.job?.id, `${job.id}_2`);
        assert.equal(replayDelivery[0]?.job?.peerSequence, 1);
        assert.equal(
          await ackInbound(db, replayDelivery[0]!, "consumer-c"),
          true,
        );

        // Graceful-shutdown handoff: no need to wait the normal claim idle.
        assert.equal(await enqueueInbound(db, job, 10), true);
        const shuttingDown = await readInbound(
          db,
          db.redis,
          "consumer-shutdown",
          { blockMs: 0 },
        );
        assert.equal(shuttingDown.length, 1);
        assert.equal(
          await releaseInboundConsumer(db, "consumer-shutdown", 5_000),
          1,
        );
        const handedOff = await reclaimInbound(
          db,
          db.redis,
          "consumer-recovery",
          1_000,
          10,
        );
        assert.equal(handedOff[0]?.job?.id, job.id);
        assert.equal(
          await ackInbound(db, handedOff[0]!, "consumer-recovery"),
          true,
        );
        await new Promise((resolve) => setTimeout(resolve, 5));
        const removedConsumers = await gcInboundConsumers(
          db,
          "consumer-recovery",
          1,
        );
        assert.ok(removedConsumers.includes("consumer-shutdown"));

        await db.redis.xadd(
          K.inboxDeadLetter,
          "*",
          "job",
          JSON.stringify(job),
          "error",
          "delete me",
        );
        assert.equal(await deleteInboundDeadLetters(db), 1);

        // Upgrade compatibility: old LIST entries move without a pop/push gap.
        await db.redis.del(K.inboxStream, K.inboxAttempts, K.inboxErrors);
        await db.redis.rpush(K.inbox, JSON.stringify(job));
        await ensureInboundConsumerGroup(db);
        assert.equal(await migrateLegacyInbound(db, 10, 10), 1);
        assert.equal(await db.redis.llen(K.inbox), 0);
        const migrated = await readInbound(db, db.redis, "consumer-migrated", {
          blockMs: 0,
        });
        assert.equal(migrated[0]?.job?.id, job.id);
      } finally {
        await db.redis.del(...keys);
      }
    });
  });
});
