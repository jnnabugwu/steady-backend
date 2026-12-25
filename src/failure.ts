import { ConfigError } from "./config.js";
import { StoreError } from "./store/store.js";

/** The SQLSTATE (`23505`) or Node error code (`ECONNREFUSED`) of a failure, if it has one. */
export function errorCode(error: unknown): string | undefined {
  const code = (error as { code?: unknown } | null | undefined)?.code;
  return typeof code === "string" && /^[A-Z0-9_]{1,40}$/.test(code) ? code : undefined;
}

/**
 * Why a request ended in `server_error`, for the log's `reason`: `config` (a
 * setting is missing or unusable), `store` (Redis failed), an error code, or
 * `unexpected`. Never the message: Postgres quotes names in its messages, and
 * Upstash quotes the whole Redis command.
 */
export function failureReason(error: unknown): string {
  if (error instanceof ConfigError) return "config";
  if (error instanceof StoreError) return "store";
  return errorCode(error) ?? "unexpected";
}
