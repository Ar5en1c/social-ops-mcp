/** Errors that are safe to show to the model and the human. Messages never contain secrets. */
export class SocialOpsError extends Error {
  constructor(
    message: string,
    readonly code: string = "error",
  ) {
    super(message);
    this.name = "SocialOpsError";
  }
}

/** A platform has no credentials yet. Lists env var NAMES only, never values. */
export class MissingConfigError extends SocialOpsError {
  constructor(
    readonly platform: string,
    readonly missing: string[],
    hint: string,
  ) {
    super(
      `${platform} is not configured. Missing: ${missing.join(", ")}. ${hint} See SETUP.md for the exact steps.`,
      "missing_config",
    );
    this.name = "MissingConfigError";
  }
}

/** The platform API answered with an error status. */
export class ApiError extends SocialOpsError {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message, "api_error");
    this.name = "ApiError";
  }
}

/** The approval gate refused to publish. */
export class ApprovalError extends SocialOpsError {
  constructor(message: string, code = "approval_refused") {
    super(message, code);
    this.name = "ApprovalError";
  }
}
