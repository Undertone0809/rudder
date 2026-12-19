import {
  agents,
  applyPendingMigrations,
  chatConversations,
  chatMessages,
  createDb,
  ensurePostgresDatabase,
  goals,
  heartbeatRunAttempts,
  heartbeatRunEvents,
  heartbeatRuns,
  organizations,
} from "@rudderhq/db";
import { deriveOrganizationUrlKey } from "@rudderhq/shared";
import { eq } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { chatAgentRunService } from "../services/chat-agent-runs.ts";
import { claimChatGeneration, clearActiveChatGenerationsForTest } from "../services/chat-generation-locks.ts";
import { heartbeatService } from "../services/heartbeat.ts";
import { getRunSummary } from "../services/run-intelligence.ts";

type EmbeddedPostgresInstance = {
  initialise(): Promise<void>;
  start(): Promise<void>;
  stop(): Promise<void>;
};

type EmbeddedPostgresCtor = new (opts: {
  databaseDir: string;
  user: string;
  password: string;
  port: number;
  persistent: boolean;
  initdbFlags?: string[];
  onLog?: (message: unknown) => void;
  onError?: (message: unknown) => void;
}) => EmbeddedPostgresInstance;

async function getEmbeddedPostgresCtor(): Promise<EmbeddedPostgresCtor> {
  const mod = await import("embedded-postgres");
  return mod.default as EmbeddedPostgresCtor;
}

async function getAvailablePort(): Promise<number> {
  return await new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") {
        server.close(() => reject(new Error("Failed to allocate test port")));
        return;
      }
      server.close((error) => {
        if (error) reject(error);
        else resolve(address.port);
      });
    });
  });
}

async function startTempDatabase() {
  const externalConnectionString = process.env.RUDDER_CHAT_AGENT_RUNS_TEST_DATABASE_URL?.trim();
  if (externalConnectionString) {
    await applyPendingMigrations(externalConnectionString);
    return { connectionString: externalConnectionString, dataDir: "", instance: null };
  }

  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "rudder-chat-agent-runs-"));
  const port = await getAvailablePort();
  const EmbeddedPostgres = await getEmbeddedPostgresCtor();
  const instance = new EmbeddedPostgres({
    databaseDir: dataDir,
    user: "rudder",
    password: "rudder",
    port,
    persistent: true,
    initdbFlags: ["--encoding=UTF8", "--locale=C"],
    onLog: () => {},
    onError: () => {},
  });
  await instance.initialise();
  await instance.start();

  const adminConnectionString = `postgres://rudder:rudder@127.0.0.1:${port}/postgres`;
  await ensurePostgresDatabase(adminConnectionString, "rudder");
  const connectionString = `postgres://rudder:rudder@127.0.0.1:${port}/rudder`;
  await applyPendingMigrations(connectionString);
  return { connectionString, dataDir, instance };
}

describe("chatAgentRunService", () => {
  let db!: ReturnType<typeof createDb>;
  let svc!: ReturnType<typeof chatAgentRunService>;
  let instance: EmbeddedPostgresInstance | null = null;
  let dataDir = "";

  beforeAll(async () => {
    const started = await startTempDatabase();
    db = createDb(started.connectionString);
    svc = chatAgentRunService(db);
    instance = started.instance;
    dataDir = started.dataDir;
  }, 20_000);

  afterEach(async () => {
    await db.delete(chatMessages);
    await db.delete(heartbeatRunEvents);
    await db.delete(heartbeatRuns);
    await db.delete(chatConversations);
    await db.delete(goals);
    await db.delete(agents);
    await db.delete(organizations);
  });

  afterAll(async () => {
    await instance?.stop();
    if (dataDir) {
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it("creates one active run per conversation, finalizes stale runs, and links assistant messages", async () => {
    const orgId = randomUUID();
    const agentId = randomUUID();
    const conversationId = randomUUID();
    const messageId = randomUUID();
    const goalId = randomUUID();
    const foreignOrgId = randomUUID();
    const foreignGoalId = randomUUID();

    await db.insert(organizations).values({
      id: orgId,
      name: "Rudder",
      urlKey: deriveOrganizationUrlKey("Rudder"),
      issuePrefix: "RDR",
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(organizations).values({
      id: foreignOrgId,
      name: "Other Rudder",
      urlKey: deriveOrganizationUrlKey("Other Rudder"),
      issuePrefix: "OTH",
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(goals).values([
      { id: goalId, orgId, title: "Conversation Goal" },
      { id: foreignGoalId, orgId: foreignOrgId, title: "Foreign Goal" },
    ]);
    await db.insert(agents).values({
      id: agentId,
      orgId,
      name: "Chat Runner",
      role: "engineer",
      agentRuntimeType: "codex_local",
      agentRuntimeConfig: {},
      runtimeConfig: {},
    });
    await db.insert(chatConversations).values({
      id: conversationId,
      orgId,
      title: "Run-backed chat",
      issueCreationMode: "manual_approval",
      planMode: false,
    });

    const conversation = {
      id: conversationId,
      orgId,
      primaryIssueId: null,
      planMode: false,
    };

    const firstRun = await svc.createRun({
      conversation,
      agentId,
      triggerDetail: "chat_assistant_reply",
      userMessageId: messageId,
      linkedIssueIds: [],
      linkedProjectId: null,
      linkedGoalId: goalId,
    });

    expect(firstRun.status).toBe("running");
    expect(firstRun.invocationSource).toBe("chat");
    expect(firstRun.sessionReuseScope).toBe("none");
    expect(firstRun.contextSnapshot).toMatchObject({
      scene: "chat",
      targetType: "chat_conversation",
      targetId: conversationId,
      conversationId,
      messageId,
      userMessageId: messageId,
      goalId,
    });
    expect(firstRun.goalId).toBe(goalId);
    const firstAttempts = await db
      .select()
      .from(heartbeatRunAttempts)
      .where(eq(heartbeatRunAttempts.runId, firstRun.id));
    expect(firstAttempts).toHaveLength(1);
    expect(firstAttempts[0]).toMatchObject({
      orgId,
      agentId,
      attemptIndex: 0,
      runtimeType: "codex_local",
      model: null,
      isFallback: false,
      resumeSource: "fresh",
      status: "started",
      ownerToken: expect.any(String),
      attemptEpoch: 1,
    });
    expect(firstRun.contextSnapshot).toMatchObject({
      attemptId: firstAttempts[0]?.id,
      attemptEpoch: 1,
    });
    await expect(svc.createRun({
      conversation,
      agentId,
      triggerDetail: "chat_assistant_reply",
      linkedIssueIds: [],
      linkedProjectId: null,
      linkedGoalId: foreignGoalId,
    })).rejects.toThrow("same organization");
    const firstRunSummary = await getRunSummary(db, firstRun.id, { orgIds: [orgId] });
    expect(firstRunSummary?.sessionReuseScope).toBe("none");
    await expect(svc.createRun({
      conversation,
      agentId,
      triggerDetail: "chat_assistant_reply",
      linkedIssueIds: [],
      linkedProjectId: null,
    })).rejects.toThrow("already active");

    await expect(svc.finalizeStaleRuns({
      conversationId,
      olderThanMs: 0,
      error: "test stale chat run",
      errorCode: "test_chat_run_stale",
    })).resolves.toBe(0);

    const recoveryNow = new Date(Date.now() + 10 * 60_000);
    await db
      .update(heartbeatRuns)
      .set({ executionLeaseExpiresAt: new Date(recoveryNow.getTime() - 1) })
      .where(eq(heartbeatRuns.id, firstRun.id));
    const recoveryResults = await Promise.all([
      heartbeatService(db).reapOrphanedRuns({ now: recoveryNow, recoveryCutoff: recoveryNow }),
      heartbeatService(db).reapOrphanedRuns({ now: recoveryNow, recoveryCutoff: recoveryNow }),
    ]);
    expect(recoveryResults.reduce((total, result) => total + result.reaped, 0)).toBe(1);

    const [timedOutRun] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, firstRun.id));
    expect(timedOutRun?.status).toBe("failed");
    expect(timedOutRun?.errorCode).toBe("process_lost");

    await svc.finalizeRun(firstRun.id, {
      status: "succeeded",
      resultJson: { summary: "late chat completion" },
      usageJson: { inputTokens: 10, outputTokens: 2 },
    });
    const [lateFinalizedRun] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, firstRun.id));
    expect(lateFinalizedRun).toMatchObject({
      status: "failed",
      errorCode: "process_lost",
      resultJson: { summary: "late chat completion" },
    });

    const secondRun = await svc.createRun({
      conversation,
      agentId,
      triggerDetail: "chat_assistant_reply",
      linkedIssueIds: [],
      linkedProjectId: null,
    });

    await expect(svc.linkAssistantMessage(secondRun.id, conversationId, randomUUID())).resolves.toBeNull();
    const eventsBeforeLink = await db
      .select()
      .from(heartbeatRunEvents)
      .where(eq(heartbeatRunEvents.runId, secondRun.id));
    expect(eventsBeforeLink.some((event) => event.eventType === "chat.message_linked")).toBe(false);

    await db.insert(chatMessages).values({
      id: messageId,
      orgId,
      conversationId,
      role: "assistant",
      kind: "message",
      status: "completed",
      body: "Done.",
      replyingAgentId: agentId,
    });

    await svc.linkAssistantMessage(secondRun.id, conversationId, messageId);

    const [message] = await db.select().from(chatMessages).where(eq(chatMessages.id, messageId));
    expect(message?.runId).toBe(secondRun.id);

    const [linkedRun] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, secondRun.id));
    expect(linkedRun?.chatConversationId).toBe(conversationId);
    expect(linkedRun?.contextSnapshot).toMatchObject({ assistantMessageId: messageId, messageId });

    const events = await db.select().from(heartbeatRunEvents).where(eq(heartbeatRunEvents.runId, secondRun.id));
    expect(events.some((event) => event.eventType === "chat.message_linked")).toBe(true);

    const largeRawResult = "x".repeat(200_000);
    await svc.finalizeRun(secondRun.id, {
      status: "succeeded",
      resultJson: {
        summary: "s".repeat(800),
        costUsd: 0.42,
        raw: largeRawResult,
      },
    });
    const [finalizedRun] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, secondRun.id));
    expect(finalizedRun?.resultJson).toMatchObject({ raw: largeRawResult });
    expect(finalizedRun?.resultSummaryJson).toEqual({
      summary: "s".repeat(500),
      costUsd: 0.42,
    });
  });

  it("keeps the Automation target and interrupts only the cancelled Chat run across ownership changes", async () => {
    const orgId = randomUUID();
    const agentId = randomUUID();
    const conversationId = randomUUID();
    const userMessageId = randomUUID();
    const automationRunId = randomUUID();

    await db.insert(organizations).values({
      id: orgId,
      name: "Rudder",
      urlKey: deriveOrganizationUrlKey("Rudder"),
      issuePrefix: "RDR",
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(agents).values({
      id: agentId,
      orgId,
      name: "Chat Runner",
      role: "engineer",
      agentRuntimeType: "codex_local",
      agentRuntimeConfig: {},
      runtimeConfig: {},
    });
    await db.insert(chatConversations).values({
      id: conversationId,
      orgId,
      title: "Automation chat",
      issueCreationMode: "manual_approval",
      planMode: false,
    });

    const start = () => svc.createRun({
      conversation: {
        id: conversationId,
        orgId,
        primaryIssueId: null,
        planMode: false,
      },
      agentId,
      triggerDetail: "chat_assistant_reply_stream",
      userMessageId,
      linkedIssueIds: [],
      linkedProjectId: null,
      runContext: {
        targetType: "automation_run",
        targetId: automationRunId,
        automationRunId,
      },
    });

    const run = await start();
    expect(run.contextSnapshot).toMatchObject({
      scene: "chat",
      targetType: "automation_run",
      targetId: automationRunId,
      automationRunId,
      conversationId,
      messageId: userMessageId,
      userMessageId,
    });

    const heartbeat = heartbeatService(db);
    const initial = svc.bindExecution(run.id);
    await initial.beforeAttempt();
    await expect(heartbeat.cancelRun(run.id)).resolves.toMatchObject({ status: "cancelled" });
    expect(initial.signal.aborted).toBe(true);

    const next = await start();
    const previousOwner = svc.bindExecution(next.id);
    await svc.finalizeRun(run.id, {
      status: "succeeded", expectedOwnerToken: initial.ownerToken,
      resultJson: { outcome: "completed", body: "must not be persisted" },
    });
    await heartbeat.cancelRun(run.id);
    expect(previousOwner.signal.aborted).toBe(false);
    const [cancelled] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, run.id));
    expect(cancelled).toMatchObject({ status: "cancelled", resultJson: null, resultSummaryJson: null });

    await db.update(heartbeatRuns).set({ executionLeaseExpiresAt: new Date(0) })
      .where(eq(heartbeatRuns.id, next.id));
    await expect(previousOwner.beforeAttempt()).rejects.toThrow("lease");
    const token = randomUUID();
    await db.update(heartbeatRuns).set({
      executionOwnerToken: token, executionLeaseExpiresAt: new Date(Date.now() + 60_000),
    }).where(eq(heartbeatRuns.id, next.id));
    await svc.adoptRecoveredRun(next.id, token);
    const owner = svc.bindExecution(next.id);
    await expect(previousOwner.beforeAttempt()).rejects.toThrow("lease");
    await expect(svc.finalizeRun(next.id, {
      status: "succeeded", expectedOwnerToken: previousOwner.ownerToken,
      resultJson: { outcome: "completed", body: "stale" },
    })).resolves.toBeNull();
    await owner.beforeAttempt();

    // A different server can cancel without signalling this process.
    await db.update(heartbeatRuns).set({ status: "cancelled", executionOwnerToken: null })
      .where(eq(heartbeatRuns.id, next.id));
    await expect(owner.beforeAttempt()).rejects.toMatchObject({ name: "AbortError" });
    expect(owner.signal.aborted).toBe(true);
    svc.releaseOwnedRun(next.id, token);
  });

  it("routes a persisted budget stop to the legacy Chat owner without terminalizing its run", async () => {
    clearActiveChatGenerationsForTest();
    const orgId = randomUUID();
    const agentId = randomUUID();
    const conversationId = randomUUID();
    await db.insert(organizations).values({
      id: orgId,
      name: "Budget Chat",
      urlKey: deriveOrganizationUrlKey("Budget Chat"),
      issuePrefix: "BCH",
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(agents).values({
      id: agentId,
      orgId,
      name: "Budget Chat Runner",
      role: "engineer",
      agentRuntimeType: "codex_local",
      agentRuntimeConfig: {},
      runtimeConfig: {},
    });
    await db.insert(chatConversations).values({
      id: conversationId,
      orgId,
      title: "Budget stop",
      issueCreationMode: "manual_approval",
      planMode: false,
    });

    const run = await svc.createRun({
      conversation: {
        id: conversationId,
        orgId,
        primaryIssueId: null,
        planMode: false,
      },
      agentId,
      triggerDetail: "chat_assistant_reply",
      linkedIssueIds: [],
      linkedProjectId: null,
    });
    const abortController = new AbortController();
    const releaseGeneration = claimChatGeneration(conversationId, abortController, randomUUID());
    expect(releaseGeneration).not.toBeNull();
    try {
      await db.update(heartbeatRuns)
        .set({ error: "Cancelled due to budget pause", errorCode: "cancel_requested" })
        .where(eq(heartbeatRuns.id, run.id));

      await svc.appendEvent({ id: run.id, orgId, agentId }, { eventType: "budget.stop.observed" });

      expect(abortController.signal.aborted).toBe(true);
      const [stillOwned] = await db.select({
        status: heartbeatRuns.status,
        executionOwnerToken: heartbeatRuns.executionOwnerToken,
        errorCode: heartbeatRuns.errorCode,
      }).from(heartbeatRuns).where(eq(heartbeatRuns.id, run.id));
      expect(stillOwned).toMatchObject({
        status: "running",
        errorCode: "cancel_requested",
      });
      expect(stillOwned?.executionOwnerToken).toBeTruthy();
    } finally {
      svc.releaseOwnedRun(run.id);
      releaseGeneration?.();
      clearActiveChatGenerationsForTest();
    }
  });
});
