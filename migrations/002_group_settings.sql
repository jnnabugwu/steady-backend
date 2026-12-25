-- The settings only whoever runs a group can change, and what they need to be
-- told (steady docs/technical_decisions.md, "Groups: inactivity, handover and
-- the rules screen"; steady-backend#26).

alter table groups
  -- How long someone can go without opening Steady before they're out.
  add column inactive_months smallint not null default 2 check (inactive_months between 1 and 3),
  -- Who takes over, if whoever runs it picked someone. Only they can see it.
  add column next_owner_id uuid,
  -- The group changed hands, and the app hasn't told the new person yet.
  add column handed_over boolean not null default false,
  add constraint groups_next_owner_is_someone_else check (next_owner_id <> owner_id),
  -- Always a member: when they leave the group, the choice goes with them.
  add constraint groups_next_owner_is_member foreign key (id, next_owner_id)
    references memberships (group_id, member_id) on delete set null (next_owner_id);
