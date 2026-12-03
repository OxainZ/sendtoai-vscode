// Stand-in for the `cloudflare:workers` module when the tests run under Node.
export class DurableObject {
  constructor(ctx, env) { this.ctx = ctx; this.env = env; }
}
