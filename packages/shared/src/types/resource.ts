import type {
  OrganizationResourceKind,
  OrganizationResourceSourceType,
  ProjectResourceAttachmentRole,
} from "../constants.js";

export interface OrganizationResource {
  id: string;
  orgId: string;
  name: string;
  kind: OrganizationResourceKind;
  sourceType: OrganizationResourceSourceType;
  locator: string;
  description: string | null;
  metadata: Record<string, unknown> | null;
  createdAt: Date;
  updatedAt: Date;
}

interface OrganizationResourceInput {
  name: string;
  kind: OrganizationResourceKind;
  sourceType?: OrganizationResourceSourceType;
  locator: string;
  description?: string | null;
  metadata?: Record<string, unknown> | null;
}

export interface CreateOrganizationResourceRequest extends OrganizationResourceInput {}

export interface UpdateOrganizationResourceRequest extends Partial<OrganizationResourceInput> {}

export interface ProjectResourceAttachment {
  id: string;
  orgId: string;
  projectId: string;
  resourceId: string;
  role: ProjectResourceAttachmentRole;
  note: string | null;
  sortOrder: number;
  isPrimary: boolean;
  resource: OrganizationResource;
  createdAt: Date;
  updatedAt: Date;
}

interface AttachmentOptions {
  role?: ProjectResourceAttachmentRole;
  note?: string | null;
  sortOrder?: number;
  isPrimary?: boolean;
}

export interface ProjectResourceAttachmentInput extends AttachmentOptions {
  resourceId: string;
}

export interface UpdateProjectResourceAttachmentRequest extends AttachmentOptions {}

export interface CreateProjectInlineResourceInput extends CreateOrganizationResourceRequest, AttachmentOptions {}
