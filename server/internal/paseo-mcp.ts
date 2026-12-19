import { isAbsolute } from "node:path";

/**
 * The server shape Paseo hands a provider, restated structurally.
 *
 * `@getpaseo/plugin/server` declares this as `ProviderMcpServerConfig` but does not
 * export it from the package entry point, and importing the dist path would couple the
 * plugin to a file layout. A structural restatement keeps the adapter type-checked
 * against the config it is given without that coupling.
 */
export type PaseoMcpServer =
  | {
      type: "stdio";
      command: string;
      args?: string[];
      env?: Record<string, string>;
      alwaysLoad?: boolean;
    }
  | {
      type: "http" | "sse";
      url: string;
      headers?: Record<string, string>;
      alwaysLoad?: boolean;
    };

/**
 * One server handed to DSH's `session/create`, in the shape ACP's `session/new` mounts.
 *
 * ACP discriminates on the presence of `type`: an entry without it is stdio, and an
 * entry with `type: "http"` is a streamable-http server. There is no `sse` equivalent,
 * so an SSE server is dropped rather than forwarded malformed.
 */
export type HostMcpServer =
  | {
      name: string;
      command: string;
      args?: string[];
      env?: { name: string; value: string }[];
    }
  | {
      name: string;
      type: "http";
      url: string;
      headers?: { name: string; value: string }[];
    };

/** An http(s) URL, the only remote transport ACP mounts. */
function isHttpUrl(value: string): boolean {
  try {
    const parsed = new URL(value);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

/** A record of pairs, because ACP spells env and headers as `{name, value}` lists. */
function toPairs(values: Readonly<Record<string, string>>): { name: string; value: string }[] {
  return Object.entries(values).map(([name, value]) => ({ name, value }));
}

/**
 * Translate the servers Paseo hands the provider into declarations `session/create`
 * can carry, keeping the record key as the server name.
 *
 * The name matters downstream: `ProviderToolPolicy.preapproved` addresses a server as
 * `{kind: "mcp", server, tool}`, and DSH namespaces mounted tools by it.
 *
 * Today the host drops this field instead of reading it (its json-source codec strips
 * unknown keys, measured against 0.2.2-rc.3 and confirmed for rc.5 as non-strict), so
 * sending it is inert and nothing breaks: the day the host reads it, the entries start
 * mounting. That is why this is sent unconditionally rather than behind a flag — a
 * gate would need a capability the host does not publish, and a wrong guess would
 * either drop the servers silently or fail the create.
 *
 * Servers that cannot be mounted are dropped rather than forwarded malformed: an
 * absolute stdio command and an http(s) url are what ACP requires, and one bad entry
 * would fail the whole request. Header values are never logged or echoed; they carry
 * the daemon's bearer token.
 */
export function toHostMcpServers(
  servers: Readonly<Record<string, PaseoMcpServer>> | undefined,
): HostMcpServer[] | undefined {
  if (servers === undefined) return undefined;

  const mounted: HostMcpServer[] = [];
  for (const [name, server] of Object.entries(servers)) {
    if (server.type === "stdio") {
      if (!isAbsolute(server.command)) continue;
      mounted.push({
        name,
        command: server.command,
        ...(server.args === undefined ? {} : { args: [...server.args] }),
        ...(server.env === undefined ? {} : { env: toPairs(server.env) }),
      });
      continue;
    }
    if (server.type !== "http" || !isHttpUrl(server.url)) continue;
    mounted.push({
      name,
      type: "http",
      url: server.url,
      ...(server.headers === undefined ? {} : { headers: toPairs(server.headers) }),
    });
  }

  return mounted.length === 0 ? undefined : mounted;
}
