-- The line or sticker sent with a wave (steady-backend#46): an id from
-- src/groups/wave-extras.ts, never text someone wrote. Null for a plain wave.
-- It goes when the wave does.
alter table waves add column sent_with text check (sent_with ~ '^(line|sticker)\.[a-z0-9-]{1,40}$');
