"use server";
import { z } from "zod";
import { revalidatePath } from "next/cache";
import { prisma } from "@/lib/prisma";
import { getSession } from "@/lib/session";
import { formatInAct, zonedInputToUtc } from "@/lib/tz";
import { deleteAssetsFor } from "@/lib/files";
import {
  entryFieldsSchema,
  buildTimes,
  diffMaterial,
  type EntryFields,
  type MaterialSnapshot,
} from "@/lib/entry-form";
import {
  actMemberIds,
  entryParticipantIds,
  createNotifications,
  emailNotifications,
  type NotificationInput,
} from "@/lib/notifications";
import {
  AuthorizationError,
  requireCapability,
  type SessionUser,
} from "@/lib/permissions";
import { runAction, type ActionResult } from "@/lib/action";

async function requireUser(): Promise<SessionUser> {
  const session = await getSession();
  if (!session) throw new AuthorizationError("You must be signed in.");
  return session;
}

async function actContext(actId: string) {
  return prisma.act.findUnique({
    where: { id: actId },
    select: { id: true, slug: true, timezone: true },
  });
}

async function entryContext(entryId: string) {
  return prisma.calendarEntry.findUnique({
    where: { id: entryId },
    select: { id: true, actId: true, act: { select: { slug: true, timezone: true } } },
  });
}

type EntryInput = EntryFields;

async function validateEventType(
  kind: "REHEARSAL" | "EVENT",
  eventTypeId: string | null | undefined,
  actId: string,
): Promise<string | null | { error: string }> {
  if (kind !== "EVENT") return null;
  if (!eventTypeId) return { error: "Choose an event type for events." };
  const et = await prisma.eventType.findFirst({
    where: { id: eventTypeId, OR: [{ actId: null }, { actId }] },
    select: { id: true },
  });
  if (!et) return { error: "Invalid event type." };
  return eventTypeId;
}

/**
 * Validate member ids against the act's memberships. Omitted = all members.
 */
async function resolveMemberIds(
  actId: string,
  memberIds: string[] | undefined,
): Promise<{ ok: true; ids: string[] } | { ok: false; error: string }> {
  const all = await actMemberIds(actId);
  if (!memberIds) return { ok: true, ids: all };
  const valid = new Set(all);
  const ids = [...new Set(memberIds)];
  if (ids.some((id) => !valid.has(id))) {
    return { ok: false, error: "Some selected members aren't part of this act." };
  }
  return { ok: true, ids };
}

export async function createCalendarEntry(
  input: EntryInput & { actId: string; memberIds?: string[] },
): Promise<ActionResult<{ id: string }>> {
  return runAction(async () => {
    const user = await requireUser();
    const { actId, memberIds, ...rest } = z
      .object({ actId: z.string().min(1), memberIds: z.array(z.string().min(1)).optional() })
      .and(entryFieldsSchema)
      .parse(input);
    await requireCapability(user, actId, "calendar:write");

    const act = await actContext(actId);
    if (!act) return { ok: false, error: "Act not found." };

    const built = buildTimes(rest, act.timezone);
    if (!built.ok) return { ok: false, error: built.error };
    const times = built.times;


    const et = await validateEventType(rest.kind, rest.eventTypeId, actId);
    if (et && typeof et === "object") return { ok: false, error: et.error };

    const members = await resolveMemberIds(actId, memberIds);
    if (!members.ok) return { ok: false, error: members.error };

    const entry = await prisma.calendarEntry.create({
      data: {
        actId,
        kind: rest.kind,
        eventTypeId: rest.kind === "EVENT" ? (et as string) : null,
        title: rest.title,
        startsAt: times.startsAt,
        loadInAt: times.loadInAt,
        soundcheckAt: times.soundcheckAt,
        downbeatAt: times.downbeatAt,
        loadOutAt: times.loadOutAt,
        locationName: rest.locationName || null,
        locationAddress: rest.locationAddress || null,
        locationUrl: rest.locationUrl || null,
        notes: rest.notes || null,
        createdById: user.id,
        participants: {
          createMany: { data: members.ids.map((userId) => ({ userId })) },
        },
      },
      select: { id: true },
    });
    revalidatePath(`/acts/${act.slug}/calendar`);
    return { ok: true, data: { id: entry.id } };
  });
}

export async function updateCalendarEntry(
  input: EntryInput & { entryId: string; notifyMembers?: boolean },
): Promise<ActionResult> {
  return runAction(async () => {
    const user = await requireUser();
    const { entryId, notifyMembers = true, ...rest } = z
      .object({ entryId: z.string().min(1), notifyMembers: z.boolean().optional() })
      .and(entryFieldsSchema)
      .parse(input);

    const existing = await prisma.calendarEntry.findUnique({
      where: { id: entryId },
      include: { act: { select: { slug: true, timezone: true, name: true } } },
    });
    if (!existing) return { ok: false, error: "Entry not found." };
    await requireCapability(user, existing.actId, "calendar:write");

    const built = buildTimes(rest, existing.act.timezone);
    if (!built.ok) return { ok: false, error: built.error };
    const times = built.times;

    const et = await validateEventType(rest.kind, rest.eventTypeId, existing.actId);
    if (et && typeof et === "object") return { ok: false, error: et.error };
    const eventTypeId = rest.kind === "EVENT" ? (et as string) : null;

    // Change protection on CONFIRMED entries (§17.2): compare material fields.
    let materialChanges: { field: string; old: string | null; new: string | null }[] = [];
    if (existing.status === "CONFIRMED") {
      const before: MaterialSnapshot = {
        startsAt: existing.startsAt,
        loadInAt: existing.loadInAt,
        soundcheckAt: existing.soundcheckAt,
        downbeatAt: existing.downbeatAt,
        loadOutAt: existing.loadOutAt,
        locationName: existing.locationName,
        locationAddress: existing.locationAddress,
        locationUrl: existing.locationUrl,
        eventTypeId: existing.eventTypeId,
        kind: existing.kind,
      };
      const after: MaterialSnapshot = {
        startsAt: times.startsAt,
        loadInAt: times.loadInAt,
        soundcheckAt: times.soundcheckAt,
        downbeatAt: times.downbeatAt,
        loadOutAt: times.loadOutAt,
        locationName: rest.locationName || null,
        locationAddress: rest.locationAddress || null,
        locationUrl: rest.locationUrl || null,
        eventTypeId,
        kind: rest.kind,
      };
      materialChanges = diffMaterial(before, after);
    }

    const changed = materialChanges.length > 0;
    // A silent save still logs the change but doesn't bump the version, so
    // members aren't flagged "re-confirm pending" without being told.
    const bumped = changed && notifyMembers;

    await prisma.$transaction(async (tx) => {
      await tx.calendarEntry.update({
        where: { id: entryId },
        data: {
          kind: rest.kind,
          eventTypeId,
          title: rest.title,
          startsAt: times.startsAt,
          loadInAt: times.loadInAt,
          soundcheckAt: times.soundcheckAt,
          downbeatAt: times.downbeatAt,
          loadOutAt: times.loadOutAt,
          locationName: rest.locationName || null,
          locationAddress: rest.locationAddress || null,
          locationUrl: rest.locationUrl || null,
          notes: rest.notes || null,
          ...(bumped ? { version: { increment: 1 } } : {}),
        },
      });
      if (changed) {
        await tx.entryChangeLog.create({
          data: { entryId, changedById: user.id, changes: materialChanges },
        });
      }
      if (bumped) {
        const memberIds = await entryParticipantIds(entryId, tx);
        await createNotifications(tx, memberIds, changedNotification(existing));
      }
    });

    if (bumped) {
      const memberIds = await entryParticipantIds(entryId);
      await emailNotifications(memberIds, changedNotification(existing));
    }

    revalidatePath(`/acts/${existing.act.slug}/calendar`);
    revalidatePath(`/acts/${existing.act.slug}/calendar/${entryId}`);
    return { ok: true };
  });
}

function changedNotification(entry: {
  id: string;
  title: string;
  startsAt: Date;
  act: { slug: string; timezone: string; name: string };
}): NotificationInput {
  const when = formatInAct(entry.startsAt, entry.act.timezone, "EEE d MMM yyyy, HH:mm");
  return {
    type: "ENTRY_CHANGED",
    title: `Updated: ${entry.title} (${entry.act.name})`,
    body: `Details changed for "${entry.title}" on ${when}. Please re-confirm your attendance.`,
    linkPath: `/acts/${entry.act.slug}/calendar/${entry.id}`,
  };
}

export async function updateEntryNotes(input: {
  entryId: string;
  notes: string;
}): Promise<ActionResult> {
  return runAction(async () => {
    const user = await requireUser();
    const { entryId, notes } = z
      .object({ entryId: z.string().min(1), notes: z.string().max(10000) })
      .parse(input);
    const ctx = await entryContext(entryId);
    if (!ctx) return { ok: false, error: "Entry not found." };
    await requireCapability(user, ctx.actId, "entry:addNotes");
    await prisma.calendarEntry.update({
      where: { id: entryId },
      data: { notes: notes || null },
    });
    revalidatePath(`/acts/${ctx.act.slug}/calendar/${entryId}`);
    return { ok: true };
  });
}

export async function deleteCalendarEntry(input: {
  entryId: string;
}): Promise<ActionResult> {
  return runAction(async () => {
    const user = await requireUser();
    const { entryId } = z.object({ entryId: z.string().min(1) }).parse(input);
    const ctx = await entryContext(entryId);
    if (!ctx) return { ok: false, error: "Entry not found." };
    await requireCapability(user, ctx.actId, "calendar:write");

    // Cascade removes attendance/setlists/items; clean polymorphic files.
    await prisma.$transaction(async (tx) => {
      await deleteAssetsFor("CALENDAR_ENTRY", entryId, tx);
      await tx.calendarEntry.delete({ where: { id: entryId } });
    });
    revalidatePath(`/acts/${ctx.act.slug}/calendar`);
    return { ok: true };
  });
}

/** Duplicate an entry to a new start (§14.13). Copies the set list reference and members, not attendance. */
export async function duplicateEntry(input: {
  entryId: string;
  startsAt: string;
}): Promise<ActionResult<{ id: string }>> {
  return runAction(async () => {
    const user = await requireUser();
    const { entryId, startsAt } = z
      .object({ entryId: z.string().min(1), startsAt: z.string().min(1) })
      .parse(input);
    const ctx = await entryContext(entryId);
    if (!ctx) return { ok: false, error: "Entry not found." };
    await requireCapability(user, ctx.actId, "calendar:write");

    const src = await prisma.calendarEntry.findUnique({
      where: { id: entryId },
      include: { participants: { select: { userId: true } } },
    });
    if (!src) return { ok: false, error: "Entry not found." };

    const newStart = zonedInputToUtc(startsAt, ctx.act.timezone);

    const created = await prisma.calendarEntry.create({
      data: {
        actId: src.actId,
        kind: src.kind,
        eventTypeId: src.eventTypeId,
        title: `${src.title} (copy)`,
        startsAt: newStart,
        locationName: src.locationName,
        locationAddress: src.locationAddress,
        locationUrl: src.locationUrl,
        notes: src.notes,
        setListId: src.setListId,
        createdById: user.id,
        participants: {
          createMany: { data: src.participants.map((p) => ({ userId: p.userId })) },
        },
      },
      select: { id: true },
    });

    revalidatePath(`/acts/${ctx.act.slug}/calendar`);
    return { ok: true, data: { id: created.id } };
  });
}

// ---- Attendance (§16.5) ----

export async function setAttendance(input: {
  entryId: string;
  statusKey: string | null;
}): Promise<ActionResult> {
  return runAction(async () => {
    const user = await requireUser();
    const { entryId, statusKey } = z
      .object({
        entryId: z.string().min(1),
        statusKey: z.string().nullable(),
      })
      .parse(input);
    const entry = await prisma.calendarEntry.findUnique({
      where: { id: entryId },
      select: { actId: true, status: true, version: true, act: { select: { slug: true } } },
    });
    if (!entry) return { ok: false, error: "Entry not found." };
    await requireCapability(user, entry.actId, "attendance:setOwn");

    if (statusKey === null) {
      await prisma.attendance
        .delete({ where: { entryId_userId: { entryId, userId: user.id } } })
        .catch(() => undefined);
    } else {
      const status = await prisma.attendanceStatus.findUnique({
        where: { key: statusKey },
      });
      if (!status) return { ok: false, error: "Invalid status." };
      await prisma.$transaction(async (tx) => {
        await tx.attendance.upsert({
          where: { entryId_userId: { entryId, userId: user.id } },
          create: { entryId, userId: user.id, statusKey },
          update: { statusKey },
        });
        // On a CONFIRMED entry, setting your status is itself an on-record
        // acknowledgement at the current version (§17.2).
        if (entry.status === "CONFIRMED") {
          await tx.entryAcknowledgement.upsert({
            where: { entryId_userId: { entryId, userId: user.id } },
            create: { entryId, userId: user.id, versionAtAck: entry.version },
            update: { versionAtAck: entry.version, acknowledgedAt: new Date() },
          });
        }
      });
    }
    revalidatePath(`/acts/${entry.act.slug}/calendar/${entryId}`);
    return { ok: true };
  });
}

/**
 * Explicit attendance acknowledgement by a pending/stale member (§17.2). Sets
 * the caller's status and records the acknowledgement at the current version.
 */
export async function acknowledgeEntry(input: {
  entryId: string;
  statusKey: string;
}): Promise<ActionResult> {
  return runAction(async () => {
    const user = await requireUser();
    const { entryId, statusKey } = z
      .object({ entryId: z.string().min(1), statusKey: z.string().min(1) })
      .parse(input);
    const entry = await prisma.calendarEntry.findUnique({
      where: { id: entryId },
      select: { actId: true, version: true, act: { select: { slug: true } } },
    });
    if (!entry) return { ok: false, error: "Entry not found." };
    await requireCapability(user, entry.actId, "booking:respond");

    const status = await prisma.attendanceStatus.findUnique({ where: { key: statusKey } });
    if (!status) return { ok: false, error: "Invalid status." };

    await prisma.$transaction(async (tx) => {
      await tx.attendance.upsert({
        where: { entryId_userId: { entryId, userId: user.id } },
        create: { entryId, userId: user.id, statusKey },
        update: { statusKey },
      });
      await tx.entryAcknowledgement.upsert({
        where: { entryId_userId: { entryId, userId: user.id } },
        create: { entryId, userId: user.id, versionAtAck: entry.version },
        update: { versionAtAck: entry.version, acknowledgedAt: new Date() },
      });
    });
    revalidatePath(`/acts/${entry.act.slug}/calendar/${entryId}`);
    return { ok: true };
  });
}

/** Cancel a confirmed (or any) gig entry (§17.2): status → CANCELLED, logged. */
export async function cancelCalendarEntry(input: {
  entryId: string;
}): Promise<ActionResult> {
  return runAction(async () => {
    const user = await requireUser();
    const { entryId } = z.object({ entryId: z.string().min(1) }).parse(input);
    const entry = await prisma.calendarEntry.findUnique({
      where: { id: entryId },
      include: { act: { select: { slug: true, timezone: true, name: true } } },
    });
    if (!entry) return { ok: false, error: "Entry not found." };
    await requireCapability(user, entry.actId, "booking:manage");
    if (entry.status === "CANCELLED") return { ok: true };

    const note: NotificationInput = {
      type: "BOOKING_CANCELLED",
      title: `Cancelled: ${entry.title} (${entry.act.name})`,
      body: `"${entry.title}" on ${formatInAct(entry.startsAt, entry.act.timezone, "EEE d MMM yyyy, HH:mm")} has been cancelled.`,
      linkPath: `/acts/${entry.act.slug}/calendar/${entryId}`,
    };

    await prisma.$transaction(async (tx) => {
      await tx.calendarEntry.update({
        where: { id: entryId },
        data: { status: "CANCELLED", version: { increment: 1 } },
      });
      await tx.entryChangeLog.create({
        data: {
          entryId,
          changedById: user.id,
          changes: [{ field: "status", old: entry.status, new: "CANCELLED" }],
        },
      });
      const memberIds = await entryParticipantIds(entryId, tx);
      await createNotifications(tx, memberIds, note);
    });
    await emailNotifications(await entryParticipantIds(entryId), note);

    revalidatePath(`/acts/${entry.act.slug}/calendar`);
    revalidatePath(`/acts/${entry.act.slug}/calendar/${entryId}`);
    return { ok: true };
  });
}

// ---- Entry members ----

const entryMemberSchema = z.object({
  entryId: z.string().min(1),
  userId: z.string().min(1),
});

/**
 * Load an entry for member management. Booking candidates are kept in sync,
 * so changes apply to every entry of the booking group.
 */
async function memberTarget(user: SessionUser, entryId: string) {
  const entry = await prisma.calendarEntry.findUnique({
    where: { id: entryId },
    select: {
      id: true,
      actId: true,
      bookingGroupId: true,
      act: { select: { slug: true } },
    },
  });
  if (!entry) return null;
  await requireCapability(
    user,
    entry.actId,
    entry.bookingGroupId ? "booking:manage" : "calendar:write",
  );
  const entryIds = entry.bookingGroupId
    ? (
        await prisma.calendarEntry.findMany({
          where: { bookingGroupId: entry.bookingGroupId },
          select: { id: true },
        })
      ).map((e) => e.id)
    : [entry.id];
  return { ...entry, entryIds };
}

function revalidateMembers(target: {
  bookingGroupId: string | null;
  entryIds: string[];
  act: { slug: string };
}) {
  for (const id of target.entryIds) {
    revalidatePath(`/acts/${target.act.slug}/calendar/${id}`);
  }
  if (target.bookingGroupId) {
    revalidatePath(`/acts/${target.act.slug}/bookings/${target.bookingGroupId}`);
  }
}

/** Add a member to an entry (silently — use Notify to tell them). */
export async function addEntryMember(
  input: z.infer<typeof entryMemberSchema>,
): Promise<ActionResult> {
  return runAction(async () => {
    const user = await requireUser();
    const { entryId, userId } = entryMemberSchema.parse(input);
    const target = await memberTarget(user, entryId);
    if (!target) return { ok: false, error: "Entry not found." };

    const membership = await prisma.actMembership.findUnique({
      where: { actId_userId: { actId: target.actId, userId } },
      select: { id: true },
    });
    if (!membership) return { ok: false, error: "That user isn't a member of this act." };

    await prisma.entryParticipant.createMany({
      data: target.entryIds.map((id) => ({ entryId: id, userId })),
      skipDuplicates: true,
    });
    revalidateMembers(target);
    return { ok: true };
  });
}

/** Remove a member from an entry. Their attendance/availability rows remain. */
export async function removeEntryMember(
  input: z.infer<typeof entryMemberSchema>,
): Promise<ActionResult> {
  return runAction(async () => {
    const user = await requireUser();
    const { entryId, userId } = entryMemberSchema.parse(input);
    const target = await memberTarget(user, entryId);
    if (!target) return { ok: false, error: "Entry not found." };

    await prisma.entryParticipant.deleteMany({
      where: { entryId: { in: target.entryIds }, userId },
    });
    revalidateMembers(target);
    return { ok: true };
  });
}

/** Send a gig notification to all entry members, or a subset. */
export async function notifyEntryMembers(input: {
  entryId: string;
  userIds?: string[];
}): Promise<ActionResult> {
  return runAction(async () => {
    const user = await requireUser();
    const { entryId, userIds } = z
      .object({
        entryId: z.string().min(1),
        userIds: z.array(z.string().min(1)).optional(),
      })
      .parse(input);
    const entry = await prisma.calendarEntry.findUnique({
      where: { id: entryId },
      include: { act: { select: { slug: true, timezone: true, name: true } } },
    });
    if (!entry) return { ok: false, error: "Entry not found." };
    await requireCapability(user, entry.actId, "booking:manage");
    if (entry.status === "CANCELLED") {
      return { ok: false, error: "This entry is cancelled." };
    }
    if (entry.status === "TENTATIVE" && entry.bookingGroupId) {
      return { ok: false, error: "Notify members from the booking page." };
    }

    const participants = await entryParticipantIds(entryId);
    const targets = userIds
      ? participants.filter((id) => userIds.includes(id))
      : participants;
    if (targets.length === 0) return { ok: false, error: "No members to notify." };

    const when = formatInAct(entry.startsAt, entry.act.timezone, "EEE d MMM yyyy, HH:mm");
    const where = entry.locationName ? ` at ${entry.locationName}` : "";
    const note: NotificationInput = {
      type: "GIG_NOTIFICATION",
      title: `Gig: ${entry.title} (${entry.act.name})`,
      body: `"${entry.title}" is on ${when}${where}. Please confirm your attendance.`,
      linkPath: `/acts/${entry.act.slug}/calendar/${entryId}`,
    };

    await prisma.$transaction(async (tx) => {
      await createNotifications(tx, targets, note);
      await tx.entryParticipant.updateMany({
        where: { entryId, userId: { in: targets } },
        data: { notifiedAt: new Date() },
      });
    });
    await emailNotifications(targets, note);
    revalidatePath(`/acts/${entry.act.slug}/calendar/${entryId}`);
    return { ok: true };
  });
}

// ---- Event types (§14.8) ----

const eventTypeSchema = z.object({
  id: z.string().optional(),
  actId: z.string().min(1),
  name: z.string().trim().min(1, "Name is required.").max(100),
  sortOrder: z.number().int().optional(),
});

export async function upsertEventType(
  input: z.infer<typeof eventTypeSchema>,
): Promise<ActionResult> {
  return runAction(async () => {
    const user = await requireUser();
    const data = eventTypeSchema.parse(input);
    await requireCapability(user, data.actId, "act:edit");

    if (data.id) {
      // Only act-scoped rows are editable by act admins.
      const existing = await prisma.eventType.findUnique({
        where: { id: data.id },
      });
      if (!existing || existing.actId !== data.actId) {
        return { ok: false, error: "You can only edit this act's event types." };
      }
      await prisma.eventType.update({
        where: { id: data.id },
        data: { name: data.name, sortOrder: data.sortOrder ?? existing.sortOrder },
      });
    } else {
      await prisma.eventType.create({
        data: { actId: data.actId, name: data.name, sortOrder: data.sortOrder ?? 100 },
      });
    }
    const act = await actContext(data.actId);
    if (act) revalidatePath(`/acts/${act.slug}/settings`);
    return { ok: true };
  });
}

export async function deleteEventType(input: {
  actId: string;
  id: string;
}): Promise<ActionResult> {
  return runAction(async () => {
    const user = await requireUser();
    const { actId, id } = z
      .object({ actId: z.string().min(1), id: z.string().min(1) })
      .parse(input);
    await requireCapability(user, actId, "act:edit");

    const existing = await prisma.eventType.findUnique({ where: { id } });
    if (!existing || existing.actId !== actId) {
      return { ok: false, error: "You can only delete this act's event types." };
    }
    const refs = await prisma.calendarEntry.count({ where: { eventTypeId: id } });
    if (refs > 0) {
      return {
        ok: false,
        error: "This event type is in use. Reassign those entries first.",
      };
    }
    await prisma.eventType.delete({ where: { id } });
    const act = await actContext(actId);
    if (act) revalidatePath(`/acts/${act.slug}/settings`);
    return { ok: true };
  });
}

/**
 * Enable/disable a GLOBAL event type for a single act so unused ones can be
 * hidden from the picker. Act-scoped types are managed via upsert/delete.
 */
export async function setGlobalEventTypeEnabled(input: {
  actId: string;
  eventTypeId: string;
  enabled: boolean;
}): Promise<ActionResult> {
  return runAction(async () => {
    const user = await requireUser();
    const { actId, eventTypeId, enabled } = z
      .object({
        actId: z.string().min(1),
        eventTypeId: z.string().min(1),
        enabled: z.boolean(),
      })
      .parse(input);
    await requireCapability(user, actId, "act:edit");

    const et = await prisma.eventType.findUnique({ where: { id: eventTypeId } });
    if (!et || et.actId !== null) {
      return { ok: false, error: "Only global event types can be toggled here." };
    }

    if (enabled) {
      await prisma.actDisabledEventType
        .delete({ where: { actId_eventTypeId: { actId, eventTypeId } } })
        .catch(() => undefined);
    } else {
      await prisma.actDisabledEventType.upsert({
        where: { actId_eventTypeId: { actId, eventTypeId } },
        create: { actId, eventTypeId },
        update: {},
      });
    }
    const act = await actContext(actId);
    if (act) {
      revalidatePath(`/acts/${act.slug}/settings`);
      revalidatePath(`/acts/${act.slug}/calendar`);
    }
    return { ok: true };
  });
}
