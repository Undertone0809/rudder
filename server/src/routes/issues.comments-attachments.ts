import type { Db } from "@rudderhq/db";
import {
  addIssueCommentSchema,
  buildAgentMentionHref,
  createIssueAttachmentMetadataSchema,
  createIssueWorkspaceAttachmentSchema,
  updateIssueCommentSchema
} from "@rudderhq/shared";
import { Router, type Request, type Response } from "express";
import multer from "multer";
import { isAllowedContentType, MAX_ATTACHMENT_BYTES } from "../attachment-types.js";
import { logger } from "../middleware/logger.js";
import { validate } from "../middleware/validate.js";
import {
  logActivity
} from "../services/index.js";
import { issueMetadataReadIdentity, sendIssueMetadataRead } from "../services/issue-metadata-read-bridge.js";
import { buildCommentMentionWakeup } from "../services/issues.comments-attachments.js";
import type { RustFoundationBridge } from "../services/rust-foundation-bridge.js";
import type { StorageService } from "../storage/types.js";
import { assertBoard, assertCompanyAccess, getActorInfo } from "./authz.js";
import type { IssueRouteHelpers } from "./issues.js";

function appendAssigneeWakeMentionIfMissing(body: string, assigneeAgentId: string | null, mentionedIds: string[]) {
  if (!assigneeAgentId || mentionedIds.includes(assigneeAgentId)) return body;
  const mention = `[Assigned Agent](${buildAgentMentionHref(assigneeAgentId, null, "wake")})`;
  return `${body.trimEnd()}\n\n${mention}`;
}

type IssueCommentAttachmentRouteContext = IssueRouteHelpers & {
  router: Router;
  db: Db;
  storage: StorageService;
  rustFoundationBridge?: RustFoundationBridge;
  [key: string]: any;
};

export function registerIssueCommentAttachmentRoutes(ctx: IssueCommentAttachmentRouteContext) {
  const {
    router,
    db,
    storage,
    rustFoundationBridge,
    svc,
    runSingleFileUpload,
    withContentPath,
    MAX_ISSUE_COMMENT_LIMIT,
    heartbeat,
    workspaceBrowser,
    assertAgentRunCheckoutOwnership,
    resolveAgentIssueRunId,
    issueForRequest,
    logIssueActivity,
    nativeIssueCore,
  } = ctx;
  if (!nativeIssueCore) {
    router.get("/issues/:id/comments", async (req, res) => {
      const id = req.params.id as string;
      const issue = await issueForRequest(req, res, id);
      if (!issue) return;
      const afterCommentId =
        typeof req.query.after === "string" && req.query.after.trim().length > 0
          ? req.query.after.trim()
          : typeof req.query.afterCommentId === "string" && req.query.afterCommentId.trim().length > 0
            ? req.query.afterCommentId.trim()
            : null;
      const order =
        typeof req.query.order === "string" && req.query.order.trim().toLowerCase() === "asc"
          ? "asc"
          : "desc";
      const limitRaw =
        typeof req.query.limit === "string" && req.query.limit.trim().length > 0
          ? Number(req.query.limit)
          : null;
      const limit =
        limitRaw && Number.isFinite(limitRaw) && limitRaw > 0
          ? Math.min(Math.floor(limitRaw), MAX_ISSUE_COMMENT_LIMIT)
          : null;
      const comments = await svc.listComments(id, {
        afterCommentId,
        order,
        limit,
      });
      res.json(comments);
    });

    router.get("/issues/:id/comments/:commentId", async (req, res) => {
      const id = req.params.id as string;
      const commentId = req.params.commentId as string;
      const issue = await issueForRequest(req, res, id);
      if (!issue) return;
      const resolvedCommentId = await svc.resolveCommentReference(id, commentId);
      const comment = await svc.getComment(resolvedCommentId);
      if (!comment || comment.issueId !== id) {
        res.status(404).json({ error: "Comment not found" });
        return;
      }
      res.json(comment);
    });

    router.patch("/issues/:id/comments/:commentId", validate(updateIssueCommentSchema), async (req, res) => {
      const id = req.params.id as string;
      const commentId = req.params.commentId as string;
      const issue = await issueForRequest(req, res, id);
      if (!issue) return;
      assertBoard(req);

      const actor = getActorInfo(req);
      const resolvedCommentId = await svc.resolveCommentReference(id, commentId);
      const { comment, mentionWakeups } = await svc.updateCommentWithMentionWakeups(id, resolvedCommentId, req.body.body, {
        userId: actor.actorId,
      });

      // Start newly added mention wakes before activity logging so a logging
      // failure cannot suppress the directed agent request.
      for (const wakeup of mentionWakeups) {
        heartbeat
          .wakeup(wakeup.agentId, wakeup.options)
          .catch((err: unknown) => logger.warn(
            { err, issueId: issue.id, commentId: comment.id, agentId: wakeup.agentId },
            "failed to wake agent on edited issue comment",
          ));
      }

      await logIssueActivity(issue, actor, "issue.comment_updated", {
        commentId: comment.id,
        identifier: issue.identifier,
        issueTitle: issue.title,
      });

      res.json(comment);
    });

    router.delete("/issues/:id/comments/:commentId", async (req, res) => {
      const id = req.params.id as string;
      const commentId = req.params.commentId as string;
      const issue = await issueForRequest(req, res, id);
      if (!issue) return;
      assertBoard(req);

      const actor = getActorInfo(req);
      const resolvedCommentId = await svc.resolveCommentReference(id, commentId);
      const comment = await svc.deleteComment(id, resolvedCommentId, {
        userId: actor.actorId,
        allowAgentAuthored: true,
      });

      await logIssueActivity(issue, actor, "issue.comment_deleted", {
        commentId: comment.id,
        identifier: issue.identifier,
        issueTitle: issue.title,
      });

      res.json(comment);
    });

    router.post("/issues/:id/comments", validate(addIssueCommentSchema), async (req, res) => {
      const id = req.params.id as string;
      const issue = await issueForRequest(req, res, id);
      if (!issue) return;
      if (!(await assertAgentRunCheckoutOwnership(req, res, issue, { allowBoundCollaborator: true }))) return;
      const commentRun = await resolveAgentIssueRunId(req, res, issue);
      if (!commentRun.ok) return;

      const actor = getActorInfo(req);
      const reopenRequested = req.body.reopen === true;
      const steerRequest = req.body.steer as { expectedRunId: string } | undefined;
      const interruptRequested = req.body.interrupt === true || Boolean(steerRequest);
      const actorIsCurrentRelationship =
        actor.actorType !== "agent"
        || actor.agentId === issue.assigneeAgentId
        || actor.agentId === issue.reviewerAgentId;
      if (reopenRequested && !actorIsCurrentRelationship) {
        res.status(403).json({ error: "Only the current assignee or reviewer can reopen an issue" });
        return;
      }
      const isClosed = issue.status === "done" || issue.status === "cancelled";
      let reopened = false;
      let reopenFromStatus: string | null = null;
      let interruptedRunId: string | null = null;
      let runToInterrupt: Awaited<ReturnType<typeof heartbeat.getRun>> | null = null;
      let currentIssue = issue;

      if (reopenRequested && isClosed) {
        const reopenedIssue =
          actor.actorType === "agent" && actor.agentId
            ? await svc.update(
                id,
                { status: "todo" },
                {
                  agentId: actor.agentId,
                  runId: actor.runId,
                  relationship: "assignee_or_reviewer",
                },
              )
            : await svc.update(id, { status: "todo" });
        if (!reopenedIssue) {
          res.status(404).json({ error: "Issue not found" });
          return;
        }
        reopened = true;
        reopenFromStatus = issue.status;
        currentIssue = reopenedIssue;

        await logIssueActivity(currentIssue, actor, "issue.updated", {
          status: "todo",
          reopened: true,
          reopenedFrom: reopenFromStatus,
          source: "comment",
          identifier: currentIssue.identifier,
        });
      }

      if (interruptRequested) {
        if (req.actor.type !== "board") {
          res.status(403).json({ error: "Only board users can interrupt active runs from issue comments" });
          return;
        }

        runToInterrupt = currentIssue.executionRunId
          ? await heartbeat.getRun(currentIssue.executionRunId)
          : null;

        if (
          (!runToInterrupt || runToInterrupt.status !== "running") &&
          currentIssue.assigneeAgentId
        ) {
          const activeRun = await heartbeat.getActiveRunForAgent(currentIssue.assigneeAgentId);
          const snapshot = activeRun?.contextSnapshot;
          const activeIssueId = snapshot && typeof snapshot === "object" && typeof snapshot.issueId === "string"
            ? snapshot.issueId
            : null;
          if (activeRun && activeRun.status === "running" && activeIssueId === currentIssue.id) {
            runToInterrupt = activeRun;
          }
        }

        if (
          steerRequest
          && (!runToInterrupt
            || runToInterrupt.status !== "running"
            || runToInterrupt.id !== steerRequest.expectedRunId)
        ) {
          res.status(409).json({ error: "The active issue run changed before Steer was accepted" });
          return;
        }

        if (!steerRequest && runToInterrupt?.status === "running") {
          const cancelled = await heartbeat.cancelRun(runToInterrupt.id);
          if (cancelled) {
            interruptedRunId = cancelled.id;
            await logActivity(db, {
              orgId: cancelled.orgId,
              ...actor,
              action: "heartbeat.cancelled",
              entityType: "heartbeat_run",
              entityId: cancelled.id,
              details: { agentId: cancelled.agentId, source: "issue_comment_interrupt", issueId: currentIssue.id },
            });
          }
        }
      }

      const mentionedAgents = async (body: string, fallback: string[], warning: string): Promise<string[]> => {
        try {
          return await svc.findMentionedAgents(issue.orgId, body);
        } catch (err) {
          logger.warn({ err, issueId: id }, warning);
          return fallback;
        }
      };
      let commentBody = req.body.body;
      let mentionedIdsForCommentBody = await mentionedAgents(
        commentBody, [], "failed to resolve agent wake mentions before comment persistence",
      );
      const actorIsAgent = actor.actorType === "agent";
      const selfComment = actorIsAgent && actor.actorId === currentIssue.assigneeAgentId;
      const shouldAppendReopenAssigneeMention = reopened
        && Boolean(currentIssue.assigneeAgentId)
        && !selfComment
        && currentIssue.status !== "backlog";
      if (shouldAppendReopenAssigneeMention) {
        commentBody = appendAssigneeWakeMentionIfMissing(
          commentBody,
          currentIssue.assigneeAgentId,
          mentionedIdsForCommentBody,
        );
        if (commentBody !== req.body.body) {
          mentionedIdsForCommentBody = await mentionedAgents(
            commentBody, mentionedIdsForCommentBody, "failed to resolve agent wake mentions after reopen mention append",
          );
        }
      }

      const comment = await svc.addComment(id, commentBody, {
        agentId: actor.agentId ?? undefined,
        userId: actor.actorType === "user" ? actor.actorId : undefined,
      });

      if (commentRun.runId) {
        await heartbeat.reportRunActivity(commentRun.runId).catch((err: unknown) =>
          logger.warn({ err, runId: commentRun.runId }, "failed to clear detached run warning after issue comment"));
      }

      await logIssueActivity(currentIssue, { ...actor, runId: commentRun.runId }, "issue.comment_added", {
        commentId: comment.id,
        bodySnippet: comment.body.slice(0, 120),
        identifier: currentIssue.identifier,
        issueTitle: currentIssue.title,
        ...(reopened ? { reopened: true, reopenedFrom: reopenFromStatus, source: "comment" } : {}),
        ...(interruptedRunId ? { interruptedRunId } : {}),
        ...(steerRequest ? {
          steerRunId: steerRequest.expectedRunId,
          steerDisposition: "interrupt_continue",
        } : {}),
      });

      // Merge all wakeups from this comment into one enqueue per agent to avoid duplicate runs.
      const deliverCommentWakeups = async () => {
        const wakeups = new Map<string, Parameters<typeof heartbeat.wakeup>[1]>();
        let steerAdmissionRun: Awaited<ReturnType<typeof heartbeat.wakeup>> | null = null;
        const assigneeId = currentIssue.assigneeAgentId;
        const backlogComment = currentIssue.status === "backlog";
        const mentionedIds = await mentionedAgents(
          comment.body, mentionedIdsForCommentBody, "failed to resolve agent wake mentions",
        );
        const assigneeMentioned = Boolean(assigneeId && mentionedIds.includes(assigneeId));
        if (assigneeId && reopened && !selfComment && !backlogComment && assigneeMentioned) {
          wakeups.set(assigneeId, {
            source: "automation",
            triggerDetail: "system",
            reason: "issue_reopened_via_comment",
            payload: {
              issueId: currentIssue.id,
              commentId: comment.id,
              reopenedFrom: reopenFromStatus,
              mutation: "comment",
              ...(interruptedRunId ? { interruptedRunId } : {}),
            },
            requestedByActorType: actor.actorType,
            requestedByActorId: actor.actorId,
            contextSnapshot: {
              issueId: currentIssue.id,
              taskId: currentIssue.id,
              commentId: comment.id,
              wakeCommentId: comment.id,
              source: "issue.comment.reopen",
              wakeReason: "issue_reopened_via_comment",
              reopenedFrom: reopenFromStatus,
              issue: {
                id: currentIssue.id,
                title: currentIssue.title,
                description: currentIssue.description,
                status: currentIssue.status,
                priority: currentIssue.priority,
              },
              comment: {
                id: comment.id,
                body: comment.body,
                authorAgentId: comment.authorAgentId,
                authorUserId: comment.authorUserId,
              },
              ...(interruptedRunId ? { interruptedRunId } : {}),
            },
          });
        }

        if (steerRequest && runToInterrupt) {
          const baseWakeup = buildCommentMentionWakeup({
            issue: currentIssue,
            comment,
            actor,
            targetAgentId: runToInterrupt.agentId,
          });
          wakeups.set(runToInterrupt.agentId, {
            ...baseWakeup,
            reason: "issue_comment_steer",
            payload: {
              ...baseWakeup.payload,
              steerRunId: runToInterrupt.id,
              mutation: "steer",
            },
            contextSnapshot: {
              ...baseWakeup.contextSnapshot,
              wakeReason: "issue_comment_steer",
              wakeSource: "issue.comment.steer",
              source: "issue.comment.steer",
              steerRunId: runToInterrupt.id,
              steerDisposition: "interrupt_continue",
            },
            expectedIssueExecutionRunId: runToInterrupt.id,
          });
        }

        for (const mentionedId of mentionedIds) {
          if (wakeups.has(mentionedId)) continue;
          if (actorIsAgent && actor.actorId === mentionedId) continue;
          wakeups.set(mentionedId, buildCommentMentionWakeup({
            issue: currentIssue,
            comment,
            actor,
            targetAgentId: mentionedId,
          }));
        }

        for (const [agentId, wakeup] of wakeups.entries()) {
          if (steerRequest && runToInterrupt?.agentId === agentId) {
            steerAdmissionRun = await heartbeat.wakeup(agentId, wakeup);
          } else {
            void heartbeat
              .wakeup(agentId, wakeup)
              .catch((err: unknown) => logger.warn({ err, issueId: currentIssue.id, agentId }, "failed to wake agent on issue comment"));
          }
        }
        return steerAdmissionRun;
      };

      let steerAdmissionRun: Awaited<ReturnType<typeof heartbeat.wakeup>> | null = null;
      if (steerRequest) {
        steerAdmissionRun = await deliverCommentWakeups();
        if (!steerAdmissionRun || steerAdmissionRun.id !== steerRequest.expectedRunId) {
          res.status(409).json({
            error: "Steer could not reserve a continuation; feedback was saved as a comment",
            comment,
          });
          return;
        }
      } else {
        void deliverCommentWakeups().catch((err: unknown) =>
          logger.warn({ err, issueId: currentIssue.id }, "failed to wake agent on issue comment"));
      }

      if (steerRequest && runToInterrupt?.status === "running") {
        const cancelled = await heartbeat.cancelRun(runToInterrupt.id);
        if (cancelled?.status === "cancelled") {
          interruptedRunId = cancelled.id;
          await logActivity(db, {
            orgId: cancelled.orgId,
            ...actor,
            action: "heartbeat.cancelled",
            entityType: "heartbeat_run",
            entityId: cancelled.id,
            details: {
              agentId: cancelled.agentId,
              source: "issue_comment_steer",
              issueId: currentIssue.id,
              commentId: comment.id,
            },
          });
        }
      }

      res.status(201).json(comment);
    });
  }

  router.get("/issues/:id/attachments", async (req, res) => {
    const issueId = req.params.id as string;
    const issue = await issueMetadataReadIdentity(db, issueId);
    if (!issue) {
      res.status(404).json({ error: "Issue not found" });
      return;
    }
    assertCompanyAccess(req, issue.orgId);
    await sendIssueMetadataRead(res, rustFoundationBridge, req.actor, issue.orgId, {
      operation: "attachments", issueId: issue.id,
    }, db);
  });

  if (!nativeIssueCore) {
    async function uploadedAttachment(req: Request, res: Response) {
      try {
        await runSingleFileUpload(req, res);
      } catch (err) {
        if (err instanceof multer.MulterError) {
          if (err.code === "LIMIT_FILE_SIZE") {
            res.status(422).json({ error: `Attachment exceeds ${MAX_ATTACHMENT_BYTES} bytes` });
            return;
          }
          res.status(400).json({ error: err.message });
          return;
        }
        throw err;
      }

      const file = (req as Request & { file?: { mimetype: string; buffer: Buffer; originalname: string } }).file;
      if (!file) {
        res.status(400).json({ error: "Missing file field 'file'" });
        return;
      }
      const contentType = (file.mimetype || "").toLowerCase();
      if (!isAllowedContentType(contentType)) {
        res.status(422).json({ error: `Unsupported attachment type: ${contentType || "unknown"}` });
        return;
      }
      if (file.buffer.length <= 0) {
        res.status(422).json({ error: "Attachment is empty" });
        return;
      }

      const parsedMeta = createIssueAttachmentMetadataSchema.safeParse(req.body ?? {});
      if (!parsedMeta.success) {
        res.status(400).json({ error: "Invalid attachment metadata", details: parsedMeta.error.issues });
        return;
      }
      return {
        originalFilename: file.originalname || null,
        buffer: file.buffer,
        contentType,
        issueCommentId: parsedMeta.data.issueCommentId ?? null,
        usage: parsedMeta.data.usage ?? "issue",
      };
    }

    async function workspaceAttachment(req: Request, res: Response, orgId: string) {
      const workspaceFile = await workspaceBrowser.readAttachmentFile(orgId, req.body.path);
      if (workspaceFile.buffer.length <= 0) {
        res.status(422).json({ error: "Attachment is empty" });
        return;
      }
      if (workspaceFile.buffer.length > MAX_ATTACHMENT_BYTES) {
        res.status(422).json({ error: `Attachment exceeds ${MAX_ATTACHMENT_BYTES} bytes` });
        return;
      }
      if (!isAllowedContentType(workspaceFile.contentType)) {
        res.status(422).json({ error: `Unsupported attachment type: ${workspaceFile.contentType || "unknown"}` });
        return;
      }
      return {
        originalFilename: workspaceFile.originalFilename,
        buffer: workspaceFile.buffer,
        contentType: workspaceFile.contentType,
        issueCommentId: null,
        usage: "issue",
        workspacePath: workspaceFile.normalizedPath,
      };
    }

    function createIssueAttachment(source: "upload" | "workspace") {
      return async (req: Request, res: Response) => {
        const orgId = req.params.orgId as string;
        const issueId = req.params.issueId as string;
        assertCompanyAccess(req, orgId);
        const issue = await svc.getById(issueId);
        if (!issue) {
          res.status(404).json({ error: "Issue not found" });
          return;
        }
        if (issue.orgId !== orgId) {
          res.status(422).json({ error: "Issue does not belong to organization" });
          return;
        }

        const file = source === "upload"
          ? await uploadedAttachment(req, res)
          : await workspaceAttachment(req, res, orgId);
        if (!file) return;
        const actor = getActorInfo(req);
        const stored = await storage.putFile({
          orgId,
          namespace: `issues/${issueId}`,
          originalFilename: file.originalFilename,
          contentType: file.contentType,
          body: file.buffer,
        });

        const attachment = await svc.createAttachment({
          issueId,
          issueCommentId: file.issueCommentId,
          usage: file.usage,
          provider: stored.provider,
          objectKey: stored.objectKey,
          contentType: stored.contentType,
          byteSize: stored.byteSize,
          sha256: stored.sha256,
          originalFilename: stored.originalFilename,
          createdByAgentId: actor.agentId,
          createdByUserId: actor.actorType === "user" ? actor.actorId : null,
        });

        if ("workspacePath" in file || attachment.usage === "issue") {
          await logIssueActivity({ orgId, id: issueId }, actor, "issue.attachment_added", {
            attachmentId: attachment.id,
            usage: attachment.usage,
            originalFilename: attachment.originalFilename,
            contentType: attachment.contentType,
            byteSize: attachment.byteSize,
            ...("workspacePath" in file ? { workspacePath: file.workspacePath } : {}),
          });
        }

        res.status(201).json(withContentPath(attachment));
      };
    }

    router.post("/orgs/:orgId/issues/:issueId/attachments", createIssueAttachment("upload"));
    router.post(
      "/orgs/:orgId/issues/:issueId/attachments/workspace-file",
      validate(createIssueWorkspaceAttachmentSchema),
      createIssueAttachment("workspace"),
    );

    async function attachmentForRequest(req: Request, res: Response, attachmentId: string) {
      const attachment = await svc.getAttachmentById(attachmentId);
      if (!attachment) {
        res.status(404).json({ error: "Attachment not found" });
        return;
      }
      assertCompanyAccess(req, attachment.orgId);
      return attachment;
    }

    router.get("/attachments/:attachmentId/content", async (req, res, next) => {
      const attachmentId = req.params.attachmentId as string;
      const attachment = await attachmentForRequest(req, res, attachmentId);
      if (!attachment) return;

      const object = await storage.getObject(attachment.orgId, attachment.objectKey);
      res.setHeader("Content-Type", attachment.contentType || object.contentType || "application/octet-stream");
      res.setHeader("Content-Length", String(attachment.byteSize || object.contentLength || 0));
      res.setHeader("Cache-Control", "private, max-age=60");
      const filename = attachment.originalFilename ?? "attachment";
      res.setHeader("Content-Disposition", `inline; filename=\"${filename.replaceAll("\"", "")}\"`);

      object.stream.on("error", (err) => {
        next(err);
      });
      object.stream.pipe(res);
    });

    router.delete("/attachments/:attachmentId", async (req, res) => {
      const attachmentId = req.params.attachmentId as string;
      const attachment = await attachmentForRequest(req, res, attachmentId);
      if (!attachment) return;

      try {
        await storage.deleteObject(attachment.orgId, attachment.objectKey);
      } catch (err) {
        logger.warn({ err, attachmentId }, "storage delete failed while removing attachment");
      }

      const removed = await svc.removeAttachment(attachmentId);
      if (!removed) {
        res.status(404).json({ error: "Attachment not found" });
        return;
      }

      const actor = getActorInfo(req);
      await logIssueActivity({ orgId: removed.orgId, id: removed.issueId }, actor, "issue.attachment_removed", {
        attachmentId: removed.id,
      });

      res.json({ ok: true });
    });
  }

}
