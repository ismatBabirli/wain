/// A start or wake Wain Cloud said no to, for a reason the reader can act on:
/// no plan, a size past it, the awake cap, an org to pick. `status` and
/// `code` are the HTTP answer, `message` the one line the picker and the CLI
/// show, and `details` rides beside them in the body.
export class Refused extends Error {
  readonly status: number;
  readonly code: string;
  readonly details: Record<string, unknown>;
  constructor(status: number, code: string, message: string, details: Record<string, unknown> = {}) {
    super(message);
    this.status = status;
    this.code = code;
    this.details = details;
  }
}
