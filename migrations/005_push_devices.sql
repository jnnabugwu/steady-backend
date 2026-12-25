-- Wave notifications (steady docs/technical_decisions.md, "Groups", item 14;
-- steady-backend#28).
--
-- One row per iPhone that gets them. Gone when the person turns them off,
-- deletes their data or leaves their last group, and when Apple says the
-- token is dead.
create table push_devices (
  -- Apple's token, hex. It moves with the phone: joining again as a new member takes it over.
  token text primary key check (token ~ '^[0-9a-f]{64,200}$'),
  member_id uuid not null references members on delete cascade,
  environment text not null check (environment in ('sandbox', 'production')),
  -- IANA name, for quiet hours and for which day it is there.
  time_zone text not null,
  registered_at timestamptz not null
);
create index push_devices_member_id on push_devices (member_id);

-- The last day, where they are, a wave notification was sent to them: at most one a day.
alter table members add column wave_pushed_on date;
