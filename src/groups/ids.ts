import { z } from "zod";

/**
 * Member and group ids, as types of their own, so one can't be passed where
 * the other goes. An id gets its type in two places only: here, when a
 * request's text is checked, and from Postgres, in a query's row type. Lint
 * refuses `as MemberId` and `as GroupId` (eslint.config.js).
 *
 * The types can't tell two member ids apart. A function that takes two takes
 * them as named fields.
 */

/** A UUID in any case, kept in lower case as Postgres gives them back. */
const uuid = () => z.string().regex(/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i).toLowerCase();

export const MemberId = uuid().brand<"MemberId">();
export type MemberId = z.infer<typeof MemberId>;

export const GroupId = uuid().brand<"GroupId">();
export type GroupId = z.infer<typeof GroupId>;
