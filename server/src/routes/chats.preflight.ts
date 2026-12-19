import type {
  ChatContextLink,
  ChatDraft,
  ChatRuntimeDescriptor,
} from "@rudderhq/shared";
import type { Request, Response } from "express";
import { HttpError } from "../errors.js";
import type { chatAssistantService } from "../services/chat-assistant.js";
import type {
  agentService,
  goalService,
  issueService,
  organizationService,
  projectService,
} from "../services/index.js";
import { assertCompanyAccess } from "./authz.js";

type DraftPreflightServices = {
  organizations: ReturnType<typeof organizationService>;
  issues: ReturnType<typeof issueService>;
  projects: ReturnType<typeof projectService>;
  agents: ReturnType<typeof agentService>;
  goals: ReturnType<typeof goalService>;
  assistant: ReturnType<typeof chatAssistantService>;
};

export function createChatDraftPreflight(services: DraftPreflightServices) {
  const contextEntities = {
    issue: { service: services.issues, name: "Issue" },
    project: { service: services.projects, name: "Project" },
    goal: { service: services.goals, name: "Goal" },
    agent: { service: services.agents, name: "Agent" },
  };
  const assertContextLinksBelongToCompany = async (
    orgId: string,
    contextLinks: Array<Pick<ChatContextLink, "entityType" | "entityId">>,
  ) => {
    for (const link of contextLinks) {
      const { service, name } = Object.hasOwn(contextEntities, link.entityType)
        ? contextEntities[link.entityType]
        : contextEntities.agent;
      const entity = await service.getById(link.entityId);
      if (!entity || entity.orgId !== orgId) {
        throw new HttpError(422, name + " context must belong to the same organization");
      }
    }
  };

  const preflightChatDraft = async (
    req: Request,
    res: Response,
    input: ChatDraft,
  ) => {
    const orgId = req.params.orgId as string;
    assertCompanyAccess(req, orgId);
    const organization = await services.organizations.getById(orgId);
    if (!organization) {
      res.status(404).json({ error: "Organization not found" });
      return null;
    }
    const contextLinks = input.contextLinks ?? [];
    await assertContextLinksBelongToCompany(orgId, contextLinks);
    let preferredAgentId = input.preferredAgentId ?? null;
    if (preferredAgentId) {
      const agent = await services.agents.getById(preferredAgentId);
      if (!agent || agent.orgId !== orgId || agent.status === "terminated") {
        res.status(422).json({ error: "Preferred agent must be available in the same organization" });
        return null;
      }
    } else {
      const [defaultAgent] = await services.agents.list(orgId);
      if (!defaultAgent) {
        res.status(422).json({ error: "Chat requires an available agent" });
        return null;
      }
      preferredAgentId = defaultAgent.id;
    }
    const availability: ChatRuntimeDescriptor =
      await services.assistant.getDraftChatAssistantAvailability({
        orgId,
        preferredAgentId,
        modelOverride: input.modelOverride ?? null,
        effortOverride: input.effortOverride ?? null,
        contextLinks,
        planMode: input.planMode ?? false,
      });
    return {
      orgId,
      organization,
      contextLinks,
      preferredAgentId,
      modelOverride: input.modelOverride ?? null,
      effortOverride: input.effortOverride ?? null,
      availability,
    };
  };

  return { assertContextLinksBelongToCompany, preflightChatDraft };
}
