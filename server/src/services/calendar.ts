import type { Db } from "@rudderhq/db";
import {
  calendarEvents,
  calendarSources
} from "@rudderhq/db";
import type {
  CalendarSource,
  CalendarSourceStatus,
  CalendarVisibility,
  GoogleCalendarOAuthConfig,
  UpdateGoogleCalendarOAuthConfig
} from "@rudderhq/shared";
import { SECRET_PROVIDERS, type SecretProvider } from "@rudderhq/shared";
import { and, eq } from "drizzle-orm";
import { notFound, unprocessable } from "../errors.js";
import { secretService } from "./secrets.js";

type Actor = { userId?: string | null };
const GOOGLE_CALENDAR_OAUTH_SECRET_NAME = "google_calendar_oauth_credentials";
const GOOGLE_CALENDAR_REQUIRED_ENV = ["GOOGLE_CALENDAR_CLIENT_ID", "GOOGLE_CALENDAR_CLIENT_SECRET"] as const;
const GOOGLE_CALENDAR_ACCEPTED_ENV_ALIASES = ["GOOGLE_CLIENT_ID", "GOOGLE_CLIENT_SECRET"] as const;
type CalendarSourceRow = typeof calendarSources.$inferSelect;
type GoogleCredentials = { clientId: string; clientSecret: string; managedByEnv: boolean };

export interface CalendarEventFilters {
  start: Date;
  end: Date;
  agentIds?: string[];
  sourceIds?: string[];
  eventKinds?: string[];
  statuses?: string[];
}

function sanitizeSource(row: typeof calendarSources.$inferSelect): CalendarSource {
  const rawCursor = row.syncCursorJson ?? null;
  const cursor = rawCursor && typeof rawCursor === "object"
    ? {
      ...rawCursor,
      accessToken: typeof rawCursor.accessToken === "string" ? "[redacted]" : undefined,
      refreshToken: typeof rawCursor.refreshToken === "string" ? "[redacted]" : undefined,
    }
    : null;
  return {
    ...row,
    type: row.type as CalendarSource["type"],
    ownerType: row.ownerType as CalendarSource["ownerType"],
    visibilityDefault: row.visibilityDefault as CalendarSource["visibilityDefault"],
    status: row.status as CalendarSource["status"],
    syncCursorJson: cursor,
  };
}

function parseSyncCursor(value: Record<string, unknown> | null | undefined) {
  if (!value) return {};
  return value;
}

function envGoogleCredentials(): GoogleCredentials | null {
  const clientId = process.env.GOOGLE_CALENDAR_CLIENT_ID?.trim() || process.env.GOOGLE_CLIENT_ID?.trim() || "";
  const clientSecret = process.env.GOOGLE_CALENDAR_CLIENT_SECRET?.trim() || process.env.GOOGLE_CLIENT_SECRET?.trim() || "";
  return clientId && clientSecret ? { clientId, clientSecret, managedByEnv: true } : null;
}

function parseStoredGoogleCredentials(value: string): Omit<GoogleCredentials, "managedByEnv"> | null {
  try {
    const parsed = JSON.parse(value) as { clientId?: unknown; clientSecret?: unknown };
    const clientId = typeof parsed.clientId === "string" ? parsed.clientId.trim() : "";
    const clientSecret = typeof parsed.clientSecret === "string" ? parsed.clientSecret.trim() : "";
    return clientId && clientSecret ? { clientId, clientSecret } : null;
  } catch {
    return null;
  }
}

function serializeGoogleCredentials(credentials: Omit<GoogleCredentials, "managedByEnv">) {
  return JSON.stringify({
    clientId: credentials.clientId,
    clientSecret: credentials.clientSecret,
  });
}

function defaultSecretProvider(): SecretProvider {
  const configured = process.env.RUDDER_SECRETS_PROVIDER;
  return (
    configured && SECRET_PROVIDERS.includes(configured as SecretProvider)
      ? configured
      : "local_encrypted"
  ) as SecretProvider;
}

function googleCalendarIdForListItem(item: { id?: string; primary?: boolean }) {
  return item.primary ? "primary" : item.id?.trim() || null;
}

function sourceHasGoogleToken(source: CalendarSourceRow | null | undefined) {
  const cursor = parseSyncCursor(source?.syncCursorJson);
  return typeof cursor.accessToken === "string" || typeof cursor.refreshToken === "string";
}

export function calendarService(db: Db) {
  const secrets = secretService(db);

  async function storedGoogleCredentials(orgId: string): Promise<GoogleCredentials | null> {
    const secret = await secrets.getByName(orgId, GOOGLE_CALENDAR_OAUTH_SECRET_NAME);
    if (!secret) return null;
    const value = await secrets.resolveSecretValue(orgId, secret.id, "latest");
    const credentials = parseStoredGoogleCredentials(value);
    return credentials ? { ...credentials, managedByEnv: false } : null;
  }

  async function googleCredentials(orgId: string): Promise<GoogleCredentials | null> {
    return envGoogleCredentials() ?? await storedGoogleCredentials(orgId);
  }

  async function googleOAuthConfig(orgId: string, redirectUri: string): Promise<GoogleCalendarOAuthConfig> {
    const credentials = await googleCredentials(orgId);
    return {
      clientId: credentials?.clientId ?? "",
      clientSecretConfigured: !!credentials,
      managedByEnv: credentials?.managedByEnv ?? false,
      redirectUri,
      requiredEnv: [...GOOGLE_CALENDAR_REQUIRED_ENV],
      acceptedAliases: [...GOOGLE_CALENDAR_ACCEPTED_ENV_ALIASES],
    };
  }

  async function updateGoogleOAuthConfig(
    orgId: string,
    input: UpdateGoogleCalendarOAuthConfig,
    redirectUri: string,
    actor?: Actor,
  ): Promise<GoogleCalendarOAuthConfig> {
    if (envGoogleCredentials()) {
      throw unprocessable("Google Calendar OAuth is managed by server environment variables");
    }

    const existingSecret = await secrets.getByName(orgId, GOOGLE_CALENDAR_OAUTH_SECRET_NAME);
    if (input.clear) {
      if (existingSecret) await secrets.remove(existingSecret.id);
      return googleOAuthConfig(orgId, redirectUri);
    }

    const existingCredentials = existingSecret
      ? parseStoredGoogleCredentials(await secrets.resolveSecretValue(orgId, existingSecret.id, "latest"))
      : null;
    const clientId = input.clientId?.trim() || existingCredentials?.clientId || "";
    const clientSecret = input.clientSecret?.trim() || existingCredentials?.clientSecret || "";
    if (!clientId) throw unprocessable("Google Calendar client ID is required");
    if (!clientSecret) throw unprocessable("Google Calendar client secret is required");

    const value = serializeGoogleCredentials({ clientId, clientSecret });
    if (existingSecret) {
      await secrets.rotate(existingSecret.id, { value }, { userId: actor?.userId ?? "board", agentId: null });
    } else {
      await secrets.create(
        orgId,
        {
          name: GOOGLE_CALENDAR_OAUTH_SECRET_NAME,
          provider: defaultSecretProvider(),
          value,
          description: "Google Calendar OAuth client credentials used for read-only calendar import.",
        },
        { userId: actor?.userId ?? "board", agentId: null },
      );
    }
    return googleOAuthConfig(orgId, redirectUri);
  }

  async function assertSourceOrg(orgId: string, sourceId: string | null | undefined) {
    if (!sourceId) return null;
    const source = await db
      .select()
      .from(calendarSources)
      .where(and(eq(calendarSources.id, sourceId), eq(calendarSources.orgId, orgId)))
      .then((rows) => rows[0] ?? null);
    if (!source) throw notFound("Calendar source not found");
    return source;
  }

  async function getOrCreateGoogleSource(orgId: string, actor?: Actor, status: CalendarSourceStatus = "disconnected") {
    const existing = await db
      .select()
      .from(calendarSources)
      .where(
        and(
          eq(calendarSources.orgId, orgId),
          eq(calendarSources.type, "google_calendar"),
          eq(calendarSources.externalProvider, "google_calendar"),
          eq(calendarSources.externalCalendarId, "primary"),
        ),
      )
      .then((rows) => rows[0] ?? null);
    if (existing) return existing;
    const [created] = await db
      .insert(calendarSources)
      .values({
        orgId,
        type: "google_calendar",
        name: "Google Calendar",
        ownerType: "user",
        ownerUserId: actor?.userId ?? "board",
        externalProvider: "google_calendar",
        externalCalendarId: "primary",
        visibilityDefault: "full",
        status,
      })
      .returning();
    return created!;
  }

  async function listGoogleSourceRows(orgId: string) {
    const rows = await db
      .select()
      .from(calendarSources)
      .where(
        and(
          eq(calendarSources.orgId, orgId),
          eq(calendarSources.type, "google_calendar"),
          eq(calendarSources.externalProvider, "google_calendar"),
        ),
      );
    return rows.sort((a, b) => {
      const aPrimary = a.externalCalendarId === "primary" ? 0 : 1;
      const bPrimary = b.externalCalendarId === "primary" ? 0 : 1;
      if (aPrimary !== bPrimary) return aPrimary - bPrimary;
      return a.name.localeCompare(b.name);
    });
  }

  async function findGoogleCredentialSource(orgId: string, preferred?: CalendarSourceRow | null) {
    if (preferred && preferred.type === "google_calendar" && sourceHasGoogleToken(preferred)) return preferred;
    const sources = await listGoogleSourceRows(orgId);
    return sources.find(sourceHasGoogleToken) ?? preferred ?? sources[0] ?? null;
  }

  async function ensureGoogleAccessToken(orgId: string, source: CalendarSourceRow | null) {
    if (!source) return null;
    const cursor = parseSyncCursor(source.syncCursorJson);
    const accessToken = typeof cursor.accessToken === "string" ? cursor.accessToken : null;
    const refreshToken = typeof cursor.refreshToken === "string" ? cursor.refreshToken : null;
    const expiresAt = typeof cursor.expiresAt === "string" ? new Date(cursor.expiresAt).getTime() : null;
    if (accessToken && source.status !== "error" && (!expiresAt || expiresAt > Date.now() + 60_000)) {
      return { source, accessToken };
    }
    if (!refreshToken) {
      return accessToken ? { source, accessToken } : null;
    }
    const credentials = await googleCredentials(orgId);
    if (!credentials) return null;

    const response = await fetch("https://oauth2.googleapis.com/token", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        client_id: credentials.clientId,
        client_secret: credentials.clientSecret,
        refresh_token: refreshToken,
        grant_type: "refresh_token",
      }),
    });
    if (!response.ok) {
      await db
        .update(calendarSources)
        .set({ status: "error", updatedAt: new Date() })
        .where(eq(calendarSources.id, source.id));
      return null;
    }
    const token = await response.json() as {
      access_token?: string;
      expires_in?: number;
      token_type?: string;
      scope?: string;
    };
    const nextAccessToken = token.access_token ?? accessToken;
    if (!nextAccessToken) return null;
    const [updated] = await db
      .update(calendarSources)
      .set({
        syncCursorJson: {
          ...cursor,
          accessToken: nextAccessToken,
          refreshToken,
          tokenType: token.token_type ?? cursor.tokenType,
          scope: token.scope ?? cursor.scope,
          expiresAt: token.expires_in ? new Date(Date.now() + token.expires_in * 1000).toISOString() : cursor.expiresAt ?? null,
        },
        status: source.status === "paused" ? "paused" : "active",
        updatedAt: new Date(),
      })
      .where(eq(calendarSources.id, source.id))
      .returning();
    return { source: updated!, accessToken: nextAccessToken };
  }

  async function refreshGoogleCalendarSources(orgId: string, credentialSource: CalendarSourceRow, accessToken: string, actor?: Actor) {
    const response = await fetch("https://www.googleapis.com/calendar/v3/users/me/calendarList", {
      headers: { authorization: `Bearer ${accessToken}` },
    });
    if (!response.ok) return [];
    const body = await response.json() as {
      items?: Array<{
        id?: string;
        summary?: string;
        primary?: boolean;
        selected?: boolean;
        hidden?: boolean;
        backgroundColor?: string;
      }>;
    };
    const existingSources = await listGoogleSourceRows(orgId);
    const existingByExternalId = new Map(
      existingSources
        .filter((source) => source.externalCalendarId)
        .map((source) => [source.externalCalendarId!, source]),
    );
    const refreshed: CalendarSourceRow[] = [];
    for (const item of body.items ?? []) {
      const externalCalendarId = googleCalendarIdForListItem(item);
      if (!externalCalendarId) continue;
      const existing = existingByExternalId.get(externalCalendarId)
        ?? (item.primary ? credentialSource : null);
      const name = item.summary?.trim() || (item.primary ? "Primary calendar" : externalCalendarId);
      const metadataCursor = {
        ...(existing?.syncCursorJson ?? {}),
        googleCalendarPrimary: item.primary === true,
        googleCalendarHidden: item.hidden === true,
        googleCalendarColor: item.backgroundColor ?? null,
      };
      const shouldEnableByDefault = item.primary === true || item.selected !== false;
      const status: CalendarSourceStatus = existing
        ? existing.status === "paused" ? "paused" : "active"
        : shouldEnableByDefault ? "active" : "paused";
      const values = {
        orgId,
        type: "google_calendar",
        name,
        ownerType: "user",
        ownerUserId: existing?.ownerUserId ?? credentialSource.ownerUserId ?? actor?.userId ?? "board",
        ownerAgentId: null,
        externalProvider: "google_calendar",
        externalCalendarId,
        visibilityDefault: existing?.visibilityDefault ?? credentialSource.visibilityDefault ?? "full",
        status,
        syncCursorJson: externalCalendarId === "primary"
          ? {
            ...metadataCursor,
            ...parseSyncCursor(credentialSource.syncCursorJson),
            googleCalendarPrimary: true,
            googleCalendarHidden: item.hidden === true,
            googleCalendarColor: item.backgroundColor ?? null,
          }
          : metadataCursor,
        updatedAt: new Date(),
      } satisfies Partial<typeof calendarSources.$inferInsert>;

      if (existing) {
        const [updated] = await db
          .update(calendarSources)
          .set(values)
          .where(eq(calendarSources.id, existing.id))
          .returning();
        refreshed.push(updated!);
      } else {
        const [created] = await db
          .insert(calendarSources)
          .values(values as typeof calendarSources.$inferInsert)
          .returning();
        refreshed.push(created!);
      }
    }
    return refreshed;
  }

  async function syncOneGoogleCalendar(orgId: string, source: CalendarSourceRow, accessToken: string) {
    const timeMin = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString();
    const timeMax = new Date(Date.now() + 90 * 24 * 60 * 60 * 1000).toISOString();
    const params = new URLSearchParams({
      singleEvents: "true",
      orderBy: "startTime",
      timeMin,
      timeMax,
    });
    const calendarId = source.externalCalendarId ?? "primary";
    const response = await fetch(`https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(calendarId)}/events?${params.toString()}`, {
      headers: { authorization: `Bearer ${accessToken}` },
    });
    if (!response.ok) {
      const [updated] = await db
        .update(calendarSources)
        .set({ status: "error", updatedAt: new Date() })
        .where(eq(calendarSources.id, source.id))
        .returning();
      return { source: updated!, importedCount: 0 };
    }
    const body = await response.json() as {
      items?: Array<{
        id?: string;
        summary?: string;
        visibility?: string;
        status?: string;
        etag?: string;
        updated?: string;
        start?: { dateTime?: string; date?: string; timeZone?: string };
        end?: { dateTime?: string; date?: string; timeZone?: string };
      }>;
    };
    let importedCount = 0;
    for (const item of body.items ?? []) {
      if (!item.id || item.status === "cancelled") continue;
      const startRaw = item.start?.dateTime ?? item.start?.date;
      const endRaw = item.end?.dateTime ?? item.end?.date;
      if (!startRaw || !endRaw) continue;
      const allDay = !item.start?.dateTime;
      const visibility: CalendarVisibility = item.visibility === "private"
        ? "private"
        : source.visibilityDefault as CalendarVisibility;
      const title = visibility !== "full"
        ? "Busy"
        : item.summary?.trim() || "Busy";
      const created = await upsertImportedGoogleEvent({
        orgId,
        sourceId: source.id,
        calendarId,
        title,
        startAt: new Date(startRaw),
        endAt: new Date(endRaw),
        timezone: item.start?.timeZone ?? "UTC",
        allDay,
        visibility,
        externalEventId: item.id,
        externalEtag: item.etag ?? null,
        externalUpdatedAt: item.updated ? new Date(item.updated) : null,
      });
      if (created) importedCount += 1;
    }
    const [updated] = await db
      .update(calendarSources)
      .set({
        status: "active",
        lastSyncedAt: new Date(),
        updatedAt: new Date(),
      })
      .where(eq(calendarSources.id, source.id))
      .returning();
    return { source: updated!, importedCount };
  }

  async function upsertImportedGoogleEvent(params: {
    orgId: string;
    sourceId: string;
    calendarId: string;
    title: string;
    startAt: Date;
    endAt: Date;
    timezone: string;
    allDay: boolean;
    visibility: CalendarVisibility;
    externalEventId: string;
    externalEtag: string | null;
    externalUpdatedAt: Date | null;
  }) {
    const existing = await db
      .select({ id: calendarEvents.id })
      .from(calendarEvents)
      .where(
        and(
          eq(calendarEvents.orgId, params.orgId),
          eq(calendarEvents.externalProvider, "google_calendar"),
          eq(calendarEvents.externalCalendarId, params.calendarId),
          eq(calendarEvents.externalEventId, params.externalEventId),
        ),
      )
      .then((rows) => rows[0] ?? null);
    const values = {
      orgId: params.orgId,
      sourceId: params.sourceId,
      eventKind: "external_event",
      eventStatus: "external",
      ownerType: "user",
      title: params.title,
      startAt: params.startAt,
      endAt: params.endAt,
      timezone: params.timezone,
      allDay: params.allDay,
      visibility: params.visibility,
      sourceMode: "imported",
      externalProvider: "google_calendar",
      externalCalendarId: params.calendarId,
      externalEventId: params.externalEventId,
      externalEtag: params.externalEtag,
      externalUpdatedAt: params.externalUpdatedAt,
      updatedAt: new Date(),
      deletedAt: null,
    } satisfies Partial<typeof calendarEvents.$inferInsert>;
    if (existing) {
      await db.update(calendarEvents).set(values).where(eq(calendarEvents.id, existing.id));
      return false;
    }
    await db.insert(calendarEvents).values(values as typeof calendarEvents.$inferInsert);
    return true;
  }

  return {
    getGoogleOAuthConfig: googleOAuthConfig,

    updateGoogleOAuthConfig,

    async connectGoogle(orgId: string, redirectUri: string, actor?: Actor) {
      const credentials = await googleCredentials(orgId);
      let source = await getOrCreateGoogleSource(orgId, actor, credentials ? "disconnected" : "error");
      if (!credentials) {
        return {
          status: "configuration_required" as const,
          authUrl: null,
          source: sanitizeSource(source),
          redirectUri,
          requiredEnv: [...GOOGLE_CALENDAR_REQUIRED_ENV],
          acceptedAliases: [...GOOGLE_CALENDAR_ACCEPTED_ENV_ALIASES],
          config: await googleOAuthConfig(orgId, redirectUri),
        };
      }
      if (source.status === "error" && !sourceHasGoogleToken(source)) {
        const [updated] = await db
          .update(calendarSources)
          .set({ status: "disconnected", updatedAt: new Date() })
          .where(eq(calendarSources.id, source.id))
          .returning();
        source = updated ?? source;
      }
      const state = Buffer.from(JSON.stringify({ orgId, sourceId: source.id })).toString("base64url");
      const params = new URLSearchParams({
        client_id: credentials.clientId,
        redirect_uri: redirectUri,
        response_type: "code",
        scope: "https://www.googleapis.com/auth/calendar.readonly",
        access_type: "offline",
        include_granted_scopes: "true",
        prompt: "consent",
        state,
      });
      return {
        status: "authorization_required" as const,
        authUrl: `https://accounts.google.com/o/oauth2/v2/auth?${params.toString()}`,
        source: sanitizeSource(source),
        config: await googleOAuthConfig(orgId, redirectUri),
      };
    },

    async completeGoogleCallback(orgId: string, input: { code: string; state?: string | null; redirectUri: string }, actor?: Actor) {
      const credentials = await googleCredentials(orgId);
      if (!credentials) throw unprocessable("Google Calendar OAuth is not configured");
      let sourceId: string | null = null;
      if (input.state) {
        try {
          const parsed = JSON.parse(Buffer.from(input.state, "base64url").toString("utf8")) as { sourceId?: string; orgId?: string };
          if (parsed.orgId === orgId && typeof parsed.sourceId === "string") {
            sourceId = parsed.sourceId;
          }
        } catch {
          sourceId = null;
        }
      }
      const source = sourceId
        ? await assertSourceOrg(orgId, sourceId)
        : await getOrCreateGoogleSource(orgId, actor);
      const response = await fetch("https://oauth2.googleapis.com/token", {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          code: input.code,
          client_id: credentials.clientId,
          client_secret: credentials.clientSecret,
          redirect_uri: input.redirectUri,
          grant_type: "authorization_code",
        }),
      });
      if (!response.ok) {
        throw unprocessable(`Google Calendar authorization failed: ${response.status}`);
      }
      const token = await response.json() as {
        access_token?: string;
        refresh_token?: string;
        expires_in?: number;
        token_type?: string;
        scope?: string;
      };
      const cursor = parseSyncCursor(source?.syncCursorJson);
      const [updated] = await db
        .update(calendarSources)
        .set({
          status: "active",
          syncCursorJson: {
            ...cursor,
            accessToken: token.access_token,
            refreshToken: token.refresh_token ?? cursor.refreshToken,
            tokenType: token.token_type,
            scope: token.scope,
            expiresAt: token.expires_in ? new Date(Date.now() + token.expires_in * 1000).toISOString() : null,
          },
          updatedAt: new Date(),
        })
        .where(eq(calendarSources.id, source!.id))
        .returning();
      if (token.access_token) {
        await refreshGoogleCalendarSources(orgId, updated!, token.access_token, actor);
      }
      return sanitizeSource(updated!);
    },

    async syncGoogle(orgId: string, sourceId?: string | null) {
      const requestedSource = sourceId
        ? await assertSourceOrg(orgId, sourceId)
        : await getOrCreateGoogleSource(orgId);
      if (!requestedSource || requestedSource.type !== "google_calendar") {
        throw unprocessable("Calendar source is not a Google Calendar source");
      }
      const credentialSource = await findGoogleCredentialSource(orgId, requestedSource);
      const token = await ensureGoogleAccessToken(orgId, credentialSource);
      if (!token) {
        return { source: sanitizeSource(requestedSource), importedCount: 0, syncedSourceCount: 0 };
      }

      await refreshGoogleCalendarSources(orgId, token.source, token.accessToken);
      const refreshedRequestedSource = sourceId
        ? (await assertSourceOrg(orgId, sourceId))!
        : requestedSource;
      const targets = sourceId
        ? [refreshedRequestedSource]
        : (await listGoogleSourceRows(orgId)).filter((source) => source.status === "active");
      let importedCount = 0;
      let responseSource = refreshedRequestedSource;
      let syncedSourceCount = 0;
      for (const target of targets) {
        if (target.type !== "google_calendar") continue;
        const result = await syncOneGoogleCalendar(orgId, target, token.accessToken);
        importedCount += result.importedCount;
        syncedSourceCount += 1;
        if (target.id === refreshedRequestedSource.id || !sourceId) {
          responseSource = result.source;
        }
      }
      return { source: sanitizeSource(responseSource), importedCount, syncedSourceCount };
    },
  };
}
