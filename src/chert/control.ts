import { z } from "zod";

/** Chert's Kindroid-specific gateway. No general CLI credential or project API key is accepted. */

export type ChertErrorKind =
  | "unauthorized"
  | "forbidden"
  | "not_found"
  | "conflict"
  | "invalid"
  | "rate_limited"
  | "server"
  | "network";

export class ChertError extends Error {
  /** `retryAfterMs`: how long Chert asked the caller to wait (its Retry-After header), when it said. */
  constructor(
    readonly kind: ChertErrorKind,
    readonly status: number | undefined,
    readonly code: string | undefined,
    readonly retryAfterMs?: number,
  ) {
    super(`chert ${kind}${code ? ` (${code})` : ""}`);
    this.name = "ChertError";
  }
  /** True when Chert may have acted on the request (a send whose answer was lost). Retry only with the same key. */
  get ambiguous(): boolean {
    return this.kind === "network" || this.kind === "server";
  }
}

const uuid = z.string().uuid();
export const scopeSchema = z.object({
  project_id: uuid,
  line_id: uuid,
  binding_id: uuid,
  binding_epoch: z.number().int().nonnegative(),
  instance_id: uuid,
  connection_generation: z.number().int().nonnegative(),
  session_mode: z.enum(["byor", "create-room"]).optional(),
});
export type Scope = z.infer<typeof scopeSchema>;

export const lineSchema = z.object({
  id: uuid,
  display_name: z.string().nullish(),
  phone_number: z.string().nullish(),
  masked_identity: z.string().nullish(),
  supports_audio: z.boolean(),
  supports_video: z.boolean(),
  video_eligible: z.boolean(),
  status: z.string(),
  inbound_policy: z.string().nullish(),
  default_assistant_id: z.string().nullish(),
  current_call_id: z.string().nullish(),
  assignment_generation: z.number().int().nonnegative(),
});
export type Line = z.infer<typeof lineSchema>;

export const connectorSchema = z.object({
  name: z.string(),
  scope: scopeSchema,
  state: z.enum(["standby", "active", "draining", "revoked"]),
  connected: z.boolean(),
});
export type Connector = z.infer<typeof connectorSchema>;

const credentialsSchema = z.object({
  connection: z.string().regex(/^ftc_[A-Za-z0-9_-]{43}$/),
  recovery: z.string().regex(/^ftc_[A-Za-z0-9_-]{43}$/),
});
export interface Enrollment {
  scope: Scope;
  credentials: z.infer<typeof credentialsSchema>;
}

export const allowanceSchema = z
  .object({
    shared: z.boolean().nullish(),
    plan: z.string().nullish(),
    minutes_left: z.number().nullish(),
    trial_minutes_left: z.number().nullish(),
    chert_rooms: z.boolean().nullish(),
  })
  .passthrough();
export type Allowance = z.infer<typeof allowanceSchema>;

export interface LoginStart {
  deviceCode: string;
  userCode: string;
  verificationUrl: string;
  verificationUrlComplete: string;
  expiresIn: number;
  interval: number;
}
export type LoginPoll =
  | { status: "pending" }
  | { status: "expired" }
  | {
      status: "approved";
      accessToken: string;
      projectId: string;
      projectName: string | null;
      expiresIn: number;
      grant: KindroidGrant;
    };

export interface KindroidGrant {
  access: string;
  refresh: string;
  expiresAt: number;
  projectId: string;
  lineId: string;
  phone: string;
}
const approvedKindroid = z.object({
  status: z.literal("approved"),
  authorization: z.literal("kindroid"),
  access_token: z.string().regex(/^fka_[A-Za-z0-9_-]{43}$/),
  refresh_token: z.string().regex(/^fkr_[A-Za-z0-9_-]{43}$/),
  expires_in: z.number().int().positive().max(900),
  project: z.object({ id: uuid, name: z.string().nullish() }),
  line_id: uuid,
  owner_phone: z.string().regex(/^\+[1-9][0-9]{7,14}$/),
});

export type CallReadiness = "waiting" | "ready" | "terminal";

export class ChertControl {
  private readonly fetchImpl: typeof fetch;

  constructor(
    readonly origin: string,
    fetchImpl?: typeof fetch,
    private readonly kindroidClientSecret?: string,
  ) {
    this.fetchImpl = fetchImpl ?? fetch;
    if (!kindroidClientSecret || kindroidClientSecret.length < 32)
      throw new ChertError("invalid", undefined, "kindroid_client_required");
  }

  // Browser sign-in (device login). No credential.

  async startLogin(_deviceName = "Kindroid connector"): Promise<LoginStart> {
    const data = z
      .object({
        device_code: z.string().regex(/^fdc_[A-Za-z0-9_-]{43}$/),
        user_code: z.string().max(20),
        verification_url: z.string().url(),
        verification_url_complete: z.string().url(),
        expires_in: z.number().int().positive().max(3600),
        interval: z.number().int().positive().max(60),
      })
      .safeParse(
        await this.request("POST", "/api/v1/kindroid/logins", { body: {} }),
      );
    if (!data.success) throw new ChertError("invalid", 200, "response_invalid");
    const { verification_url: page, verification_url_complete: direct } =
      data.data;
    // The page must be Chert's own: a sign-in link pointing elsewhere is not shown to the person.
    if (
      new URL(page).origin !== new URL(this.origin).origin ||
      new URL(direct).origin !== new URL(this.origin).origin
    ) {
      throw new ChertError("invalid", 200, "login_origin_mismatch");
    }
    return {
      deviceCode: data.data.device_code,
      userCode: data.data.user_code,
      verificationUrl: page,
      verificationUrlComplete: direct,
      expiresIn: data.data.expires_in,
      interval: data.data.interval,
    };
  }

  async pollLogin(deviceCode: string): Promise<LoginPoll> {
    let response: Response;
    try {
      response = await this.fetchImpl(
        new URL("/api/v1/kindroid/token", this.origin),
        {
          method: "POST",
          redirect: "error",
          signal: AbortSignal.timeout(10_000),
          headers: {
            "content-type": "application/json",
            ...(this.kindroidClientSecret
              ? { "x-chert-kindroid-client": this.kindroidClientSecret }
              : {}),
          },
          body: JSON.stringify({ device_code: deviceCode }),
        },
      );
    } catch {
      return { status: "pending" };
    }
    if (response.status === 404 || response.status === 410) {
      await response.body?.cancel();
      return { status: "expired" };
    }
    if (
      response.status === 202 ||
      response.status === 408 ||
      response.status === 429 ||
      response.status >= 500
    ) {
      await response.body?.cancel();
      return { status: "pending" };
    }
    if (response.status !== 200) throw await this.refusal(response);
    const answer = ((await this.json(response)) as { data?: unknown })?.data as
      { status?: unknown } | undefined;
    if (answer?.status === "pending") return { status: "pending" };
    {
      const parsed = approvedKindroid.safeParse(answer);
      if (!parsed.success)
        throw new ChertError("invalid", 200, "response_invalid");
      const g = this.grant(parsed.data);
      return {
        status: "approved",
        accessToken: g.access,
        projectId: g.projectId,
        projectName: parsed.data.project.name ?? null,
        expiresIn: parsed.data.expires_in,
        grant: g,
      };
    }
  }

  private grant(data: z.infer<typeof approvedKindroid>): KindroidGrant {
    return {
      access: data.access_token,
      refresh: data.refresh_token,
      expiresAt: Date.now() + data.expires_in * 1000,
      projectId: data.project.id,
      lineId: data.line_id,
      phone: data.owner_phone,
    };
  }
  async refreshGrant(refresh: string): Promise<KindroidGrant> {
    if (!/^fkr_[A-Za-z0-9_-]{43}$/.test(refresh))
      throw new ChertError("invalid", undefined, "kindroid_credential_required");
    const data = approvedKindroid.safeParse(
      await this.request("POST", "/api/v1/kindroid/refresh", {
        body: { refresh_token: refresh },
      }),
    );
    if (!data.success) throw new ChertError("invalid", 200, "response_invalid");
    return this.grant(data.data);
  }
  async revokeGrant(token: string): Promise<void> {
    if (!/^fk[ar]_[A-Za-z0-9_-]{43}$/.test(token))
      throw new ChertError("invalid", undefined, "kindroid_credential_required");
    await this.request("POST", "/api/v1/kindroid/revoke", { body: { token } });
  }
  async adoptGrant(
    access: string,
    binding: string,
    connection: string,
  ): Promise<void> {
    await this.request("POST", "/api/v1/connectors", {
      token: access,
      body: { action: "adopt", binding_id: binding, connection },
    });
  }

  // Scoped Kindroid access credential only.

  async lines(token: string, project: string): Promise<Line[]> {
    const data = z
      .object({ items: z.array(lineSchema) })
      .safeParse(
        await this.request("GET", "/api/v1/lines?limit=100", {
          token,
          project,
        }),
      );
    if (!data.success) throw new ChertError("invalid", 200, "response_invalid");
    return data.data.items;
  }

  async allowance(
    token: string,
    project: string,
  ): Promise<Allowance | undefined> {
    try {
      const data = allowanceSchema.safeParse(
        await this.request("GET", "/api/v1/allowance", { token, project }),
      );
      return data.success ? data.data : undefined;
    } catch (error) {
      if (
        error instanceof ChertError &&
        (error.kind === "not_found" || error.kind === "forbidden")
      )
        return undefined;
      throw error;
    }
  }

  async connectors(login: string, project: string): Promise<Connector[]> {
    const data = z
      .array(connectorSchema)
      .safeParse(
        await this.request("GET", "/api/v1/connectors", {
          token: login,
          project,
        }),
      );
    if (!data.success) throw new ChertError("invalid", 200, "response_invalid");
    return data.data;
  }

  async enroll(
    login: string,
    project: string,
    line: string,
    name: string,
  ): Promise<Enrollment> {
    const data = z
      .object({
        scope: scopeSchema,
        state: z.literal("standby"),
        credentials: credentialsSchema,
      })
      .safeParse(
        await this.request("POST", "/api/v1/connectors", {
          token: login,
          project,
          body: {
            action: "enroll",
            line_id: line,
            name,
            environment: "production",
            session_mode: "byor",
          },
        }),
      );
    if (
      !data.success ||
      data.data.scope.project_id !== project ||
      data.data.scope.line_id !== line
    )
      throw new ChertError("invalid", 200, "response_invalid");
    return { scope: data.data.scope, credentials: data.data.credentials };
  }

  async activate(
    login: string,
    project: string,
    binding: string,
    expected: string | null,
    generation: number,
  ): Promise<void> {
    await this.request("POST", "/api/v1/connectors", {
      token: login,
      project,
      body: {
        action: "activate",
        binding_id: binding,
        expected_binding_id: expected,
        assignment_generation: generation,
      },
    });
  }

  async drain(login: string, project: string, binding: string): Promise<void> {
    await this.request("POST", "/api/v1/connectors", {
      token: login,
      project,
      body: { action: "drain", binding_id: binding },
    });
  }

  async revoke(login: string, project: string, binding: string): Promise<void> {
    await this.request("POST", "/api/v1/connectors", {
      token: login,
      project,
      body: { action: "revoke", binding_id: binding },
    });
  }

  /** Whether the line reported bridge_ready for a call: then FaceTime can carry audio, and the agent greets. */
  async callReadiness(
    token: string,
    project: string,
    line: string,
    call: string,
  ): Promise<CallReadiness> {
    const result = z
      .object({
        id: uuid,
        project_id: uuid,
        line_id: uuid,
        status: z.string(),
        facetime_call_events: z.array(
          z.object({ event_type: z.string(), source: z.string() }),
        ),
      })
      .safeParse(
        await this.request("GET", `/api/v1/calls/${encodeURIComponent(call)}`, {
          token,
          project,
        }),
      );
    if (
      !result.success ||
      result.data.id !== call ||
      result.data.project_id !== project ||
      result.data.line_id !== line
    ) {
      throw new ChertError("invalid", 200, "response_invalid");
    }
    if (["ended", "failed", "rejected"].includes(result.data.status))
      return "terminal";
    return result.data.status === "active" &&
      result.data.facetime_call_events.some(
        (e) => e.event_type === "bridge_ready" && e.source === "worker",
      )
      ? "ready"
      : "waiting";
  }

  async endCall(
    token: string,
    project: string,
    line: string,
    call: string,
  ): Promise<void> {
    // The gateway rechecks project, line and owner against the persisted grant.
    await this.request(
      "POST",
      `/api/v1/calls/${encodeURIComponent(call)}/end`,
      { token, project, body: { line_id: line } },
    );
  }

  /** Cleanup-only authority remains valid after grant revocation; queued is not terminal. */
  async cleanupCall(
    token: string,
    project: string,
    line: string,
    call: string,
  ): Promise<{ terminal: boolean }> {
    if (!/^fk[ar]_[A-Za-z0-9_-]{43}$/.test(token))
      throw new ChertError("invalid", undefined, "kindroid_credential_required");
    const result = z
      .object({
        id: uuid,
        project_id: uuid,
        line_id: uuid,
        terminal: z.boolean(),
      })
      .safeParse(
        await this.request("POST", "/api/v1/kindroid/cleanup", {
          body: { token, call_id: call },
        }),
      );
    if (
      !result.success ||
      result.data.id !== call ||
      result.data.project_id !== project ||
      result.data.line_id !== line
    )
      throw new ChertError("invalid", 200, "response_invalid");
    return { terminal: result.data.terminal };
  }

  async registerPairing(token:string,bindingId:string,generation:number):Promise<void>{
    await this.request('POST','/api/v1/kindroid/pairing',{token,body:{binding_id:bindingId,generation}});
  }
  async messages(token:string,cursor?:string):Promise<{items:Array<{id:string;text:string;created_at:string;cursor:string;state?:'received'|'cancelled'}>;next_cursor:string}>{
    return z.object({items:z.array(z.object({id:uuid,text:z.string().max(8000),created_at:z.string(),cursor:z.string().regex(/^\d+$/)})).max(50),next_cursor:z.string().regex(/^\d+$/)}).parse(
      await this.request('GET','/api/v1/kindroid/messages',{token,body:cursor?{cursor}:{}}));
  }
  async sendMessage(token:string,text:string,inReplyTo:string,idempotencyKey:string):Promise<{id:string;state:'sent'|'pending'|'dispatching'|'unknown'|'cancelled'}>{
    return z.object({id:uuid,state:z.enum(['sent','pending','dispatching','unknown','cancelled'])}).parse(await this.request('POST','/api/v1/kindroid/messages',{token,body:{text,in_reply_to:inReplyTo},idempotencyKey}));
  }
  async policy(token:string):Promise<import('../models.js').OutboundPolicy>{
    const value=await this.request('GET','/api/v1/kindroid/policy',{token});return policySchema.parse(value);
  }
  async setPolicy(token:string,policy:Pick<import('../models.js').OutboundPolicy,'enabled'|'timezone'|'quietStart'|'quietEnd'>):Promise<import('../models.js').OutboundPolicy>{
    const before=await this.policy(token);
    return policySchema.parse(await this.request('POST','/api/v1/kindroid/policy',{token,body:{...policy,version:before.version}}));
  }
  async callback(token:string,input:{request_id:string;binding_id:string;pairing_generation:number;livekit_url:string;participant_token:string;remote_participant_identity:string}):Promise<CallbackStatus>{
    return callbackSchema.parse(await this.request('POST','/api/v1/kindroid/callbacks',{token,body:input}));
  }
  async callbackStatus(token:string,requestId:string):Promise<CallbackStatus>{
    return callbackSchema.parse(await this.request('GET',`/api/v1/kindroid/callbacks/${encodeURIComponent(requestId)}`,{token}));
  }

  protected async request(
    method: "GET" | "POST",
    path: string,
    options: {
      token?: string;
      project?: string;
      body?: unknown;
      idempotencyKey?: string;
    },
  ): Promise<unknown> {
    if (options.token && !/^fka_[A-Za-z0-9_-]{43}$/.test(options.token))
      throw new ChertError(
        "unauthorized",
        undefined,
        "kindroid_credential_required",
      );
    if (options.token) {
      options = {
        token: options.token,
        body: {
          method,
          path: new URL(path, this.origin).pathname,
          ...(options.body !== undefined ? { body: options.body } : {}),
          ...(options.idempotencyKey
            ? { idempotency_key: options.idempotencyKey }
            : {}),
        },
      };
      method = "POST";
      path = "/api/v1/kindroid/request";
    }
    const headers: Record<string, string> = { accept: "application/json" };
    if (path.startsWith("/api/v1/kindroid/") && this.kindroidClientSecret)
      headers["x-chert-kindroid-client"] = this.kindroidClientSecret;
    if (options.token) headers.authorization = `Bearer ${options.token}`;
    if (options.project) headers["x-chert-project-id"] = options.project;
    if (options.body !== undefined)
      headers["content-type"] = "application/json";
    if (options.idempotencyKey)
      headers["idempotency-key"] = options.idempotencyKey;
    let response: Response;
    try {
      response = await this.fetchImpl(new URL(path, this.origin), {
        method,
        headers,
        redirect: "error",
        signal: AbortSignal.timeout(15_000),
        ...(options.body !== undefined
          ? { body: JSON.stringify(options.body) }
          : {}),
      });
    } catch {
      throw new ChertError("network", undefined, undefined);
    }
    if (!response.ok) throw await this.refusal(response);
    return ((await this.json(response)) as { data?: unknown } | null)?.data;
  }

  protected async json(response: Response): Promise<unknown> {
    let text: string;
    try {
      text = await response.text();
    } catch {
      // The body was lost after Chert answered (a dropped connection or the timeout). Chert may have acted, so this is
      // ambiguous like any lost answer: a send is retried only with the same key.
      throw new ChertError("network", response.status, "response_lost");
    }
    if (text.length > 1024 * 1024)
      throw new ChertError("invalid", response.status, "response_too_large");
    try {
      return JSON.parse(text);
    } catch {
      throw new ChertError("invalid", response.status, "response_invalid");
    }
  }

  protected async refusal(response: Response): Promise<ChertError> {
    let code: string | undefined;
    try {
      const body = JSON.parse((await response.text()).slice(0, 65_536)) as {
        error?: { code?: unknown };
      };
      if (
        typeof body.error?.code === "string" &&
        /^[a-z0-9_]{1,80}$/.test(body.error.code)
      )
        code = body.error.code;
    } catch {
      /* no readable body */
    }
    const status = response.status;
    const kind: ChertErrorKind =
      status === 401
        ? "unauthorized"
        : status === 403
          ? "forbidden"
          : status === 404 || status === 405
            ? "not_found"
            : status === 409
              ? "conflict"
              : status === 429
                ? "rate_limited"
                : status >= 500
                  ? "server"
                  : "invalid";
    return new ChertError(
      kind,
      status,
      code,
      retryAfterMs(response.headers.get("retry-after")),
    );
  }
}

/** The longest wait a Retry-After may ask for; a larger value is taken as this. */
export const MAX_RETRY_AFTER_MS = 10 * 60_000;

/** A Retry-After header (seconds, or an HTTP date) as milliseconds from `now`; undefined when absent, past or unreadable. */
export function retryAfterMs(
  value: string | null,
  now = Date.now(),
): number | undefined {
  const trimmed = value?.trim();
  if (!trimmed) return undefined;
  const ms = /^\d+$/.test(trimmed)
    ? Number(trimmed) * 1000
    : Date.parse(trimmed) - now;
  if (!Number.isFinite(ms) || ms <= 0) return undefined;
  return Math.min(ms, MAX_RETRY_AFTER_MS);
}

/** The last four digits of a phone, or of a masked recipient such as `•••1234`. */
export function last4(value: string): string | null {
  const digits = value.replace(/\D/g, "");
  return digits.length >= 4 ? digits.slice(-4) : null;
}

/** A phone number in E.164 form, or null. Accepts common punctuation; a number without a country code is refused. */
export function normalizePhone(value: string): string | null {
  const trimmed = value.trim();
  if (!trimmed.startsWith("+")) return null;
  const digits = trimmed.slice(1).replace(/[\s().-]/g, "");
  return /^[1-9][0-9]{7,14}$/.test(digits) ? `+${digits}` : null;
}

const policySchema=z.object({enabled:z.boolean(),timezone:z.string(),quietStart:z.string(),quietEnd:z.string(),cooldownSeconds:z.number().int().nonnegative(),dailyCap:z.number().int().positive(),version:z.number().int().nonnegative()});
const callbackSchema=z.object({request_id:z.string().uuid(),status:z.string(),call_id:z.string().uuid().optional(),reason:z.string().optional()});
export type CallbackStatus=z.infer<typeof callbackSchema>;
