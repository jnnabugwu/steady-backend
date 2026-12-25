-- Why someone is no longer in a group (steady docs/technical_decisions.md,
-- "Groups: inactivity, handover and the rules screen"; steady-backend#27).
--
-- One row for each group the daily clean-up took someone out of because they
-- hadn't opened Steady, kept until the app has told them. Not a history: leaving
-- and being removed by someone write nothing here.
create table left_groups (
  member_id uuid not null references members on delete cascade,
  -- Not a foreign key: the group may be deleted before they're told.
  group_id uuid not null,
  -- The name as it was when they were in it.
  group_name text not null,
  -- The group's setting that took them out.
  inactive_months smallint not null,
  left_on date not null,
  primary key (member_id, group_id)
);
create index left_groups_left_on on left_groups (left_on);
