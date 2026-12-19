import type {
  CalendarEventKind,
  CalendarEventStatus,
  CalendarOwnerType,
  CalendarSourceMode,
  CalendarSourceStatus,
  CalendarSourceType,
  CalendarVisibility,
} from "../constants.js";

interface CalendarRecord {
  id: string;
  orgId: string;
  ownerType: CalendarOwnerType;
  ownerUserId: string | null;
  ownerAgentId: string | null;
  externalProvider: string | null;
  externalCalendarId: string | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface CalendarSource extends CalendarRecord {
  type: CalendarSourceType;
  name: string;
  visibilityDefault: CalendarVisibility;
  status: CalendarSourceStatus;
  lastSyncedAt: Date | null;
  syncCursorJson: Record<string, unknown> | null;
}

export interface CalendarEventLinkedAgent {
  id: string;
  name: string;
  role: string;
  title: string | null;
  urlKey?: string | null;
}

export interface CalendarEventLinkedIssue {
  id: string;
  identifier: string | null;
  title: string;
  status: string;
  priority: string;
}

export interface CalendarEventLinkedAutomation {
  id: string;
  title: string;
}

export interface CalendarEvent extends CalendarRecord {
  sourceId: string | null;
  eventKind: CalendarEventKind;
  eventStatus: CalendarEventStatus;
  title: string;
  description: string | null;
  startAt: Date;
  endAt: Date;
  timezone: string;
  allDay: boolean;
  visibility: CalendarVisibility;
  issueId: string | null;
  projectId: string | null;
  goalId: string | null;
  approvalId: string | null;
  heartbeatRunId: string | null;
  activityId: string | null;
  sourceMode: CalendarSourceMode;
  externalEventId: string | null;
  externalEtag: string | null;
  externalUpdatedAt: Date | null;
  createdByUserId: string | null;
  updatedByUserId: string | null;
  deletedAt: Date | null;
  source?: Pick<CalendarSource, "id" | "type" | "name" | "visibilityDefault" | "externalProvider"> | null;
  agent?: CalendarEventLinkedAgent | null;
  issue?: CalendarEventLinkedIssue | null;
  automation?: CalendarEventLinkedAutomation | null;
}

export interface CalendarEventListResponse {
  events: CalendarEvent[];
}

export interface GoogleCalendarConnectResponse {
  status: "configuration_required" | "authorization_required";
  authUrl: string | null;
  source: CalendarSource;
  redirectUri?: string;
  requiredEnv?: string[];
  acceptedAliases?: string[];
  config?: GoogleCalendarOAuthConfig;
}

export interface GoogleCalendarSyncResponse {
  source: CalendarSource;
  importedCount: number;
  syncedSourceCount?: number;
}

export interface GoogleCalendarOAuthConfig {
  clientId: string;
  clientSecretConfigured: boolean;
  managedByEnv: boolean;
  redirectUri: string;
  requiredEnv: string[];
  acceptedAliases: string[];
}
