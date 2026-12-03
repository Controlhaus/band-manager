"use client";
import * as React from "react";
import { useRouter } from "next/navigation";
import { Bell, UserMinus } from "lucide-react";
import {
  addEntryMember,
  notifyEntryMembers,
  removeEntryMember,
} from "@/app/actions/calendar";
import { notifyBookingMembers } from "@/app/actions/bookings";
import { Button } from "@/components/ui/button";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { toast } from "@/hooks/use-toast";

/**
 * Member-selection controls shared by the booking page (poll phase) and the
 * entry page (gig phase). Booking candidates are kept in sync server-side, so
 * the booking page passes any one candidate's entryId for add/remove.
 */

export type NotifyTarget =
  | { kind: "entry"; entryId: string }
  | { kind: "booking"; groupId: string };

export function NotifyMembersButton({
  target,
  userIds,
  label,
  variant = "outline",
}: {
  target: NotifyTarget;
  userIds?: string[];
  label: string;
  variant?: "outline" | "default" | "ghost";
}) {
  const router = useRouter();
  const [pending, setPending] = React.useState(false);
  async function notify() {
    setPending(true);
    const res =
      target.kind === "entry"
        ? await notifyEntryMembers({ entryId: target.entryId, userIds })
        : await notifyBookingMembers({ groupId: target.groupId, userIds });
    setPending(false);
    if (!res.ok) {
      toast({ variant: "destructive", title: "Could not notify", description: res.error });
      return;
    }
    const published = Boolean(res.data && "published" in res.data && res.data.published);
    toast({
      title: published ? "Booking published" : "Notification sent",
      description: published ? "Members have been notified to respond." : undefined,
    });
    router.refresh();
  }
  return (
    <Button variant={variant} size="sm" onClick={notify} disabled={pending}>
      <Bell /> {label}
    </Button>
  );
}

export function RemoveMemberButton({
  entryId,
  userId,
  name,
}: {
  entryId: string;
  userId: string;
  name: string;
}) {
  const router = useRouter();
  const [pending, setPending] = React.useState(false);
  async function remove() {
    if (!confirm(`Remove ${name} from this entry?`)) return;
    setPending(true);
    const res = await removeEntryMember({ entryId, userId });
    setPending(false);
    if (!res.ok) {
      toast({ variant: "destructive", title: "Could not remove", description: res.error });
      return;
    }
    toast({ title: `${name} removed` });
    router.refresh();
  }
  return (
    <Button
      variant="ghost"
      size="icon"
      className="h-7 w-7"
      onClick={remove}
      disabled={pending}
      title={`Remove ${name}`}
    >
      <UserMinus className="h-4 w-4 text-destructive" />
    </Button>
  );
}

export function AddMemberSelect({
  entryId,
  options,
}: {
  entryId: string;
  options: { id: string; name: string }[];
}) {
  const router = useRouter();
  const [pending, setPending] = React.useState(false);
  if (options.length === 0) return null;
  async function add(userId: string) {
    setPending(true);
    const res = await addEntryMember({ entryId, userId });
    setPending(false);
    if (!res.ok) {
      toast({ variant: "destructive", title: "Could not add member", description: res.error });
      return;
    }
    const name = options.find((o) => o.id === userId)?.name ?? "Member";
    toast({ title: `${name} added`, description: "Use Notify to let them know." });
    router.refresh();
  }
  return (
    <Select value="" onValueChange={add} disabled={pending}>
      <SelectTrigger className="h-8 w-full sm:w-56">
        <SelectValue placeholder="Add member…" />
      </SelectTrigger>
      <SelectContent>
        {options.map((o) => (
          <SelectItem key={o.id} value={o.id}>
            {o.name}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}
