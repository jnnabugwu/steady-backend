-- Whether friends see the whole Friday to Thursday week someone joined in,
-- and not only from the day they joined (src/groups/stones.ts). The app says
-- so once the person has agreed to it. False for anyone who agreed when it
-- was "from the day you join", in Steady 1.4.0.
alter table members add column shares_whole_week boolean not null default false;
