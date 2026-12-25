/** The most people in one group. */
export const GROUP_SIZE = 8;

/** How long an invite code works. */
export const INVITE_DAYS = 7;

/** The months of inactivity a group can choose from; `groups.inactive_months` checks them too. */
export const INACTIVE_MONTHS = [1, 2, 3] as const;

/**
 * How many groups one person can be in: the same for everyone. The only place
 * it's decided. The app is told the number and never has its own, so it can
 * change here without an app update.
 */
export const groupLimit = (): number => 3;

/** How long stones and waves are kept: 8 weeks. */
export const KEPT_DAYS = 56;

/** A member with no requests for this long is deleted, in a group or not. */
export const MEMBER_KEPT_MONTHS = 6;

/** How long a report is kept once someone has dealt with it. */
export const HANDLED_REPORT_KEPT_DAYS = 30;
