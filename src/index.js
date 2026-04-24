import { Hono } from 'hono';
import { cors } from 'hono/cors';

const app = new Hono().basePath('/webhook-event-audit');

app.use('*', cors());

// ─── In-Memory Event Store ──────────────────────────────────

class EventStore {
  constructor() {
    this.events = [];
    this.maxEvents = 10000;
    this.idCounter = 0;
  }

  logEvent(payload, headers, sourceIp) {
    this.idCounter++;
    const event = {
      id: this.idCounter,
      timestamp: new Date().toISOString(),
      payload,
      headers: Object.fromEntries(headers),
      sourceIp,
      status: 'stored',
    };

    this.events.unshift(event);
    if (this.events.length > this.maxEvents) {
      this.events.pop();
    }

    return event;
  }

  searchEvents(filters = {}) {
    const { startTime, endTime, sourceIp, limit = 100, offset = 0 } = filters;
    let results = this.events;

    if (startTime) {
      const start = new Date(startTime).getTime();
      results = results.filter(e => new Date(e.timestamp).getTime() >= start);
    }

    if (endTime) {
      const end = new Date(endTime).getTime();
      results = results.filter(e => new Date(e.timestamp).getTime() <= end);
    }

    if (sourceIp) {
      results = results.filter(e => e.sourceIp === sourceIp);
    }

    const paginated = results.slice(offset, offset + limit);
    return {
      total: results.length,
      limit,
      offset,
      events: paginated,
    };
  }

  getEventById(id) {
    return this.events.find(e => e.id === id);
  }

  getStats() {
    return {
      totalEvents: this.events.length,
      idCounter: this.idCounter,
      oldestEvent: this.events[this.events.length - 1]?.timestamp,
      newestEvent: this.events[0]?.timestamp,
    };
  }
}

const eventStore = new EventStore();

// ─── Info / Health ──────────────────────────────────────────

app.get('/', (c) => {
  return c.json({
    name: 'webhook-event-audit API',
    display_name: 'Webhook Event Audit',
    version: '1.0.0',
    description: '모든 인바운드 웹훅을 자동으로 기록하고 검색 가능한 아카이브에 저장. 손실된 이벤트 복구 및 재전송 가능.',
    tier: 'A',
    price_usd: 14.99,
    tools: ['event-logger', 'event-search', 'event-replay'],
    endpoints: {
      info: 'GET /webhook-event-audit',
      health: 'GET /webhook-event-audit/health',
      version: 'GET /webhook-event-audit/version',
      openapi: 'GET /webhook-event-audit/openapi.json',
      mcp: 'POST /webhook-event-audit/mcp',
      'api.log-event': 'POST /webhook-event-audit/api/v1/event-logger/log',
      'api.search': 'GET /webhook-event-audit/api/v1/event-search/search',
      'api.get-event': 'GET /webhook-event-audit/api/v1/event-search/:id',
      'api.replay': 'POST /webhook-event-audit/api/v1/event-replay/replay',
    },
  });
});

app.get('/health', (c) => {
  const stats = eventStore.getStats();
  return c.json({
    status: 'ok',
    service: 'webhook-event-audit-worker',
    version: '1.0.0',
    timestamp: new Date().toISOString(),
    store: stats,
  });
});

app.get('/version', (c) => {
  return c.json({
    service: 'webhook-event-audit-worker',
    version: '1.0.0',
    route: '/webhook-event-audit',
    runtime: 'cloudflare-workers',
    schema: 'lazymac-standard-v1',
    endpoints_exposed: [
      '/',
      '/health',
      '/version',
      '/openapi.json',
      '/mcp',
      '/api/v1/event-logger/log',
      '/api/v1/event-search/search',
      '/api/v1/event-search/:id',
      '/api/v1/event-replay/replay',
    ],
    built_at: new Date().toISOString(),
  });
});

app.get('/openapi.json', (c) => {
  return c.json({
    openapi: '3.1.0',
    info: {
      title: 'webhook-event-audit API',
      version: '1.0.0',
      description: '모든 인바운드 웹훅을 자동으로 기록하고 검색 가능한 아카이브에 저장. 손실된 이벤트 복구 및 재전송 가능.',
      contact: { name: 'lazymac', url: 'https://api.lazy-mac.com/' },
      license: { name: 'MIT' },
    },
    servers: [{ url: 'https://api.lazy-mac.com/webhook-event-audit' }],
    paths: {
      '/api/v1/event-logger/log': {
        post: {
          summary: 'Log a webhook event',
          requestBody: { required: true, content: { 'application/json': {} } },
          responses: { 201: { description: 'Event logged' } },
        },
      },
      '/api/v1/event-search/search': {
        get: {
          summary: 'Search webhook events',
          parameters: [
            { name: 'startTime', in: 'query', schema: { type: 'string' } },
            { name: 'endTime', in: 'query', schema: { type: 'string' } },
            { name: 'sourceIp', in: 'query', schema: { type: 'string' } },
            { name: 'limit', in: 'query', schema: { type: 'integer', default: 100 } },
            { name: 'offset', in: 'query', schema: { type: 'integer', default: 0 } },
          ],
          responses: { 200: { description: 'Search results' } },
        },
      },
      '/api/v1/event-search/{id}': {
        get: {
          summary: 'Get event by ID',
          parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'integer' } }],
          responses: { 200: { description: 'Event details' } },
        },
      },
      '/api/v1/event-replay/replay': {
        post: {
          summary: 'Replay webhook event',
          requestBody: {
            required: true,
            content: { 'application/json': { schema: { type: 'object' } } },
          },
          responses: { 200: { description: 'Replay result' } },
        },
      },
    },
  });
});

// ─── API v1 Routes ──────────────────────────────────────────

app.post('/api/v1/event-logger/log', async (c) => {
  try {
    const payload = await c.req.json();
    const headers = c.req.raw.headers;
    const sourceIp = c.req.header('cf-connecting-ip') || c.req.header('x-forwarded-for') || 'unknown';

    const event = eventStore.logEvent(payload, headers, sourceIp);

    return c.json(
      {
        success: true,
        message: 'Event logged successfully',
        event: {
          id: event.id,
          timestamp: event.timestamp,
          status: event.status,
        },
      },
      { status: 201 }
    );
  } catch (err) {
    return c.json(
      {
        success: false,
        error: 'Failed to log event',
        message: err.message,
      },
      { status: 400 }
    );
  }
});

app.get('/api/v1/event-search/search', (c) => {
  try {
    const startTime = c.req.query('startTime');
    const endTime = c.req.query('endTime');
    const sourceIp = c.req.query('sourceIp');
    const limit = parseInt(c.req.query('limit') || '100', 10);
    const offset = parseInt(c.req.query('offset') || '0', 10);

    const results = eventStore.searchEvents({ startTime, endTime, sourceIp, limit, offset });

    return c.json({
      success: true,
      data: results,
    });
  } catch (err) {
    return c.json(
      {
        success: false,
        error: 'Search failed',
        message: err.message,
      },
      { status: 400 }
    );
  }
});

app.get('/api/v1/event-search/:id', (c) => {
  try {
    const id = parseInt(c.req.param('id'), 10);

    if (isNaN(id)) {
      return c.json({ success: false, error: 'Invalid event ID' }, { status: 400 });
    }

    const event = eventStore.getEventById(id);

    if (!event) {
      return c.json({ success: false, error: 'Event not found' }, { status: 404 });
    }

    return c.json({
      success: true,
      data: event,
    });
  } catch (err) {
    return c.json(
      {
        success: false,
        error: 'Failed to retrieve event',
        message: err.message,
      },
      { status: 400 }
    );
  }
});

app.post('/api/v1/event-replay/replay', async (c) => {
  try {
    const { eventId, targetUrl } = await c.req.json();

    if (!eventId || !targetUrl) {
      return c.json(
        { success: false, error: 'eventId and targetUrl are required' },
        { status: 400 }
      );
    }

    const event = eventStore.getEventById(eventId);

    if (!event) {
      return c.json({ success: false, error: 'Event not found' }, { status: 404 });
    }

    let replayResult;
    try {
      const response = await fetch(targetUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Webhook-Audit-Replay': 'true',
          'X-Original-Event-Id': String(event.id),
          'X-Original-Timestamp': event.timestamp,
        },
        body: JSON.stringify(event.payload),
      });

      replayResult = {
        statusCode: response.status,
        statusText: response.statusText,
        success: response.ok,
      };
    } catch (fetchErr) {
      replayResult = {
        success: false,
        error: fetchErr.message,
      };
    }

    return c.json({
      success: true,
      message: 'Event replay completed',
      eventId,
      targetUrl,
      replayResult,
      originalEvent: {
        id: event.id,
        timestamp: event.timestamp,
      },
    });
  } catch (err) {
    return c.json(
      {
        success: false,
        error: 'Replay failed',
        message: err.message,
      },
      { status: 400 }
    );
  }
});

// ─── MCP Endpoint (JSON-RPC 2.0) ───────────────────────────

const MCP_SERVER_INFO = {
  name: 'webhook-event-audit-api',
  version: '1.0.0',
};

const MCP_TOOLS = [
  {
    name: 'event-logger',
    description: 'Log a webhook event to the audit store',
    inputSchema: {
      type: 'object',
      properties: {
        payload: {
          type: 'object',
          description: 'The webhook payload to log',
        },
        sourceIp: {
          type: 'string',
          description: 'Source IP address of the webhook',
        },
      },
      required: ['payload'],
    },
  },
  {
    name: 'event-search',
    description: 'Search webhook events by filters',
    inputSchema: {
      type: 'object',
      properties: {
        startTime: {
          type: 'string',
          description: 'ISO 8601 start time for range filter',
        },
        endTime: {
          type: 'string',
          description: 'ISO 8601 end time for range filter',
        },
        sourceIp: {
          type: 'string',
          description: 'Source IP to filter by',
        },
        limit: {
          type: 'integer',
          description: 'Maximum number of results (default: 100)',
          default: 100,
        },
        offset: {
          type: 'integer',
          description: 'Pagination offset (default: 0)',
          default: 0,
        },
      },
    },
  },
  {
    name: 'event-replay',
    description: 'Replay a stored webhook event to a target URL',
    inputSchema: {
      type: 'object',
      properties: {
        eventId: {
          type: 'integer',
          description: 'The ID of the event to replay',
        },
        targetUrl: {
          type: 'string',
          description: 'The target URL to replay the event to',
        },
      },
      required: ['eventId', 'targetUrl'],
    },
  },
];

async function handleMcpToolCall(toolName, args) {
  switch (toolName) {
    case 'event-logger': {
      const event = eventStore.logEvent(args.payload || {}, new Headers(), args.sourceIp || 'mcp');
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify({
              success: true,
              eventId: event.id,
              timestamp: event.timestamp,
            }),
          },
        ],
      };
    }

    case 'event-search': {
      const results = eventStore.searchEvents({
        startTime: args.startTime,
        endTime: args.endTime,
        sourceIp: args.sourceIp,
        limit: args.limit || 100,
        offset: args.offset || 0,
      });
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify(results),
          },
        ],
      };
    }

    case 'event-replay': {
      const event = eventStore.getEventById(args.eventId);
      if (!event) {
        throw new Error(`Event not found: ${args.eventId}`);
      }

      let replayResult;
      try {
        const response = await fetch(args.targetUrl, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-Webhook-Audit-Replay': 'true',
            'X-Original-Event-Id': String(event.id),
            'X-Original-Timestamp': event.timestamp,
          },
          body: JSON.stringify(event.payload),
        });

        replayResult = {
          statusCode: response.status,
          statusText: response.statusText,
          success: response.ok,
        };
      } catch (fetchErr) {
        replayResult = {
          success: false,
          error: fetchErr.message,
        };
      }

      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify({
              success: true,
              eventId: args.eventId,
              targetUrl: args.targetUrl,
              replayResult,
            }),
          },
        ],
      };
    }

    default:
      throw new Error(`Unknown tool: ${toolName}`);
  }
}

app.post('/mcp', async (c) => {
  try {
    const body = await c.req.json();
    const { method, id, params } = body;

    switch (method) {
      case 'initialize':
        return c.json({
          jsonrpc: '2.0',
          id,
          result: {
            protocolVersion: '2024-11-05',
            capabilities: { tools: { listChanged: false } },
            serverInfo: MCP_SERVER_INFO,
          },
        });

      case 'tools/list':
        return c.json({
          jsonrpc: '2.0',
          id,
          result: { tools: MCP_TOOLS },
        });

      case 'tools/call': {
        try {
          const result = await handleMcpToolCall(params.name, params.arguments || {});
          return c.json({ jsonrpc: '2.0', id, result });
        } catch (err) {
          return c.json({
            jsonrpc: '2.0',
            id,
            error: { code: -32603, message: err.message },
          });
        }
      }

      default:
        return c.json({
          jsonrpc: '2.0',
          id,
          error: { code: -32601, message: `Method not found: ${method}` },
        });
    }
  } catch (err) {
    return c.json({
      jsonrpc: '2.0',
      error: { code: -32700, message: 'Parse error' },
    });
  }
});

export default app;
