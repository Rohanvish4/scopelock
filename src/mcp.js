import { create, edit, find, publicOrder, fail } from './domain.js';

const str = { type: 'string' };
const num = { type: 'number' };
const obj = (properties, required = Object.keys(properties)) => ({
  type: 'object',
  properties,
  required,
  additionalProperties: false,
});

const draftFields = {
  projectId: { ...str, description: 'Use list_projects to obtain project ID' },
  title: str,
  summary: {
    ...str,
    description: 'Explain extra work and distinguish assumptions; never invent agreed terms',
  },
  items: {
    type: 'array',
    minItems: 1,
    maxItems: 20,
    items: obj({
      name: str,
      hours: { ...num, minimum: 0.01, maximum: 1000 },
      rate: { ...num, minimum: 0, maximum: 1_000_000 },
    }),
  },
  days: { type: 'integer', minimum: 0, maximum: 365 },
};

const tool = (name, description, inputSchema, readOnlyHint) => ({
  name,
  description,
  inputSchema,
  annotations: {
    readOnlyHint,
    destructiveHint: false,
    idempotentHint: readOnlyHint || name === 'create_change_order',
    openWorldHint: false,
  },
});

export const tools = [
  tool(
    'list_projects',
    'List original project scope, currency and default hourly rate before drafting extra work.',
    obj({}),
    true
  ),
  tool(
    'get_project_scope',
    'Read original contract scope and pricing for a project.',
    obj({ projectId: str }),
    true
  ),
  tool(
    'create_change_order',
    'Create a persistent DRAFT for human review. Use a unique stable requestId for retries. No client approval or publishing occurs. Use the project currency and supplied rates; clearly label estimates.',
    obj(
      {
        ...draftFields,
        requestId: { ...str, description: 'Unique stable identifier for this creation request' },
      },
      [...Object.keys(draftFields), 'requestId']
    ),
    false
  ),
  tool(
    'get_change_order',
    'Read a change order by ID, including version and status.',
    obj({ id: str }),
    true
  ),
  tool(
    'update_draft_change_order',
    'Replace editable fields of an existing draft. Obtain the current version first. Cannot edit published terms.',
    obj({ ...draftFields, id: str, version: { type: 'integer' } }),
    false
  ),
];

const SUPPORTED_VERSIONS = ['2025-03-26', '2025-06-18', '2025-11-25'];

/** Handle a stateless Streamable HTTP JSON-RPC 2.0 MCP request. */
export async function rpc(msg, store, baseUrl) {
  const id = msg?.id ?? null;
  const response = (result) => ({ jsonrpc: '2.0', id, result });
  const error = (code, message) => ({ jsonrpc: '2.0', id, error: { code, message } });

  if (!msg || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') {
    return error(-32600, 'Invalid request');
  }

  // Notifications have no id and require no JSON-RPC response body.
  if (!Object.hasOwn(msg, 'id')) {
    return null;
  }

  const params = msg.params ?? {};

  switch (msg.method) {
    case 'initialize':
      return response({
        protocolVersion: SUPPORTED_VERSIONS.includes(params.protocolVersion)
          ? params.protocolVersion
          : '2025-11-25',
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: 'ScopeLock', version: '1.0.0' },
        instructions:
          'Read project scope first. Create drafts only. Humans publish and clients approve in the web application.',
      });

    case 'ping':
      return response({});

    case 'tools/list':
      return response({ tools });

    case 'tools/call': {
      if (!tools.some((t) => t.name === params.name)) {
        return error(-32602, 'Unknown tool');
      }

      try {
        const args = params.arguments ?? {};
        let value;

        switch (params.name) {
          case 'list_projects':
            value = { projects: (await store.read()).projects };
            break;

          case 'get_project_scope': {
            const project = (await store.read()).projects.find((x) => x.id === args.projectId);
            if (!project) fail('Unknown project');
            value = { project };
            break;
          }

          case 'get_change_order':
            value = { order: publicOrder(find(await store.read(), args.id)) };
            break;

          case 'create_change_order':
            if (typeof args.requestId !== 'string' || !args.requestId.trim()) {
              fail('requestId required');
            }
            value = { order: publicOrder(await store.mutate((s) => create(s, args, 'Claude / MCP'))) };
            break;

          case 'update_draft_change_order':
            value = {
              order: publicOrder(await store.mutate((s) => edit(s, args.id, args, 'Claude / MCP'))),
            };
            break;
        }

        if (value.order) {
          value.reviewUrl = `${baseUrl}/?order=${value.order.id}`;
        }

        return response({
          content: [{ type: 'text', text: JSON.stringify(value) }],
          structuredContent: value,
        });
      } catch (err) {
        return response({
          isError: true,
          content: [{ type: 'text', text: err.status ? err.message : 'Request failed. Try again.' }],
        });
      }
    }

    default:
      return error(-32601, 'Method not found');
  }
}
