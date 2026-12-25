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
