-- The day someone joined, by their own calendar, as the app sent it. Their
-- stones show from then (src/groups/stones.ts). Null if the app didn't say.
alter table memberships add column joined_on date;
