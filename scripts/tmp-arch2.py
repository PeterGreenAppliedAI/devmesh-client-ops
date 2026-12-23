def sub(path, pairs):
    s = open(path).read()
    for a, b in pairs:
        assert a in s, (path, a[:60])
        s = s.replace(a, b)
    open(path, 'w').write(s)

addition = (
 " `patchWorkItemOperation` and `patchMeetingOperation` are the same pattern for the other two work families: each declares the required nonblank exact stored id (`itemId` or `meetingId`) plus the family's editable string properties — `title`, `kind`, `state`, `context` and `projectId` for an item, `title`, `date`, `notes` and `projectId` for a meeting — all `allowBlank: true` and none carrying `choices`, copies only the supplied properties into a `WorkItemEdit` or `MeetingEdit`, refuses an id alone with `Supply at least one field to change.`, and awaits `store.updateItem` or `store.updateMeeting` once with the same internal `beforeEdit` callback, which the store's `updateItem` and `updateMeeting` accept as an optional third parameter and invoke synchronously inside the queue turn before `findRecord` on a detached frozen snapshot. The project helper is shared, the item and meeting forms' reasons are translated in the same way — `Title is required`, `Choose a valid kind`, `Choose a valid state` and `Enter a valid date for date` — and the reply is `{ item, changes }` or `{ meeting, changes }` from `workItemDetail` or `meetingDetail` over the committed snapshot, comparing only `title`, `kind`, `state`, `context`, `projectId` and the store-owned `finishedOn` for an item and only `title`, `date`, `notes` and `projectId` for a meeting, so scope and transcript metadata stay outside the change map and a title-only edit preserves an existing completion date."
)

sub("ARCHITECTURE.md", [
 ("Every refusal leaves the snapshot, committed bytes and activity journal unchanged.\n7. The same request",
  "Every refusal leaves the snapshot, committed bytes and activity journal unchanged." + addition + "\n7. The same request"),
])
