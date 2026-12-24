-- Groups (steady docs/technical_decisions.md, "Groups"; steady-backend#25).
--
-- No table here may hold an App Attest key id, or any hash of one: the coach
-- uses the same key, and a row with both would tie coach use to a named
-- person. test/groups-members.test.ts checks it.
--
-- Lock order for anything that changes who is in a group: the member's own
-- row first, then the group rows in id order. Every change then sees the last
-- one, and two of them can't deadlock on those rows.

create table members (
  id uuid primary key default gen_random_uuid(),
  name text not null check (char_length(name) between 1 and 24),
  -- SHA-256 of the member's secret. The secret itself is never stored.
  secret_hash bytea not null check (octet_length(secret_hash) = 32),
  -- Days, not times: clean-up needs no more, and an exact time could be
  -- matched against the coach's logs.
  created_on date not null,
  last_seen_on date not null
);
create index members_last_seen_on on members (last_seen_on);

create table groups (
  id uuid primary key default gen_random_uuid(),
  name text not null check (char_length(name) between 1 and 40),
  -- Whoever runs the group. Always one of its members (the key below).
  owner_id uuid not null,
  created_at timestamptz not null default now()
);
create index groups_owner_id on groups (owner_id);

create table memberships (
  group_id uuid not null references groups on delete cascade,
  member_id uuid not null references members on delete cascade,
  joined_at timestamptz not null default now(),
  primary key (group_id, member_id)
);
create index memberships_member_id on memberships (member_id);

-- Checked at commit, so a group and its first membership can be made in one
-- transaction, and nobody running a group can go without passing it on.
alter table groups
  add constraint groups_owner_is_member foreign key (id, owner_id)
  references memberships (group_id, member_id) deferrable initially deferred;

-- One live invite per group: making a new one replaces the old.
create table invites (
  group_id uuid primary key references groups on delete cascade,
  -- A keyed hash of the code, never the code.
  code_hash bytea not null unique check (octet_length(code_hash) = 32),
  created_at timestamptz not null default now(),
  expires_at timestamptz not null
);
create index invites_expires_at on invites (expires_at);

-- One set per person, whatever groups they're in. A skipped day is never sent,
-- so there is no value for it.
create table stones (
  member_id uuid not null references members on delete cascade,
  day date not null,
  state text not null check (state in ('logged', 'partial')),
  primary key (member_id, day)
);
create index stones_day on stones (day);

-- One a day from one person to another, however many groups they share.
create table waves (
  from_member_id uuid not null references members on delete cascade,
  to_member_id uuid not null references members on delete cascade,
  day date not null,
  created_at timestamptz not null default now(),
  primary key (from_member_id, to_member_id, day),
  check (from_member_id <> to_member_id)
);
create index waves_to_member_id on waves (to_member_id, day);
create index waves_day on waves (day);

-- A report of a member, or of a group's name. It outlives the person who sent
-- it, without saying who they were, but not what it's about.
create table reports (
  id uuid primary key default gen_random_uuid(),
  reporter_id uuid references members on delete set null,
  member_id uuid references members on delete cascade,
  group_id uuid references groups on delete cascade,
  created_at timestamptz not null default now(),
  check (num_nonnulls(member_id, group_id) = 1)
);
create index reports_reporter_id on reports (reporter_id);
create index reports_member_id on reports (member_id);
create index reports_group_id on reports (group_id);
