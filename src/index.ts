#!/usr/bin/env node
/**
 * HeroHunt People Search MCP Server (stdio)
 *
 * Thin stdio bridge for MCP clients that do not support remote HTTP endpoints.
 * Each tool call is forwarded to the HeroHunt API gateway's MCP endpoint via
 * Streamable HTTP.
 *
 * For clients that support remote URLs (Claude Desktop, Cursor), you can
 * connect directly instead:
 *
 *   {
 *     "mcpServers": {
 *       "herohunt-people-search": {
 *         "url": "https://api.herohunt.ai/api/v1/mcp",
 *         "headers": { "Authorization": "Bearer YOUR_API_KEY" }
 *       }
 *     }
 *   }
 *
 * Usage (stdio, for legacy clients):
 *   HEROHUNT_API_KEY=ps_live_... npx herohunt-mcp
 */

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";

const API_KEY = process.env.HEROHUNT_API_KEY || "";
const BASE_URL =
  process.env.HEROHUNT_MCP_URL || "https://api.herohunt.ai/api/v1/mcp";

// ---------------------------------------------------------------------------
// JSON-RPC caller: forwards tool calls to the remote MCP endpoint
// ---------------------------------------------------------------------------

let requestId = 1;

async function callRemoteMcp(
  method: string,
  params: Record<string, unknown>,
): Promise<any> {
  if (!API_KEY) {
    return {
      error: {
        code: -32001,
        message:
          "HEROHUNT_API_KEY environment variable is not set. " +
          "Get your key at https://www.herohunt.ai/app/api/sign-up",
      },
    };
  }

  const body = {
    jsonrpc: "2.0",
    id: requestId++,
    method,
    params,
  };

  const resp = await fetch(BASE_URL, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${API_KEY}`,
      "Content-Type": "application/json",
      Accept: "application/json",
    },
    body: JSON.stringify(body),
  });

  if (!resp.ok) {
    const text = await resp.text().catch(() => "");
    throw new Error(`Remote MCP returned HTTP ${resp.status}: ${text}`);
  }

  return resp.json();
}

async function callTool(
  toolName: string,
  args: Record<string, unknown>,
): Promise<CallToolResult> {
  try {
    const response = await callRemoteMcp("tools/call", {
      name: toolName,
      arguments: args,
    });

    if (response.error) {
      return {
        content: [
          {
            type: "text",
            text: `Error: ${response.error.message || JSON.stringify(response.error)}`,
          },
        ],
        isError: true,
      };
    }

    const result = response.result;
    if (!result || !result.content) {
      return {
        content: [
          { type: "text", text: JSON.stringify(result ?? response, null, 2) },
        ],
      };
    }

    return result as CallToolResult;
  } catch (err) {
    return {
      content: [
        {
          type: "text",
          text: `Network error: ${err instanceof Error ? err.message : String(err)}`,
        },
      ],
      isError: true,
    };
  }
}

// ---------------------------------------------------------------------------
// Tool definitions (mirrors the remote server's 10 tools)
// ---------------------------------------------------------------------------

const filtersSchema = z
  .object({
    locations: z.array(z.string()).optional().describe("Candidate locations."),
    platforms: z
      .array(z.enum(["linkedin", "github", "stackoverflow"]))
      .optional()
      .describe("Platforms to search. Defaults to all."),
    skills: z.array(z.string()).optional().describe("Required skills."),
    languages: z
      .array(z.string())
      .optional()
      .describe("Programming languages."),
    currentCompany: z
      .string()
      .optional()
      .describe("Current company filter."),
  })
  .optional()
  .describe("Structured filters.");

interface ToolDef {
  name: string;
  description: string;
  inputSchema: Record<string, z.ZodType>;
}

const TOOLS: ToolDef[] = [
  {
    name: "people_search",
    description:
      "Search for people profiles using natural language across LinkedIn, GitHub, and StackOverflow. " +
      "Credits: 1 per reserved slot up front (default maxResults=100). " +
      "Enrichment: +1 credit per LinkedIn profile with contact info.",
    inputSchema: {
      query: z
        .string()
        .optional()
        .describe("Natural language query. Required for new searches."),
      searchId: z
        .string()
        .optional()
        .describe("Existing search ID for pagination."),
      filters: filtersSchema,
      maxResults: z
        .number()
        .int()
        .min(1)
        .max(500)
        .optional()
        .describe("Max profiles to collect (default 100). Charged up front."),
      enrich: z
        .boolean()
        .optional()
        .describe("Request email/phone enrichment for LinkedIn profiles."),
      page: z.number().int().min(1).optional().describe("Page number."),
      per_page: z
        .number()
        .int()
        .min(1)
        .max(50)
        .optional()
        .describe("Results per page (max 50, default 10)."),
      timeoutMs: z
        .number()
        .int()
        .min(1000)
        .max(120000)
        .optional()
        .describe("Max wait time in ms."),
      includeLogs: z
        .boolean()
        .optional()
        .describe("Include pipeline trace logs."),
      returnAllProfiles: z
        .boolean()
        .optional()
        .describe("Return all matched profiles, not just current page."),
    },
  },
  {
    name: "people_search_paginate",
    description:
      "Fetch additional pages for an existing search. Free unless enrich is enabled.",
    inputSchema: {
      searchId: z.string().describe("ID of existing search to paginate."),
      page: z.number().int().min(1).optional().describe("Page number."),
      per_page: z
        .number()
        .int()
        .min(1)
        .max(50)
        .optional()
        .describe("Results per page."),
      enrich: z
        .boolean()
        .optional()
        .describe("Request enrichment (+1 credit per enriched profile)."),
      includeLogs: z.boolean().optional().describe("Include pipeline logs."),
      returnAllProfiles: z
        .boolean()
        .optional()
        .describe("Return all matched profiles."),
    },
  },
  {
    name: "account_usage_get",
    description:
      "Get plan, total/used/remaining credits, rate limit, and next credit reset date. Free.",
    inputSchema: {},
  },
  {
    name: "account_searches_list",
    description: "List past searches with first-page profiles. Free.",
    inputSchema: {
      page: z.number().int().min(1).optional().describe("History page."),
      limit: z
        .number()
        .int()
        .min(1)
        .max(100)
        .optional()
        .describe("Number of past searches (default 20)."),
      per_search_page: z
        .number()
        .int()
        .min(1)
        .max(50)
        .optional()
        .describe("Profiles per past search (default 10)."),
      includeLogs: z.boolean().optional().describe("Include pipeline logs."),
      returnAllProfiles: z
        .boolean()
        .optional()
        .describe("Include all profiles per search."),
    },
  },
  {
    name: "account_upgrade_link",
    description:
      "Get a dashboard URL prefilled with account email for plan upgrades. Free.",
    inputSchema: {},
  },
  {
    name: "account_billing_portal_link",
    description:
      "Get Stripe Customer Portal URL for managing subscriptions. Free.",
    inputSchema: {},
  },
  {
    name: "api_keys_list",
    description: "List API key prefixes, scopes, and last-used timestamps.",
    inputSchema: {},
  },
  {
    name: "api_keys_create",
    description:
      "Create a new API key. Full key is returned only once. Store it immediately.",
    inputSchema: {
      name: z
        .string()
        .min(1)
        .describe('Friendly name for the key (e.g. "CI Bot").'),
      scopes: z
        .array(z.string())
        .optional()
        .describe("Permission scopes. Defaults to people:search."),
      expiresAt: z
        .string()
        .optional()
        .describe("ISO-8601 expiry date (optional)."),
    },
  },
  {
    name: "api_keys_rotate",
    description:
      "Rotate an API key: deactivate old, issue new with same scopes.",
    inputSchema: {
      keyId: z.string().describe("ID of the key to rotate."),
    },
  },
  {
    name: "api_keys_revoke",
    description: "Permanently revoke an API key. Irreversible.",
    inputSchema: {
      keyId: z.string().describe("ID of the key to revoke."),
    },
  },
];

// ---------------------------------------------------------------------------
// Server setup
// ---------------------------------------------------------------------------

function createServer(): McpServer {
  const server = new McpServer(
    { name: "herohunt-people-search", version: "1.0.0" },
    { capabilities: { logging: {} } },
  );

  for (const tool of TOOLS) {
    server.registerTool(
      tool.name,
      { description: tool.description, inputSchema: tool.inputSchema as any },
      async (args: any): Promise<CallToolResult> => {
        return callTool(tool.name, args as Record<string, unknown>);
      },
    );
  }

  return server;
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

async function main() {
  const server = createServer();
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

main().catch((err) => {
  console.error("Fatal:", err);
  process.exit(1);
});
