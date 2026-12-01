# Booking drafts, per-gig member selection & explicit notifications

## Context

Today, creating a booking (`createBookingGroup`) immediately sends a BOOKING_POLL notification (in-app + email) to **every act member**, and every material change to a confirmed gig (`updateCalendarEntry`) notifies everyone again. There is no way to:
- save a booking as a draft without notifying anyone,
- pick *which* members are part of a gig (e.g. a band with two drummers should only contact one),
- save changes silently,
- re-send a gig notification deliberately (to all selected members or one member).

Per user decisions: member selection applies to **bookings AND standalone calendar entries**; drafts are visible to **booking managers only**; the edit-dialog "Notify members" checkbox **defaults to ON**; new act members are **not** auto-added to existing bookings.

## Data model (prisma/schema.prisma + one migration)

1. **New model `EntryParticipant`** — per-calendar-entry member selection (works uniformly for booking candidates and standalone entries):
   ```prisma
   model EntryParticipant {
     id         String        @id @default(cuid())
     entryId    String
     entry      CalendarEntry @relation(fields: [entryId], references: [id], onDelete: Cascade)
     userId     String
     user       User          @relation(fields: [userId], references: [id], onDelete: Cascade)
     notifiedAt DateTime?     // last explicit gig/poll notification sent to this member
     createdAt  DateTime      @default(now())
     @@unique([entryId, userId])
     @@index([userId])
     @@map("entry_participant")
   }
   ```
   Add back-relations on `CalendarEntry.participants` and `User`.
2. **`BookingStatus`**: add `DRAFT` (lifecycle: DRAFT → OPEN → CONFIRMED/CANCELLED).
3. **`NotificationType`**: add `GIG_NOTIFICATION` (used by the Notify / Notify All buttons on a gig).
4. **Migration backfill**: insert `entry_participant` rows for every existing calendar entry × current act members (`INSERT ... SELECT ce.id, am.user_id FROM calendar_entry ce JOIN act_membership am ON am.act_id = ce.act_id`), preserving current behavior for existing data.

## Shared helpers (lib/notifications.ts)

- `entryParticipantIds(entryId, client?)` — participant user ids of one entry.
- `bookingParticipantIds(groupId, client?)` — union of participant ids across the group's candidates (candidates are kept in sync, so effectively the group's member list).
- Keep `actMemberIds` for truly act-wide notices (member management etc.).

## Server actions — bookings (app/actions/bookings.ts)

- **`createBookingGroup`**: extend schema with `memberIds: string[]` (≥1, validated against act memberships; always include the creator) and `draft: boolean`. Create the group with `status: draft ? "DRAFT" : "OPEN"`, create `EntryParticipant` rows for each candidate × member. Send BOOKING_POLL **only to memberIds** and **only when not draft**; stamp `notifiedAt`.
- **New `notifyBookingMembers({ groupId, userIds? })`** (poll-phase notify, used on the booking page):
  - DRAFT → flip status to OPEN, then send BOOKING_POLL to targets (all participants, or `userIds ∩ participants`), stamp `notifiedAt`.
  - OPEN → (re)send BOOKING_POLL to targets.
  - Guard with `requireCapability(user, actId, "booking:manage")` like existing actions.
- **`nudgeBooking`** + **`runDeadlineReminders` (lib/scheduler.ts)**: compute `missing` from `bookingParticipantIds` instead of `actMemberIds`.
- **`confirmBookingDate`**: notify the **winner's participants** only (replace both `actMemberIds` calls).
- **`cancelBookingGroup`**: allow cancelling DRAFT too; notify participants only, and skip notifications entirely for DRAFT (nobody was ever told).
- **`setAvailability`**: reject users who aren't participants of the entry.

## Server actions — calendar (app/actions/calendar.ts)

- **`createCalendarEntry`**: accept optional `memberIds` (default = all act members so plain "New entry" keeps working); create participant rows.
- **`updateCalendarEntry`**: accept `notifyMembers: boolean` (default `true`). On material change to a CONFIRMED entry:
  - notifyMembers=true → current behavior, but notifications go to **entry participants** only.
  - notifyMembers=false → still write the `entryChangeLog`, but **skip the version bump and notifications** (so members aren't flagged "re-confirm pending" by a silent save).
- **`cancelCalendarEntry`**: notify entry participants only.
- **`duplicateEntry`**: copy participants to the new entry.
- **New `addEntryMember` / `removeEntryMember`({ entryId, userId })**: validate act membership; if the entry has a `bookingGroupId`, apply to **all entries of that group** (keeps candidates in sync); else just the one entry. Adding is silent (creator presses Notify when ready); removing deletes participant rows (any attendance/availability rows remain but the UI filters by participants). Capability: `calendar:write` / `booking:manage` (both MEMBER-tier).
- **New `notifyEntryMembers({ entryId, userIds? })`** (the Attendance-section Notify All / Notify buttons): sends a `GIG_NOTIFICATION` ("Gig: {title} ({act})", date/time/location summary, link to the entry page, "please confirm your attendance") to all participants or the given subset; stamps `notifiedAt`. Uses the existing `createNotifications` (in tx) + `emailNotifications` (after commit) pattern.

## Draft visibility (managers only)

- `app/acts/[slug]/bookings/page.tsx`: exclude DRAFT groups for non-managers; show them (with a Draft badge / "Drafts" group) for managers.
- `app/acts/[slug]/bookings/[groupId]/page.tsx`: `notFound()` for non-managers when `status === "DRAFT"`.
- `app/acts/[slug]/calendar/page.tsx` and `app/acts/[slug]/page.tsx` (upcoming widgets): exclude entries whose `bookingGroup.status === "DRAFT"` for non-managers.
- ICS feed already filters `status: "CONFIRMED"` — no change.

## UI

- **`components/bookings/new-booking-dialog.tsx`**: add a "Members" checkbox list (all act members, all checked by default; pass members in from the bookings page, which must now load them). Replace the single footer button with **"Save draft"** and **"Create & notify"** (same submit with `draft` flag; adjust success toasts).
- **Booking detail page (`app/acts/[slug]/bookings/[groupId]/page.tsx`)**:
  - New "Members" card (manage only): participant list with per-member **Notify** button + remove, an "add member" select of remaining act members, and a **Notify All** button. On a DRAFT booking, Notify All/Notify publishes it (status → OPEN) via `notifyBookingMembers`.
  - Filter the "Your availability" card (render only for participants) and the Responses matrix rows to participants.
  - DRAFT badge alongside existing status badges.
- **Entry detail page (`app/acts/[slug]/calendar/[entryId]/page.tsx`) — Attendance card**:
  - List **participants** (via `entry.participants`) instead of all `members`; compute `summary`, `confirmedCount`, `pendingNames` over participants.
  - Show "Your response" control only when the viewer is a participant.
  - For `canManageBooking`: **Notify All** button in the card header, per-row **Notify** + **Remove** buttons, and an "Add member" select (non-participant act members). Show "notified {date}" / "not notified" hint from `notifiedAt`. Hide Notify buttons on TENTATIVE booking candidates (poll notifies live on the booking page).
- **New client component `components/calendar/participants.tsx`** holding the add/remove/notify controls, reused by both pages; follow the pending/toast/router.refresh pattern of `components/bookings/booking-actions.tsx`.
- **`components/calendar/entry-form-dialog.tsx`**: when editing (`initial` set), add a "Notify members about this change" checkbox (default checked) → `notifyMembers`.

## Files touched (summary)

- `prisma/schema.prisma` + new migration (model, 2 enum values, backfill)
- `lib/notifications.ts`, `lib/scheduler.ts`
- `app/actions/bookings.ts`, `app/actions/calendar.ts`
- `app/acts/[slug]/bookings/page.tsx`, `.../bookings/[groupId]/page.tsx`, `.../calendar/page.tsx`, `.../calendar/[entryId]/page.tsx`, `app/acts/[slug]/page.tsx`
- `components/bookings/new-booking-dialog.tsx`, `components/bookings/booking-actions.tsx`, `components/calendar/entry-form-dialog.tsx`, new `components/calendar/participants.tsx`

## Verification

1. `npx prisma migrate dev` (against the docker-compose dev DB) — migration + backfill apply cleanly; `npx prisma generate`.
2. `npm run lint` and `npx tsc --noEmit` (or `npm run build`).
3. Existing unit tests: `npx vitest run` (roles/permissions tests must stay green).
4. Manual flow with the dev server (seeded act with ≥3 members):
   - Create booking as **draft** with 2 of 3 members → no notification rows created; draft invisible to the 3rd member and to READONLY users (bookings list, booking page, calendar, dashboard).
   - "Notify All" on the draft → status OPEN, BOOKING_POLL rows only for the 2 selected members.
   - Remove one member, add another → response matrix updates; no notifications on add.
   - Confirm a date → DATE_CONFIRMED only for participants; Attendance card lists only participants.
   - Edit the confirmed gig with "Notify members" unchecked → change log written, no notifications, no re-confirm flags; with it checked → ENTRY_CHANGED to participants only.
   - Gig page: per-member "Notify" and "Notify All" create GIG_NOTIFICATION rows for the right users; "notified" hints update.
   - Standalone "New entry" still works (participants default to all members).
