import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import extensionFactory from "../../extensions/lumo.ts";

export interface Notification {
  message: string;
  kind: string;
}

export interface ProviderRegistration {
  id: string;
  config: any;
}

export interface FetchCall {
  url: string;
  init: RequestInit;
}

export type FetchHandler = (call: FetchCall) => Response | Promise<Response>;

export interface FakeContextOptions {
  hasUI?: boolean;
  select?: (prompt: string, labels: string[]) => string | undefined | Promise<string | undefined>;
}

export interface FakeSession {
  providers: ProviderRegistration[];
  handlers: Map<string, Function[]>;
  commands: Map<string, { description?: string; handler: (args: string, ctx: any) => Promise<void> }>;
  notifications: Notification[];
  latestConfig: () => any;
  lumoContextWindow: () => number | undefined;
  ctx: (options?: FakeContextOptions) => any;
  emit: (event: string, payload: any, ctx?: any) => Promise<void>;
  runCommand: (args: string, ctx?: any) => Promise<void>;
}

export interface Harness {
  dir: string;
  statePath: string;
  authPath: string;
  logs: string[];
  fetchCalls: FetchCall[];
  setFetchHandler: (handler: FetchHandler) => void;
  newSession: () => FakeSession;
  state: () => any;
  stateFileExists: () => boolean;
  writeState: (state: Record<string, unknown>) => void;
  writeAuth: (data: unknown) => void;
  waitFor: (condition: () => boolean, label?: string, maxTicks?: number) => Promise<void>;
  cleanup: () => void;
}

export function createHarness(options: {
  dir?: string;
  state?: Record<string, unknown>;
  auth?: unknown;
  env?: Record<string, string | undefined>;
} = {}): Harness {
  const ownsDir = options.dir === undefined;
  const dir = options.dir ?? mkdtempSync(join(tmpdir(), "pi-lumo-ext-test-"));
  mkdirSync(dir, { recursive: true });
  const statePath = join(dir, "lumo.json");
  const authPath = join(dir, "auth.json");

  const previousEnv = new Map<string, string | undefined>();
  const setEnv = (key: string, value: string | undefined): void => {
    if (!previousEnv.has(key)) previousEnv.set(key, process.env[key]);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  };
  setEnv("PI_CODING_AGENT_DIR", dir);
  setEnv("LUMO_API_KEY", options.env?.LUMO_API_KEY);
  setEnv("LUMO_CONTEXT_WINDOW", options.env?.LUMO_CONTEXT_WINDOW);
  for (const [key, value] of Object.entries(options.env ?? {})) {
    if (key !== "LUMO_API_KEY" && key !== "LUMO_CONTEXT_WINDOW") setEnv(key, value);
  }

  if (options.state !== undefined) {
    writeFileSync(statePath, `${JSON.stringify(options.state, null, 2)}\n`, "utf8");
  }
  if (options.auth !== undefined) {
    writeFileSync(authPath, `${JSON.stringify(options.auth, null, 2)}\n`, "utf8");
  }

  const previousConsoleError = console.error;
  const logs: string[] = [];
  console.error = (...args: unknown[]) => {
    logs.push(args.map((arg) => (typeof arg === "string" ? arg : String(arg))).join(" "));
  };

  const previousFetch = globalThis.fetch;
  let fetchHandler: FetchHandler = () => fakeResponse({ ok: false, status: 500, body: "no fetch handler" });
  const fetchCalls: FetchCall[] = [];
  globalThis.fetch = (async (input: any, init?: any) => {
    const call: FetchCall = { url: String(input), init: init ?? {} };
    fetchCalls.push(call);
    return await fetchHandler(call);
  }) as typeof fetch;

  const newSession = (): FakeSession => {
    const providers: ProviderRegistration[] = [];
    const handlers = new Map<string, Function[]>();
    const commands = new Map<string, { description?: string; handler: (args: string, ctx: any) => Promise<void> }>();
    const notifications: Notification[] = [];

    const pi = {
      registerProvider: (id: string, config: any) => {
        providers.push({ id, config });
      },
      on: (event: string, handler: Function) => {
        const list = handlers.get(event) ?? [];
        list.push(handler);
        handlers.set(event, list);
        return () => {};
      },
      registerCommand: (
        name: string,
        command: { description?: string; handler: (args: string, ctx: any) => Promise<void> },
      ) => {
        commands.set(name, command);
      },
    };

    extensionFactory(pi as any);

    const latestConfig = (): any => providers[providers.length - 1]?.config;
    const lumoContextWindow = (): number | undefined => {
      const config = latestConfig();
      const model = (config?.models ?? []).find((entry: any) => entry.id === "lumo-lite");
      return model?.contextWindow;
    };

    const ctx = (ctxOptions: FakeContextOptions = {}): any => {
      const hasUI = ctxOptions.hasUI ?? true;
      const select = ctxOptions.select ?? (() => undefined);
      return {
        hasUI,
        mode: hasUI ? "tui" : "print",
        cwd: dir,
        ui: {
          notify: (message: string, kind: string = "info") => {
            notifications.push({ message, kind });
          },
          select: async (prompt: string, labels: string[]) => await select(prompt, labels),
        },
      };
    };

    const emit = async (event: string, payload: any, context?: any): Promise<void> => {
      const effectiveCtx = context ?? ctx();
      for (const handler of handlers.get(event) ?? []) {
        await handler(payload, effectiveCtx);
      }
    };

    const runCommand = async (args: string, context?: any): Promise<void> => {
      const command = commands.get("lumo-plan");
      if (!command) throw new Error("lumo-plan command was not registered");
      await command.handler(args, context ?? ctx());
    };

    return {
      providers,
      handlers,
      commands,
      notifications,
      latestConfig,
      lumoContextWindow,
      ctx,
      emit,
      runCommand,
    };
  };

  const waitFor = async (condition: () => boolean, label = "condition", maxTicks = 2000): Promise<void> => {
    for (let tick = 0; tick < maxTicks; tick += 1) {
      if (condition()) return;
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    throw new Error(`timed out waiting for ${label}`);
  };

  return {
    dir,
    statePath,
    authPath,
    logs,
    fetchCalls,
    setFetchHandler: (handler: FetchHandler) => {
      fetchHandler = handler;
    },
    newSession,
    state: () => {
      try {
        return JSON.parse(readFileSync(statePath, "utf8"));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
        throw error;
      }
    },
    stateFileExists: () => {
      try {
        readFileSync(statePath);
        return true;
      } catch {
        return false;
      }
    },
    writeState: (state: Record<string, unknown>) => {
      writeFileSync(statePath, `${JSON.stringify(state, null, 2)}\n`, "utf8");
    },
    writeAuth: (data: unknown) => {
      writeFileSync(authPath, `${JSON.stringify(data, null, 2)}\n`, "utf8");
    },
    waitFor,
    cleanup: () => {
      console.error = previousConsoleError;
      globalThis.fetch = previousFetch;
      for (const [key, value] of previousEnv) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      if (ownsDir) rmSync(dir, { recursive: true, force: true });
    },
  };
}

export function fakeResponse(response: { ok?: boolean; status?: number; body: string }): Response {
  return {
    ok: response.ok ?? false,
    status: response.status ?? 400,
    text: async () => response.body,
  } as Response;
}

export function limitBody(limit: number): string {
  return JSON.stringify({
    error: {
      message:
        `This model's maximum context length is ${limit} tokens. However, your prompt contains at least ${limit + 1} input tokens, which exceeds this limit even without any output tokens. (parameter=input_tokens, value=${limit + 1})`,
      type: "BadRequestError",
      code: 400,
    },
  });
}

export function limitResponse(limit: number, status = 400): Response {
  return fakeResponse({ ok: false, status, body: limitBody(limit) });
}

export function acceptedResponse(): Response {
  return fakeResponse({ ok: true, status: 200, body: '{"choices":[]}' });
}

export function errorResponse(status = 500, body = "boom"): Response {
  return fakeResponse({ ok: false, status, body });
}

export function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void; reject: (error: unknown) => void } {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}
