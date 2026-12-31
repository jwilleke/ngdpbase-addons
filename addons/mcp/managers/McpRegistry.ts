/**
 * The union of tools, resources and prompts that contributors expose through the shared MCP
 * endpoint. Contributors are trusted add-ons; each entry names its owner slug.
 */
import { AjvJsonSchemaValidator } from '@modelcontextprotocol/sdk/validation/ajv';
import type { JsonSchemaValidator } from '@modelcontextprotocol/sdk/validation/types.js';
import type { ActorContext, ApiContext } from '@jwilleke/ngdpbase-types';
import type { CallToolResult, GetPromptResult, Prompt, ReadResourceResult, Resource, Tool } from '@modelcontextprotocol/sdk/types.js';

export interface McpContext {
  /** The request's original context, to forward to core managers. */
  readonly ctx: ApiContext;
  /** The person the request acts for, as core verified it. */
  readonly actor: ActorContext;
  readonly clientId: string;
}

interface Contribution {
  /** The contributing add-on's slug, or `core`. */
  owner: string;
  /** Every one of these scopes is needed to see or use this entry. At least one. */
  scopes: readonly string[];
}

export interface McpTool extends Contribution {
  name: string;
  title?: string;
  description?: string;
  inputSchema?: Tool['inputSchema'];
  annotations?: Tool['annotations'];
  handler(args: Record<string, unknown>, context: McpContext): CallToolResult | Promise<CallToolResult>;
}

export interface McpResource extends Contribution {
  name: string;
  uri: string;
  title?: string;
  description?: string;
  mimeType?: string;
  handler(uri: string, context: McpContext): ReadResourceResult | Promise<ReadResourceResult>;
}

/** A family of resources whose URIs share a prefix. */
export interface McpResourceTemplate extends Contribution {
  name: string;
  uriPrefix: string;
  uriTemplate: string;
  title?: string;
  description?: string;
  mimeType?: string;
  handler(uri: string, context: McpContext): ReadResourceResult | Promise<ReadResourceResult>;
}

export interface McpPrompt extends Contribution {
  name: string;
  title?: string;
  description?: string;
  arguments?: Prompt['arguments'];
  handler(args: Record<string, string>, context: McpContext): GetPromptResult | Promise<GetPromptResult>;
}

type Kind = 'tool' | 'resource' | 'resource template' | 'prompt';

export default class McpRegistry {
  private readonly tools = new Map<string, McpTool>();
  private readonly resources = new Map<string, McpResource>();
  private readonly resourceTemplates: McpResourceTemplate[] = [];
  private readonly prompts = new Map<string, McpPrompt>();
  private readonly validators = new Map<string, JsonSchemaValidator<unknown>>();
  private readonly validatorProvider = new AjvJsonSchemaValidator();
  private readonly endpointScopes: ReadonlySet<string>;
  private closed = false;

  constructor(endpointScopes: readonly string[]) {
    this.endpointScopes = new Set(endpointScopes);
  }

  registerTool(tool: McpTool): void {
    this.check('tool', tool, this.tools);
    if (tool.annotations?.readOnlyHint === false || tool.annotations?.destructiveHint === true) {
      throw new Error(`[mcp] Tool '${tool.name}' from '${tool.owner}' is not read-only; remote MCP accepts read-only tools only`);
    }
    const inputSchema = structuredClone(tool.inputSchema ?? { type: 'object' as const, properties: {} });
    if (inputSchema.type !== 'object') throw new Error(`[mcp] Tool '${tool.name}' needs an object inputSchema`);
    const validate = this.validatorProvider.getValidator<unknown>(inputSchema);
    this.tools.set(tool.name, {
      ...tool,
      scopes: [...tool.scopes],
      inputSchema,
      annotations: { ...tool.annotations, readOnlyHint: true }
    });
    this.validators.set(tool.name, validate);
  }

  registerResource(resource: McpResource): void {
    this.check('resource', resource, this.resources);
    if (typeof resource.uri !== 'string' || !URL.canParse(resource.uri)) {
      throw new Error(`[mcp] Resource '${resource.name}' needs an absolute URI`);
    }
    for (const existing of this.resources.values()) {
      if (existing.uri === resource.uri) {
        throw new Error(`[mcp] Resource URI '${resource.uri}' is already registered by '${existing.owner}'; '${resource.owner}' cannot register it again`);
      }
    }
    this.resources.set(resource.name, { ...resource, scopes: [...resource.scopes] });
  }

  registerResourceTemplate(template: McpResourceTemplate): void {
    this.check('resource template', template, new Map(this.resourceTemplates.map((t) => [t.name, t])));
    if (!URL.canParse(template.uriPrefix)) throw new Error('[mcp] Every resource template needs an absolute URI prefix');
    if (this.resourceTemplates.some((t) => t.uriPrefix === template.uriPrefix || template.uriPrefix.startsWith(t.uriPrefix) || t.uriPrefix.startsWith(template.uriPrefix))) {
      throw new Error('[mcp] Overlapping resource template URI prefix');
    }
    this.resourceTemplates.push({ ...template, scopes: [...template.scopes] });
  }

  listResourceTemplateEntries(): readonly McpResourceTemplate[] {
    return this.resourceTemplates;
  }

  registerPrompt(prompt: McpPrompt): void {
    this.check('prompt', prompt, this.prompts);
    const copy: McpPrompt = { ...prompt, scopes: [...prompt.scopes] };
    if (prompt.arguments) copy.arguments = structuredClone(prompt.arguments);
    this.prompts.set(prompt.name, copy);
  }

  async allowed(entry: Contribution, context: McpContext): Promise<boolean> {
    const held = context.ctx.viaToken?.scopes ?? [];
    for (const scope of entry.scopes) {
      if (!held.includes(scope) || !(await context.ctx.hasPermission(scope))) return false;
    }
    return true;
  }

  async listTools(context: McpContext): Promise<Tool[]> {
    return (await this.visible(this.tools, context)).map((tool) => ({
      name: tool.name,
      ...(tool.title !== undefined ? { title: tool.title } : {}),
      ...(tool.description !== undefined ? { description: tool.description } : {}),
      ...(tool.annotations !== undefined ? { annotations: tool.annotations } : {}),
      inputSchema: tool.inputSchema!
    }));
  }

  async listResources(context: McpContext): Promise<Resource[]> {
    return (await this.visible(this.resources, context)).map((resource) => ({
      name: resource.name,
      uri: resource.uri,
      ...(resource.title !== undefined ? { title: resource.title } : {}),
      ...(resource.description !== undefined ? { description: resource.description } : {}),
      ...(resource.mimeType !== undefined ? { mimeType: resource.mimeType } : {})
    }));
  }

  async listPrompts(context: McpContext): Promise<Prompt[]> {
    return (await this.visible(this.prompts, context)).map((prompt) => ({
      name: prompt.name,
      ...(prompt.title !== undefined ? { title: prompt.title } : {}),
      ...(prompt.description !== undefined ? { description: prompt.description } : {}),
      ...(prompt.arguments !== undefined ? { arguments: prompt.arguments } : {})
    }));
  }

  getTool(name: string): McpTool | undefined { return this.tools.get(name); }
  getResource(uri: string): McpResource | undefined {
    for (const resource of this.resources.values()) if (resource.uri === uri) return resource;
    for (const template of this.resourceTemplates) {
      if (uri.startsWith(template.uriPrefix) && uri.length > template.uriPrefix.length) return { ...template, uri };
    }
    return undefined;
  }
  getPrompt(name: string): McpPrompt | undefined { return this.prompts.get(name); }

  validateTool(name: string, args: Record<string, unknown>): string | null {
    const validate = this.validators.get(name);
    if (!validate) return `Unknown tool '${name}'`;
    const result = validate(args);
    return result.valid ? null : result.errorMessage;
  }

  close(): void {
    this.closed = true;
    this.tools.clear();
    this.resources.clear();
    this.resourceTemplates.length = 0;
    this.prompts.clear();
    this.validators.clear();
  }

  get active(): boolean { return !this.closed; }

  private async visible<T extends Contribution>(map: Map<string, T>, context: McpContext): Promise<T[]> {
    const result: T[] = [];
    for (const entry of map.values()) {
      if (await this.allowed(entry, context)) result.push(entry);
    }
    return result;
  }

  private check(kind: Kind, entry: Contribution & { name: string; handler: unknown }, map: Map<string, Contribution>): void {
    if (this.closed) throw new Error('[mcp] McpRegistry is shut down');
    if (!entry || typeof entry.name !== 'string' || entry.name.trim() === '') throw new Error(`[mcp] A ${kind} needs a name`);
    if (typeof entry.owner !== 'string' || entry.owner.trim() === '') throw new Error(`[mcp] The ${kind} '${entry.name}' needs its owner slug`);
    if (!Array.isArray(entry.scopes) || entry.scopes.length === 0) {
      throw new Error(`[mcp] The ${kind} '${entry.name}' from '${entry.owner}' needs at least one required scope`);
    }
    for (const scope of entry.scopes as readonly unknown[]) {
      if (typeof scope !== 'string') throw new Error('[mcp] Every required scope must be a string');
      if (!this.endpointScopes.has(scope)) {
        throw new Error(`[mcp] The ${kind} '${entry.name}' from '${entry.owner}' requires scope '${scope}', which the MCP endpoint does not accept; add it to ngdpbase.addons.mcp.scopes`);
      }
    }
    if (typeof entry.handler !== 'function') throw new Error(`[mcp] The ${kind} '${entry.name}' needs a handler`);
    const existing = map.get(entry.name);
    if (existing) {
      throw new Error(`[mcp] Duplicate ${kind} '${entry.name}': already registered by '${existing.owner}'; '${entry.owner}' cannot register it again`);
    }
  }
}
