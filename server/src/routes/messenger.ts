import type { Db } from "@rudderhq/db";
import {
  MESSENGER_SYSTEM_THREAD_KINDS,
  assignMessengerCustomGroupEntrySchema,
  createMessengerCustomGroupSchema,
  createMessengerCustomGroupWithEntriesSchema,
  keepMessengerSavedViewSchema,
  listMessengerSavedViewsQuerySchema,
  messengerSavedViewIdSchema,
  reorderMessengerCustomGroupEntriesSchema,
  reorderMessengerCustomGroupsSchema,
  reorderMessengerSavedViewsSchema,
  updateMessengerCustomGroupSchema,
  updateMessengerSavedViewSchema,
  updateMessengerThreadUserStateSchema,
  type MessengerSystemThreadKind,
} from "@rudderhq/shared";
import { Router, type Request, type RequestHandler } from "express";
import { validate } from "../middleware/validate.js";
import { sendMessengerState, type MessengerStateInput } from "../services/messenger-state-bridge.js";
import { messengerService } from "../services/messenger.js";
import { productIntelligenceService } from "../services/product-intelligence.js";
import type { RustFoundationBridge } from "../services/rust-foundation-bridge.js";
import {
  buildMessengerGroupTitlePrompt,
  runtimeResultText,
  sanitizeGeneratedTitle,
} from "../services/title-generation.js";
import { assertBoard, assertCompanyAccess } from "./authz.js";

const SYSTEM_THREAD_KIND_SET = new Set<MessengerSystemThreadKind>(MESSENGER_SYSTEM_THREAD_KINDS);

function messengerActor(req: Request) {
  const orgId = req.params.orgId as string;
  assertCompanyAccess(req, orgId);
  assertBoard(req);
  return { orgId, userId: req.actor.userId ?? "local-board" };
}

function parseThreadKey(threadKey: string) {
  if (threadKey.startsWith("chat:")) {
    return { kind: "chat" as const, conversationId: threadKey.slice("chat:".length) };
  }
  if (threadKey.startsWith("issue:")) {
    return { kind: "issue" as const, issueId: threadKey.slice("issue:".length) };
  }
  if (threadKey === "issues") return { kind: "issues" as const };
  if (threadKey === "approvals") return { kind: "approvals" as const };
  if (SYSTEM_THREAD_KIND_SET.has(threadKey as MessengerSystemThreadKind)) {
    return { kind: "system" as const, threadKind: threadKey as MessengerSystemThreadKind };
  }
  return null;
}

export function messengerRoutes(db: Db, rustFoundationBridge?: RustFoundationBridge) {
  const router = Router();
  const nativeMessengerWrites = rustFoundationBridge?.publicIngressEnabled === true;
  const svc = messengerService(db);
  const productIntelligence = productIntelligenceService(db);

  async function generateCustomGroupTitle(orgId: string, titles: string[]) {
    const sourceTitles = titles.map((title) => title.trim()).filter(Boolean);
    if (sourceTitles.length === 0) return null;
    const result = await productIntelligence.execute({
      orgId,
      purpose: "lightweight",
      feature: "messenger_group_title",
      prompt: buildMessengerGroupTitlePrompt(sourceTitles),
    });
    return sanitizeGeneratedTitle(runtimeResultText(result));
  }

  function stateRequest(input: (req: Request) => MessengerStateInput): RequestHandler {
    return async (req, res) => {
      const { orgId } = messengerActor(req);
      await sendMessengerState(res, rustFoundationBridge, req.actor, orgId, input(req));
    };
  }

  if (rustFoundationBridge?.publicIngressEnabled !== true) router.get(
    "/orgs/:orgId/messenger/saved-views",
    stateRequest((req) => ({
      operation: "savedViewList",
      query: listMessengerSavedViewsQuerySchema.parse(req.query),
    })),
  );

  if (!nativeMessengerWrites) router.post(
    "/orgs/:orgId/messenger/saved-views/keep",
    validate(keepMessengerSavedViewSchema),
    stateRequest((req) => ({
      operation: "savedViewKeep",
      input: req.body,
    })),
  );

  if (!nativeMessengerWrites) router.post("/orgs/:orgId/messenger/saved-views", (req, res) => {
    messengerActor(req);
    res.status(409).json({
      error: "Ungrouped Saved Views are no longer supported; use POST /api/orgs/:orgId/messenger/saved-views/keep with a group or anchor placement",
    });
  });

  if (!nativeMessengerWrites) router.patch(
    "/orgs/:orgId/messenger/saved-views/reorder",
    validate(reorderMessengerSavedViewsSchema),
    stateRequest((req) => ({
      operation: "savedViewReorder",
      ids: req.body.ids,
    })),
  );

  if (rustFoundationBridge?.publicIngressEnabled !== true) router.get(
    "/orgs/:orgId/messenger/saved-views/:id",
    stateRequest((req) => ({
      operation: "savedViewGet",
      id: messengerSavedViewIdSchema.parse(req.params.id),
    })),
  );

  if (!nativeMessengerWrites) router.patch(
    "/orgs/:orgId/messenger/saved-views/:id",
    validate(updateMessengerSavedViewSchema),
    stateRequest((req) => ({
      operation: "savedViewUpdate",
      id: messengerSavedViewIdSchema.parse(req.params.id),
      patch: req.body,
    })),
  );

  if (!nativeMessengerWrites) router.delete(
    "/orgs/:orgId/messenger/saved-views/:id",
    stateRequest((req) => ({
      operation: "savedViewDelete",
      id: messengerSavedViewIdSchema.parse(req.params.id),
    })),
  );

  if (rustFoundationBridge?.publicIngressEnabled !== true) router.get("/orgs/:orgId/messenger/groups", async (req, res) => {
    const { orgId, userId } = messengerActor(req);
    res.json(await svc.listCustomGroups(orgId, userId));
  });

  if (!nativeMessengerWrites) router.post(
    "/orgs/:orgId/messenger/groups",
    validate(createMessengerCustomGroupSchema),
    stateRequest((req) => ({
      operation: "groupCreate",
      name: req.body.name,
      icon: req.body.icon ?? null,
    })),
  );

  if (!nativeMessengerWrites) router.post(
    "/orgs/:orgId/messenger/groups/merge",
    validate(createMessengerCustomGroupWithEntriesSchema),
    async (req, res) => {
      const { orgId, userId } = messengerActor(req);
      const itemKeys = req.body.itemKeys as string[];
      const generatedName = req.body.autoGenerateName
        ? await generateCustomGroupTitle(orgId, await svc.listThreadTitles(orgId, userId, itemKeys)).catch(() => null)
        : null;
      res.status(201).json(await svc.createCustomGroupWithEntries(
        orgId,
        userId,
        generatedName ?? req.body.name,
        req.body.icon ?? null,
        itemKeys,
        req.body.anchorItemKey,
      ));
    },
  );

  if (!nativeMessengerWrites) router.patch(
    "/orgs/:orgId/messenger/groups/reorder",
    validate(reorderMessengerCustomGroupsSchema),
    async (req, res) => {
      const { orgId, userId } = messengerActor(req);
      res.json(await svc.reorderCustomGroups(orgId, userId, req.body.groupIds));
    },
  );

  if (!nativeMessengerWrites) router.patch(
    "/orgs/:orgId/messenger/groups/:groupId",
    validate(updateMessengerCustomGroupSchema),
    stateRequest((req) => ({
      operation: "groupUpdate",
      groupId: req.params.groupId as string,
      patch: req.body,
    })),
  );

  if (!nativeMessengerWrites) router.post("/orgs/:orgId/messenger/groups/:groupId/title/regenerate", async (req, res) => {
    const { orgId, userId } = messengerActor(req);
    const groupId = req.params.groupId as string;
    const titles = await svc.listCustomGroupThreadTitles(orgId, userId, groupId);
    const title = await generateCustomGroupTitle(orgId, titles);
    if (!title) {
      res.status(422).json({ error: "Fast Intelligence did not return a usable Messenger group title" });
      return;
    }
    res.json(await svc.updateCustomGroup(orgId, userId, groupId, { name: title }));
  });

  if (!nativeMessengerWrites) router.post(
    "/orgs/:orgId/messenger/groups/:groupId/separate",
    stateRequest((req) => ({
      operation: "groupSeparate",
      groupId: req.params.groupId as string,
    })),
  );

  if (!nativeMessengerWrites) router.delete(
    "/orgs/:orgId/messenger/groups/:groupId",
    stateRequest((req) => ({
      operation: "groupDelete",
      groupId: req.params.groupId as string,
    })),
  );

  if (!nativeMessengerWrites) router.post(
    "/orgs/:orgId/messenger/groups/:groupId/entries",
    validate(assignMessengerCustomGroupEntrySchema),
    async (req, res) => {
      const { orgId, userId } = messengerActor(req);
      res.status(201).json(await svc.assignThreadToCustomGroup(orgId, userId, req.params.groupId as string, req.body.itemKey));
    },
  );

  if (!nativeMessengerWrites) router.patch(
    "/orgs/:orgId/messenger/groups/:groupId/entries/reorder",
    validate(reorderMessengerCustomGroupEntriesSchema),
    async (req, res) => {
      const { orgId, userId } = messengerActor(req);
      res.json(await svc.reorderCustomGroupEntries(orgId, userId, req.params.groupId as string, req.body.itemKeys));
    },
  );

  if (!nativeMessengerWrites) router.delete(
    "/orgs/:orgId/messenger/groups/entries/:threadKey",
    stateRequest((req) => ({
      operation: "groupEntryRemove",
      itemKey: req.params.threadKey as string,
    })),
  );

  if (rustFoundationBridge?.publicIngressEnabled !== true) router.get("/orgs/:orgId/messenger/threads", async (req, res) => {
    const { orgId, userId } = messengerActor(req);
    const hasPagingParams = typeof req.query.limit === "string" || typeof req.query.cursor === "string";
    const rawLimit = typeof req.query.limit === "string" ? Number.parseInt(req.query.limit, 10) : undefined;
    const cursor = typeof req.query.cursor === "string" ? req.query.cursor : undefined;
    const splitIssues = req.query.splitIssues === "true";
    if (hasPagingParams) {
      res.json(await svc.listThreadSummaryPage(orgId, userId, {
        limit: Number.isFinite(rawLimit) ? rawLimit : undefined,
        cursor,
        splitIssues,
      }));
      return;
    }
    const threads = await svc.listThreadSummaries(orgId, userId, { splitIssues });
    res.json(threads);
  });

  if (rustFoundationBridge?.publicIngressEnabled !== true) router.get("/orgs/:orgId/messenger/chat/:conversationId", async (req, res) => {
    const { orgId, userId } = messengerActor(req);
    const thread = await svc.getChatThread(req.params.conversationId as string, userId);
    if (!thread) {
      res.status(404).json({ error: "Chat conversation not found" });
      return;
    }
    assertCompanyAccess(req, thread.conversation.orgId);
    if (thread.conversation.orgId !== orgId) {
      res.status(404).json({ error: "Chat conversation not found" });
      return;
    }
    res.json(thread);
  });

  if (!nativeMessengerWrites) router.post("/orgs/:orgId/messenger/threads/:threadKey/read", async (req, res) => {
    const { orgId, userId } = messengerActor(req);
    const threadKey = req.params.threadKey as string;
    const parsed = parseThreadKey(threadKey);
    if (!parsed) {
      res.status(404).json({ error: "Messenger thread not found" });
      return;
    }

    const requestedReadAt =
      typeof req.body?.lastReadAt === "string" && !Number.isNaN(new Date(req.body.lastReadAt).getTime())
        ? new Date(req.body.lastReadAt)
        : null;

    let readAt = requestedReadAt;
    if (parsed.kind === "chat") {
      const thread = await svc.getChatThread(parsed.conversationId, userId);
      if (!thread || thread.conversation.orgId !== orgId) {
        res.status(404).json({ error: "Chat conversation not found" });
        return;
      }
      readAt = thread.conversation.lastMessageAt;
    }
    const state = await svc.setThreadRead(orgId, userId, threadKey, readAt ?? new Date());
    if (!state) {
      res.status(404).json({ error: "Messenger thread not found" });
      return;
    }
    res.json({ threadKey, lastReadAt: state.lastReadAt });
  });

  if (!nativeMessengerWrites) router.post("/orgs/:orgId/messenger/unreads/dismiss", async (req, res) => {
    const { orgId, userId } = messengerActor(req);
    res.json(await svc.dismissUnreadThreads(orgId, userId));
  });

  if (!nativeMessengerWrites) router.post(
    "/orgs/:orgId/messenger/threads/:threadKey/user-state",
    validate(updateMessengerThreadUserStateSchema),
    async (req, res) => {
      const { orgId } = messengerActor(req);
      const threadKey = req.params.threadKey as string;
      const parsed = parseThreadKey(threadKey);
      if (!parsed) {
        res.status(404).json({ error: "Messenger thread not found" });
        return;
      }

      await sendMessengerState(res, rustFoundationBridge, req.actor, orgId, {
        operation: "threadUserState", threadKey, pinned: req.body.pinned,
      });
    },
  );

  if (rustFoundationBridge?.publicIngressEnabled !== true) router.get("/orgs/:orgId/messenger/issues", async (req, res) => {
    const { orgId, userId } = messengerActor(req);
    const rawLimit = typeof req.query.limit === "string" ? Number.parseInt(req.query.limit, 10) : undefined;
    const cursor = typeof req.query.cursor === "string" ? req.query.cursor : undefined;
    res.json(await svc.getIssuesThread(orgId, userId, {
      cursor,
      limit: Number.isFinite(rawLimit) ? rawLimit : undefined,
    }));
  });

  if (rustFoundationBridge?.publicIngressEnabled !== true) router.get("/orgs/:orgId/messenger/approvals", async (req, res) => {
    const { orgId, userId } = messengerActor(req);
    res.json(await svc.getApprovalsThread(orgId, userId));
  });

  if (rustFoundationBridge?.publicIngressEnabled !== true) router.get("/orgs/:orgId/messenger/system/:threadKind", async (req, res) => {
    const { orgId, userId } = messengerActor(req);
    const threadKind = req.params.threadKind as MessengerSystemThreadKind;
    if (!SYSTEM_THREAD_KIND_SET.has(threadKind)) {
      res.status(404).json({ error: "Messenger system thread not found" });
      return;
    }
    res.json(await svc.getSystemThread(orgId, userId, threadKind));
  });

  return router;
}
